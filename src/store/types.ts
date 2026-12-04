import type { Entry, Head, RedactedEntry, StoredEntry } from '../chain/types';
import type { DedupeTicket } from './dedupe';

export type RedactResult = 'redacted' | 'already' | 'mismatch' | 'missing';

/**
 * Storage the ledger needs. Two implementations: an in-memory one for tests and
 * one on Forge KVS. The only atomic primitive required is "write this key only
 * if it does not exist yet" (KVS `keyPolicy: 'FAIL_IF_EXISTS'`).
 *
 * Entries are the truth. The head record is only a hint to find the end of the
 * chain quickly; the ledger repairs it when it is stale.
 */
export interface ChainStore {
  getHead(issueId: string): Promise<Head | undefined>;
  setHead(issueId: string, head: Head): Promise<void>;
  getEntry(issueId: string, seq: number): Promise<StoredEntry | undefined>;
  /** Returns false if an entry already exists at (issueId, seq). */
  putEntryIfAbsent(entry: Entry): Promise<boolean>;
  /**
   * Overwrite an entry in place with its redacted form. Writes only
   * when the slot holds an entry with the same fingerprint that is not redacted yet.
   * 'mismatch' = the slot holds a different fingerprint; 'missing' = the slot is empty.
   */
  redactEntry(redacted: RedactedEntry): Promise<RedactResult>;
  /**
   * Returns null if the key was already claimed. A claim that was never marked
   * done and is older than `staleAfterMs` belongs to a writer that stopped
   * midway; the next writer claims a new generation of the key, so the change
   * is not blocked forever (src/store/dedupe.ts).
   */
  claimDedupe(issueId: string, key: string, now: number, staleAfterMs: number): Promise<DedupeTicket | null>;
  /** The entry for this key was written; the claim now blocks redeliveries for good. */
  markDedupeDone(ticket: DedupeTicket): Promise<void>;
  /** The append failed; a redelivery may claim the key again at once. */
  releaseDedupe(ticket: DedupeTicket): Promise<void>;
}
