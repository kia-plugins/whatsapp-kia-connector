/**
 * 2026-12-29 (a user's log): WhatsApp redelivered messages this device could
 * not decrypt. Baileys asked the phone to resend them, WhatsApp answered
 * `bad-request`, and nothing caught it: the extension process died six
 * seconds after every connect, and the ordinary retry receipt was never sent.
 *
 * Runs the real library against a local WebSocket that never answers; the
 * test plays WhatsApp by emitting stanzas on the client. The library writes
 * every outgoing stanza to its trace log, which is what the test reads.
 *
 * 2027-01-02 (the same user): with the crash gone, 198 such messages came
 * back on every connect. Each was asked for again as a first try, without the
 * keys the sender needs to start over, five seconds apart, and never settled;
 * WhatsApp ended the stream every 50 minutes and delivered them all again.
 */
import type { AddressInfo } from 'node:net';

import makeWASocket, {
  initAuthCreds,
  type AuthenticationState,
  type BinaryNode,
  type WASocket,
} from '@whiskeysockets/baileys';
import { WebSocketServer } from 'ws';

const MESSAGE_ID = 'ACF5165652ED6C427A6F7E834225ADAF';

function memoryAuth(): AuthenticationState {
  const data = new Map<string, unknown>();
  return {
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
          ids.filter((id) => data.has(`${type}:${id}`)).map((id) => [id, data.get(`${type}:${id}`)]),
        ) as never,
      set: async (all) => {
        for (const [type, entries] of Object.entries(all))
          for (const [id, v] of Object.entries(entries ?? {})) data.set(`${type}:${id}`, v);
      },
    },
  };
}

async function until(done: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
}

describe('a message this device cannot decrypt', () => {
  let server: WebSocketServer;
  let sock: WASocket | undefined;

  beforeEach(async () => {
    server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((r) => server.once('listening', r));
  });

  afterEach(async () => {
    sock?.ev.removeAllListeners('connection.update');
    sock?.end(undefined);
    for (const c of server.clients) c.terminate();
    await new Promise((r) => server.close(r));
  });

  /** Connects, plays one undecryptable message, and refuses the resend
   *  request to the phone when the library makes it. */
  async function receiveUndecryptable(
    deliveries: Array<{ id?: string; offline?: string }> = [{}],
  ): Promise<{ retries: () => string[]; acks: () => string[]; refused: () => number }> {
    const sent: string[] = [];
    let refused = 0;
    const logger = {
      level: 'trace',
      child: () => logger,
      trace: (o: { xml?: string; msg?: string }) => {
        if (!o?.xml || o.msg !== 'xml send') return;
        sent.push(o.xml);
        const id = /<iq[^>]*\bid='([^']+)'/.exec(o.xml)?.[1];
        if (!id || !/xmlns='encrypt'/.test(o.xml)) return;
        refused += 1;
        const answer: BinaryNode = {
          tag: 'iq',
          attrs: { id, type: 'error', from: 's.whatsapp.net' },
          content: [{ tag: 'error', attrs: { code: '400', text: 'bad-request' } }],
        };
        setImmediate(() => client().emit(`TAG:${id}`, answer));
      },
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    };
    const client = () => sock!.ws as never as NodeJS.EventEmitter;
    sock = makeWASocket({
      auth: memoryAuth(),
      logger: logger as never,
      waWebSocketUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
      version: [2, 3000, 1],
    });
    await until(() => sock!.ws.isOpen, 5_000);
    for (const { id = MESSAGE_ID, offline } of deliveries) {
      const message: BinaryNode = {
        tag: 'message',
        attrs: {
          id,
          from: '41790000000@s.whatsapp.net',
          recipient: '214172956680420@lid',
          type: 'text',
          t: '1798524097',
          ...(offline ? { offline } : {}),
        },
        content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array(64).fill(3) }],
      };
      client().emit('CB:message', message);
    }
    return {
      retries: () => sent.filter((x) => x.includes('<receipt') && x.includes("type='retry'")),
      acks: () => sent.filter((x) => x.includes('<ack') && x.includes("class='message'")),
      refused: () => refused,
    };
  }

  it('is still asked for again when WhatsApp refuses the resend request to the phone', async () => {
    const { retries, refused } = await receiveUndecryptable();
    await until(() => retries().length > 0 && refused() > 0, 9_000);

    expect(refused()).toBeGreaterThan(0);
    expect(retries()).toHaveLength(1);
    expect(retries()[0]).toContain(`id='${MESSAGE_ID}'`);
  }, 20_000);

  it('is left unsettled on its first delivery, so the sender can answer the retry', async () => {
    const { retries, acks } = await receiveUndecryptable();
    await until(() => retries().length > 0, 9_000);
    await new Promise((r) => setTimeout(r, 300));

    expect(retries()[0]).toContain("count='1'");
    expect(acks()).toEqual([]);
  }, 20_000);

  it('is asked for with new keys and settled when WhatsApp delivers it again', async () => {
    const { retries, acks } = await receiveUndecryptable([{ offline: '9' }]);
    await until(() => acks().length > 0, 9_000);

    expect(retries()).toHaveLength(1);
    expect(retries()[0]).toContain("count='2'");
    expect(retries()[0]).toContain('<keys');
    expect(acks()).toHaveLength(1);
    expect(acks()[0]).toContain(`id='${MESSAGE_ID}'`);
  }, 20_000);

  it('is settled without another request once the retries are used up', async () => {
    const { retries, acks } = await receiveUndecryptable(Array.from({ length: 8 }, () => ({})));
    await until(() => acks().length >= 7, 12_000);

    expect(retries()).toHaveLength(5);
    expect(acks()).toHaveLength(7);
  }, 20_000);

  it('does not hold up the ones behind it', async () => {
    const ids = ['A1', 'A2', 'A3', 'A4', 'A5'];
    const { retries } = await receiveUndecryptable(ids.map((id) => ({ id })));
    // One phone request alone waits five seconds.
    await until(() => retries().length >= ids.length, 4_000);

    expect(retries()).toHaveLength(ids.length);
  }, 20_000);

  it('leaves no unhandled rejection when the connection drops before it can be asked for again', async () => {
    const unhandled: unknown[] = [];
    const note = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', note);
    try {
      await receiveUndecryptable();
      // The library waits five seconds before it asks; the connection goes first.
      await new Promise((r) => setTimeout(r, 200));
      for (const c of server.clients) c.terminate();
      await until(() => unhandled.length > 0, 7_000);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', note);
    }
  }, 20_000);
});
