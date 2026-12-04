import type { DedupeTicket } from '../store/dedupe';
import type { ChainStore } from '../store/types';
import { buildEntry } from './entry';
import { ZERO_HASH } from './hash';
import type { Entry, EntryDraft, Head, StoredEntry } from './types';

export type AppendResult = { status: 'appended'; entry: Entry } | { status: 'duplicate' };

export interface AppendOptions {
  now?: () => number;
  /** How many slots to try before giving up (each stale-head step or race costs one). */
  maxAttempts?: number;
  /** A duplicate guard never marked done may be taken over after this long. */
  staleClaimMs?: number;
}

/**
 * Chosen to be far longer than one run of the event function (the manifest sets
 * no timeoutSeconds, so Forge's default limit applies). A claim this old that
 * was never marked done belongs to a writer that stopped.
 */
export const STALE_CLAIM_MS = 20 * 60 * 1000;

/**
 * Append one entry to an issue's chain.
 *
 * Concurrency: Forge events arrive through a queue, may be delayed and nothing
 * in the docs promises single, ordered delivery. Two invocations can try to
 * append to the same issue at once. Each entry slot (issueId, seq) is written
 * with "only if absent", so exactly one writer wins a slot; the loser reads
 * the winner's entry, moves past it and tries the next slot.
 *
 * Stale head: if a writer stopped after writing an entry but before moving the
 * head, the next writer finds the slot taken, steps over it the same way and
 * so repairs the head as a side effect.
 *
 * Duplicates: a draft with a dedupeKey is dropped if that key was claimed
 * before. If appending fails after the claim, the claim is released. Once the
 * entry is written the claim is marked done. A claim left behind by a writer
 * that stopped between claiming and writing (never marked done) is followed by
 * a new claim after `staleClaimMs`, so that change can still be recorded or
 * filled in (generations: src/store/dedupe.ts).
 */
export async function appendEntry(store: ChainStore, issueId: string, draft: EntryDraft, opts: AppendOptions = {}): Promise<AppendResult> {
  const now = opts.now ?? Date.now;
  const maxAttempts = opts.maxAttempts ?? 64;

  let ticket: DedupeTicket | null = null;
  if (draft.dedupeKey) {
    ticket = await store.claimDedupe(issueId, draft.dedupeKey, now(), opts.staleClaimMs ?? STALE_CLAIM_MS);
    if (!ticket) return { status: 'duplicate' };
  }

  try {
    let head: Head = (await store.getHead(issueId)) ?? { seq: 0, hash: ZERO_HASH };
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const entry = buildEntry(issueId, head.seq + 1, head.hash, draft, now());
      if (await store.putEntryIfAbsent(entry)) {
        // From here on the entry exists. A failed head update must not undo the
        // duplicate guard (a redelivery would then be recorded twice); the head
        // is only a hint and the next writer repairs it.
        try {
          await store.setHead(issueId, { seq: entry.seq, hash: entry.hash });
        } catch {
          /* head stays behind; see readChain / appendEntry stale-head handling */
        }
        if (ticket) {
          try {
            await store.markDedupeDone(ticket);
          } catch {
            /* claim stays "not done"; after staleClaimMs a redelivery could add a second entry for this change */
          }
        }
        return { status: 'appended', entry };
      }
      const taken = await store.getEntry(issueId, entry.seq);
      if (taken) head = { seq: taken.seq, hash: taken.hash };
      // If the slot reads as empty right after a failed write, simply retry it.
    }
    throw new Error(`append: no free slot after ${maxAttempts} attempts for issue ${issueId}`);
  } catch (err) {
    if (ticket) await store.releaseDedupe(ticket);
    throw err;
  }
}

/**
 * Read the whole chain. Walks slots from 1 with strictly consistent reads and
 * keeps going past the head hint until a slot is empty, so entries whose head
 * update was lost are still returned. A chain longer than `limit` is refused
 * rather than cut short: a cut chain would verify as intact.
 */
export async function readChain(store: ChainStore, issueId: string, limit = 10_000): Promise<{ entries: StoredEntry[]; head: Head | undefined }> {
  const head = await store.getHead(issueId);
  const entries: StoredEntry[] = [];
  for (let seq = 1; ; seq++) {
    const e = await store.getEntry(issueId, seq);
    if (!e) break;
    if (seq > limit) throw new Error(`chain of issue ${issueId} has more than ${limit} entries; not read`);
    entries.push(e);
  }
  return { entries, head };
}
