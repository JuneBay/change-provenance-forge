import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callerUnknown, normIssueKey, normProjectKey, projectSummary, verifyIssue, whoChanged, MAX_ENTRIES } from '../src/rovo';
import { onEvent, backfill, type Deps } from '../src/service';
import type { JiraHistory } from '../src/chain/reconcile';
import { MemoryStore } from '../src/store/memory';
import { clock } from './helpers';

const item = (field: string, from: string, to: string) => ({ field, fieldId: field, from: null, fromString: from, to: null, toString: to });
const T0 = Date.UTC(2026, 10, 19, 1, 0, 0);

function setup() {
  const store = new MemoryStore();
  const histories = new Map<string, JiraHistory[]>();
  const deps: Deps = { store, now: clock(T0 + 10_000_000), getChangelog: async (id) => histories.get(id) ?? [] };
  async function change(issueId: string, clId: number, actor: string, items: ReturnType<typeof item>[], at: number, live = true) {
    const h = histories.get(issueId) ?? [];
    h.push({ id: String(clId), created: new Date(at).toISOString(), author: { accountId: actor }, items });
    histories.set(issueId, h);
    if (live) await onEvent(deps, { eventType: 'avi:jira:updated:issue', timestamp: String(at), atlassianId: actor, issue: { id: issueId }, changelog: { id: String(clId), items } });
  }
  return { store, histories, deps, change };
}

test('issue and project keys are normalised and validated', () => {
  assert.equal(normIssueKey(' qa-12 '), 'QA-12');
  assert.equal(normIssueKey('QA_OPS-7'), 'QA_OPS-7');
  for (const bad of ['QA', '12-QA', 'QA-0', 'QA-', 'Q A-1', 'QA-1; DROP', '', null, 12, undefined]) assert.equal(normIssueKey(bad), null, String(bad));
  assert.equal(normProjectKey('qa'), 'QA');
  assert.equal(normProjectKey('QA-1'), null);
});

test('verify-issue: intact record that matches Jira gives a one-line summary with counts', async () => {
  const { deps, change } = setup();
  await change('1', 11, 'acc-a', [item('status', 'Open', 'Done')], T0);
  await change('1', 12, 'acc-b', [item('priority', 'Low', 'High')], T0 + 60_000);
  const out = await verifyIssue(deps, '1', 'QA-1');
  assert.equal(out.summary, 'QA-1: change record intact (2 entries). Matches Jira history (2 changes).');
  assert.deepEqual(out.record, { intact: true, entries: 2, firstBrokenEntry: null, reason: null, reasonText: null });
});

test('verify-issue: broken record and Jira differences are both in the summary', async () => {
  const { deps, change, store } = setup();
  await change('1', 11, 'acc-a', [item('status', 'Open', 'Done')], T0);
  await change('1', 12, 'acc-b', [item('priority', 'Low', 'High')], T0 + 1);
  await change('1', 13, 'acc-c', [item('labels', '', 'audit')], T0 + 2, false);
  store.tamper('1', 2, (e) => (e.actor = 'acc-x'));
  const out = await verifyIssue(deps, '1', 'QA-1');
  assert.equal(out.record.intact, false);
  assert.equal(out.record.firstBrokenEntry, 2);
  assert.equal(out.record.reason, 'HASH_MISMATCH');
  assert.match(out.summary, /^QA-1: change record BROKEN at entry 2 of 2 — Entry content does not match its fingerprint/);
  assert.match(out.summary, /Compared with Jira history: 2 match, 1 in Jira history but not recorded live\.$/);
  assert.deepEqual(out.comparedWithJira.notRecordedLive, ['13']);
});

test('who-changed: newest first, one row per field, filter and limit', async () => {
  const { deps, change } = setup();
  await change('1', 21, 'acc-a', [item('status', 'Open', 'In Review')], T0);
  await change('1', 22, 'acc-b', [item('priority', 'Low', 'High'), item('status', 'In Review', 'Open')], T0 + 60_000);
  await change('1', 23, 'acc-c', [item('status', 'Open', 'Done')], T0 + 120_000);

  const all = await whoChanged(deps, '1', 'QA-1', undefined, undefined);
  assert.ok(all.ok);
  assert.equal(all.total, 4, 'entry 22 changed two fields → two rows');
  assert.deepEqual(all.changes.map((c) => [c.entry, c.field]), [[3, 'status'], [2, 'status'], [2, 'priority'], [1, 'status']]);

  const st = await whoChanged(deps, '1', 'QA-1', 'Status', 2);
  assert.ok(st.ok);
  assert.equal(st.total, 3);
  assert.equal(st.shown, 2);
  assert.equal(st.summary, 'QA-1: 3 recorded change(s) to "Status"; latest 2026-11-19T01:02:00.000Z by acc-c; showing newest 2.');
  assert.deepEqual(st.changes[0], { entry: 3, at: '2026-11-19T01:02:00.000Z', account: 'acc-c', recorded: 'live', field: 'status', from: 'Open', to: 'Done' });

  const none = await whoChanged(deps, '1', 'QA-1', 'duedate', undefined);
  assert.ok(none.ok);
  assert.equal(none.summary, 'QA-1: no recorded changes to "duedate".');
});

test('who-changed: bad inputs are refused, large limits are capped', async () => {
  const { deps, change } = setup();
  for (let i = 0; i < 60; i++) await change('1', 100 + i, 'acc-a', [item('status', String(i), String(i + 1))], T0 + i);
  for (const bad of [0, -1, 2.5, 'abc']) {
    const r = await whoChanged(deps, '1', 'QA-1', undefined, bad);
    assert.equal(r.ok, false, String(bad));
    assert.equal(!r.ok && r.error, 'INVALID_INPUT');
  }
  assert.equal((await whoChanged(deps, '1', 'QA-1', 'x'.repeat(101), undefined)).ok, false);
  const big = await whoChanged(deps, '1', 'QA-1', undefined, 1000);
  assert.ok(big.ok);
  assert.equal(big.shown, MAX_ENTRIES);
  assert.equal(big.total, 60);
  const asText = await whoChanged(deps, '1', 'QA-1', undefined, '5');
  assert.ok(asText.ok);
  assert.equal(asText.shown, 5, 'a numeric string is accepted');
});

test('who-changed: entries learned from Jira history are labelled as such', async () => {
  const { deps, change } = setup();
  await change('1', 31, 'acc-a', [item('status', 'Open', 'Done')], T0, false);
  await backfill(deps, '1');
  const out = await whoChanged(deps, '1', 'QA-1', undefined, undefined);
  assert.ok(out.ok);
  assert.equal(out.changes[0]!.recorded, 'from Jira history');
});

test('who-changed: entries without field changes (comments) still appear', async () => {
  const { deps } = setup();
  await onEvent(deps, { eventType: 'avi:jira:commented:issue', timestamp: String(T0), atlassianId: 'acc-a', issue: { id: '1' }, comment: { id: '9' } });
  const out = await whoChanged(deps, '1', 'QA-1', undefined, undefined);
  assert.ok(out.ok);
  assert.deepEqual(out.changes.map((c) => c.field), ['comment_written']);
});

test('project-summary: lists broken and differing issues, sorted, capped at 50', async () => {
  const { deps, change, store } = setup();
  const issues = [];
  for (let n = 1; n <= 55; n++) {
    const id = String(1000 + n);
    await change(id, 5000 + n, 'acc-a', [item('status', 'Open', 'Done')], T0 + n);
    issues.push({ issueId: id, issueKey: `QA-${n}` });
  }
  store.tamper('1002', 1, (e) => (e.eventAt += 1)); // QA-2 broken
  await change('1010', 9010, 'acc-b', [item('status', 'Done', 'Open')], T0 + 999, false); // QA-10 differs
  const out = await projectSummary(deps, 'QA', issues.reverse());
  assert.equal(out.tracked, 55);
  assert.equal(out.checked, 50);
  assert.deepEqual(out.broken, [{ issueKey: 'QA-2', firstBrokenEntry: 1, reason: 'HASH_MISMATCH' }]);
  assert.deepEqual(out.differsFromJira, [{ issueKey: 'QA-10', notRecordedLive: 1, missingFromJira: 0, differentValues: 0 }]);
  assert.equal(out.intact, 49);
  assert.equal(out.summary, 'QA: checked 50 issue(s) (first 50 of 55 tracked issues); 49 intact, 1 broken (QA-2); 1 differ from Jira history.');
});

test('unknown asking account: one sentence, no "no issue was not found"', () => {
  const r = callerUnknown();
  assert.deepEqual(r, { ok: false, error: 'NOT_FOUND', summary: 'The asking account could not be identified, so the app answers as if nothing was found.' });
  assert.ok(!/no issue was not/.test(r.summary));
});
