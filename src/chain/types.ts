/** One field change, normalised so that event payloads and REST changelogs compare equal. */
export interface FieldChange {
  field: string;
  fieldId: string | null;
  from: string | null;
  fromString: string | null;
  to: string | null;
  toString: string | null;
}

export type EntryKind =
  | 'issue_created'
  | 'issue_updated'
  | 'issue_deleted'
  | 'comment_written'
  | 'comment_deleted'
  | 'attachment_created'
  | 'attachment_deleted'
  | 'worklog_created'
  | 'worklog_updated'
  | 'worklog_deleted'
  | 'reconciled_change'
  /** Written by the app when it redacts entries; lists them (see RedactionList). */
  | 'redaction_record';

/** How the app learned about the change; 'app' = an entry the app writes about its own chain (redaction records). */
export type EntrySource = 'event' | 'reconcile' | 'app';

/** One redacted entry as listed in a redaction record. */
export interface RedactionListItem {
  seq: number;
  /** Fingerprint of the redacted entry as stored (redactedDigest), so its kept fields are covered. */
  kept: string;
}

/** Body of a `redaction_record` entry (covered by that entry's fingerprint). */
export interface RedactionList {
  reason: 'account_closed';
  at: number;
  entries: RedactionListItem[];
}

/** The part of an entry the caller supplies. */
export interface EntryDraft {
  kind: EntryKind;
  source: EntrySource;
  /** Time Jira says the change happened (epoch ms). */
  eventAt: number;
  /** Account id of the person (or app) that caused the change, if known. */
  actor: string | null;
  /** Jira changelog id for issue updates; used to match against Jira's own history. */
  changelogId: string | null;
  /** Id of the comment / attachment / worklog the entry is about, if any. */
  refId: string | null;
  changes: FieldChange[];
  /** Key used to drop duplicate deliveries of the same event. Not hashed. */
  dedupeKey: string | null;
  /** Only for kind `redaction_record`. */
  redaction?: RedactionList;
}

/** A stored, hashed entry. Everything except `hash` is covered by the hash. */
export interface Entry {
  v: 1;
  issueId: string;
  seq: number;
  kind: EntryKind;
  source: EntrySource;
  eventAt: number;
  /** Time this app wrote the entry (epoch ms). */
  recordedAt: number;
  actor: string | null;
  changelogId: string | null;
  refId: string | null;
  changes: FieldChange[];
  /** Only on kind `redaction_record`; absent (not undefined) on every other entry. */
  redaction?: RedactionList;
  prev: string;
  hash: string;
}

export interface Head {
  seq: number;
  hash: string;
}

/** Marker on an entry whose personal part was erased after an account was closed. */
export interface Redaction {
  reason: 'account_closed';
  at: number;
}

/**
 * An entry after its personal part (`actor`, `changes`) was erased. It keeps
 * `hash` and `prev`, so the next entry still links to it and anchors still
 * match. Its fingerprint can no longer be recomputed; the fields it keeps are
 * covered instead by a later `redaction_record` entry in the same chain.
 */
export interface RedactedEntry {
  v: 1;
  issueId: string;
  seq: number;
  kind: EntryKind;
  source: EntrySource;
  eventAt: number;
  recordedAt: number;
  changelogId: string | null;
  refId: string | null;
  prev: string;
  hash: string;
  redacted: Redaction;
}

export type StoredEntry = Entry | RedactedEntry;

export function isRedacted(e: StoredEntry): e is RedactedEntry {
  return Object.hasOwn(e, 'redacted');
}
