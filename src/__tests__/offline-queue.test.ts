/**
 * 2027-01-02 (a user's log): after a break WhatsApp had more than 100 stanzas
 * waiting. It hands them over in batches of 100, one per `offline_batch`
 * request, and holds everything else, new messages included, until the queue
 * is through. The library asked once per connection, and kept what it had
 * received to itself until the end marker, which therefore never came: 31
 * connections in a row, and not one message reached the archive.
 *
 * Runs the real library against a local WebSocket that never answers; the
 * test plays WhatsApp by emitting stanzas on the client, and reads the
 * library's outgoing stanzas from its trace log.
 */
import type { AddressInfo } from 'node:net';

import makeWASocket, {
  initAuthCreds,
  proto,
  type BinaryNode,
  type WASocket,
} from '@whiskeysockets/baileys';
import { WebSocketServer } from 'ws';

const ME = '41790000000@s.whatsapp.net';
const FRIEND = '41791111111@s.whatsapp.net';

async function until(done: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const readable = (id: string, offline?: string): BinaryNode => ({
  tag: 'message',
  attrs: { id, from: FRIEND, type: 'text', t: '1798820000', ...(offline ? { offline } : {}) },
  content: [
    {
      tag: 'plaintext',
      attrs: {},
      content: proto.Message.encode({ conversation: `text ${id}` }).finish(),
    },
  ],
});
const undecryptable = (id: string, offline: string): BinaryNode => ({
  tag: 'message',
  attrs: { id, from: ME, recipient: FRIEND, type: 'text', t: '1798820000', offline },
  content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array(64).fill(3) }],
});
const marker = (tag: string, count: number): BinaryNode => ({
  tag: 'ib',
  attrs: { from: 's.whatsapp.net' },
  content: [{ tag, attrs: { count: String(count) } }],
});

describe('messages that waited while this device was away', () => {
  let server: WebSocketServer;
  let sock: WASocket;
  let sent: string[];
  let arrived: string[];
  let onSent: (xml: string) => void;
  let handshake: (answer: Uint8Array) => void;

  beforeEach(async () => {
    sent = [];
    arrived = [];
    onSent = () => {};
    server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((r) => server.once('listening', r));
    const logger = {
      level: 'trace',
      child: () => logger,
      trace: (o: { xml?: string; msg?: string }) => {
        if (!o?.xml || o.msg !== 'xml send') return;
        sent.push(o.xml);
        onSent(o.xml);
      },
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    };
    const data = new Map<string, unknown>();
    sock = makeWASocket({
      auth: {
        creds: {
          ...initAuthCreds(),
          me: { id: '41790000000:7@s.whatsapp.net', lid: '100000000000001:7@lid' },
          account: {
            details: new Uint8Array(1),
            accountSignatureKey: new Uint8Array(32),
            accountSignature: new Uint8Array(64),
            deviceSignature: new Uint8Array(64),
          },
        },
        keys: {
          get: async (type, ids) =>
            Object.fromEntries(
              ids
                .filter((id) => data.has(`${type}:${id}`))
                .map((id) => [id, data.get(`${type}:${id}`)]),
            ) as never,
          set: async (all) => {
            for (const [type, entries] of Object.entries(all))
              for (const [id, v] of Object.entries(entries ?? {})) data.set(`${type}:${id}`, v);
          },
        },
      },
      logger: logger as never,
      waWebSocketUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
      version: [2, 3000, 1],
      defaultQueryTimeoutMs: 300,
    });
    const own = (sock.ws as never as NodeJS.EventEmitter).listenerCount('frame');
    sock.ev.on('messages.upsert', ({ messages }) => {
      for (const m of messages) if (m.message?.conversation) arrived.push(m.key.id!);
    });
    // The library is waiting for the handshake answer now. These tests start
    // after the login, so the first stanza must not be taken for that answer.
    const ws = sock.ws as never as NodeJS.EventEmitter;
    await until(() => ws.listenerCount('frame') > own, 5_000);
    handshake = ws.listeners('frame').pop() as typeof handshake;
    ws.off('frame', handshake);
  });

  afterEach(async () => {
    sock.ev.removeAllListeners('connection.update');
    sock.end(undefined);
    handshake(new Uint8Array()); // ends the library's wait and its timer
    for (const c of server.clients) c.terminate();
    await new Promise((r) => server.close(r));
  });

  /** Hands one stanza to the library the way its frame decoder does. */
  function deliver(node: BinaryNode): void {
    const ws = sock.ws as never as NodeJS.EventEmitter;
    ws.emit('frame', node);
    const child = Array.isArray(node.content) ? node.content[0]?.tag : '';
    ws.emit(`CB:${node.tag},,${child}`, node);
    ws.emit(`CB:${node.tag}`, node);
  }
  const requests = () => sent.filter((x) => x.includes('<offline_batch')).length;

  /** WhatsApp's side: 100 stanzas per request, then the end marker, and
   *  live messages only after that. */
  function queue(waiting: BinaryNode[], live: BinaryNode[]): void {
    let next = 0;
    let ended = false;
    onSent = (xml) => {
      if (!xml.includes('<offline_batch') || ended) return;
      setImmediate(() => {
        for (const n of waiting.slice(next, next + 100)) deliver(n);
        next += 100;
        if (next < waiting.length) return;
        ended = true;
        deliver(marker('offline', waiting.length));
        live.forEach(deliver);
      });
    };
    deliver(marker('offline_preview', waiting.length));
  }

  it('all arrive when there are several hundred, and so do new ones behind them', async () => {
    const waiting = Array.from({ length: 450 }, (_, i) =>
      i % 3 === 0 ? undecryptable(`U${i}`, '2') : readable(`R${i}`, '1'),
    );
    queue(waiting, [readable('NEW')]);
    await until(() => arrived.includes('NEW') && arrived.length >= 301, 15_000);

    expect(arrived).toHaveLength(301);
    expect(arrived).toContain('R449');
    expect(arrived).toContain('NEW');
    expect(requests()).toBe(5);
  }, 30_000);

  it('are not asked for again once WhatsApp says the queue is through', async () => {
    queue([readable('R1', '1')], []);
    await until(() => arrived.length > 0, 3_000);
    deliver(readable('R2', '1'));
    await pause(400);

    expect(requests()).toBe(1);
  }, 10_000);

  it('are handed over batch by batch, not only at the end of the queue', async () => {
    deliver(marker('offline_preview', 300));
    deliver(readable('R1', '1'));
    deliver(readable('R2', '1'));
    await until(() => arrived.length >= 2, 3_000);

    expect(arrived).toEqual(['R1', 'R2']);
  }, 10_000);

  it('are not lost when the connection closes before the queue is through', async () => {
    // One stanza is still being worked on, so the batch is not through either.
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const store = sock.authState.keys;
    const get = store.get.bind(store);
    store.get = (async (type: never, ids: never) => {
      await held;
      return get(type, ids);
    }) as never;
    deliver(marker('offline_preview', 300));
    deliver(readable('R1', '1'));
    deliver(undecryptable('U1', '2'));
    await until(() => sent.some((x) => x.includes("id='R1'")), 3_000);
    await pause(50);
    sock.end(undefined);

    expect(arrived).toEqual(['R1']);
    release();
  }, 10_000);

  it('still arrive when one of them cannot be handled', async () => {
    deliver(marker('offline_preview', 2));
    // A call without its details: the library throws on it.
    deliver({ tag: 'call', attrs: { id: 'C1', from: FRIEND, t: '1798820000', offline: '1' } });
    await pause(50);
    deliver(readable('R1', '1'));
    deliver(marker('offline', 2));
    await until(() => arrived.length > 0, 3_000);

    expect(arrived).toEqual(['R1']);
  }, 10_000);

  it('include status updates, which are confirmed', async () => {
    deliver({
      tag: 'status',
      attrs: { id: 'S1', from: 'status@broadcast', participant: FRIEND, type: 'media', t: '1798820000' },
    });
    const acks = () => sent.filter((x) => x.includes('<ack') && x.includes("class='status'"));
    await until(() => acks().length > 0, 2_000);

    expect(acks()).toHaveLength(1);
    expect(acks()[0]).toContain("id='S1'");
    expect(acks()[0]).not.toContain('error=');
  }, 10_000);

  it('do not cost the process when WhatsApp leaves the sign-in unanswered; the connection closes for a fresh one', async () => {
    const unhandled: unknown[] = [];
    const note = (e: unknown) => unhandled.push(e);
    let closed = false;
    sock.ev.on('connection.update', (u) => {
      if (u.connection === 'close') closed = true;
    });
    process.on('unhandledRejection', note);
    try {
      deliver({ tag: 'success', attrs: { lid: '100000000000001:7@lid' } });
      await until(() => closed || unhandled.length > 0, 3_000);
      await pause(50);

      expect(unhandled).toEqual([]);
      expect(closed).toBe(true);
    } finally {
      process.off('unhandledRejection', note);
    }
  }, 10_000);
});
