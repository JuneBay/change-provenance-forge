// Anchor check in the panel and Rovo, stale duplicate guards, issue
// registration, who the caller is and what they may see, chain size limit.
import type { Entry } from '../src/chain/types';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendEntry, readChain, STALE_CLAIM_MS } from '../src/chain/ledger';
import { hashEntry } from '../src/chain/entry';
import { makeAnchor, type Anchor } from '../src/chain/anchor';
import { issueStatus, anchorNow, type Deps } from '../src/service';
import { projectSummary, verifyIssue } from '../src/rovo';
import { callerOf, contextShape, onlyVisible } from '../src/access';
import { projectKeyOf } from '../src/registry';
import { MemoryStore } from '../src/store/memory';
import { clock, draft } from './helpers';

async function setup(entries = 3) {
  const store = new MemoryStore();
  const now = clock();
  for (let i = 0; i < entries; i++) await appendEntry(store, '10011', draft(), { now });
  let latest: Anchor | undefined;
  const deps: Deps = { store, now, getChangelog: async () => [], latestAnchor: async (p) => (p === 'SALES' ? latest : undefined) };
  return { store, deps, setLatest: (a: Anchor | undefined) => (latest = a) };
}

/** Rewrite one entry in storage and recompute every fingerprint after it (storage access, no anchor access). */
function rewrite(store: MemoryStore, issueId: string, seq: number, actor: string) {
  const all = [...store.entries.values()].filter((e) => e.issueId === issueId).sort((a, b) => a.seq - b.seq) as Entry[];
  all[seq - 1]!.actor = actor;
  for (let i = seq - 1; i < all.length; i++) {
    if (i > 0) all[i]!.prev = all[i - 1]!.hash;
    all[i]!.hash = hashEntry(all[i]!);
  }
  const last = all.at(-1)!;
  store.forceHead(issueId, { seq: last.seq, hash: last.hash });
}

test('panel status: a chain rewritten in storage after an anchor is not "intact"', async () => {
  const { store, deps, setLatest } = await setup();
  setLatest(await anchorNow(deps, 'project:SALES', ['10011']));
  const before = await issueStatus(deps, '10011', 20, 'SALES');
  assert.equal(before.intact, true);
  assert.equal(before.anchor.covers, true);

  rewrite(store, '10011', 2, 'acc-mallory');
  const after = await issueStatus(deps, '10011', 20, 'SALES');
  assert.equal(after.verify.ok, true, 'the chain alone looks intact');
  assert.equal(after.intact, false);
  assert.deepEqual(after.anchor.problems, [{ issueId: '10011', problem: 'ANCHORED_ENTRY_CHANGED', seq: 3 }]);
});

test('panel status: without a project the anchor is reported as not checked', async () => {
  const { deps, setLatest } = await setup();
  setLatest(await anchorNow(deps, 'project:SALES', ['10011']));
  const s = await issueStatus(deps, '10011');
  assert.equal(s.anchor.checked, false);
  assert.equal(s.intact, true);
});

test('Rovo verify-issue: reports the anchor mismatch and counts it as broken in the project summary', async () => {
  const { store, deps, setLatest } = await setup();
  const a = await anchorNow(deps, 'project:SALES', ['10011']);
  setLatest(a);
  const ok = await verifyIssue(deps, '10011', 'SALES-11', 'SALES');
  assert.match(ok.summary, /^SALES-11: change record intact \(3 entries\)\. Matches the latest anchor \(/);
  assert.equal(ok.anchor.covers, true);

  rewrite(store, '10011', 1, 'acc-mallory');
  const bad = await verifyIssue(deps, '10011', 'SALES-11', 'SALES');
  assert.equal(bad.record.intact, false);
  assert.equal(bad.record.reason, 'ANCHORED_ENTRY_CHANGED');
  assert.equal(bad.record.firstBrokenEntry, 3);
  assert.match(bad.summary, /does NOT match the anchor taken .* at entry 3/);

  const sum = await projectSummary(deps, 'SALES', [{ issueId: '10011', issueKey: 'SALES-11' }]);
  assert.equal(sum.intact, 0);
  assert.deepEqual(sum.broken, [{ issueKey: 'SALES-11', firstBrokenEntry: 3, reason: 'ANCHORED_ENTRY_CHANGED' }]);
});

test('Rovo verify-issue: says plainly when no anchor covers the issue', async () => {
  const { deps, setLatest } = await setup();
  assert.match((await verifyIssue(deps, '10011', 'SALES-11', 'SALES')).summary, /No anchor has been taken for this project yet\./);
  setLatest(makeAnchor('project:SALES', [], 1_763_200_000_000));
  assert.match((await verifyIssue(deps, '10011', 'SALES-11', 'SALES')).summary, /Not yet covered by an anchor \(latest 2025-11-15T09:46:40\.000Z\)\./);
});

test('duplicate guard: a claim left by a writer that stopped is taken over only after it goes stale', async () => {
  const store = new MemoryStore();
  let t = 1_763_100_000_000;
  const now = () => t;
  const d = draft({ dedupeKey: 'cl.31337' });
  // A writer claimed the key and stopped before writing anything.
  assert.notEqual(await store.claimDedupe('10011', 'cl.31337', t, STALE_CLAIM_MS), null);

  t += STALE_CLAIM_MS; // not yet stale
  assert.equal((await appendEntry(store, '10011', d, { now })).status, 'duplicate');
  t += 1; // stale now
  const r = await appendEntry(store, '10011', d, { now });
  assert.equal(r.status, 'appended');
  t += 10 * STALE_CLAIM_MS; // once written, the claim blocks redeliveries for good
  assert.equal((await appendEntry(store, '10011', d, { now })).status, 'duplicate');
  assert.equal((await readChain(store, '10011')).entries.length, 1);
});

test('duplicate guard: a finished claim is marked done right after the entry is written', async () => {
  const store = new MemoryStore();
  await appendEntry(store, '10011', draft({ dedupeKey: 'cl.1' }));
  assert.deepEqual([...store.dedupe.values()].map((c) => c.done), [true]);
});

test('caller: account id comes from the platform context, never from inputs; bad values are refused', () => {
  assert.equal(callerOf({ issueKey: 'QA-1' }, { accountId: '712020:abc-1' }), '712020:abc-1');
  assert.equal(callerOf({}, { principal: { accountId: '5b10ac8d82e05b22cc7d4ef5' }, installContext: 'ari:x' }), '5b10ac8d82e05b22cc7d4ef5', 'the Function arguments shape');
  assert.equal(callerOf({}, { principal: { accountId: '5b10ac8d82e05b22cc7d4ef5' }, accountId: '712020:abc-1' }), '5b10ac8d82e05b22cc7d4ef5', 'principal first');
  assert.equal(callerOf({}, { principal: {}, accountId: '712020:abc-1' }), '712020:abc-1');
  assert.equal(callerOf({ principal: { accountId: '5b10ac8d82e05b22cc7d4ef5' } }, {}), null, 'a principal in the payload is not used');
  assert.equal(callerOf({}, { principal: { accountId: 'a b' } }), null);
  assert.equal(contextShape({ principal: { accountId: 'secret' }, installContext: 'ari:x' }), '{installContext, principal}', 'key names only, no values');
  assert.equal(contextShape(undefined), 'undefined');
  assert.equal(callerOf({ issueKey: 'QA-1', context: { accountId: '5b10ac8d82e05b22cc7d4ef5' } }, undefined), null, 'nothing in the payload is used');
  assert.equal(
    callerOf({ context: { accountId: '5b10ac8d82e05b22cc7d4ef5' } }, { accountId: '712020:abc-1' }),
    '712020:abc-1',
    'the function context wins over anything in the payload',
  );
  assert.equal(callerOf({ accountId: 'acc-x' }, undefined), null, 'a top-level input is not the caller');
  for (const bad of ['', 'a b', 'x'.repeat(129), 42, null]) assert.equal(callerOf({}, { accountId: bad }), null, String(bad));
});

test('caller: only browsable issues are kept; a failed permission check shows nothing', async () => {
  const issues = [{ issueId: '1', issueKey: 'QA-1' }, { issueId: '2', issueKey: 'QA-2' }, { issueId: '3', issueKey: 'QA-3' }];
  const seen: string[][] = [];
  const check = async (acc: string, ids: string[]) => {
    seen.push([acc, ...ids]);
    return new Set(['3', '1', '99']);
  };
  assert.deepEqual((await onlyVisible(check, 'acc-a', issues)).map((i) => i.issueKey), ['QA-1', 'QA-3']);
  assert.deepEqual(seen, [['acc-a', '1', '2', '3']]);
  assert.deepEqual(await onlyVisible(check, 'acc-a', []), []);
  await assert.rejects(onlyVisible(async () => { throw new Error('HTTP 403'); }, 'acc-a', issues), /HTTP 403/);
});

test('registry: project key is read from the issue key', () => {
  assert.equal(projectKeyOf('SALES-11'), 'SALES');
  assert.equal(projectKeyOf('QA_OPS-7'), 'QA_OPS');
  for (const bad of ['SALES', 'sales-1', 'SALES-0', '-1', 'A-B-1']) assert.equal(projectKeyOf(bad), null, bad);
});

test('size limit: a chain longer than the read limit is refused, not cut short', async () => {
  const store = new MemoryStore();
  for (let i = 0; i < 4; i++) await appendEntry(store, '10011', draft());
  assert.equal((await readChain(store, '10011', 4)).entries.length, 4);
  await assert.rejects(readChain(store, '10011', 3), /more than 3 entries/);
});
