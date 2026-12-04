// Who may see and do what: the Rovo actions and the panel's Fill in.
//
// The actions read Jira and app storage as the app, so on their own they would
// show any issue's record to anyone who can talk to the agent. Before answering,
// they ask Jira which of the issues the asking person can browse, and drop the
// rest — answering exactly as if those issues did not exist. Fill in writes to
// the record, so it needs EDIT_ISSUES. The Jira calls are injected (jira.ts).

/** Returns the subset of `issueIds` the account can browse. Throws if Jira cannot say. */
export type BrowseCheck = (accountId: string, issueIds: string[]) => Promise<Set<string>>;

const ACCOUNT_ID = /^[A-Za-z0-9:_-]{1,128}$/;

/**
 * The asking person's account id, from the context the platform passes to the
 * function as its second argument: `principal.accountId` (the Forge "Function
 * arguments" reference), or a top-level `accountId` (the form @forge/resolver
 * gives resolvers). Nothing in the payload is used: the agent supplies the
 * inputs that travel in it.
 */
export function callerOf(_payload: unknown, context: unknown): string | null {
  if (!context || typeof context !== 'object') return null;
  const c = context as { principal?: { accountId?: unknown } | null; accountId?: unknown };
  const id = c.principal && typeof c.principal === 'object' ? (c.principal.accountId ?? c.accountId) : c.accountId;
  return typeof id === 'string' && ACCOUNT_ID.test(id) ? id : null;
}

/** For the log when no caller was found: the context's top-level key names only, no values. */
export function contextShape(context: unknown): string {
  if (!context || typeof context !== 'object') return typeof context;
  return `{${Object.keys(context).sort().join(', ')}}`;
}

export type PermissionCheck = (accountId: string, issueIds: string[], permission: string) => Promise<Set<string>>;

/** Fill in writes to an issue's record: only someone with EDIT_ISSUES on that issue may start it. */
export async function mayFillIn(
  check: PermissionCheck,
  caller: string | null,
  issueId: string,
): Promise<boolean> {
  if (!caller) return false;
  return (await check(caller, [issueId], 'EDIT_ISSUES')).has(issueId);
}

/** Keep only the issues the account can browse, in the original order. */
export async function onlyVisible<T extends { issueId: string }>(check: BrowseCheck, accountId: string, issues: T[]): Promise<T[]> {
  if (issues.length === 0) return [];
  const ok = await check(accountId, issues.map((i) => i.issueId));
  return issues.filter((i) => ok.has(i.issueId));
}
