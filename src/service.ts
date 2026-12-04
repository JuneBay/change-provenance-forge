// Operations shared by the event trigger, the issue panel, the Rovo actions
// and the scheduled anchor job. Pure chain logic lives in ./chain; this file
// wires it to a ChainStore and to Jira.

import { appendEntry, readChain } from './chain/ledger';
import { draftFromEvent, issueIdOf, type ForgeJiraEvent } from './chain/events';
import { draftsForUnwitnessed, reconcile, type JiraHistory, type ReconcileReport } from './chain/reconcile';
import { verifyChain, REASON_TEXT, type VerifyResult } from './chain/verify';
import { checkAnchor, makeAnchor, type Anchor, type AnchorProblem } from './chain/anchor';
import type { Bundle } from './chain/bundle';
import { isRedacted, type Entry, type StoredEntry } from './chain/types';
import { noteEntry } from './accounts';
import { mayFillIn, type PermissionCheck } from './access';
import { safeDetail } from './logsafe';
import type { KeyValue } from './admin';
import type { ChainStore } from './store/types';

export interface Deps {
  store: ChainStore;
  now: () => number;
  getChangelog: (issueId: string) => Promise<JiraHistory[]>;
  /**
   * Latest stored anchor of a project, if any. Optional so that tests (and
   * callers that do not know the project) can leave the anchor check out.
   */
  latestAnchor?: (projectKey: string) => Promise<Anchor | undefined>;
  /**
   * Where the account index lives. Optional so that tests that do
   * not look at it can leave it out; the Forge wiring always passes app storage.
   */
  accounts?: KeyValue;
}

/**
 * Add the accounts a new entry names to the account index used for personal
 * data reporting. The entry is already written, so a failure here must not
 * fail the append; it is logged, and the weekly job's backfill does not repair
 * it (it runs once), so the log line is the only trace.
 */
async function indexAccounts(deps: Deps, entry: Entry): Promise<void> {
  if (!deps.accounts) return;
  try {
    await noteEntry(deps.accounts, entry);
  } catch (e) {
    console.error(`Issue ${entry.issueId} entry ${entry.seq} recorded, but the account index was not updated: ${safeDetail(e instanceof Error ? e.message : String(e))}`);
  }
}

export async function onEvent(deps: Deps, ev: ForgeJiraEvent) {
  const issueId = issueIdOf(ev);
  if (!issueId) return { skipped: 'no issue id' };
  const draft = draftFromEvent(ev, deps.now());
  if (!draft) return { skipped: `unsupported event ${ev.eventType}` };
  const res = await appendEntry(deps.store, issueId, draft, { now: deps.now });
  if (res.status === 'appended') await indexAccounts(deps, res.entry);
  return res;
}

export interface AnchorCheck {
  /** False when no project was given or the caller has no anchor lookup. */
  checked: boolean;
  /** True when the latest anchor lists this issue. */
  covers: boolean;
  createdAt: number | null;
  root: string | null;
  problems: AnchorProblem[];
}

export interface IssueStatus {
  /** Chain checked on its own and, when an anchor covers the issue, against that anchor. */
  intact: boolean;
  verify: VerifyResult & { reasonText?: string };
  anchor: AnchorCheck;
  reconcile: ReconcileReport;
  lastEntries: StoredEntry[];
}

const NO_ANCHOR_CHECK: AnchorCheck = { checked: false, covers: false, createdAt: null, root: null, problems: [] };

/**
 * The latest anchor is enough: when the chain is intact on its own, every
 * entry up to the anchored one is fixed by the fingerprint links, so a
 * rewrite before any earlier anchor also changes the latest anchored entry.
 * The anchor here comes from app storage; the copy outside the app is the
 * Confluence page history (see verify-bundle --expect-root).
 */
async function anchorCheck(deps: Deps, issueId: string, entries: StoredEntry[], projectKey?: string): Promise<AnchorCheck> {
  if (!projectKey || !deps.latestAnchor) return { ...NO_ANCHOR_CHECK };
  const a = await deps.latestAnchor(projectKey);
  if (!a) return { ...NO_ANCHOR_CHECK, checked: true };
  const covers = a.heads.some((h) => h.issueId === issueId);
  const problems = checkAnchor(a, new Map([[issueId, entries]])).filter((p) => p.issueId === issueId || p.issueId === '*');
  return { checked: true, covers, createdAt: a.createdAt, root: a.root, problems };
}

export async function issueStatus(deps: Deps, issueId: string, lastN = 20, projectKey?: string): Promise<IssueStatus> {
  const { entries, head } = await readChain(deps.store, issueId);
  const v = verifyChain(issueId, entries, head);
  const anchor = await anchorCheck(deps, issueId, entries, projectKey);
  const r = reconcile(entries, await deps.getChangelog(issueId));
  return {
    intact: v.ok && anchor.problems.length === 0,
    verify: { ...v, reasonText: v.reason ? REASON_TEXT[v.reason] : undefined },
    anchor,
    reconcile: r,
    lastEntries: lastN > 0 ? entries.slice(-lastN) : [],
  };
}

/** Fill in from the panel: only for an account with EDIT_ISSUES on the issue (mayFillIn). */
export async function fillInAs(deps: Deps, check: PermissionCheck, caller: string | null, issueId: string) {
  if (!(await mayFillIn(check, caller, issueId))) throw new Error('Only people who can edit this issue can fill in changes from Jira history');
  return backfill(deps, issueId);
}

/**
 * Append Jira history records the app never witnessed (app installed later, or
 * an event was lost). They are marked source = 'reconcile', so the record says
 * plainly that the app learned them from Jira afterwards, not live.
 */
export async function backfill(deps: Deps, issueId: string) {
  const { entries } = await readChain(deps.store, issueId);
  const histories = await deps.getChangelog(issueId);
  const r = reconcile(entries, histories);
  let appended = 0;
  for (const d of draftsForUnwitnessed(histories, r.notWitnessed)) {
    const res = await appendEntry(deps.store, issueId, d, { now: deps.now });
    if (res.status === 'appended') {
      appended++;
      await indexAccounts(deps, res.entry);
    }
  }
  return { appended, before: r };
}

export interface ChangeRow {
  seq: number;
  at: string;
  actor: string | null;
  kind: Entry['kind'];
  source: Entry['source'];
  changes: Entry['changes'];
  /** True for an entry redacted after an account was closed: no account, no changes. */
  removed: boolean;
}

/**
 * "Who changed what" answer for one issue, optionally filtered by field name.
 * Redacted entries are always listed, marked `removed`: their
 * fields are no longer known, so a field filter cannot rule them out.
 */
export async function changesBy(deps: Deps, issueId: string, field?: string): Promise<ChangeRow[]> {
  const { entries } = await readChain(deps.store, issueId);
  const f = field?.trim().toLowerCase();
  const hit = (c: Entry['changes'][number]) => !f || c.field.toLowerCase() === f || c.fieldId?.toLowerCase() === f;
  const rows: ChangeRow[] = [];
  for (const e of entries) {
    if (!isRedacted(e) && e.kind === 'redaction_record') continue; // the app's own bookkeeping, not a change to the issue
    if (isRedacted(e)) {
      rows.push({ seq: e.seq, at: new Date(e.eventAt).toISOString(), actor: null, kind: e.kind, source: e.source, changes: [], removed: true });
    } else if (!f || e.changes.some(hit)) {
      rows.push({ seq: e.seq, at: new Date(e.eventAt).toISOString(), actor: e.actor, kind: e.kind, source: e.source, changes: e.changes.filter(hit), removed: false });
    }
  }
  return rows;
}

export async function anchorNow(deps: Deps, scope: string, issueIds: string[]): Promise<Anchor> {
  const heads = [];
  for (const id of issueIds) {
    const { entries } = await readChain(deps.store, id);
    const last = entries.at(-1);
    if (last) heads.push({ issueId: id, seq: last.seq, hash: last.hash });
  }
  return makeAnchor(scope, heads, deps.now());
}

/**
 * Largest bundle (UTF-8 bytes of pretty-printed JSON) the panel hands out. It travels as a string inside the
 * resolver's answer, which Forge caps at 5 MB; escaping a quote or line break doubles it.
 */
export const MAX_BUNDLE_BYTES = 2_000_000;

/**
 * One issue's entries plus every stored anchor of its project. The anchors
 * are kept whole so their roots can be checked; they carry the ids, entry
 * numbers and fingerprints of the project's other issues (no content).
 */
export async function exportBundle(
  deps: Deps,
  site: string,
  issues: { issueId: string; issueKey: string }[],
  anchors: Anchor[],
): Promise<Bundle> {
  const out: Bundle = { format: 'issue-provenance-bundle', v: 1, exportedAt: deps.now(), site, issues: [], anchors };
  for (const i of issues) {
    const { entries, head } = await readChain(deps.store, i.issueId);
    out.issues.push({ ...i, head: head ?? null, entries });
  }
  const size = Buffer.byteLength(JSON.stringify(out, null, 2), 'utf8');
  if (size > MAX_BUNDLE_BYTES) {
    throw new Error(
      `The evidence bundle would be ${size} bytes, more than the ${MAX_BUNDLE_BYTES} bytes the panel can hand out ` +
        `(${out.issues.reduce((n, i) => n + i.entries.length, 0)} entries, ${anchors.length} anchors)`,
    );
  }
  return out;
}
