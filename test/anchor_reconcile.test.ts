import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendEntry, readChain } from '../src/chain/ledger';
import { checkAnchor, makeAnchor } from '../src/chain/anchor';
import { buildEntry } from '../src/chain/entry';
import { ZERO_HASH } from '../src/chain/hash';
import { draftsForUnwitnessed, reconcile, type JiraHistory } from '../src/chain/reconcile';
import { draftFromEvent } from '../src/chain/events';
import { verifyChain } from '../src/chain/verify';
import { MemoryStore } from '../src/store/memory';
import type { Entry } from '../src/chain/types';
import { clock, draft } from './helpers';

async function seed(store: MemoryStore, issueId: string, n: number) {
  const now = clock();
  for (let i = 0; i < n; i++) await appendEntry(store, issueId, draft(), { now });
  return (await readChain(store, issueId)).entries;
}

test('a fully rebuilt chain passes on its own but fails the anchor taken earlier', async () => {
  const store = new MemoryStore();
  const original = await seed(store, '10001', 4);
  const anchor = makeAnchor('project:DEMO', [{ issueId: '10001', seq: 4, hash: original[3]!.hash }], 1);

  // Someone with storage access rewrites entry 2 and recomputes every fingerprint after it.
  const rebuilt: Entry[] = [];
  let prev = ZERO_HASH;
  for (const e of original) {
    const d = { ...(e as Entry), dedupeKey: null, actor: e.seq === 2 ? 'acc-mallory' : (e as Entry).actor };
    const re = buildEntry(e.issueId, e.seq, prev, d, e.recordedAt);
    rebuilt.push(re);
    prev = re.hash;
  }
  assert.equal(verifyChain('10001', rebuilt).ok, true, 'self-consistent on its own');
  const problems = checkAnchor(anchor, new Map([['10001', rebuilt]]));
  assert.deepEqual(problems, [{ issueId: '10001', problem: 'ANCHORED_ENTRY_CHANGED', seq: 4 }]);
});

test('entries cut off after an anchor are caught', async () => {
  const store = new MemoryStore();
  const entries = await seed(store, '10001', 4);
  const anchor = makeAnchor('p', [{ issueId: '10001', seq: 4, hash: entries[3]!.hash }], 1);
  const problems = checkAnchor(anchor, new Map([['10001', entries.slice(0, 2)]]));
  assert.deepEqual(problems, [{ issueId: '10001', problem: 'ANCHORED_ENTRY_MISSING', seq: 4 }]);
});

test('entries added after an anchor are fine', async () => {
  const store = new MemoryStore();
  const entries = await seed(store, '10001', 2);
  const anchor = makeAnchor('p', [{ issueId: '10001', seq: 2, hash: entries[1]!.hash }], 1);
  const more = await seed(store, '10001', 3);
  assert.equal(more.length, 5);
  assert.deepEqual(checkAnchor(anchor, new Map([['10001', more]])), []);
});

test('an edited anchor (root no longer matches its heads) is caught', async () => {
  const store = new MemoryStore();
  const entries = await seed(store, '10001', 2);
  const anchor = makeAnchor('p', [{ issueId: '10001', seq: 2, hash: entries[1]!.hash }], 1);
  anchor.heads[0]!.seq = 1;
  anchor.heads[0]!.hash = entries[0]!.hash;
  const problems = checkAnchor(anchor, new Map([['10001', entries]]));
  assert.equal(problems[0]!.problem, 'ROOT_MISMATCH');
});

test('anchor root does not depend on the order heads are listed', () => {
  const h = [
    { issueId: 'B', seq: 1, hash: 'a'.repeat(64) },
    { issueId: 'A', seq: 2, hash: 'b'.repeat(64) },
  ];
  assert.equal(makeAnchor('p', h, 1).root, makeAnchor('p', [...h].reverse(), 1).root);
  assert.throws(() => makeAnchor('p', [h[0]!, h[0]!], 1), /twice/);
});

// --- reconciliation with Jira's own history -------------------------------

const hist = (id: number, to: string, created = 1_763_000_000_000 + id): JiraHistory => ({
  id: String(id),
  created: new Date(created).toISOString(),
  author: { accountId: 'acc-bob' },
  items: [{ field: 'status', fieldtype: 'jira', fieldId: 'status', from: '1', fromString: 'To Do', to: '3', toString: to }],
});

test('reconcile sorts changes into matched / not witnessed / missing from Jira / differs', async () => {
  const now = clock();
  // The witnessed chain is built from event-shaped payloads, as in production.
  const s2 = new MemoryStore();
  for (const [id, to] of [
    [1, 'In Progress'],
    [2, 'In Progress'],
    [3, 'Done'],
  ] as const) {
    const ev = { eventType: 'avi:jira:updated:issue', timestamp: String(1_763_000_000_000 + id), atlassianId: 'acc-bob', issue: { id: '10001' }, changelog: hist(id, to) };
    const d = draftFromEvent(ev, 0)!;
    await appendEntry(s2, '10001', d, { now });
  }
  const { entries } = await readChain(s2, '10001');
  // Jira now: #1 unchanged, #2 shows a different value, #3 is gone, #4 the app never saw.
  const jira = [hist(1, 'In Progress'), hist(2, 'Won\'t Do'), hist(4, 'Done')];
  const r = reconcile(entries, jira);
  assert.equal(r.matched, 1);
  assert.deepEqual(r.notWitnessed, ['4']);
  assert.deepEqual(r.missingFromJira, ['3']);
  assert.deepEqual(r.differs.map((d) => d.changelogId), ['2']);
});

test('unwitnessed changes are appended once, and their late events are then dropped as duplicates', async () => {
  const store = new MemoryStore();
  const jira = [hist(7, 'Done'), hist(5, 'In Progress')];
  const drafts = draftsForUnwitnessed(jira, ['5', '7']);
  assert.deepEqual(drafts.map((d) => d.changelogId), ['5', '7'], 'oldest first');
  for (const d of drafts) assert.equal((await appendEntry(store, '10001', d)).status, 'appended');

  const late = draftFromEvent({ eventType: 'avi:jira:updated:issue', timestamp: '1763000000007', issue: { id: '10001' }, changelog: hist(7, 'Done') }, 0)!;
  assert.equal((await appendEntry(store, '10001', late)).status, 'duplicate');

  const { entries } = await readChain(store, '10001');
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.source, 'reconcile');
  assert.deepEqual(reconcile(entries, jira), { notWitnessed: [], missingFromJira: [], differs: [], matched: 2, redacted: 0 });
});

test('event payloads and REST changelogs normalise to the same changes, including long values', () => {
  const long = 'x'.repeat(5000);
  const item = { field: 'description', fieldtype: 'jira', fieldId: 'description', from: null, fromString: 'old', to: null, toString: long };
  const ev = draftFromEvent({ eventType: 'avi:jira:updated:issue', timestamp: '1', issue: { id: '1' }, changelog: { id: '9', items: [item] } }, 0)!;
  const [rest] = draftsForUnwitnessed([{ id: '9', created: 1, items: [item] }], ['9']);
  assert.deepEqual(ev.changes, rest!.changes);
  assert.match(ev.changes[0]!.toString!, /^sha256:[0-9a-f]{64}:len=5000$/);
  assert.equal(ev.changes[0]!.fromString, 'old');
});

test('an item without its own toString field is stored as null, not as the inherited function', () => {
  const ev = draftFromEvent({ eventType: 'avi:jira:updated:issue', issue: { id: '1' }, changelog: { id: '1', items: [{ field: 'labels', from: null, to: 'a' }] } }, 5)!;
  assert.equal(ev.changes[0]!.toString, null);
  assert.equal(ev.eventAt, 5, 'missing timestamp falls back to the given time');
});

test('event mapping covers comments and ignores unknown events', () => {
  const c = draftFromEvent({ eventType: 'avi:jira:commented:issue', timestamp: '100', atlassianId: 'acc-c', issue: { id: '1' }, comment: { id: '77' } }, 0)!;
  assert.equal(c.kind, 'comment_written');
  assert.equal(c.refId, '77');
  assert.equal(c.changelogId, null);
  assert.equal(c.dedupeKey, 'ev.avi.jira.commented.issue.77.100');
  assert.equal(draftFromEvent({ eventType: 'avi:confluence:created:page' }, 0), null);
});
