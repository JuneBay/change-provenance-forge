import api, { route } from '@forge/api';
import type { Anchor } from './chain/anchor';
import { errorSummary } from './logsafe';

// Publish an anchor to a Confluence page. Confluence keeps every page version,
// so each anchor stays readable in the page history even if the app's own
// storage is later changed.

function escapeXml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export function anchorPageBody(anchor: Anchor, issueKeys: Map<string, string>): string {
  const rows = anchor.heads
    .map((h) => `<tr><td>${escapeXml(issueKeys.get(h.issueId) ?? h.issueId)}</td><td>${escapeXml(String(h.seq))}</td><td><code>${escapeXml(h.hash)}</code></td></tr>`)
    .join('');
  const json = JSON.stringify(anchor, null, 2);
  return [
    `<p>Anchor taken ${escapeXml(new Date(anchor.createdAt).toISOString())} for ${escapeXml(anchor.scope)}.</p>`,
    `<p>Root fingerprint: <code>${escapeXml(anchor.root)}</code></p>`,
    `<table><tbody><tr><th>Issue</th><th>Last entry</th><th>Fingerprint</th></tr>${rows}</tbody></table>`,
    `<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">json</ac:parameter>`,
    `<ac:plain-text-body><![CDATA[${json.replace(/]]>/g, ']]]]><![CDATA[>')}]]></ac:plain-text-body></ac:structured-macro>`,
  ].join('\n');
}

/** Error with the HTTP status and the start of the response body, so a failed run can be explained from the logs. */
async function httpError(step: string, res: { status: number; text(): Promise<string> }): Promise<Error> {
  let detail = '';
  try {
    detail = errorSummary(await res.text());
  } catch {
    // body not readable; the status alone is still reported
  }
  return new Error(`Confluence ${step}: HTTP ${res.status}${detail ? ` ${detail}` : ''}`);
}

/** Id of the current page with exactly this title in the space, if there is one. */
async function findPage(spaceId: string, title: string): Promise<string | undefined> {
  const res = await api.asApp().requestConfluence(route`/wiki/api/v2/pages?space-id=${spaceId}&title=${title}&status=current&limit=5`);
  if (!res.ok) throw await httpError('find page', res);
  const j = (await res.json()) as { results?: { id: string; title: string }[] };
  const hit = (j.results ?? []).find((p) => p.title === title);
  return hit ? String(hit.id) : undefined;
}

/**
 * Create the page on first use, then add a new version for every anchor. Returns the page id.
 * Without a known page id it first looks for the page by title, so a run whose page id was
 * not saved (or a second run that never saw it) adds a version instead of a second page.
 */
export async function publishAnchor(opts: { spaceId: string; pageId?: string; title: string; body: string }): Promise<string> {
  const pageId = opts.pageId ?? (await findPage(opts.spaceId, opts.title));
  if (!pageId) {
    const res = await api.asApp().requestConfluence(route`/wiki/api/v2/pages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ spaceId: opts.spaceId, status: 'current', title: opts.title, body: { representation: 'storage', value: opts.body } }),
    });
    if (!res.ok) throw await httpError('create page', res);
    return String(((await res.json()) as { id: string }).id);
  }
  const cur = await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${pageId}`);
  if (!cur.ok) throw await httpError('read page', cur);
  const version = ((await cur.json()) as { version: { number: number } }).version.number;
  const res = await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${pageId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      id: pageId,
      status: 'current',
      title: opts.title,
      body: { representation: 'storage', value: opts.body },
      version: { number: version + 1, message: 'New anchor' },
    }),
  });
  if (!res.ok) throw await httpError('update page', res);
  return pageId;
}

/** Confluence spaces the app can see (v2, cursor paging). Used by the admin page. */
export async function listSpaces(max = 500): Promise<{ id: string; key: string; name: string }[]> {
  const out: { id: string; key: string; name: string }[] = [];
  let cursor: string | undefined;
  do {
    const res = cursor
      ? await api.asApp().requestConfluence(route`/wiki/api/v2/spaces?limit=250&status=current&cursor=${cursor}`)
      : await api.asApp().requestConfluence(route`/wiki/api/v2/spaces?limit=250&status=current`);
    if (!res.ok) throw new Error(`Confluence spaces: HTTP ${res.status}`);
    const page = (await res.json()) as { results: { id: string; key: string; name: string }[]; _links?: { next?: string } };
    out.push(...page.results.map((s) => ({ id: String(s.id), key: s.key, name: s.name })));
    const next = page._links?.next;
    cursor = next ? (new URL(next, 'https://x.invalid').searchParams.get('cursor') ?? undefined) : undefined;
  } while (cursor && out.length < max);
  return out;
}
