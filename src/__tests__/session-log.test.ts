/**
 * 2027-01-02: a user's log, sent by email, held the private keys of his
 * WhatsApp sessions. libsignal prints whole session records to the console,
 * and the extension host writes the console to the app's log.
 */
import { format } from 'node:util';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const SessionRecord = require('libsignal/src/session_record');

const PRIVATE_KEY = Buffer.alloc(32, 0xab);

function session(n: number) {
  const entry = SessionRecord.createEntry();
  entry.registrationId = n;
  entry.currentRatchet = {
    ephemeralKeyPair: { pubKey: Buffer.alloc(33, n), privKey: PRIVATE_KEY },
    lastRemoteEphemeralKey: Buffer.alloc(33, n),
    previousCounter: 0,
    rootKey: Buffer.alloc(32, 0xcd),
  };
  entry.indexInfo = { baseKey: Buffer.from([n]), baseKeyType: 1, closed: -1, used: n, created: n, remoteIdentityKey: Buffer.alloc(33, n) };
  return entry;
}

describe('the console output of the WhatsApp encryption library', () => {
  it('never holds session keys', () => {
    const printed: string[] = [];
    const spies = (['info', 'warn', 'error', 'log'] as const).map((m) =>
      jest.spyOn(console, m).mockImplementation((...a) => void printed.push(format(...a))),
    );
    try {
      const record = new SessionRecord();
      for (let n = 1; n <= 45; n += 1) {
        const s = session(n);
        record.setSession(s);
        record.closeSession(s);
        record.closeSession(s);
      }
      record.openSession(record.getSessions()[0]);
      record.removeOldSessions();
    } finally {
      for (const s of spies) s.mockRestore();
    }

    // First words only: a failure here must not print a page of keys.
    const has = (s: string) => printed.some((line) => line.includes(s));
    expect(has('Closing session')).toBe(true);
    expect(has('Removing old closed session')).toBe(true);
    expect(has('privKey') || has('ab ab ab')).toBe(false);
    expect(has('rootKey') || has('cd cd cd')).toBe(false);
  });
});
