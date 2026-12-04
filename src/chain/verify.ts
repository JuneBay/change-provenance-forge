import { hashEntry } from './entry';
import { ZERO_HASH, isHex64 } from './hash';
import { redactedDigest } from './redact';
import type { Entry, Head, RedactedEntry, StoredEntry } from './types';

export type BreakReason =
  | 'UNSUPPORTED_VERSION'
  | 'WRONG_ISSUE'
  | 'SEQ_GAP'
  | 'PREV_MISMATCH'
  | 'HASH_MISMATCH'
  | 'BAD_HASH_FORMAT'
  | 'TAIL_MISSING'
  | 'HEAD_MISMATCH'
  | 'MALFORMED_ENTRY'
  | 'EXTRA_FIELD'
  | 'REDACTION_NOT_RECORDED'
  | 'REDACTION_MISMATCH';

export const REASON_TEXT: Record<BreakReason, string> = {
  UNSUPPORTED_VERSION: 'Entry uses an unknown format version.',
  WRONG_ISSUE: 'Entry belongs to a different issue.',
  SEQ_GAP: 'An entry number is missing or repeated.',
  PREV_MISMATCH: 'Entry does not link to the fingerprint of the entry before it.',
  HASH_MISMATCH: 'Entry content does not match its fingerprint (it was changed after it was written).',
  BAD_HASH_FORMAT: 'Fingerprint is not a 64-character SHA-256 hex string.',
  TAIL_MISSING: 'The recorded end of the chain is further than the entries found (entries at the end are missing).',
  HEAD_MISMATCH: 'The last entry does not match the recorded end of the chain.',
  MALFORMED_ENTRY: 'Entry is not in the expected format (a field is missing or a value has the wrong type and cannot be checked).',
  EXTRA_FIELD: 'Entry has a field that its fingerprint does not cover.',
  REDACTION_NOT_RECORDED: 'Entry is marked as removed after account closure, but no later redaction record in the chain lists it.',
  REDACTION_MISMATCH: 'Entry is marked as removed after account closure, but its kept fields do not match the redaction record that lists it.',
};

/** Every field of a stored entry. All but `hash` are covered by the fingerprint. */
export const ENTRY_FIELDS = ['v', 'issueId', 'seq', 'kind', 'source', 'eventAt', 'recordedAt', 'actor', 'changelogId', 'refId', 'changes', 'prev', 'hash'];
/** A redaction record also has `redaction` (covered by its fingerprint). */
export const RECORD_FIELDS = [...ENTRY_FIELDS, 'redaction'];
/** A redacted entry: no `actor`, no `changes`, plus `redacted`. */
export const REDACTED_FIELDS = ['v', 'issueId', 'seq', 'kind', 'source', 'eventAt', 'recordedAt', 'changelogId', 'refId', 'prev', 'hash', 'redacted'];

/** Kinds an entry can have; a redacted entry cannot be a redaction record. */
export const CHANGE_KINDS = [
  'issue_created', 'issue_updated', 'issue_deleted', 'comment_written', 'comment_deleted', 'attachment_created',
  'attachment_deleted', 'worklog_created', 'worklog_updated', 'worklog_deleted', 'reconciled_change',
];

/** Most entries one redaction record may list. */
export const MAX_RECORD_ITEMS = 500;

/** What the verifiers say about each redacted entry. */
export const REDACTED_TEXT =
  'removed after account closure. The removed content cannot be checked; the fields kept are checked only against the redaction record, ' +
  'and a redaction record written by someone with access to the app storage cannot be told apart from a real one';

const isTime = (x: unknown) => Number.isSafeInteger(x) && (x as number) >= 0 && (x as number) <= 8_640_000_000_000_000;
const isStrOrNull = (x: unknown) => x === null || typeof x === 'string';
const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const onlyKeys = (o: Record<string, unknown>, keys: string[]): BreakReason | null =>
  !keys.every((k) => Object.hasOwn(o, k)) ? 'MALFORMED_ENTRY' : Object.keys(o).some((k) => !keys.includes(k)) ? 'EXTRA_FIELD' : null;

/** Types of the fields a redacted entry keeps (no fingerprint check covers them any more). */
function redactedShape(e: Record<string, unknown>): BreakReason | null {
  if (!isObj(e.redacted)) return 'MALFORMED_ENTRY';
  const bad = onlyKeys(e.redacted, ['reason', 'at']);
  if (bad) return bad;
  if (e.redacted.reason !== 'account_closed' || !isTime(e.redacted.at)) return 'MALFORMED_ENTRY';
  if (!CHANGE_KINDS.includes(e.kind as string) || (e.source !== 'event' && e.source !== 'reconcile')) return 'MALFORMED_ENTRY';
  if (!isTime(e.eventAt) || !isTime(e.recordedAt)) return 'MALFORMED_ENTRY';
  if (!isStrOrNull(e.changelogId) || !isStrOrNull(e.refId)) return 'MALFORMED_ENTRY';
  return null;
}

/** Shape of a redaction record (its values are then covered by its own fingerprint). */
function recordShape(e: Record<string, unknown>): BreakReason | null {
  if (e.source !== 'app' || e.actor !== null || e.changelogId !== null || e.refId !== null) return 'MALFORMED_ENTRY';
  if (!Array.isArray(e.changes) || e.changes.length !== 0) return 'MALFORMED_ENTRY';
  const r = e.redaction;
  if (!isObj(r)) return 'MALFORMED_ENTRY';
  const bad = onlyKeys(r, ['reason', 'at', 'entries']);
  if (bad) return bad;
  if (r.reason !== 'account_closed' || !isTime(r.at)) return 'MALFORMED_ENTRY';
  if (!Array.isArray(r.entries) || r.entries.length === 0 || r.entries.length > MAX_RECORD_ITEMS) return 'MALFORMED_ENTRY';
  let last = 0;
  for (const it of r.entries as unknown[]) {
    if (!isObj(it)) return 'MALFORMED_ENTRY';
    const b = onlyKeys(it, ['seq', 'kept']);
    if (b) return b;
    // Listed entries come before the record, in ascending order, each once.
    if (!Number.isSafeInteger(it.seq) || (it.seq as number) <= last || (it.seq as number) >= (e.seq as number) || !isHex64(it.kept)) return 'MALFORMED_ENTRY';
    last = it.seq as number;
  }
  return null;
}

export interface VerifyResult {
  issueId: string;
  ok: boolean;
  entries: number;
  /** Fingerprint of the last good entry (ZERO_HASH for an empty chain). */
  head: string;
  brokenAt?: number;
  reason?: BreakReason;
  /** Entry numbers of redacted entries. */
  redacted: number[];
  /** For each redacted entry that a redaction record lists with matching kept fields: the record's entry number. */
  redactions: { seq: number; record: number }[];
}

/**
 * Check a chain from its first entry.
 * `recordedHead` is the head record kept beside the chain. It is optional
 * because entries are the truth; when given it catches a chain whose last
 * entries were removed.
 */
export function verifyChain(issueId: string, entries: StoredEntry[], recordedHead?: Head): VerifyResult {
  let prev = ZERO_HASH;
  const redacted: number[] = [];
  const redactions: { seq: number; record: number }[] = [];
  /** Redacted entries not yet listed by a record: seq → digest of the entry as stored. */
  const pending = new Map<number, string>();
  /** Seqs some record listed with a different digest. */
  const listedOther = new Set<number>();
  const result = (ok: boolean, more: Partial<VerifyResult> = {}): VerifyResult => ({ issueId, ok, entries: entries.length, head: prev, redacted, redactions, ...more });

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const fail = (reason: BreakReason) => result(false, { brokenAt: i + 1, reason });
    if (e === null || typeof e !== 'object' || Array.isArray(e)) return fail('MALFORMED_ENTRY');
    const isRed = Object.hasOwn(e, 'redacted');
    const isRec = !isRed && (e as Entry).kind === 'redaction_record';
    const bad = onlyKeys(e as unknown as Record<string, unknown>, isRed ? REDACTED_FIELDS : isRec ? RECORD_FIELDS : ENTRY_FIELDS);
    if (bad) return fail(bad);
    if (e.v !== 1) return fail('UNSUPPORTED_VERSION');
    if (e.issueId !== issueId) return fail('WRONG_ISSUE');
    if (e.seq !== i + 1) return fail('SEQ_GAP');
    if (!isHex64(e.hash) || !isHex64(e.prev)) return fail('BAD_HASH_FORMAT');
    if (e.prev !== prev) return fail('PREV_MISMATCH');
    if (isRed) {
      // The fingerprint cannot be recomputed. It stays as written, so the next entry and anchors still check it;
      // the kept fields must match a later redaction record (checked at the end).
      const shape = redactedShape(e as unknown as Record<string, unknown>);
      if (shape) return fail(shape);
      let d: string;
      try {
        d = redactedDigest(e as RedactedEntry);
      } catch {
        return fail('MALFORMED_ENTRY');
      }
      pending.set(e.seq, d);
      redacted.push(e.seq);
      prev = e.hash;
      continue;
    }
    if (isRec) {
      const shape = recordShape(e as unknown as Record<string, unknown>);
      if (shape) return fail(shape);
    }
    let h: string;
    try {
      h = hashEntry(e as Entry);
    } catch {
      return fail('MALFORMED_ENTRY');
    }
    if (h !== e.hash) return fail('HASH_MISMATCH');
    if (isRec) {
      for (const it of (e as Entry).redaction!.entries) {
        if (pending.get(it.seq) === it.kept) {
          pending.delete(it.seq);
          redactions.push({ seq: it.seq, record: e.seq });
        } else listedOther.add(it.seq);
      }
    }
    prev = e.hash;
  }
  if (pending.size > 0) {
    let seq = Infinity;
    for (const k of pending.keys()) if (k < seq) seq = k;
    return result(false, { head: seq > 1 ? entries[seq - 2]!.hash : ZERO_HASH, brokenAt: seq, reason: listedOther.has(seq) ? 'REDACTION_MISMATCH' : 'REDACTION_NOT_RECORDED' });
  }
  if (recordedHead) {
    // A head record that is behind the entries is normal (a writer stopped before moving it).
    // A head record that is ahead of the entries, or disagrees at its own position, is not.
    if (recordedHead.seq > entries.length) return result(false, { brokenAt: entries.length + 1, reason: 'TAIL_MISSING' });
    if (recordedHead.seq > 0 && entries[recordedHead.seq - 1]!.hash !== recordedHead.hash) return result(false, { brokenAt: recordedHead.seq, reason: 'HEAD_MISMATCH' });
  }
  return result(true);
}
