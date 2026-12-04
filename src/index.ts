// Forge entry points (function keys in manifest.yml). Wiring only; the logic is in the modules they call.

import Resolver from '@forge/resolver';
import { kvs, WhereConditions } from '@forge/kvs';
import api, { route } from '@forge/api';
import { KvsStore } from './store/kvs';
import { browsableIssueIds, currentUserIsAdmin, getChangelog, getIssueRef, issuesWithPermission, listProjects } from './jira';
import { anchorNow, exportBundle, fillInAs, issueStatus, onEvent, type Deps } from './service';
import { callerUnknown, invalid, normIssueKey, normProjectKey, notFound, projectSummary, verifyIssue, whoChanged } from './rovo';
import { anchorPageBody, listSpaces, publishAnchor } from './confluence';
import { projectKeyOf, registerIssue } from './registry';
import { adminView, latestKey, runAnchorJob, runNow, saveSettings, type AdminDeps, type AnchorJobDeps, type KeyValue } from './admin';
import { callerOf, contextShape, onlyVisible } from './access';
import { safeDetail } from './logsafe';
import type { Anchor } from './chain/anchor';
import type { ForgeJiraEvent } from './chain/events';
import { runPersonalDataJob, type IndexKv } from './privacy';

const kv: KeyValue = {
  get: async <T>(key: string) => (await kvs.get<T>(key)) ?? undefined,
  set: async (key, value) => {
    await kvs.set(key, value as never);
  },
};

const deps: Deps = {
  store: new KvsStore(),
  now: Date.now,
  getChangelog,
  latestAnchor: async (projectKey) => (await kvs.get<Anchor>(latestKey(projectKey))) ?? undefined,
  accounts: kv,
};

/** Every key with this prefix, all pages (same query as projectIssues and anchorsFor below). */
async function listByPrefix<T>(prefix: string): Promise<{ key: string; value: T }[]> {
  const out: { key: string; value: T }[] = [];
  let cursor: string | undefined;
  do {
    let q = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(100);
    if (cursor) q = q.cursor(cursor);
    const page = await q.getMany<T>();
    for (const r of page.results) out.push({ key: r.key, value: r.value });
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

// Issue registry so the anchor job knows which chains exist (see registry.ts).
async function remember(issueId: string) {
  const ref = await getIssueRef(issueId);
  if (ref) await registerIssue(kv, ref.projectKey, ref.id, ref.key);
  return ref;
}

async function projectIssues(projectKey: string) {
  const out: { issueId: string; issueKey: string }[] = [];
  let cursor: string | undefined;
  do {
    let q = kvs.query().where('key', WhereConditions.beginsWith(`x:${projectKey}:`)).limit(100);
    if (cursor) q = q.cursor(cursor);
    const page = await q.getMany<string>();
    for (const r of page.results) out.push({ issueId: r.key.split(':')[2]!, issueKey: r.value });
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

// ---- trigger: Jira product events -------------------------------------------
// Every issue that gets an entry is registered, so the daily anchor and the
// project summary see it even if nobody ever opens its panel. The project key
// comes from the issue key in the event (one KVS read when already registered);
// only events without a key cost a Jira call.
export async function onIssueEvent(event: ForgeJiraEvent) {
  const res = await onEvent(deps, event);
  if ('status' in res && res.status === 'appended') {
    const issueId = res.entry.issueId;
    const key = typeof event.issue?.key === 'string' ? event.issue.key : null;
    const projectKey = key ? projectKeyOf(key) : null;
    try {
      if (key && projectKey) await registerIssue(kv, projectKey, issueId, key);
      else await remember(issueId);
    } catch (e) {
      // The entry is already written; a failed registration is repaired when the panel opens.
      console.error(`Issue ${issueId} recorded but not registered: ${safeDetail(e instanceof Error ? e.message : String(e))}`);
    }
  }
  return res;
}

// ---- issue panel resolver ---------------------------------------------------
const resolver = new Resolver();
type PanelExt = { issue: { id: string | number; key: string }; project?: { key?: string } };
resolver.define('status', async ({ context }) => {
  const ext = context.extension as PanelExt;
  const issueId = String(ext.issue.id);
  // The panel context normally carries the project key; fall back to one REST call if not.
  const projectKey = ext.project?.key ?? (await remember(issueId))?.projectKey;
  if (ext.project?.key) await registerIssue(kv, ext.project.key, issueId, ext.issue.key);
  return { ...(await issueStatus(deps, issueId, 20, projectKey)), checkedAt: deps.now() };
});
resolver.define('backfill', async ({ context }) => {
  const ext = context.extension as PanelExt;
  const issueId = String(ext.issue.id);
  const caller = typeof context.accountId === 'string' ? context.accountId : null;
  const res = await fillInAs(deps, issuesWithPermission, caller, issueId);
  if (ext.project?.key) await registerIssue(kv, ext.project.key, issueId, ext.issue.key);
  return res;
});
resolver.define('exportBundle', async ({ context }) => {
  const issue = (context.extension as { issue: { id: string; key: string } }).issue;
  const anchors = await anchorsFor(projectKeyOf(issue.key) ?? '');
  const bundle = await exportBundle(deps, String(context.siteUrl ?? ''), [{ issueId: String(issue.id), issueKey: issue.key }], anchors);
  return { fileName: `${issue.key}.provenance-bundle.json`, json: JSON.stringify(bundle, null, 2) };
});
export const panelResolver = resolver.getDefinitions();

// ---- Rovo actions (actionVerb GET: read only) -----------------------------
// Contracts and validation live in rovo.ts; see docs/ROVO.md.
// The actions read as the app, so each one first asks Jira which issues the
// asking person can browse (access.ts). Issues they cannot see are answered
// exactly like issues that do not exist. If Jira cannot say, nothing is shown.
type ActionPayload = { issueKey?: unknown; field?: unknown; limit?: unknown; projectKey?: unknown; context?: unknown };

const noCaller = (context: unknown) => {
  // Diagnostic for the site check: the shape of the context (key names only) when it carries no account id.
  console.error(`Rovo action: no account id in the function context; context keys ${contextShape(context)}`);
  return callerUnknown();
};

async function resolveIssue(payload: ActionPayload, context: unknown) {
  const key = normIssueKey(payload.issueKey);
  if (!key) return { error: invalid('issueKey must look like QA-12.') };
  const caller = callerOf(payload, context);
  if (!caller) return { error: noCaller(context) };
  const ref = await getIssueRef(key);
  if (!ref) return { error: notFound(`Issue ${key}`) };
  const seen = await onlyVisible(browsableIssueIds, caller, [{ issueId: ref.id }]);
  return seen.length ? { ref } : { error: notFound(`Issue ${key}`) };
}

export async function actionVerifyIssue(payload: ActionPayload, context?: unknown) {
  const r = await resolveIssue(payload, context);
  return 'ref' in r && r.ref ? verifyIssue(deps, r.ref.id, r.ref.key, r.ref.projectKey) : r.error;
}

export async function actionWhoChanged(payload: ActionPayload, context?: unknown) {
  const r = await resolveIssue(payload, context);
  return 'ref' in r && r.ref ? whoChanged(deps, r.ref.id, r.ref.key, payload.field, payload.limit) : r.error;
}

export async function actionProjectSummary(payload: ActionPayload, context?: unknown) {
  const projectKey = normProjectKey(payload.projectKey);
  if (!projectKey) return invalid('projectKey must look like QA.');
  const caller = callerOf(payload, context);
  if (!caller) return noCaller(context);
  const issues = await onlyVisible(browsableIssueIds, caller, await projectIssues(projectKey));
  if (issues.length === 0) return notFound(`Tracked issues in project ${projectKey}`);
  return projectSummary(deps, projectKey, issues);
}

// ---- anchors: settings page + scheduled job --------------------------------
// Logic and validation in admin.ts. Settings key s:anchor is written by the admin
// page, and by the weekly personal data job (it clears updatedBy of a closed account);
// page ids live under p:<spaceId>:<projectKey>.

const adminDeps: AdminDeps = { kv, now: Date.now, isAdmin: currentUserIsAdmin, listProjects, listSpaces };

const jobDeps: AnchorJobDeps = {
  kv,
  issuesOf: projectIssues,
  takeAnchor: (scope, issueIds) => anchorNow(deps, scope, issueIds),
  publish: ({ spaceId, pageId, projectKey, anchor, issueKeys }) =>
    publishAnchor({ spaceId, pageId, title: `Change Provenance anchors — ${projectKey}`, body: anchorPageBody(anchor, issueKeys) }),
};

async function anchorsFor(projectKey: string): Promise<Anchor[]> {
  const out: Anchor[] = [];
  let cursor: string | undefined;
  do {
    let q = kvs.query().where('key', WhereConditions.beginsWith(`a:${projectKey}:`)).limit(100);
    if (cursor) q = q.cursor(cursor);
    const page = await q.getMany<Anchor>();
    out.push(...page.results.map((r) => r.value));
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

export async function scheduledAnchor() {
  const rows = await runAnchorJob(jobDeps);
  // Nobody sees the scheduled job's return value, so write failures to the app log
  // (forge logs). The anchor itself is already in app storage at this point.
  for (const r of rows) {
    if (!r.taken) console.error(`No anchor for ${r.projectKey}: ${safeDetail(r.error ?? '', 300)}`);
    else if (r.error) console.error(`Anchor ${r.storedAt} for ${r.projectKey} stored, but (page ${r.pageId ?? 'none'}): ${safeDetail(r.error, 300)}`);
  }
  return rows;
}

const adminResolver = new Resolver();
adminResolver.define('load', async () => adminView(adminDeps));
adminResolver.define('save', async ({ payload, context }) => saveSettings(adminDeps, payload, context.accountId ?? null));
adminResolver.define('runNow', async () => runNow(adminDeps, jobDeps));
export const adminPageResolver = adminResolver.getDefinitions();

// ---- personal data reporting (weekly) ---------------------------------------
// Logic in privacy.ts (docs/DESIGN.md, Personal data). Account ids stay out of the log.
const indexKv: IndexKv = {
  ...kv,
  delete: (key) => kvs.delete(key),
  list: listByPrefix,
};

export async function reportPersonalData() {
  return runPersonalDataJob({
    kv: indexKv,
    store: deps.store,
    now: Date.now,
    // The request privacy.reportPersonalData sends; made here so the job can read the
    // Retry-After and Cycle-Period headers, which that helper does not return.
    report: async (accounts) => {
      const res = await api.asApp().requestAtlassian(route`/app/report-accounts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accounts }),
      });
      return { status: res.status, header: (name: string) => res.headers.get(name), text: () => res.text() };
    },
    log: (line) => (line.startsWith('Personal data report failed') ? console.error(line) : console.log(line)),
  });
}
