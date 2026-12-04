// Admin settings for daily anchors, and the anchor job itself. Storage, Jira,
// Confluence and the admin check are injected; the wiring is in index.ts.

import { normProjectKey } from './rovo';
import type { Anchor } from './chain/anchor';
import { noteAccount, SETTINGS_REF } from './accounts';
import { safeDetail } from './logsafe';

export const SETTINGS_KEY = 's:anchor';
export const MAX_PROJECTS = 10;

/**
 * Written by the admin page, and by the weekly personal data job, which only
 * clears `updatedBy` when that account was closed. The anchor job only reads them.
 */
export interface AnchorSettings {
  v: 1;
  projects: string[]; // project keys, sorted, no duplicates
  spaceId: string | null; // Confluence space for anchor pages; null = keep anchors in app storage only
  updatedAt: number | null;
  updatedBy: string | null; // account id of the admin who saved
}

export const DEFAULT_SETTINGS: AnchorSettings = { v: 1, projects: [], spaceId: null, updatedAt: null, updatedBy: null };

export interface KeyValue {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

export interface Choice {
  id: string;
  key: string;
  name: string;
}

export interface AdminDeps {
  kv: KeyValue;
  now: () => number;
  isAdmin: () => Promise<boolean>;
  listProjects: () => Promise<Choice[]>;
  listSpaces: () => Promise<Choice[]>;
}

const SPACE_ID = /^[0-9]{1,30}$/;

/** Read settings and tolerate anything stored (old shape, garbage): fall back field by field. */
export function readSettings(raw: unknown): AnchorSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_SETTINGS };
  const r = raw as Record<string, unknown>;
  const projects = Array.isArray(r.projects)
    ? [...new Set(r.projects.map(normProjectKey).filter((k): k is string => k !== null))].sort().slice(0, MAX_PROJECTS)
    : [];
  const spaceId = typeof r.spaceId === 'string' && SPACE_ID.test(r.spaceId) ? r.spaceId : null;
  const updatedAt = typeof r.updatedAt === 'number' && Number.isSafeInteger(r.updatedAt) ? r.updatedAt : null;
  const updatedBy = typeof r.updatedBy === 'string' && r.updatedBy.length > 0 ? r.updatedBy : null;
  return { v: 1, projects, spaceId, updatedAt, updatedBy };
}

export async function loadSettings(kv: KeyValue): Promise<AnchorSettings> {
  return readSettings(await kv.get(SETTINGS_KEY));
}

export type SaveResult =
  | { ok: true; settings: AnchorSettings; summary: string }
  | { ok: false; error: 'NOT_ADMIN' | 'INVALID_INPUT'; problems: string[]; summary: string };

function fail(error: 'NOT_ADMIN' | 'INVALID_INPUT', problems: string[]): SaveResult {
  return { ok: false, error, problems, summary: error === 'NOT_ADMIN' ? 'Only a Jira administrator can change these settings.' : `Not saved: ${problems.join(' ')}` };
}

/**
 * Validate and save. Projects must be ones the app can see; the space must be one the app can see.
 * Nothing is written unless every check passes.
 */
export async function saveSettings(deps: AdminDeps, input: unknown, accountId: string | null): Promise<SaveResult> {
  if (!(await deps.isAdmin())) return fail('NOT_ADMIN', []);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return fail('INVALID_INPUT', ['Settings must be an object.']);
  const raw = input as { projects?: unknown; spaceId?: unknown };
  const problems: string[] = [];

  const rawProjects = raw.projects ?? [];
  if (!Array.isArray(rawProjects)) return fail('INVALID_INPUT', ['projects must be a list of project keys.']);
  const projects: string[] = [];
  for (const p of rawProjects) {
    const key = normProjectKey(p);
    if (!key) problems.push(`"${String(p).slice(0, 40)}" is not a project key.`);
    else if (!projects.includes(key)) projects.push(key);
  }
  projects.sort();
  if (projects.length > MAX_PROJECTS) problems.push(`At most ${MAX_PROJECTS} projects (got ${projects.length}).`);

  let spaceId: string | null = null;
  if (raw.spaceId !== undefined && raw.spaceId !== null && raw.spaceId !== '') {
    const s = String(raw.spaceId).trim();
    if (!SPACE_ID.test(s)) problems.push('spaceId must be a Confluence space id (digits).');
    else spaceId = s;
  }
  if (problems.length) return fail('INVALID_INPUT', problems);

  if (projects.length) {
    const known = new Set((await deps.listProjects()).map((p) => p.key));
    const unknown = projects.filter((p) => !known.has(p));
    if (unknown.length) return fail('INVALID_INPUT', [`Project(s) not found or not visible to the app: ${unknown.join(', ')}.`]);
  }
  if (spaceId) {
    const spaces = await deps.listSpaces();
    if (!spaces.some((s) => s.id === spaceId)) return fail('INVALID_INPUT', [`Confluence space ${spaceId} not found or not visible to the app.`]);
  }

  const settings: AnchorSettings = { v: 1, projects, spaceId, updatedAt: deps.now(), updatedBy: accountId };
  await deps.kv.set(SETTINGS_KEY, settings);
  if (accountId) {
    // `updatedBy` is personal data. The settings are saved either way; a failed index write is logged.
    try {
      await noteAccount(deps.kv, accountId, SETTINGS_REF, settings.updatedAt!);
    } catch (e) {
      console.error(`Anchor settings saved, but the account index was not updated: ${safeDetail(message(e))}`);
    }
  }
  const where = spaceId ? `app storage and Confluence space ${spaceId}` : 'app storage only';
  return { ok: true, settings, summary: `Saved: ${projects.length} project(s); anchors go to ${where}.` };
}

// ---- anchor job ------------------------------------------------------------

/** Anchor page id per (space, project). Kept apart from the settings so the job never rewrites them. */
export function pageKey(spaceId: string, projectKey: string): string {
  return `p:${spaceId}:${projectKey}`;
}

export function anchorKey(projectKey: string, createdAt: number): string {
  return `a:${projectKey}:${String(createdAt).padStart(15, '0')}`;
}

/** Latest anchor per project (KVS key queries cannot sort newest first, so the job keeps a copy). */
export function latestKey(projectKey: string): string {
  return `l:${projectKey}`;
}

export interface AnchorJobDeps {
  kv: KeyValue;
  issuesOf: (projectKey: string) => Promise<{ issueId: string; issueKey: string }[]>;
  takeAnchor: (scope: string, issueIds: string[]) => Promise<Anchor>;
  /** Create (no pageId) or add a version to the anchor page; returns the page id. */
  publish: (opts: { spaceId: string; pageId?: string; projectKey: string; anchor: Anchor; issueKeys: Map<string, string> }) => Promise<string>;
}

export interface AnchorJobRow {
  projectKey: string;
  /** false = no anchor was taken for this project (see error); the other fields are empty. */
  taken: boolean;
  issues: number;
  root: string;
  storedAt: string; // KVS key of the stored anchor
  pageId: string | null;
  error: string | null; // when taken: a later step failed (latest copy, Confluence); the anchor is still stored in app storage
}

/**
 * Take one anchor per configured project. Each anchor is stored in app storage first;
 * a Confluence failure for one project is reported and does not stop the others.
 */
export async function runAnchorJob(deps: AnchorJobDeps): Promise<AnchorJobRow[]> {
  const settings = await loadSettings(deps.kv);
  const rows: AnchorJobRow[] = [];
  for (const projectKey of settings.projects) {
    // One project failing (Jira not answering, a chain over the read limit) must not stop the others.
    let issues: { issueId: string; issueKey: string }[];
    let anchor: Anchor;
    let storedAt: string;
    try {
      issues = await deps.issuesOf(projectKey);
      anchor = await deps.takeAnchor(`project:${projectKey}`, issues.map((i) => i.issueId));
      storedAt = anchorKey(projectKey, anchor.createdAt);
      await deps.kv.set(storedAt, anchor);
    } catch (e) {
      rows.push({ projectKey, taken: false, issues: 0, root: '', storedAt: '', pageId: null, error: `anchor not taken: ${message(e)}` });
      continue;
    }
    const row: AnchorJobRow = { projectKey, taken: true, issues: anchor.heads.length, root: anchor.root, storedAt, pageId: null, error: null };
    const problems: string[] = [];
    try {
      await deps.kv.set(latestKey(projectKey), anchor);
    } catch (e) {
      // The anchor is stored under its own key and is exported; only the "latest" copy the panel reads is behind.
      problems.push(`anchor stored, but the latest-anchor copy was not updated: ${message(e)}`);
    }
    if (settings.spaceId) {
      const pk = pageKey(settings.spaceId, projectKey);
      let known: string | undefined;
      try {
        known = await deps.kv.get<string>(pk);
        const pageId = await deps.publish({
          spaceId: settings.spaceId,
          pageId: known ?? undefined,
          projectKey,
          anchor,
          issueKeys: new Map(issues.map((i) => [i.issueId, i.issueKey])),
        });
        if (pageId !== known) await deps.kv.set(pk, pageId);
        row.pageId = pageId;
      } catch (e) {
        row.pageId = known ?? null;
        problems.push(message(e));
      }
    }
    row.error = problems.length ? problems.join('; ') : null;
    rows.push(row);
  }
  return rows;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** "Take an anchor now" from the admin page: same job, admins only. */
export async function runNow(deps: AdminDeps, job: AnchorJobDeps) {
  if (!(await deps.isAdmin())) return { ok: false as const, error: 'NOT_ADMIN' as const, summary: 'Only a Jira administrator can take an anchor.' };
  const rows = await runAnchorJob(job);
  const taken = rows.filter((r) => r.taken);
  const notTaken = rows.length - taken.length;
  const failed = taken.filter((r) => r.error).length;
  const summary = rows.length === 0
    ? 'No projects selected, so no anchor was taken.'
    : `Took ${taken.length} anchor(s)` +
      (failed ? `; ${failed} stored with a problem (Confluence or latest copy; see the rows)` : '') +
      (notTaken ? `; ${notTaken} project(s) failed, no anchor: ${rows.filter((r) => !r.taken).map((r) => r.projectKey).join(', ')}` : '') +
      '.';
  return { ok: true as const, rows, summary };
}

/** What the admin page shows on open. */
export async function adminView(deps: AdminDeps) {
  if (!(await deps.isAdmin())) return { ok: false as const, error: 'NOT_ADMIN' as const, summary: 'Only a Jira administrator can see these settings.' };
  const settings = await loadSettings(deps.kv);
  const [projects, spaces] = await Promise.all([deps.listProjects(), deps.listSpaces()]);
  const last: { projectKey: string; createdAt: number | null; issues: number; root: string | null; pageId: string | null }[] = [];
  for (const projectKey of settings.projects) {
    const a = (await deps.kv.get<Anchor>(latestKey(projectKey))) ?? null;
    const pageId = settings.spaceId ? ((await deps.kv.get<string>(pageKey(settings.spaceId, projectKey))) ?? null) : null;
    last.push({ projectKey, createdAt: a?.createdAt ?? null, issues: a?.heads.length ?? 0, root: a?.root ?? null, pageId });
  }
  return { ok: true as const, settings, projects, spaces, last, maxProjects: MAX_PROJECTS };
}
