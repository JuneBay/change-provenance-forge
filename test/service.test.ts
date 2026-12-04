import { test } from 'node:test';
import assert from 'node:assert/strict';
import { anchorNow, backfill, changesBy, exportBundle, fillInAs, issueStatus, MAX_BUNDLE_BYTES, onEvent, type Deps } from '../src/service';
import { verifyBundle } from '../src/chain/bundle';
import { readChain } from '../src/chain/ledger';
import type { JiraHistory } from '../src/chain/reconcile';
import { MemoryStore } from '../src/store/memory';
import { clock } from './helpers';

function fakeJira() {
  const histories = new Map<string, JiraHistory[]>();
  return {
    histories,
    getChangelog: async (issueId: string) => histories.get(issueId) ?? [],
  };
}

const item = (field: string, from: string | null, to: string) => ({ field, fieldtype: 'jira', fieldId: field, from: null, fromString: from, to: null, toString: to });

function updateEvent(issueId: string, changelogId: number, actor: string, items: unknown[], at: number) {
  return { eventType: 'avi:jira:updated:issue', timestamp: String(at), atlassianId: actor, issue: { id: issueId, key: 'QA-1' }, changelog: { id: String(changelogId), items } };
}

function setup(): { deps: Deps; jira: ReturnType<typeof fakeJira>; store: MemoryStore } {
  const store = new MemoryStore();
  const jira = fakeJira();
  return { deps: { store, now: clock(), getChangelog: jira.getChangelog }, jira, store };
}

test('live events build a chain that matches Jira history', async () => {
  const { deps, jira } = setup();
  const h: JiraHistory[] = [];
  const changes = [
    [101, 'acc-qa', [item('status', 'Open', 'In Review')]],
    [102, 'acc-lead', [item('priority', 'Medium', 'High'), item('assignee', 'Kim', 'Lee')]],
    [103, 'acc-qa', [item('status', 'In Review', 'Approved')]],
  ] as const;
  for (const [id, actor, items] of changes) {
    const at = 1_763_000_000_000 + id;
    await onEvent(deps, updateEvent('10001', id, actor, [...items], at));
    h.push({ id: String(id), created: new Date(at).toISOString(), author: { accountId: actor }, items: [...items] });
  }
  jira.histories.set('10001', h);
  const s = await issueStatus(deps, '10001');
  assert.equal(s.verify.ok, true);
  assert.equal(s.verify.entries, 3);
  assert.deepEqual(s.reconcile, { notWitnessed: [], missingFromJira: [], differs: [], matched: 3, redacted: 0 });
});

test('duplicate and unsupported events do not add entries', async () => {
  const { deps } = setup();
  const ev = updateEvent('10001', 201, 'acc-qa', [item('status', 'Open', 'Done')], 1);
  assert.equal((await onEvent(deps, ev) as { status: string }).status, 'appended');
  assert.equal((await onEvent(deps, ev) as { status: string }).status, 'duplicate');
  assert.deepEqual(await onEvent(deps, { eventType: 'avi:jira:viewed:issue', issue: { id: '10001' } }), { skipped: 'unsupported event avi:jira:viewed:issue' });
  assert.deepEqual(await onEvent(deps, { eventType: 'avi:jira:updated:issue' }), { skipped: 'no issue id' });
  assert.equal((await issueStatus(deps, '10001')).verify.entries, 1);
});

test('backfill adds history from before the app was installed, marked as reconciled', async () => {
  const { deps, jira } = setup();
  jira.histories.set('10001', [
    { id: '1', created: '2026-10-01T00:00:00.000Z', author: { accountId: 'acc-a' }, items: [item('status', 'Open', 'In Progress')] },
    { id: '2', created: '2026-10-02T00:00:00.000Z', author: { accountId: 'acc-b' }, items: [item('status', 'In Progress', 'Done')] },
  ]);
  const before = await issueStatus(deps, '10001');
  assert.deepEqual(before.reconcile.notWitnessed, ['1', '2']);
  const r = await backfill(deps, '10001');
  assert.equal(r.appended, 2);
  const after = await issueStatus(deps, '10001');
  assert.equal(after.verify.ok, true);
  assert.equal(after.reconcile.matched, 2);
  assert.ok(after.lastEntries.every((e) => e.source === 'reconcile'));
  assert.equal((await backfill(deps, '10001')).appended, 0, 'running it again adds nothing');
});

test('who-changed answer can be filtered by field', async () => {
  const { deps } = setup();
  await onEvent(deps, updateEvent('10001', 301, 'acc-qa', [item('status', 'Open', 'Done')], 1_763_000_000_000));
  await onEvent(deps, updateEvent('10001', 302, 'acc-lead', [item('priority', 'Low', 'High'), item('status', 'Done', 'Open')], 1_763_000_100_000));
  const all = await changesBy(deps, '10001');
  assert.equal(all.length, 2);
  const prio = await changesBy(deps, '10001', 'Priority');
  assert.equal(prio.length, 1);
  assert.equal(prio[0]!.actor, 'acc-lead');
  assert.deepEqual(prio[0]!.changes.map((c) => c.field), ['priority'], 'other fields in the same change are left out');
  assert.equal(prio[0]!.at, '2025-11-13T02:15:00.000Z');
});

test('exported bundle with anchor verifies, and a later edit in storage is caught', async () => {
  const { deps, store } = setup();
  for (let i = 0; i < 3; i++) await onEvent(deps, updateEvent('10001', 400 + i, 'acc-qa', [item('status', String(i), String(i + 1))], 1_763_000_000_000 + i));
  await onEvent(deps, updateEvent('10002', 500, 'acc-qa', [item('status', 'a', 'b')], 1_763_000_000_000));
  const anchor = await anchorNow(deps, 'project:QA', ['10001', '10002', '10003']);
  assert.equal(anchor.heads.length, 2, 'issues without a chain are left out');
  const ids = [{ issueId: '10001', issueKey: 'QA-1' }, { issueId: '10002', issueKey: 'QA-2' }];
  assert.equal(verifyBundle(await exportBundle(deps, 'example', ids, [anchor])).ok, true);

  store.tamper('10002', 1, (e) => (e.actor = 'acc-mallory'));
  const report = verifyBundle(await exportBundle(deps, 'example', ids, [anchor]));
  assert.equal(report.ok, false);
  assert.equal(report.issues[1]!.reason, 'HASH_MISMATCH');
});

test('export: a bundle over the size limit is refused with its size, not cut', async () => {
  const { deps } = setup();
  await onEvent(deps, updateEvent('10001', 1, 'acc-qa', [item('status', 'Open', 'Done')], 1_763_000_000_000));
  const heads = Array.from({ length: 20_000 }, (_, i) => ({ issueId: String(20_000 + i), seq: 1, hash: 'a'.repeat(64) }));
  const big = { v: 1 as const, createdAt: 1, scope: 'project:QA', heads, root: 'b'.repeat(64) };
  await assert.rejects(
    exportBundle(deps, 'example.atlassian.net', [{ issueId: '10001', issueKey: 'QA-1' }], [big]),
    (e: Error) => /^The evidence bundle would be \d+ bytes, more than the 2000000 bytes the panel can hand out \(1 entries, 1 anchors\)$/.test(e.message),
  );
  assert.equal(MAX_BUNDLE_BYTES, 2_000_000);
});

test('export: the size limit counts UTF-8 bytes, so a bundle of Korean text under 2,000,000 characters is refused', async () => {
  const { deps } = setup();
  const long = '하'.repeat(1990);
  for (let i = 0; i < 200; i++) await onEvent(deps, updateEvent('10001', 500 + i, 'acc-qa', [item('summary', long, `${long}${i}`)], 1_763_000_000_000 + i));
  let size = 0;
  await assert.rejects(exportBundle(deps, 'example.atlassian.net', [{ issueId: '10001', issueKey: 'QA-1' }], []), (e: Error) => {
    size = Number(/would be (\d+) bytes/.exec(e.message)?.[1]);
    return true;
  });
  assert.ok(size > MAX_BUNDLE_BYTES);
  // The same bundle measured in characters is under the limit.
  const { entries, head } = await readChain(deps.store, '10001');
  const text = JSON.stringify({ format: 'issue-provenance-bundle', v: 1, exportedAt: 0, site: 'example.atlassian.net', issues: [{ issueId: '10001', issueKey: 'QA-1', head, entries }], anchors: [] }, null, 2);
  assert.ok(text.length < MAX_BUNDLE_BYTES, `${text.length} characters`);
});

test('Fill in from the panel runs only for an account with EDIT_ISSUES, and asks Jira for exactly that', async () => {
  const { deps, jira } = setup();
  jira.histories.set('10001', [{ id: '9', created: '2026-01-01T00:00:00.000Z', author: { accountId: 'acc-a' }, items: [item('status', 'Open', 'Done')] }]);
  const asked: string[] = [];
  const check = async (acc: string, ids: string[], perm: string) => {
    asked.push(`${acc}:${ids.join(',')}:${perm}`);
    return new Set(acc === 'editor' ? ids : []);
  };
  await assert.rejects(fillInAs(deps, check, 'viewer', '10001'), /Only people who can edit this issue/);
  await assert.rejects(fillInAs(deps, check, null, '10001'), /Only people who can edit this issue/);
  assert.equal((await issueStatus(deps, '10001')).verify.entries, 0, 'nothing written');
  const r = await fillInAs(deps, check, 'editor', '10001');
  assert.equal(r.appended, 1);
  assert.deepEqual(asked, ['viewer:10001:EDIT_ISSUES', 'editor:10001:EDIT_ISSUES']);
});
