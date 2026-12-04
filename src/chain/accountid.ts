/**
 * Atlassian account id forms: 24 hex digits, the older "<digits>:<uuid>", and
 * "qm:<uuid>:<hex>" (customer accounts), in either letter case.
 */
const ACCOUNT_ID_FORMS = [/^[0-9a-f]{24}$/i, /^[0-9]+:[0-9a-f-]{36}$/i, /^qm:[0-9a-f-]{36}:[0-9a-f-]{1,64}$/i];

export function looksLikeAccountId(v: unknown): boolean {
  return typeof v === 'string' && ACCOUNT_ID_FORMS.some((re) => re.test(v));
}

/**
 * The account ids in the `from`/`to` value of a user field: the value itself
 * when it is one id, or every part of a list value "[id1, id2]" (multi-user
 * fields) when every part is an id. Empty for anything else.
 */
export function accountIdsIn(v: unknown): string[] {
  if (typeof v !== 'string') return [];
  const text: string = v;
  if (looksLikeAccountId(text)) return [text];
  const m = /^\[(.*)\]$/.exec(text.trim());
  if (!m) return [];
  const parts = m[1]!.split(',').map((p) => p.trim()).filter((p) => p !== '');
  return parts.length > 0 && parts.every(looksLikeAccountId) ? parts : [];
}

export const sameAccount = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Atlassian's placeholder for an account it cannot name. The privacy guide asks apps not to
 * retrieve or store personal data for it, so it is never indexed or reported.
 */
export const UNKNOWN_ACCOUNT = 'unknown';
export const isUnknownAccount = (id: string) => id.toLowerCase() === UNKNOWN_ACCOUNT;
