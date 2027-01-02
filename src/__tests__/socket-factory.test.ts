/**
 * Regression cover for the two shipped WhatsApp outages (see version.ts):
 * a `version: undefined` reaching makeWASocket, and a fetch failure falling
 * through to Baileys' stale bundled version instead of the last one WhatsApp
 * accepted.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

jest.mock('@whiskeysockets/baileys', () => ({
  ...jest.requireActual('@whiskeysockets/baileys'),
  __esModule: true,
  default: jest.fn(),
  fetchLatestBaileysVersion: jest.fn(),
  fetchLatestWaWebVersion: jest.fn(),
}));

import makeWASocket, {
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
} from '@whiskeysockets/baileys';
import type { AuthenticationState } from '@whiskeysockets/baileys';

import { createDefaultSocketFactory, VERSION_CACHE_FILE } from '../source';

const mockMake = makeWASocket as unknown as jest.Mock;
const mockFetch = fetchLatestBaileysVersion as unknown as jest.Mock;
const mockWeb = fetchLatestWaWebVersion as unknown as jest.Mock;

const GOOD = [2, 3000, 1043857760];
const ACCEPTED = [2, 3000, 1056491763];
const LIVE = [2, 3000, 1057597896];
/** What both Baileys fetchers answer when they could not reach their source:
 *  the version bundled with the library, marked as not the latest. */
const BUNDLED_FALLBACK = { version: [2, 3000, 1023223821], isLatest: false };
const AUTH = {} as AuthenticationState;

/** A socket whose `connection.update` the test can drive. */
function fakeSocket(): { sock: unknown; ev: EventEmitter } {
  const ev = new EventEmitter();
  return { sock: { ev: { on: ev.on.bind(ev), off: ev.off.bind(ev) } }, ev };
}

/** The config object handed to the Nth makeWASocket call. */
function configOf(call = 0): Record<string, unknown> {
  return mockMake.mock.calls[call][0] as Record<string, unknown>;
}

describe('createDefaultSocketFactory', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-factory-'));
    mockMake.mockReset();
    mockFetch.mockReset();
    mockWeb.mockReset();
    mockWeb.mockResolvedValue(BUNDLED_FALLBACK);
    mockMake.mockImplementation(() => fakeSocket().sock);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('passes a fetched version straight through', async () => {
    mockFetch.mockResolvedValue({ version: GOOD, isLatest: true });

    const make = await createDefaultSocketFactory(dir)(AUTH);
    make();

    expect(configOf().version).toEqual(GOOD);
  });

  it('keeps the retry counts of undecryptable messages across reconnects', async () => {
    // Without this every reconnect asks again as a first try, which never
    // carries the keys the sender needs to repair the session.
    mockFetch.mockResolvedValue({ version: GOOD, isLatest: true });
    type Cache = { get(k: string): unknown; set(k: string, v: unknown): void };
    const cacheOf = (call: number) => configOf(call).msgRetryCounterCache as Cache;

    const factory = createDefaultSocketFactory(dir);
    const make = await factory(AUTH);
    make();
    cacheOf(0).set('message:1', 1);
    make();
    const otherAccount = await factory({} as AuthenticationState);
    otherAccount();

    expect(cacheOf(1).get('message:1')).toBe(1);
    expect(cacheOf(2).get('message:1')).toBeUndefined();
  });

  it('OMITS the version key when there is nothing to send', async () => {
    // The Aug-11 outage: `version: undefined` does NOT fall back to Baileys'
    // default — makeWASocket spreads it over DEFAULT_CONNECTION_CONFIG, so the
    // key must be absent, not present-and-undefined. An assertion of
    // `version === undefined` passes on the buggy code; `in` does not.
    mockFetch.mockResolvedValue({ version: undefined, isLatest: true });

    const make = await createDefaultSocketFactory(dir)(AUTH);
    make();

    expect('version' in configOf()).toBe(false);
  });

  it('omits the version key when the fetch rejects and nothing is cached', async () => {
    mockFetch.mockRejectedValue(new Error('ENOTFOUND'));

    const make = await createDefaultSocketFactory(dir)(AUTH);
    make();

    expect('version' in configOf()).toBe(false);
  });

  it('caches the version once a connection opens, and reuses it when offline', async () => {
    mockFetch.mockResolvedValue({ version: GOOD, isLatest: true });
    const opened = fakeSocket();
    mockMake.mockImplementation(() => opened.sock);

    const make = await createDefaultSocketFactory(dir)(AUTH);
    make();
    opened.ev.emit('connection.update', { connection: 'open' });

    expect(
      JSON.parse(fs.readFileSync(path.join(dir, VERSION_CACHE_FILE), 'utf8'))
        .version,
    ).toEqual(GOOD);

    // A later boot with no network: the last ACCEPTED version, not Baileys'
    // bundled one (which is what WhatsApp rejected for 13h on 2026-08-10).
    mockMake.mockReset();
    mockMake.mockImplementation(() => fakeSocket().sock);
    mockFetch.mockRejectedValue(new Error('ENOTFOUND'));

    const offline = await createDefaultSocketFactory(dir)(AUTH);
    offline();

    expect(configOf().version).toEqual(GOOD);
  });

  it('does not cache a version that never opened a connection', async () => {
    mockFetch.mockResolvedValue({ version: GOOD, isLatest: true });

    const make = await createDefaultSocketFactory(dir)(AUTH);
    make(); // connects, then dies without ever reaching 'open'

    expect(fs.existsSync(path.join(dir, VERSION_CACHE_FILE))).toBe(false);
  });

  it('reports the version it resolved to the session log', async () => {
    mockFetch.mockResolvedValue({ version: GOOD, isLatest: true });
    const logs: string[] = [];

    await createDefaultSocketFactory(dir)(AUTH, (_l, m) => logs.push(m));

    expect(logs.join('\n')).toContain('2.3000.1043857760');
  });

  it('keeps the last accepted version when both fetches answer with the bundled fallback', async () => {
    // 2026-12-05: the Baileys version file went 404. The fetcher does not
    // reject then, it answers with the version bundled in the library, which
    // WhatsApp had long stopped accepting (405 on every login).
    fs.writeFileSync(
      path.join(dir, VERSION_CACHE_FILE),
      JSON.stringify({ version: ACCEPTED }),
    );
    mockFetch.mockResolvedValue(BUNDLED_FALLBACK);

    const make = await createDefaultSocketFactory(dir)(AUTH);
    make();

    expect(configOf().version).toEqual(ACCEPTED);
  });

  it('omits the version key when both fetches answer with the bundled fallback and nothing is cached', async () => {
    mockFetch.mockResolvedValue(BUNDLED_FALLBACK);

    const make = await createDefaultSocketFactory(dir)(AUTH);
    make();

    expect('version' in configOf()).toBe(false);
  });

  it('takes the version WhatsApp web itself reports, ahead of the Baileys file', async () => {
    mockWeb.mockResolvedValue({ version: LIVE, isLatest: true });
    mockFetch.mockResolvedValue({ version: GOOD, isLatest: true });

    const make = await createDefaultSocketFactory(dir)(AUTH);
    make();

    expect(configOf().version).toEqual(LIVE);
  });

  it('uses the Baileys file when WhatsApp web cannot be read', async () => {
    mockWeb.mockRejectedValue(new Error('ENOTFOUND'));
    mockFetch.mockResolvedValue({ version: GOOD, isLatest: true });

    const make = await createDefaultSocketFactory(dir)(AUTH);
    make();

    expect(configOf().version).toEqual(GOOD);
  });
});
