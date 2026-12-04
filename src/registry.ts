// Issue registry: x:<projectKey>:<issueId> → issue key, so the anchor job and the
// project summary know which chains exist. Written only when missing or changed,
// so opening the issue panel does not cost a KVS write each time.

import type { KeyValue } from './admin';

export function registryKey(projectKey: string, issueId: string): string {
  return `x:${projectKey}:${issueId}`;
}

/** Project key of an issue key ("SALES-11" → "SALES"); null if it does not look like one. */
export function projectKeyOf(issueKey: string): string | null {
  const m = /^([A-Z][A-Z0-9_]*)-[1-9][0-9]*$/.exec(issueKey);
  return m ? m[1]! : null;
}

/** Returns true when it wrote. */
export async function registerIssue(kv: KeyValue, projectKey: string, issueId: string, issueKey: string): Promise<boolean> {
  const key = registryKey(projectKey, issueId);
  if ((await kv.get<string>(key)) === issueKey) return false;
  await kv.set(key, issueKey);
  return true;
}
