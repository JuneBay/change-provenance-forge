import { kvs } from '@forge/kvs';
import { isRedacted, type Entry, type Head, type RedactedEntry, type StoredEntry } from '../chain/types';
import type { ChainStore, RedactResult } from './types';
import { claimGuard, markGuardDone, releaseGuard, type DedupeTicket, type GuardClaim, type GuardKv } from './dedupe';

// Key layout (KVS keys allow [a-zA-Z0-9:._\s-#], max 500 chars):
//   h:<issueId>                head hint
//   e:<issueId>:<seq, 10 digits> entry
//   d:<issueId>:<dedupeKey>     duplicate guard, generation 0
//   d:<issueId>:<dedupeKey>#<n> duplicate guard, generation n (src/store/dedupe.ts)
// Zero-padded seq keeps entries in order under lexicographic key order.

const SAFE = /^[a-zA-Z0-9:._\-#]+$/;
function part(s: string): string {
  if (!SAFE.test(s)) throw new Error(`kvs key part has unsupported characters: ${JSON.stringify(s)}`);
  return s;
}
export const headKey = (issueId: string) => `h:${part(issueId)}`;
export const entryKey = (issueId: string, seq: number) => `e:${part(issueId)}:${String(seq).padStart(10, '0')}`;
export const dedupeKey = (issueId: string, key: string) => `d:${part(issueId)}:${part(key)}`;

/**
 * `keyPolicy: 'FAIL_IF_EXISTS'` makes the write fail when the key exists. The
 * docs do not list the exact error code, so on any error we read the key back:
 * if it now holds a different value, the slot was taken (return false); if it
 * holds our own value, an earlier attempt succeeded (return true); if it is
 * empty, the error was something else and is re-thrown. Entry and guard keys
 * are never deleted, so an empty read after a failed write is not a lost race.
 */
async function setIfAbsent<T>(key: string, value: T, same: (stored: T) => boolean): Promise<boolean> {
  try {
    await kvs.set(key, value, { keyPolicy: 'FAIL_IF_EXISTS' });
    return true;
  } catch (err) {
    const stored = await kvs.get<T>(key);
    if (stored === undefined) throw err;
    return same(stored);
  }
}

const guardKv: GuardKv = {
  get: (k) => kvs.get(k),
  createIfAbsent: (k, v) => setIfAbsent<unknown>(k, v, (s) => typeof s === 'object' && s !== null && (s as GuardClaim).token === v.token),
  set: (k, v) => kvs.set(k, v),
};

export class KvsStore implements ChainStore {
  async getHead(issueId: string) {
    return kvs.get<Head>(headKey(issueId));
  }
  async setHead(issueId: string, head: Head) {
    // Never move the hint backwards if a slower writer finishes last.
    const cur = await kvs.get<Head>(headKey(issueId));
    if (cur && cur.seq >= head.seq) return;
    await kvs.set(headKey(issueId), head);
  }
  async getEntry(issueId: string, seq: number) {
    return kvs.get<StoredEntry>(entryKey(issueId, seq));
  }
  async putEntryIfAbsent(entry: Entry) {
    return setIfAbsent(entryKey(entry.issueId, entry.seq), entry, (s) => s.hash === entry.hash);
  }
  /**
   * Read, compare, then overwrite. KVS has no compare-and-set; entry
   * slots are written once by appendEntry and afterwards only by this method,
   * which writes the same redacted form for the same fingerprint, so two
   * erasures racing on one slot store the same content apart from `redacted.at`.
   */
  async redactEntry(redacted: RedactedEntry): Promise<RedactResult> {
    const key = entryKey(redacted.issueId, redacted.seq);
    const cur = await kvs.get<StoredEntry>(key);
    if (!cur) return 'missing';
    if (cur.hash !== redacted.hash) return 'mismatch';
    if (isRedacted(cur)) return 'already';
    await kvs.set(key, redacted);
    return 'redacted';
  }
  async claimDedupe(issueId: string, key: string, now: number, staleAfterMs: number) {
    const token = Math.random().toString(36).slice(2) + Date.now().toString(36);
    return claimGuard(guardKv, dedupeKey(issueId, key), now, staleAfterMs, token);
  }
  async markDedupeDone(ticket: DedupeTicket) {
    await markGuardDone(guardKv, ticket);
  }
  async releaseDedupe(ticket: DedupeTicket) {
    await releaseGuard(guardKv, ticket);
  }
}
