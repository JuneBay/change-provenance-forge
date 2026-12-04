import { canonicalize } from './canonical';
import { normalizeChanges, sortChanges, withoutNames } from './entry';
import { isRedacted, type EntryDraft, type FieldChange, type StoredEntry } from './types';

/** One history record as returned by Jira's REST changelog endpoint. */
export interface JiraHistory {
  id: string;
  created: string | number;
  author?: { accountId?: string } | null;
  items: unknown[];
}

export interface ReconcileReport {
  /** Changes in Jira's history that this app never witnessed (missed event, or app installed later). */
  notWitnessed: string[];
  /** Changes this app witnessed that are no longer in Jira's history. */
  missingFromJira: string[];
  /** Same changelog id on both sides, but different field values. */
  differs: { changelogId: string; witnessed: FieldChange[]; jira: FieldChange[] }[];
  matched: number;
  /**
   * Changes whose recorded entry was redacted after an account was closed.
   * Their values cannot be compared, and they are not offered for
   * filling in again (that would bring the erased data back).
   */
  redacted: number;
}

/** Entries recorded before names were dropped still hold them; compare both sides without names. */
function sameChanges(a: FieldChange[], b: FieldChange[]): boolean {
  return canonicalize(sortChanges(a.map(withoutNames))) === canonicalize(sortChanges(b.map(withoutNames)));
}

/**
 * Compare the witnessed chain with Jira's current changelog for the same issue.
 * Only entries that carry a changelog id take part (comment/attachment events
 * are not part of Jira's changelog).
 */
export function reconcile(entries: StoredEntry[], histories: JiraHistory[]): ReconcileReport {
  const witnessed = new Map<string, FieldChange[]>();
  const erased = new Set<string>();
  for (const e of entries) {
    if (!e.changelogId) continue;
    if (isRedacted(e)) erased.add(e.changelogId);
    else witnessed.set(e.changelogId, e.changes);
  }
  // A change recorded twice (one copy redacted, one not) is compared through the copy that was not.
  for (const id of witnessed.keys()) erased.delete(id);

  const jira = new Map<string, FieldChange[]>();
  for (const h of histories) jira.set(String(h.id), normalizeChanges(h.items));

  const report: ReconcileReport = { notWitnessed: [], missingFromJira: [], differs: [], matched: 0, redacted: erased.size };
  for (const [id, changes] of jira) {
    if (erased.has(id)) continue;
    const w = witnessed.get(id);
    if (!w) report.notWitnessed.push(id);
    else if (!sameChanges(w, changes)) report.differs.push({ changelogId: id, witnessed: w, jira: changes });
    else report.matched++;
  }
  for (const id of witnessed.keys()) if (!jira.has(id)) report.missingFromJira.push(id);
  const byNum = (a: string, b: string) => Number(a) - Number(b) || (a < b ? -1 : a > b ? 1 : 0);
  report.notWitnessed.sort(byNum);
  report.missingFromJira.sort(byNum);
  report.differs.sort((x, y) => byNum(x.changelogId, y.changelogId));
  return report;
}

/** Turn Jira history records the app never saw into drafts, marked as learned by reconciliation. */
export function draftsForUnwitnessed(histories: JiraHistory[], ids: string[]): EntryDraft[] {
  const want = new Set(ids);
  return histories
    .filter((h) => want.has(String(h.id)))
    .map((h) => ({
      kind: 'reconciled_change' as const,
      source: 'reconcile' as const,
      eventAt: typeof h.created === 'number' ? h.created : Date.parse(h.created),
      actor: h.author?.accountId ?? null,
      changelogId: String(h.id),
      refId: null,
      changes: normalizeChanges(h.items),
      dedupeKey: `cl.${h.id}`,
    }))
    .sort((a, b) => a.eventAt - b.eventAt || Number(a.changelogId) - Number(b.changelogId));
}
