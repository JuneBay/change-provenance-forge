/**
 * The start of an HTTP error body, made safe for the app log: whitespace
 * collapsed, e-mail addresses and anything shaped like an Atlassian account id
 * replaced, cut to `max` characters. Error bodies can quote the request.
 */
export function safeDetail(text: string, max = 100): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/qm:[0-9a-f-]{36}:[0-9a-f-]+/gi, '<account>')
    .replace(/\b[0-9]+:[0-9a-f-]{36}/gi, '<account>')
    .replace(/\b[0-9a-f]{24}\b/gi, '<account>')
    .slice(0, max);
}

/**
 * What of an error body goes to the log: the error codes when the body is JSON
 * with codes (Confluence `errors[].code`, `errorType`), the field names of a
 * Jira `errors` object, a count of `errorMessages`, otherwise at most 100
 * characters through safeDetail. Messages are left out; they can quote input.
 */
export function errorSummary(text: string): string {
  try {
    const j = JSON.parse(text) as { errors?: unknown; errorType?: unknown; errorMessages?: unknown[] };
    // Jira answers `errors` as an object of field → message: only the field names are logged.
    if (j.errors && typeof j.errors === 'object' && !Array.isArray(j.errors) && Object.keys(j.errors).length) {
      const n = Array.isArray(j.errorMessages) ? j.errorMessages.length : 0;
      return safeDetail(`errors in ${Object.keys(j.errors).join(', ')}${n ? `; ${n} error message(s)` : ''}`);
    }
    const codes = [
      ...(Array.isArray(j.errors) ? (j.errors as { code?: unknown }[]).map((e) => e?.code).filter((c): c is string => typeof c === 'string') : []),
      ...(typeof j.errorType === 'string' ? [j.errorType] : []),
    ];
    if (codes.length) return safeDetail(codes.join(', '));
    if (Array.isArray(j.errorMessages)) return `${j.errorMessages.length} error message(s)`;
  } catch {
    // not JSON
  }
  return safeDetail(text);
}
