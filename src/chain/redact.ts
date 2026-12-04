import { hashCanonical, REDACTED_DOMAIN } from './hash';
import { accountIdsIn, isUnknownAccount, sameAccount } from './accountid';
import type { Entry, EntryDraft, RedactedEntry, StoredEntry } from './types';

/** True when the entry names this account: as the actor, or as the old or new value of a field. */
export function mentionsAccount(e: StoredEntry, accountId: string): boolean {
  if ('redacted' in e) return false;
  const hit = (v: string | null) => accountIdsIn(v).some((id) => sameAccount(id, accountId));
  return (e.actor !== null && sameAccount(e.actor, accountId)) || e.changes.some((c) => hit(c.from) || hit(c.to));
}

/**
 * Account ids an entry stores: the actor (it comes from Jira's event or
 * changelog author, so it is an account id when present) and every account
 * id in a `from`/`to` value, including each id of a list value. All in lower
 * case, so one account written in two letter cases is one account. The
 * placeholder account `unknown` is left out.
 */
export function accountsOf(e: StoredEntry): string[] {
  if ('redacted' in e) return [];
  const out = new Set<string>();
  if (typeof e.actor === 'string' && e.actor !== '') out.add(e.actor.toLowerCase());
  for (const c of e.changes) {
    for (const id of accountIdsIn(c.from)) out.add(id.toLowerCase());
    for (const id of accountIdsIn(c.to)) out.add(id.toLowerCase());
  }
  return [...out].filter((id) => !isUnknownAccount(id));
}

/** The entry without its personal part; `hash` and `prev` stay so the chain still links. */
export function redactedForm(e: Entry, at: number): RedactedEntry {
  return {
    v: e.v,
    issueId: e.issueId,
    seq: e.seq,
    kind: e.kind,
    source: e.source,
    eventAt: e.eventAt,
    recordedAt: e.recordedAt,
    changelogId: e.changelogId,
    refId: e.refId,
    prev: e.prev,
    hash: e.hash,
    redacted: { reason: 'account_closed', at },
  };
}

/** Digest of a redacted entry exactly as stored; a redaction record lists it so the kept fields cannot change unnoticed. */
export function redactedDigest(r: RedactedEntry): string {
  return hashCanonical(REDACTED_DOMAIN, r);
}

/** Most entries one redaction record lists (keeps the record well under the KVS value limit). */
export const MAX_REDACTED_PER_RECORD = 200;

/**
 * Draft of the `redaction_record` entry that lists these redacted forms. It is
 * appended to the chain before the entries are overwritten, so a redacted entry
 * is never stored without a record that lists it.
 */
export function redactionDraft(forms: RedactedEntry[], at: number): EntryDraft {
  if (forms.length === 0 || forms.length > MAX_REDACTED_PER_RECORD) throw new Error(`a redaction record lists 1 to ${MAX_REDACTED_PER_RECORD} entries`);
  return {
    kind: 'redaction_record',
    source: 'app',
    eventAt: at,
    actor: null,
    changelogId: null,
    refId: null,
    changes: [],
    dedupeKey: null,
    redaction: {
      reason: 'account_closed',
      at,
      entries: [...forms].sort((a, b) => a.seq - b.seq).map((f) => ({ seq: f.seq, kept: redactedDigest(f) })),
    },
  };
}
