import api, { route } from '@forge/api';
import type { JiraHistory } from './chain/reconcile';
import { errorSummary, safeDetail } from './logsafe';

export interface IssueRef {
  id: string;
  key: string;
  projectKey: string;
}

export async function getIssueRef(idOrKey: string): Promise<IssueRef | null> {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${idOrKey}?fields=project`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Jira issue ${idOrKey}: HTTP ${res.status}`);
  const j = (await res.json()) as { id: string; key: string; fields: { project: { key: string } } };
  return { id: String(j.id), key: j.key, projectKey: j.fields.project.key };
}

/**
 * All changelog records of an issue, oldest first (paged, 100 per request).
 * Refuses issues with more than `maxRecords` records instead of returning a
 * cut list, which the comparison would report as changes "missing from Jira".
 */
export async function getChangelog(issueId: string, maxRecords = 5000): Promise<JiraHistory[]> {
  const out: JiraHistory[] = [];
  let startAt = 0;
  for (;;) {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueId}/changelog?startAt=${startAt}&maxResults=100`);
    if (!res.ok) throw new Error(`Jira changelog ${issueId}: HTTP ${res.status}`);
    const page = (await res.json()) as { values: JiraHistory[]; isLast?: boolean; total?: number };
    out.push(...page.values);
    startAt += page.values.length;
    if (page.isLast || page.values.length === 0) break;
    if (out.length >= maxRecords) throw new Error(`Jira changelog ${issueId}: more than ${maxRecords} records; not compared`);
  }
  return out;
}

/** Projects the app can see (paged, 50 per request). Used by the admin page. */
export async function listProjects(max = 500): Promise<{ id: string; key: string; name: string }[]> {
  const out: { id: string; key: string; name: string }[] = [];
  let startAt = 0;
  for (;;) {
    const res = await api.asApp().requestJira(route`/rest/api/3/project/search?startAt=${startAt}&maxResults=50`);
    if (!res.ok) throw new Error(`Jira project search: HTTP ${res.status}`);
    const page = (await res.json()) as { values: { id: string; key: string; name: string }[]; isLast?: boolean };
    out.push(...page.values.map((p) => ({ id: String(p.id), key: p.key, name: p.name })));
    startAt += page.values.length;
    if (page.isLast || page.values.length === 0 || out.length >= max) break;
  }
  return out;
}

/**
 * Which of these issues the asking person can browse (Jira bulk permissions API,
 * the same request Forge's own authorize() helper sends). Made as the user: made
 * as the app with the caller's account id, Jira refuses it (HTTP 403). Throws
 * when Jira does not answer, so callers fail closed; the reason goes to the app log.
 */
export async function browsableIssueIds(accountId: string, issueIds: string[]): Promise<Set<string>> {
  return issuesWithPermission(accountId, issueIds, 'BROWSE_PROJECTS');
}

/**
 * Which of these issues the calling user has this project permission on. Made as the user without an
 * `accountId` in the body, so Jira checks the calling user itself: checking another account needs the
 * Administer Jira permission (Jira "Get bulk permissions"). `accountId` is the caller, used by the callers
 * to decide who asks; it is not sent.
 */
export async function issuesWithPermission(_accountId: string, issueIds: string[], permission: string): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < issueIds.length; i += 50) {
    const chunk = issueIds.slice(i, i + 50);
    let res;
    try {
      res = await api.asUser().requestJira(route`/rest/api/3/permissions/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ projectPermissions: [{ permissions: [permission], issues: chunk.map(Number) }] }),
      });
    } catch (e) {
      console.error(`Permission check as user failed: ${safeDetail(e instanceof Error ? `${e.name}: ${e.message}` : String(e))}`);
      throw new Error('Jira permission check could not be made as the asking user');
    }
    if (!res.ok) {
      let detail = '';
      try {
        detail = errorSummary(await res.text());
      } catch {
        // status alone is still reported
      }
      console.error(`Permission check as user: HTTP ${res.status} ${detail}`);
      throw new Error(`Jira permission check: HTTP ${res.status}`);
    }
    const j = (await res.json()) as { projectPermissions?: { permission: string; issues?: (number | string)[] }[] };
    for (const p of j.projectPermissions ?? []) if (p.permission === permission) for (const id of p.issues ?? []) out.add(String(id));
  }
  return out;
}

/** True when the signed-in user is a Jira administrator (checked as the user, not as the app). */
export async function currentUserIsAdmin(): Promise<boolean> {
  const res = await api.asUser().requestJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`);
  if (!res.ok) return false;
  const j = (await res.json()) as { permissions?: { ADMINISTER?: { havePermission?: boolean } } };
  return j.permissions?.ADMINISTER?.havePermission === true;
}
