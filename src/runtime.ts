import type { proto, WASocket } from '@whiskeysockets/baileys';

import type { Batch, LogLevel } from '@kiagent/connector-sdk';

import { dayKey, mergeMessages } from './chat-day';
import { ContactBook, isFallbackName, normalizeJid } from './contacts';
import { encodeMediaRef, MEDIA_SIZE_CAP_BYTES } from './media';
import { normalizeWAMessage, unwrapMessage } from './messages';
import { AsyncBatchQueue } from './queue';
import { NOT_CONNECTED, WhatsAppSocket } from './socket';
import type {
  ChatInfo,
  DayItem,
  MediaKind,
  NormalizedMessage,
  WhatsAppCursor,
  WhatsAppItem,
} from './types';

/** How long to coalesce a burst of ingests before flushing a batch. */
const FLUSH_DEBOUNCE_MS = 1500;

/** Per-download deadline: the media CDN fetch runs over HTTPS independent of
 *  the socket and has no timeout of its own — a wedged fetch must not hold
 *  the drain (and, at stop time, the whole pull generator) hostage. */
const MEDIA_DOWNLOAD_TIMEOUT_MS = 60_000;

/** How long stop() waits for the media drain to settle before proceeding. */
const STOP_MEDIA_WAIT_MS = 5_000;

/** Message content keys that carry nothing to index (reactions, receipts,
 *  key distribution, edits/deletes as protocol messages, poll votes…). */
const EXPECTED_SKIPS = new Set([
  'messageContextInfo',
  'senderKeyDistributionMessage',
  'protocolMessage',
  'reactionMessage',
  'encReactionMessage',
  'pollUpdateMessage',
  'keepInChatMessage',
  'pinInChatMessage',
]);

/** How long the history stream must stay quiet (no chunk since connect or
 *  since the last one) before the backlog counts as delivered and the phase
 *  flips to 'live'. WhatsApp has no universal "history done" signal — the
 *  final chunk of a full sync carries progress=100, but recent-only syncs
 *  and resumed sessions send no progress at all, so quiet is the fallback. */
const CATCH_UP_QUIET_MS = 60_000;

export type WhatsAppBatch = Batch<WhatsAppCursor, WhatsAppItem>;

export interface PullRuntimeDeps {
  /** Injected socket factory (test seam). MUST return a FRESH socket per
   *  call — the reconnect path relies on a brand-new event emitter. */
  makeSocket: () => WASocket;
  /** Persist the auth blob; wired to every Baileys creds.update (signal keys
   *  rotate mid-session; a restart with stale keys loses the session). */
  saveCreds: () => Promise<void>;
  /** Fetch decrypted media bytes for a message; null ⇒ keep the placeholder.
   *  The signal aborts the underlying CDN fetch when the runtime stops. */
  downloadMedia: (
    wm: proto.IWebMessageInfo,
    signal: AbortSignal,
  ) => Promise<Buffer | null>;
  /** Whether a `file` document with this externalId ('<jid>:<msgId>') already
   *  exists in the store — Baileys re-delivers history chunks on reconnect,
   *  and re-downloading media the store already holds multiplies CDN fetches
   *  (a ban signal) for no new data. */
  hasStoredFile: (externalId: string) => Promise<boolean>;
  /** Bare self JID ('<user>@s.whatsapp.net') so own messages read "You". */
  selfJid: string;
  /** Cursor floor from the previous run. */
  initialLastTsMs: number;
  /**
   * The store's prior ledger for a chat-day externalId ('<jid>:<YYYY-MM-DD>'),
   * or null. Fetched ONCE per (chat, day) per run and merged into the
   * in-memory ledger — this replaces v1's read-modify-write and survives
   * restarts where Baileys does NOT re-deliver old messages.
   */
  loadPriorMessages: (externalId: string) => Promise<NormalizedMessage[] | PriorDay | null>;
  /** Persisted contact book (names + phone/LID aliases), restored at start
   *  and saved as names arrive. Absent → names live for this run only. */
  contactStore?: {
    read(): unknown;
    write(snapshot: unknown): void;
  };
  log: (level: LogLevel, msg: string) => void;
  /** Debounce for the auto-flush after an ingest burst. Default 1500ms. */
  flushDebounceMs?: number;
  /** Quiet window before history counts as caught up. Default 60s. */
  catchUpQuietMs?: number;
  /** Per-download deadline. Default 60s. */
  mediaTimeoutMs?: number;
  /** stop()'s bound on waiting for the media drain. Default 5s. */
  stopMediaWaitMs?: number;
  /** Reconnect backoff seams (see WhatsAppSocket). */
  reconnectBaseMs?: number;
  reconnectCapMs?: number;
}

/** A stored day as loadPriorMessages returns it: its message ledger and the
 *  chat name it was rendered with. */
export interface PriorDay {
  messages: NormalizedMessage[];
  chatName?: string | null;
}

/** A stored day the startup scan found rendered without a real name. */
export interface StoredFallbackDay {
  jid: string;
  day: string;
}

/** Most day items one flushed batch carries. */
const FLUSH_MAX_DAYS = 200;

/** Debounce for persisting the contact book after a burst of names. */
const CONTACTS_SAVE_DEBOUNCE_MS = 2_000;

/** In-memory ledger for one (chat, local day). */
interface DayLedger {
  jid: string;
  day: string;
  byId: Map<string, NormalizedMessage>;
}

/** A media message whose bytes download in the background, off the text path. */
interface PendingMedia {
  jid: string;
  day: string;
  msgId: string;
  wm: proto.IWebMessageInfo;
  mediaKind: MediaKind;
  filename?: string;
  mimeType?: string;
  sentAtMs: number;
}

/**
 * The live WhatsApp runtime behind pull(): owns the one socket, the contact
 * book, per-(chat, day) message ledgers, and a background media-download
 * queue; emits ready-to-yield Batches into an AsyncBatchQueue that the pull()
 * generator drains.
 *
 * Ingest is text-only and fast: it normalizes messages into the ledgers and
 * queues any media for a SEPARATE background download — a large history sync
 * materializes into chat-day batches within seconds instead of stalling
 * behind per-message media fetches. After each ingest a debounced flush
 * builds one batch of every touched day; media bytes download one at a time
 * and each emits a follow-up batch of [day re-emit, file item].
 *
 * All batch-building (flush + media emit) is serialized through ONE promise
 * chain so two builders can never interleave a day's prior-merge mid-batch.
 */
export class WhatsAppPullRuntime {
  private readonly queue = new AsyncBatchQueue<WhatsAppBatch>();

  private readonly socket: WhatsAppSocket;

  private readonly book: ContactBook;

  /** Stored days rendered with a number for a name, by chat (normalized
   *  jid) — re-emitted as soon as this run learns the real name. */
  private readonly unnamedDays = new Map<string, Set<string>>();

  private contactsSaveTimer?: ReturnType<typeof setTimeout>;

  private readonly ledgers = new Map<string, DayLedger>();

  /** Day keys touched since their last emit. */
  private readonly dirty = new Set<string>();

  /** Day keys whose prior store ledger has been fetched this run. */
  private readonly priorFetched = new Set<string>();

  /** Serializes flush + media emits (see class doc). Kept alive past
   *  rejections so one failed task can't wedge the chain. */
  private chain: Promise<unknown> = Promise.resolve();

  private readonly mediaQueue: PendingMedia[] = [];

  /** Store-existence results per media externalId (checked once per run). */
  private readonly mediaChecked = new Map<string, boolean>();

  /** Aborted the moment stop() begins: frees an in-flight media download
   *  (the CDN fetch and boundedDownload's race arm both watch it). */
  private readonly stopAbort = new AbortController();

  private mediaRunning = false;

  /** Settles when the background media drain is idle (awaited by stop()). */
  private mediaIdle: Promise<unknown> = Promise.resolve();

  private flushTimer?: ReturnType<typeof setTimeout>;

  /** Guards against opening more than one Baileys socket. A second socket
   *  would share the ONE signal key store (session corruption) and run two
   *  simultaneous live connections (a ban signal). */
  private started = false;

  private closed = false;

  private stopping?: Promise<void>;

  /** Flips on the first normalized messages.upsert message; from then on
   *  every batch is phase 'live'. History-set batches before that are
   *  'backfill'. */
  private liveSeen = false;

  /** Flips when the history backlog counts as delivered (a chunk reported
   *  progress 100, or the stream went quiet) — a realtime message is NOT
   *  required to reach phase 'live'. Without this, an account nobody texts
   *  after catch-up would show "backfilling" forever: the engine only flips
   *  status on a live-phase batch commit. */
  private historyDone = false;
  /** Message types already reported as skipped — log each once per run. */
  private readonly skippedTypes = new Set<string>();

  private catchUpTimer?: ReturnType<typeof setTimeout>;

  private lastTsMs: number;

  /** The socket reported a 401 logout — terminal; pull() throws after drain. */
  loggedOut = false;

  constructor(private readonly deps: PullRuntimeDeps) {
    this.lastTsMs = deps.initialLastTsMs;
    this.book = new ContactBook(deps.selfJid);
    try {
      this.book.restore(deps.contactStore?.read());
    } catch {
      /* a bad cache only costs names until they arrive again */
    }
    this.book.onLearn = (jids) => this.onNamesLearned(jids);
    this.socket = new WhatsAppSocket({
      makeSocket: deps.makeSocket,
      reconnectBaseMs: deps.reconnectBaseMs,
      reconnectCapMs: deps.reconnectCapMs,
      onQr: () => {
        // A QR during pull means the session is unpaired — treat as logout so
        // the account surfaces "reconnect" instead of silently idling.
        this.deps.log('warn', 'whatsapp: socket asked for a QR mid-sync — session is gone, re-pair required');
        this.loggedOut = true;
        void this.stop();
      },
      onConnected: () => {
        void this.deps.saveCreds().catch((e) =>
          this.deps.log('warn', `whatsapp: creds persist failed: ${errText(e)}`),
        );
        // Resumed sessions may send NO history at all — arm the quiet window
        // at open so they still flip to 'live'.
        this.armCatchUp();
      },
      onLoggedOut: () => {
        // Final best-effort persist: keep the last creds/key state on disk
        // for diagnostics before the terminal shutdown.
        void this.deps.saveCreds().catch((e) =>
          this.deps.log('warn', `whatsapp: creds persist failed: ${errText(e)}`),
        );
        this.loggedOut = true;
        void this.stop();
      },
      onCredsUpdate: () => {
        void this.deps.saveCreds().catch((e) =>
          this.deps.log('warn', `whatsapp: creds persist failed: ${errText(e)}`),
        );
      },
      onLog: (level, msg) => this.deps.log(level, msg),
      onMessages: (u) =>
        this.ingest(
          (u as { messages?: proto.IWebMessageInfo[] }).messages ?? [],
          'live',
        ),
      onHistory: (h) => {
        const hh = h as {
          messages?: proto.IWebMessageInfo[];
          contacts?: unknown[];
          chats?: unknown[];
          progress?: number | null;
        };
        this.absorbContacts(hh.contacts, hh.chats);
        this.ingest(hh.messages ?? [], 'history');
        // Full syncs stamp the final chunk with progress=100 — flip right
        // away. Otherwise re-arm the quiet window: more chunks may follow.
        if (typeof hh.progress === 'number' && hh.progress >= 100) {
          this.markCaughtUp();
        } else {
          this.armCatchUp();
        }
      },
      onContacts: (c) => this.absorbContacts(c, undefined),
      onAlias: (lid, jid) => this.book.alias(lid, jid),
    });
  }

  /** Open the single socket, at most once. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.socket.start();
  }

  /** Send through this account's one live socket (sender.ts). Refused —
   *  provably unsent — once stopping or while the socket is not open. */
  sendText(jid: string, text: string, deadlineMs: number): Promise<string> {
    if (this.closed)
      return Promise.reject(new Error(NOT_CONNECTED));
    return this.socket.sendText(jid, text, deadlineMs);
  }

  /** Next ready batch; null once stopped and drained (pull() then returns). */
  nextBatch(): Promise<WhatsAppBatch | null> {
    return this.queue.next();
  }

  /**
   * Shut down: stop the socket (cancels any queued reconnect), let an
   * in-flight media download settle, flush whatever is still buffered as a
   * final batch, then close the queue so nextBatch() drains to null.
   * Idempotent — abort listener, loggedOut and pull()'s finally all call it.
   */
  stop(): Promise<void> {
    this.stopping ??= this.doStop();
    return this.stopping;
  }

  private async doStop(): Promise<void> {
    // First, while messages are still taken in: closing makes the library hand
    // over what it has buffered, and WhatsApp will not deliver that again.
    const socketStopped = this.socket.stop();
    this.closed = true;
    // Free any in-flight media download NOW: its CDN fetch aborts and
    // boundedDownload's race arm resolves null, so the drain can wind down.
    this.stopAbort.abort();
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.catchUpTimer) {
      clearTimeout(this.catchUpTimer);
      this.catchUpTimer = undefined;
    }
    if (this.contactsSaveTimer) {
      clearTimeout(this.contactsSaveTimer);
      this.contactsSaveTimer = undefined;
      this.saveContacts();
    }
    await socketStopped;
    // Bounded wait: a downloader that ignores the abort must not hold the
    // generator hostage — after the deadline, proceed with the shutdown (the
    // straggler's later resolution is a no-op: drainMedia re-checks `closed`
    // before emitting, and the queue drops pushes after close()).
    const waitMs = this.deps.stopMediaWaitMs ?? STOP_MEDIA_WAIT_MS;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      this.mediaIdle.then(
        () => true,
        () => true,
      ),
      new Promise<false>((resolve) => {
        idleTimer = setTimeout(() => resolve(false), waitMs);
        idleTimer.unref?.();
      }),
    ]);
    if (idleTimer) clearTimeout(idleTimer);
    if (!settled) {
      this.deps.log(
        'warn',
        `whatsapp: media drain did not settle within ${waitMs}ms — proceeding with stop`,
      );
    }
    await this.enqueue(() => this.doFlush()).catch((e) =>
      this.deps.log('warn', `whatsapp: final flush failed: ${errText(e)}`),
    );
    this.queue.close();
  }

  /**
   * Feed the contact book from Baileys' contacts/chats payloads so day docs
   * read "Alice:" instead of "+49…". Individual contacts carry
   * name/notify/verifiedName; `chats` carries group subjects under the same
   * id→name shape.
   */
  private absorbContacts(contacts?: unknown[], chats?: unknown[]): void {
    for (const c of contacts ?? []) {
      const r = c as {
        id?: string;
        lid?: string;
        jid?: string;
        name?: string;
        notify?: string;
        verifiedName?: string;
      };
      if (!r?.id) continue;
      // History-sync contacts carry the person's other id (phone ↔ LID);
      // chats are often keyed by the one the name did not come under.
      if (r.lid) this.book.alias(r.id, r.lid);
      if (r.jid) this.book.alias(r.id, r.jid);
      this.book.set(r.id, r.name ?? r.notify ?? r.verifiedName);
    }
    for (const ch of chats ?? []) {
      const r = ch as { id?: string; name?: string; pnJid?: string; lidJid?: string };
      if (!r?.id) continue;
      if (r.pnJid) this.book.alias(r.id, r.pnJid);
      if (r.lidJid) this.book.alias(r.id, r.lidJid);
      if (r.name) this.book.set(r.id, r.name);
    }
  }

  /** Ledger text immediately; queue any media for a background download. */
  private ingest(
    messages: proto.IWebMessageInfo[],
    kind: 'live' | 'history',
  ): void {
    if (this.closed) return;
    for (const wm of messages) {
      const jid = wm.key?.remoteJid;
      // Skip statuses/stories (status@broadcast) and messages without a chat.
      if (!jid || jid === 'status@broadcast') continue;
      // Learn the sender's display name from the message itself (pushName is
      // the most reliable per-message source) before normalize reads it.
      const senderJid = jid.endsWith('@g.us')
        ? wm.key?.participant
        : wm.key?.fromMe
          ? undefined
          : jid;
      const k = wm.key as
        | {
            senderPn?: string;
            senderLid?: string;
            participantPn?: string;
            participantLid?: string;
          }
        | undefined;
      if (jid.endsWith('@g.us')) {
        this.book.alias(wm.key?.participant, k?.participantPn ?? k?.participantLid);
      } else if (!wm.key?.fromMe) {
        this.book.alias(jid, k?.senderPn ?? k?.senderLid);
      }
      if (!wm.key?.fromMe && senderJid && wm.pushName)
        this.book.set(senderJid, wm.pushName);

      const norm = normalizeWAMessage(wm, this.book, jid);
      if (!norm) {
        this.noteSkipped(wm);
        continue;
      }
      if (kind === 'live') this.liveSeen = true;

      const day = dayKey(norm.tsMs);
      const key = `${jid}:${day}`;
      let ledger = this.ledgers.get(key);
      if (!ledger) {
        ledger = { jid, day, byId: new Map() };
        this.ledgers.set(key, ledger);
      }
      // Baileys re-delivers history chunks on reconnect: a message id already
      // in this run's ledger must not re-queue its media (each re-queue is
      // another CDN download — a ban signal and wasted bytes).
      const alreadyIngested = ledger.byId.has(norm.id);
      ledger.byId.set(norm.id, norm); // incoming wins on conflict
      this.dirty.add(key);
      if (norm.tsMs > this.lastTsMs) this.lastTsMs = norm.tsMs;

      if (norm.media && !alreadyIngested) {
        this.mediaQueue.push({
          jid,
          day,
          msgId: norm.id,
          wm,
          mediaKind: norm.media.kind,
          filename: norm.media.filename,
          mimeType: norm.media.mimeType,
          sentAtMs: norm.tsMs,
        });
      }
    }
    this.scheduleFlush();
    this.kickMedia();
  }

  /**
   * A message with a body that normalized to nothing used to vanish without a
   * trace (disappearing-chat and view-once messages did, for months). Report
   * each unhandled content type once per run; routine non-content traffic is
   * expected and stays quiet.
   */
  private noteSkipped(wm: proto.IWebMessageInfo): void {
    const content = unwrapMessage(wm.message);
    if (!content) return;
    for (const type of Object.keys(content)) {
      if (EXPECTED_SKIPS.has(type) || this.skippedTypes.has(type)) continue;
      if ((content as Record<string, unknown>)[type] == null) continue;
      this.skippedTypes.add(type);
      this.deps.log('info', `whatsapp: skipped a message of unhandled type "${type}"`);
    }
  }

  /** Debounced auto-flush so batches appear within seconds of a burst. */
  private scheduleFlush(): void {
    if (this.flushTimer || this.closed) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.enqueue(() => this.doFlush()).catch((e) =>
        this.deps.log('warn', `whatsapp: flush failed: ${errText(e)}`),
      );
    }, this.deps.flushDebounceMs ?? FLUSH_DEBOUNCE_MS);
    // Don't hold the event loop open just for a pending flush.
    this.flushTimer.unref?.();
  }

  /**
   * Run `fn` after all previously-enqueued batch-building completes. The
   * chain is kept alive past rejections so one failed task can't wedge it.
   */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private phase(): 'backfill' | 'live' {
    return this.liveSeen || this.historyDone ? 'live' : 'backfill';
  }

  /** (Re)start the quiet-window countdown; a fresh history chunk re-arms it. */
  private armCatchUp(): void {
    if (this.historyDone || this.liveSeen || this.closed) return;
    if (this.catchUpTimer) clearTimeout(this.catchUpTimer);
    this.catchUpTimer = setTimeout(() => {
      this.catchUpTimer = undefined;
      this.markCaughtUp();
    }, this.deps.catchUpQuietMs ?? CATCH_UP_QUIET_MS);
    // Don't hold the event loop open just for the catch-up check.
    this.catchUpTimer.unref?.();
  }

  /** History backlog delivered: flip the phase and make sure the engine hears
   *  it. Status only changes on a batch commit, so when nothing is left to
   *  flush an empty marker batch carries the flip. */
  private markCaughtUp(): void {
    if (this.historyDone || this.closed) return;
    this.historyDone = true;
    if (this.catchUpTimer) {
      clearTimeout(this.catchUpTimer);
      this.catchUpTimer = undefined;
    }
    // A realtime message already flipped the phase — its batches carry it.
    if (this.liveSeen) return;
    void this.enqueue(async () => {
      await this.doFlush();
      if (!this.closed) this.push([]);
    }).catch((e) =>
      this.deps.log('warn', `whatsapp: catch-up flush failed: ${errText(e)}`),
    );
  }

  private push(items: WhatsAppItem[]): void {
    this.queue.push({
      phase: this.phase(),
      items,
      // pull() re-emitted the stored day docs with reply targets before
      // this runtime started (outbound.ts migration) — every later cursor
      // carries that fact.
      cursor: { lastTsMs: this.lastTsMs, outbound: 1 },
    });
  }

  /** One batch containing every dirty day's complete merged item. */
  private async doFlush(): Promise<void> {
    if (this.dirty.size === 0) return;
    const items: WhatsAppItem[] = [];
    for (const key of [...this.dirty]) {
      const item = await this.buildDayItem(key);
      if (!item) continue; // prior-load failed: stays dirty, retried next flush
      this.dirty.delete(key);
      if (item !== 'empty') items.push(item);
    }
    // A name repair after a fresh link can dirty a whole year of days at
    // once: keep each batch a bounded size.
    for (let i = 0; i < items.length; i += FLUSH_MAX_DAYS) {
      this.push(items.slice(i, i + FLUSH_MAX_DAYS));
    }
  }

  /** Teach the book a chat's name from its stored day when this run does
   *  not know it: the stored chat name, or (in a DM) a stored real sender. */
  private seedNameFromPrior(jid: string, prior: PriorDay | null): void {
    if (!prior || this.book.known(jid)) return;
    if (!isFallbackName(prior.chatName)) {
      this.book.set(jid, prior.chatName!);
      return;
    }
    if (jid.endsWith('@g.us')) return;
    const other = prior.messages.find(
      (m) => !m.system && m.sender !== 'You' && !isFallbackName(m.sender),
    );
    if (other) this.book.set(jid, other.sender);
  }

  /**
   * The startup scan's findings: stored days rendered without a real name.
   * Those whose name is already known re-render now; the rest wait for the
   * name to arrive during this run.
   */
  noteUnnamedDays(days: StoredFallbackDay[]): void {
    if (this.closed) return;
    const now: string[] = [];
    for (const d of days) {
      const jid = normalizeJid(d.jid);
      if (this.book.known(jid)) {
        this.markDayDirty(d.jid, d.day);
        now.push(jid);
      } else {
        let set = this.unnamedDays.get(jid);
        if (!set) {
          set = new Set();
          this.unnamedDays.set(jid, set);
        }
        set.add(`${d.jid}:${d.day}`);
      }
    }
    if (now.length) this.scheduleFlush();
  }

  private markDayDirty(jid: string, day: string): void {
    const key = `${jid}:${day}`;
    if (!this.ledgers.has(key)) this.ledgers.set(key, { jid, day, byId: new Map() });
    this.dirty.add(key);
  }

  /** A name just became known for these jids: re-render every day of theirs
   *  this run holds, and every stored day the scan found without one. */
  private onNamesLearned(jids: string[]): void {
    if (this.closed) return;
    const learned = new Set(jids);
    let touched = false;
    for (const [key, ledger] of this.ledgers) {
      if (learned.has(normalizeJid(ledger.jid))) {
        this.dirty.add(key);
        touched = true;
      }
    }
    for (const jid of learned) {
      const pending = this.unnamedDays.get(jid);
      if (!pending) continue;
      this.unnamedDays.delete(jid);
      for (const key of pending) {
        const sep = key.lastIndexOf(':');
        this.markDayDirty(key.slice(0, sep), key.slice(sep + 1));
        touched = true;
      }
    }
    if (touched) this.scheduleFlush();
    this.scheduleContactsSave();
  }

  private scheduleContactsSave(): void {
    if (!this.deps.contactStore || this.contactsSaveTimer) return;
    this.contactsSaveTimer = setTimeout(() => {
      this.contactsSaveTimer = undefined;
      this.saveContacts();
    }, CONTACTS_SAVE_DEBOUNCE_MS);
    this.contactsSaveTimer.unref?.();
  }

  private saveContacts(): void {
    try {
      this.deps.contactStore?.write(this.book.snapshot());
    } catch (e) {
      this.deps.log('warn', `whatsapp: saving contact names failed: ${errText(e)}`);
    }
  }

  private chatInfoFor(jid: string): ChatInfo {
    return {
      jid,
      // Re-resolve on every build so a name learned after the ledger was
      // first seen is picked up.
      name: this.book.name(jid) ?? jid,
      type: jid.endsWith('@g.us') ? 'group' : 'dm',
    };
  }

  /**
   * The complete merged item for one (chat, day): union of this run's ledger
   * and the store's prior metadata.messages (fetched once per key per run).
   * Returns null when the prior fetch fails — the caller leaves the day dirty
   * and a later flush retries, so a transient store error can never emit a
   * day item MISSING messages the store already had (metadata.messages is the
   * durable ledger; emitting a subset would shrink it).
   */
  private async buildDayItem(key: string): Promise<DayItem | 'empty' | null> {
    const ledger = this.ledgers.get(key);
    if (!ledger) return null;
    if (!this.priorFetched.has(key)) {
      let prior: NormalizedMessage[] | PriorDay | null;
      try {
        prior = await this.deps.loadPriorMessages(key);
      } catch (e) {
        this.deps.log(
          'warn',
          `whatsapp: prior chat-day read failed for ${key}: ${errText(e)} — will retry`,
        );
        return null;
      }
      this.priorFetched.add(key);
      const priorDay: PriorDay | null = Array.isArray(prior)
        ? { messages: prior }
        : prior;
      const priorMessages = priorDay?.messages ?? [];
      // A name the store already shows must survive a run that has not
      // learned it (yet): seed the book before anything renders.
      this.seedNameFromPrior(ledger.jid, priorDay);
      if (priorMessages.length > 0) {
        const priorById = new Map(priorMessages.map((m) => [m.id, m]));
        const merged = mergeMessages(
          priorMessages,
          [...ledger.byId.values()],
          (m) => m.tsMs,
        ).map((m) => {
          // The merge lets the incoming copy win; never at the cost of a
          // real sender name degrading to a number.
          const p = priorById.get(m.id);
          return p && isFallbackName(m.sender) && !m.system && !isFallbackName(p.sender)
            ? { ...m, sender: p.sender }
            : m;
        });
        ledger.byId = new Map(merged.map((m) => [m.id, m]));
      }
    }
    const isDm = !ledger.jid.endsWith('@g.us');
    const known = isDm ? this.book.known(ledger.jid) : null;
    const messages = [...ledger.byId.values()]
      .map((m) =>
        // In a DM every message that is not ours is the other person's.
        known && !m.system && m.sender !== 'You' && isFallbackName(m.sender)
          ? { ...m, sender: known }
          : m,
      )
      .sort((a, b) => a.tsMs - b.tsMs || a.id.localeCompare(b.id));
    ledger.byId = new Map(messages.map((m) => [m.id, m]));
    // A repair target whose stored doc is gone: nothing to render, and an
    // empty day must never be emitted.
    if (messages.length === 0) {
      this.ledgers.delete(key);
      return 'empty';
    }
    return { kind: 'day', chat: this.chatInfoFor(ledger.jid), day: ledger.day, messages };
  }

  /** Start the background media drain if it isn't already running. */
  private kickMedia(): void {
    if (this.mediaRunning || this.closed) return;
    this.mediaRunning = true;
    this.mediaIdle = this.drainMedia().finally(() => {
      this.mediaRunning = false;
      // Items queued during the gap between the loop ending and the flag
      // resetting would otherwise sit until the next ingest — restart.
      if (this.mediaQueue.length && !this.closed) this.kickMedia();
    });
  }

  /**
   * Download queued media ONE at a time (gentle on WhatsApp — concurrent
   * media fetches read as abnormal-client behavior and raise ban risk), then
   * emit a batch of [day re-emit, file item] through the chain. The parent
   * day rides the same batch so the engine can resolve the parent edge
   * in-transaction even if the day's first batch was somehow lost;
   * re-emitting is idempotent (upsert by externalId).
   */
  private async drainMedia(): Promise<void> {
    while (this.mediaQueue.length && !this.closed) {
      const item = this.mediaQueue.shift()!;
      try {
        // Cross-run idempotency: bytes the store already holds as a `file`
        // doc (e.g. a history chunk re-delivered after a restart) are never
        // re-fetched from the CDN.
        if (await this.storedFileExists(item)) continue;
        const bytes = await this.boundedDownload(item);
        // Stop landed mid-download: the straggler's bytes are a no-op, never
        // an emit.
        if (this.closed) return;
        if (!bytes) continue;
        if (bytes.length > MEDIA_SIZE_CAP_BYTES) {
          this.deps.log(
            'warn',
            `whatsapp: media ${item.msgId} skipped — ${bytes.length} bytes exceeds the ${MEDIA_SIZE_CAP_BYTES}-byte cap`,
          );
          continue;
        }
        await this.enqueue(() => this.emitMediaBatch(item, bytes));
      } catch (e) {
        // Download/emit failed → the day doc keeps its media placeholder.
        this.deps.log(
          'warn',
          `whatsapp: media ${item.msgId} skipped: ${errText(e)}`,
        );
      }
    }
  }

  /** Store-existence for one media message's `file` doc, memoized per run. */
  private async storedFileExists(m: PendingMedia): Promise<boolean> {
    const externalId = `${m.jid}:${m.msgId}`;
    const cached = this.mediaChecked.get(externalId);
    if (cached !== undefined) return cached;
    let exists = false;
    try {
      exists = await this.deps.hasStoredFile(externalId);
    } catch (e) {
      // Can't tell → download anyway (upserts are idempotent by externalId).
      this.deps.log(
        'warn',
        `whatsapp: stored-file check failed for ${externalId}: ${errText(e)} — downloading anyway`,
      );
    }
    this.mediaChecked.set(externalId, exists);
    return exists;
  }

  /**
   * One download, bounded three ways: the CDN fetch sees stopAbort's signal,
   * a per-download deadline resolves null on a wedged fetch, and stop()
   * resolves null immediately. The losing (possibly still-pending) download
   * promise keeps a no-op catch so it can never become an unhandled
   * rejection when it settles later.
   */
  private async boundedDownload(m: PendingMedia): Promise<Buffer | null> {
    const timeoutMs = this.deps.mediaTimeoutMs ?? MEDIA_DOWNLOAD_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Named so the finally can detach it — a pull runs for days, and a
    // leaked once-listener per download trips MaxListenersExceededWarning
    // at the 11th media file.
    let onAbort: (() => void) | undefined;
    const download = this.deps.downloadMedia(m.wm, this.stopAbort.signal);
    download.catch(() => {});
    try {
      return await Promise.race([
        download,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
          timer.unref?.();
        }),
        new Promise<null>((resolve) => {
          if (this.stopAbort.signal.aborted) {
            resolve(null);
            return;
          }
          onAbort = () => resolve(null);
          this.stopAbort.signal.addEventListener('abort', onAbort, {
            once: true,
          });
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) this.stopAbort.signal.removeEventListener('abort', onAbort);
    }
  }

  private async emitMediaBatch(m: PendingMedia, bytes: Buffer): Promise<void> {
    const key = `${m.jid}:${m.day}`;
    const day = await this.buildDayItem(key);
    if (!day || day === 'empty') {
      this.deps.log(
        'warn',
        `whatsapp: media ${m.msgId} dropped — no day ledger for ${key}`,
      );
      return;
    }
    // The media emit carries the day's complete current state — it IS a flush
    // of that day, so clear its dirty mark.
    this.dirty.delete(key);
    const file: WhatsAppItem = {
      kind: 'file',
      chatJid: m.jid,
      day: m.day,
      msgId: m.msgId,
      bytes,
      mediaKind: m.mediaKind,
      mediaRef: encodeMediaRef(m.wm),
      mimeType: m.mimeType,
      filename: m.filename,
      sentAtMs: m.sentAtMs,
    };
    this.push([day, file]);
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
