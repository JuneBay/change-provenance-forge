import { isRedacted, type Entry, type Head, type RedactedEntry, type StoredEntry } from '../chain/types';
import type { ChainStore, RedactResult } from './types';
import { claimGuard, markGuardDone, releaseGuard, type DedupeTicket, type GuardClaim, type GuardKv } from './dedupe';

/** In-memory store for tests. Values are deep-copied so tests cannot share references by accident. */
export class MemoryStore implements ChainStore {
  readonly heads = new Map<string, Head>();
  readonly entries = new Map<string, StoredEntry>();
  /** Duplicate guards by generation key (same rules as the KVS store, src/store/dedupe.ts). */
  readonly dedupe = new Map<string, GuardClaim>();
  private readonly guardKv: GuardKv = {
    get: async (k) => structuredClone(this.dedupe.get(k)),
    createIfAbsent: async (k, v) => {
      if (this.dedupe.has(k)) return false;
      this.dedupe.set(k, structuredClone(v));
      return true;
    },
    set: async (k, v) => {
      this.dedupe.set(k, structuredClone(v));
    },
  };
  private tokens = 0;
  /** Test hook: runs right before an entry write, to simulate a racing writer. */
  beforePut?: (entry: Entry) => Promise<void> | void;

  private static k(issueId: string, seq: number) {
    return `${issueId}#${seq}`;
  }
  async getHead(issueId: string) {
    const h = this.heads.get(issueId);
    return h ? { ...h } : undefined;
  }
  async setHead(issueId: string, head: Head) {
    // Same rule as the KVS store: never move the hint backwards.
    const cur = this.heads.get(issueId);
    if (cur && cur.seq >= head.seq) return;
    this.heads.set(issueId, { ...head });
  }
  /** Test helper: force the head hint to any value (simulates a lost or stale update). */
  forceHead(issueId: string, head: Head) {
    this.heads.set(issueId, { ...head });
  }
  async getEntry(issueId: string, seq: number) {
    const e = this.entries.get(MemoryStore.k(issueId, seq));
    return e ? structuredClone(e) : undefined;
  }
  async putEntryIfAbsent(entry: Entry) {
    if (this.beforePut) await this.beforePut(entry);
    const key = MemoryStore.k(entry.issueId, entry.seq);
    if (this.entries.has(key)) return false;
    this.entries.set(key, structuredClone(entry));
    return true;
  }
  async redactEntry(redacted: RedactedEntry): Promise<RedactResult> {
    const key = MemoryStore.k(redacted.issueId, redacted.seq);
    const cur = this.entries.get(key);
    if (!cur) return 'missing';
    if (cur.hash !== redacted.hash) return 'mismatch';
    if (isRedacted(cur)) return 'already';
    this.entries.set(key, structuredClone(redacted));
    return 'redacted';
  }
  async claimDedupe(issueId: string, key: string, now: number, staleAfterMs: number) {
    return claimGuard(this.guardKv, `d:${issueId}:${key}`, now, staleAfterMs, `t${++this.tokens}`);
  }
  async markDedupeDone(ticket: DedupeTicket) {
    await markGuardDone(this.guardKv, ticket);
  }
  async releaseDedupe(ticket: DedupeTicket) {
    await releaseGuard(this.guardKv, ticket);
  }
  /** Test helper: overwrite an entry in place, the way someone with storage access might. */
  tamper(issueId: string, seq: number, change: (e: Entry) => void) {
    const key = MemoryStore.k(issueId, seq);
    const e = this.entries.get(key);
    if (!e) throw new Error('no entry');
    change(e as Entry);
  }
  remove(issueId: string, seq: number) {
    this.entries.delete(MemoryStore.k(issueId, seq));
  }
}
