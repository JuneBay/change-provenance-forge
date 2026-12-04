import { canonicalize } from './canonical';
import { ENTRY_DOMAIN, VALUE_DOMAIN, hashCanonical, sha256hex } from './hash';
import { accountIdsIn } from './accountid';
import type { Entry, EntryDraft, FieldChange } from './types';

/**
 * Field values longer than this are stored as a digest instead of the text
 * (description edits can be large; KVS values are capped at 240 KiB).
 * The digest form is applied identically to event payloads and REST
 * changelogs, so the two can still be compared.
 */
export const MAX_VALUE_CHARS = 2000;

export function compactValue(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = typeof v === 'string' ? v : String(v);
  if (s.length <= MAX_VALUE_CHARS) return s;
  return `sha256:${sha256hex(VALUE_DOMAIN + s)}:len=${s.length}`;
}

/**
 * A user field's display name is not stored next to its account id: the id
 * identifies the person, and a name kept in the chain could not be updated
 * when the person changes it.
 */
export function withoutNames(c: FieldChange): FieldChange {
  return {
    ...c,
    fromString: accountIdsIn(c.from).length ? null : c.fromString,
    toString: accountIdsIn(c.to).length ? null : c.toString,
  };
}

export function sortChanges(changes: FieldChange[]): FieldChange[] {
  return [...changes].sort((a, b) => {
    const ka = canonicalize(a);
    const kb = canonicalize(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

/** Normalise raw changelog items (event payload or REST) into sorted FieldChange[]. */
export function normalizeChanges(items: unknown): FieldChange[] {
  if (!Array.isArray(items)) return [];
  const out: FieldChange[] = items.map((raw) => {
    const it = (raw ?? {}) as Record<string, unknown>;
    // `toString` must be read as an own property: plain objects inherit Object.prototype.toString.
    const own = (k: string): unknown => (Object.hasOwn(it, k) ? it[k] : undefined);
    const fieldId = own('fieldId');
    return withoutNames({
      field: String(own('field') ?? ''),
      fieldId: fieldId === undefined || fieldId === null ? null : String(fieldId),
      from: compactValue(own('from')),
      fromString: compactValue(own('fromString')),
      to: compactValue(own('to')),
      toString: compactValue(own('toString')),
    });
  });
  return sortChanges(out);
}

export function entryBody(e: Omit<Entry, 'hash'>): Omit<Entry, 'hash'> {
  return {
    v: e.v,
    issueId: e.issueId,
    seq: e.seq,
    kind: e.kind,
    source: e.source,
    eventAt: e.eventAt,
    recordedAt: e.recordedAt,
    actor: e.actor,
    changelogId: e.changelogId,
    refId: e.refId,
    changes: e.changes,
    // Undefined on every entry but a redaction record; the canonical form drops it, so older fingerprints are unchanged.
    redaction: e.redaction,
    prev: e.prev,
  };
}

export function hashEntry(e: Omit<Entry, 'hash'>): string {
  return hashCanonical(ENTRY_DOMAIN, entryBody(e));
}

export function buildEntry(issueId: string, seq: number, prev: string, draft: EntryDraft, recordedAt: number): Entry {
  const body: Omit<Entry, 'hash'> = {
    v: 1,
    issueId,
    seq,
    kind: draft.kind,
    source: draft.source,
    eventAt: draft.eventAt,
    recordedAt,
    actor: draft.actor,
    changelogId: draft.changelogId,
    refId: draft.refId,
    changes: draft.changes,
    // An own `redaction` key on any other entry would count as an extra field.
    ...(draft.redaction ? { redaction: draft.redaction } : {}),
    prev,
  };
  return { ...body, hash: hashEntry(body) };
}
