// Rovo action contracts. Inputs are validated here and outputs are shaped for
// an agent: every result carries a one-line `summary` the agent can quote, the
// facts behind it, and nothing the agent would have to compute itself.
// The Forge entry points in index.ts only resolve the issue and call these.

import { changesBy, issueStatus, type Deps } from './service';
import type { BreakReason } from './chain/verify';
import type { AnchorProblem } from './chain/anchor';

/** Chain reasons plus the anchor reasons (the record was rewritten after an anchor). */
export type RecordReason = BreakReason | AnchorProblem['problem'];

export const ANCHOR_REASON_TEXT: Record<AnchorProblem['problem'], string> = {
  ROOT_MISMATCH: 'The stored anchor does not match its own root fingerprint (the anchor was changed).',
  ANCHORED_ENTRY_MISSING: 'An entry listed in the latest anchor is missing.',
  ANCHORED_ENTRY_CHANGED: 'An entry no longer matches the latest anchor (the record was rewritten after the anchor was taken).',
};

const iso = (ms: number) => new Date(ms).toISOString();

/** How redacted entries are named in every output. */
export const REMOVED_TEXT = 'removed after account closure';
const removedPhrase = (n: number) => `${n} ${n === 1 ? 'entry' : 'entries'} ${REMOVED_TEXT}`;

export const ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,254}-[1-9][0-9]{0,17}$/;
export const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,254}$/;
export const MAX_ENTRIES = 50;
export const MAX_PROJECT_ISSUES = 50;

export type ActionError = { ok: false; error: 'INVALID_INPUT' | 'NOT_FOUND'; summary: string };

export function normIssueKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const k = raw.trim().toUpperCase();
  return ISSUE_KEY.test(k) ? k : null;
}

export function normProjectKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const k = raw.trim().toUpperCase();
  return PROJECT_KEY.test(k) ? k : null;
}

export function invalid(summary: string): ActionError {
  return { ok: false, error: 'INVALID_INPUT', summary };
}
export function notFound(what: string): ActionError {
  return { ok: false, error: 'NOT_FOUND', summary: `${what} was not found, or the app cannot see it.` };
}
export function callerUnknown(): ActionError {
  return { ok: false, error: 'NOT_FOUND', summary: 'The asking account could not be identified, so the app answers as if nothing was found.' };
}

// ---- verify-issue ---------------------------------------------------------

export interface VerifyIssueOutput {
  ok: true;
  issueKey: string;
  summary: string;
  record: { intact: boolean; entries: number; firstBrokenEntry: number | null; reason: RecordReason | null; reasonText: string | null };
  /** Check against the latest anchor in app storage. `checked` false = no project known to the caller. */
  anchor: { checked: boolean; covers: boolean; takenAt: string | null; root: string | null };
  comparedWithJira: { matching: number; notRecordedLive: string[]; missingFromJira: string[]; differentValues: string[]; removedAfterAccountClosure: number };
  /** Entry numbers of entries redacted after an account was closed; their content cannot be checked. */
  removedAfterAccountClosure: number[];
}

export async function verifyIssue(deps: Deps, issueId: string, issueKey: string, projectKey?: string): Promise<VerifyIssueOutput> {
  const s = await issueStatus(deps, issueId, 0, projectKey);
  const v = s.verify;
  const a = s.anchor;
  const r = s.reconcile;
  const ap = a.problems[0];
  const parts: string[] = [];
  let record: VerifyIssueOutput['record'];
  if (!v.ok) {
    parts.push(`${issueKey}: change record BROKEN at entry ${v.brokenAt} of ${v.entries} — ${v.reasonText}`);
    record = { intact: false, entries: v.entries, firstBrokenEntry: v.brokenAt ?? null, reason: v.reason ?? null, reasonText: v.reasonText ?? null };
  } else if (ap) {
    const at = 'seq' in ap ? ap.seq : null;
    parts.push(`${issueKey}: change record does NOT match the anchor taken ${iso(a.createdAt!)}${at ? ` at entry ${at}` : ''} — ${ANCHOR_REASON_TEXT[ap.problem]}`);
    record = { intact: false, entries: v.entries, firstBrokenEntry: at, reason: ap.problem, reasonText: ANCHOR_REASON_TEXT[ap.problem] };
  } else {
    parts.push(`${issueKey}: change record intact (${v.entries} ${v.entries === 1 ? 'entry' : 'entries'}).`);
    record = { intact: true, entries: v.entries, firstBrokenEntry: null, reason: null, reasonText: null };
  }
  if (v.redacted.length) {
    parts.push(
      `${removedPhrase(v.redacted.length)}: the removed content cannot be checked; the fields kept are checked only against the redaction record, ` +
        'and a redaction record written by someone with access to the app storage cannot be told apart from a real one.',
    );
  }
  if (a.checked && !ap) {
    if (a.covers) parts.push(`Matches the latest anchor (${iso(a.createdAt!)}).`);
    else parts.push(a.createdAt ? `Not yet covered by an anchor (latest ${iso(a.createdAt)}).` : 'No anchor has been taken for this project yet.');
  }
  const diffs = r.notWitnessed.length + r.missingFromJira.length + r.differs.length;
  if (diffs === 0) parts.push(`Matches Jira history (${r.matched} ${r.matched === 1 ? 'change' : 'changes'}).`);
  else {
    const d: string[] = [];
    if (r.notWitnessed.length) d.push(`${r.notWitnessed.length} in Jira history but not recorded live`);
    if (r.missingFromJira.length) d.push(`${r.missingFromJira.length} recorded but no longer in Jira history`);
    if (r.differs.length) d.push(`${r.differs.length} with different values`);
    parts.push(`Compared with Jira history: ${r.matched} match, ${d.join(', ')}.`);
  }
  if (r.redacted) parts.push(`${r.redacted} ${r.redacted === 1 ? 'change' : 'changes'} not compared: ${REMOVED_TEXT}.`);
  return {
    ok: true,
    issueKey,
    summary: parts.join(' '),
    record,
    removedAfterAccountClosure: v.redacted,
    anchor: { checked: a.checked, covers: a.covers, takenAt: a.createdAt === null ? null : iso(a.createdAt), root: a.root },
    comparedWithJira: {
      matching: r.matched,
      notRecordedLive: r.notWitnessed,
      missingFromJira: r.missingFromJira,
      differentValues: r.differs.map((d) => d.changelogId),
      removedAfterAccountClosure: r.redacted,
    },
  };
}

// ---- who-changed ----------------------------------------------------------

export interface WhoChangedOutput {
  ok: true;
  issueKey: string;
  field: string | null;
  summary: string;
  /** Newest first. Rows of redacted entries carry `note` ("removed after account closure") and no account or values. */
  changes: { entry: number; at: string; account: string | null; recorded: 'live' | 'from Jira history'; field: string; from: string | null; to: string | null; note?: string }[];
  shown: number;
  total: number;
}

export async function whoChanged(deps: Deps, issueId: string, issueKey: string, field: unknown, limit: unknown): Promise<WhoChangedOutput | ActionError> {
  let f: string | undefined;
  if (field !== undefined && field !== null && field !== '') {
    if (typeof field !== 'string' || field.length > 100) return invalid('field must be a field name or id of at most 100 characters.');
    f = field;
  }
  let n = MAX_ENTRIES;
  if (limit !== undefined && limit !== null && limit !== '') {
    const x = Number(limit);
    if (!Number.isInteger(x) || x < 1) return invalid('limit must be a whole number of at least 1.');
    n = Math.min(x, MAX_ENTRIES);
  }
  const all = await changesBy(deps, issueId, f);
  // With a field filter, redacted entries cannot be matched to the field; they are counted, not listed.
  const removed = all.filter((e) => e.removed).length;
  const entries = f ? all.filter((e) => !e.removed) : all;
  const rows = entries
    .flatMap((e) =>
      (e.changes.length ? e.changes : [{ field: e.kind, fromString: null, from: null, toString: null, to: null }]).map((c) => ({
        entry: e.seq,
        at: e.at,
        account: e.actor,
        recorded: e.source === 'event' ? ('live' as const) : ('from Jira history' as const),
        field: c.field,
        from: c.fromString ?? c.from,
        to: c.toString ?? c.to,
        ...(e.removed ? { note: REMOVED_TEXT } : {}),
      })),
    )
    .reverse();
  const shown = rows.slice(0, n);
  const what = f ? `"${f}"` : 'any field';
  let summary =
    rows.length === 0
      ? `${issueKey}: no recorded changes to ${what}.`
      : `${issueKey}: ${rows.length} recorded change(s) to ${what}; latest ${shown[0]!.at} by ${shown[0]!.account ?? 'unknown account'}${shown.length < rows.length ? `; showing newest ${shown.length}` : ''}.`;
  const note = !removed
    ? ''
    : f
      ? ` ${removedPhrase(removed)}; whether they changed ${what} cannot be told.`
      : ` ${removedPhrase(removed)} (listed without account or values).`;
  summary += note;
  return { ok: true, issueKey, field: f ?? null, summary, changes: shown, shown: shown.length, total: rows.length };
}

// ---- project-summary ------------------------------------------------------

export interface ProjectSummaryOutput {
  ok: true;
  projectKey: string;
  summary: string;
  tracked: number;
  checked: number;
  broken: { issueKey: string; firstBrokenEntry: number | null; reason: RecordReason | null }[];
  differsFromJira: { issueKey: string; notRecordedLive: number; missingFromJira: number; differentValues: number }[];
  intact: number;
  /** Entries removed after account closure, over the checked issues. */
  removedAfterAccountClosure: number;
}

export async function projectSummary(deps: Deps, projectKey: string, issues: { issueId: string; issueKey: string }[]): Promise<ProjectSummaryOutput> {
  const checkedList = [...issues].sort((a, b) => a.issueKey.localeCompare(b.issueKey, 'en', { numeric: true })).slice(0, MAX_PROJECT_ISSUES);
  const out: ProjectSummaryOutput = { ok: true, projectKey, summary: '', tracked: issues.length, checked: checkedList.length, broken: [], differsFromJira: [], intact: 0, removedAfterAccountClosure: 0 };
  for (const i of checkedList) {
    const s = await issueStatus(deps, i.issueId, 0, projectKey);
    const ap = s.anchor.problems[0];
    out.removedAfterAccountClosure += s.verify.redacted.length;
    if (!s.verify.ok) out.broken.push({ issueKey: i.issueKey, firstBrokenEntry: s.verify.brokenAt ?? null, reason: s.verify.reason ?? null });
    else if (ap) out.broken.push({ issueKey: i.issueKey, firstBrokenEntry: 'seq' in ap ? ap.seq : null, reason: ap.problem });
    else out.intact++;
    const r = s.reconcile;
    if (r.notWitnessed.length + r.missingFromJira.length + r.differs.length > 0) {
      out.differsFromJira.push({ issueKey: i.issueKey, notRecordedLive: r.notWitnessed.length, missingFromJira: r.missingFromJira.length, differentValues: r.differs.length });
    }
  }
  const more = issues.length > checkedList.length ? ` (first ${checkedList.length} of ${issues.length} tracked issues)` : '';
  out.summary =
    `${projectKey}: checked ${out.checked} issue(s)${more}; ${out.intact} intact, ${out.broken.length} broken` +
    (out.broken.length ? ` (${out.broken.map((b) => b.issueKey).join(', ')})` : '') +
    `; ${out.differsFromJira.length} differ from Jira history.` +
    (out.removedAfterAccountClosure ? ` ${removedPhrase(out.removedAfterAccountClosure)}.` : '');
  return out;
}
