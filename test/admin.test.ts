import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  adminView,
  anchorKey,
  latestKey,
  loadSettings,
  MAX_PROJECTS,
  pageKey,
  readSettings,
  runAnchorJob,
  runNow,
  saveSettings,
  SETTINGS_KEY,
  type AdminDeps,
  type AnchorJobDeps,
  type KeyValue,
} from '../src/admin';
import { makeAnchor, type Anchor } from '../src/chain/anchor';

class MemKv implements KeyValue {
  data = new Map<string, unknown>();
  sets: string[] = [];
  async get<T>(key: string) {
    return structuredClone(this.data.get(key)) as T | undefined;
  }
  async set(key: string, value: unknown) {
    this.sets.push(key);
    this.data.set(key, structuredClone(value));
  }
}

const PROJECTS = [
  { id: '10000', key: 'QA', name: 'Release sign-off' },
  { id: '10001', key: 'OPS', name: 'Operations' },
  { id: '10002', key: 'FIN_2', name: 'Finance' },
];
const SPACES = [
  { id: '65537', key: 'AUD', name: 'Audit' },
  { id: '98305', key: 'ENG', name: 'Engineering' },
];

function admin(over: Partial<AdminDeps> = {}): AdminDeps & { kv: MemKv } {
  return {
    kv: new MemKv(),
    now: () => 1_763_200_000_000,
    isAdmin: async () => true,
    listProjects: async () => PROJECTS,
    listSpaces: async () => SPACES,
    ...over,
  } as AdminDeps & { kv: MemKv };
}

const H = 'a'.repeat(64);

function job(kv: MemKv, over: Partial<AnchorJobDeps> = {}) {
  const published: { spaceId: string; pageId?: string; projectKey: string; heads: number }[] = [];
  let t = 1_763_300_000_000;
  let nextPage = 500;
  const deps: AnchorJobDeps = {
    kv,
    issuesOf: async (p) => (p === 'QA' ? [{ issueId: '1', issueKey: 'QA-1' }, { issueId: '2', issueKey: 'QA-2' }] : [{ issueId: '9', issueKey: `${p}-1` }]),
    takeAnchor: async (scope, ids) => makeAnchor(scope, ids.map((issueId) => ({ issueId, seq: 1, hash: H })), t++),
    publish: async ({ spaceId, pageId, projectKey, anchor }) => {
      published.push({ spaceId, pageId, projectKey, heads: anchor.heads.length });
      return pageId ?? String(nextPage++);
    },
    ...over,
  };
  return { deps, published };
}

// ---- readSettings ----------------------------------------------------------

test('readSettings: missing or garbage → defaults, never throws', () => {
  for (const raw of [undefined, null, 'x', 42, [], { projects: 'QA' }, { spaceId: 12 }]) {
    const s = readSettings(raw);
    assert.deepEqual(s.projects, []);
    assert.equal(s.spaceId, null);
  }
});

test('readSettings: cleans stored values (dedupe, sort, bad keys dropped, cap)', () => {
  const many = Array.from({ length: 15 }, (_, i) => `P${String(i).padStart(2, '0')}`);
  const s = readSettings({ projects: ['qa', 'QA', 'bad key', 'OPS', ...many], spaceId: '65537', updatedAt: 1.5, updatedBy: '' });
  assert.equal(s.projects.length, MAX_PROJECTS);
  assert.deepEqual(s.projects.slice(0, 2), ['OPS', 'P00'], 'normalised, deduped, sorted, then capped');
  assert.deepEqual([...s.projects].sort(), s.projects);
  assert.equal(s.spaceId, '65537');
  assert.equal(s.updatedAt, null);
  assert.equal(s.updatedBy, null);
  assert.deepEqual(readSettings({ projects: ['QA'], spaceId: 'not-digits', pageIds: { QA: '1' } }).spaceId, null);
});

// ---- saveSettings ----------------------------------------------------------

test('save: valid input is normalised, stamped and stored', async () => {
  const d = admin();
  const r = await saveSettings(d, { projects: [' ops', 'qa', 'QA'], spaceId: ' 65537 ' }, 'acc-admin');
  assert.equal(r.ok, true);
  const stored = await loadSettings(d.kv);
  assert.deepEqual(stored, { v: 1, projects: ['OPS', 'QA'], spaceId: '65537', updatedAt: 1_763_200_000_000, updatedBy: 'acc-admin' });
  assert.match(r.summary, /^Saved: 2 project\(s\); anchors go to app storage and Confluence space 65537\.$/);
});

test('save: no space → app storage only; empty projects allowed', async () => {
  const d = admin();
  const r = await saveSettings(d, { projects: [], spaceId: '' }, null);
  assert.equal(r.ok, true);
  assert.equal((await loadSettings(d.kv)).spaceId, null);
  assert.match(r.summary, /app storage only/);
});

test('save: non-admin is refused and nothing is written', async () => {
  const d = admin({ isAdmin: async () => false });
  const r = await saveSettings(d, { projects: ['QA'] }, 'acc-x');
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.error, 'NOT_ADMIN');
  assert.equal(d.kv.sets.length, 0);
});

test('save: every bad input is refused with a reason and nothing is written', async () => {
  const cases: [unknown, RegExp][] = [
    [null, /must be an object/],
    [['QA'], /must be an object/],
    [{ projects: 'QA' }, /list of project keys/],
    [{ projects: ['QA', 'not a key'] }, /"not a key" is not a project key/],
    [{ projects: [{}] }, /is not a project key/],
    [{ projects: Array.from({ length: 11 }, (_, i) => `P${i}`) }, /At most 10 projects \(got 11\)/],
    [{ projects: ['QA'], spaceId: 'AUD' }, /space id \(digits\)/],
    [{ projects: ['QA', 'NOPE'] }, /not visible to the app: NOPE/],
    [{ projects: ['QA'], spaceId: '1' }, /space 1 not found/],
  ];
  for (const [input, re] of cases) {
    const d = admin();
    const r = await saveSettings(d, input, 'acc');
    assert.equal(r.ok, false, JSON.stringify(input));
    assert.equal(!r.ok && r.error, 'INVALID_INPUT');
    assert.match(r.summary, re, JSON.stringify(input));
    assert.equal(d.kv.sets.length, 0, `wrote on ${JSON.stringify(input)}`);
  }
});

test('save: Jira/Confluence lists are only fetched when needed', async () => {
  let pCalls = 0;
  let sCalls = 0;
  const d = admin({ listProjects: async () => (pCalls++, PROJECTS), listSpaces: async () => (sCalls++, SPACES) });
  await saveSettings(d, { projects: [], spaceId: null }, null);
  assert.deepEqual([pCalls, sCalls], [0, 0]);
  await saveSettings(d, { projects: ['QA'], spaceId: '98305' }, null);
  assert.deepEqual([pCalls, sCalls], [1, 1]);
});

// ---- anchor job -------------------------------------------------------------

test('job: no settings → no anchors, nothing written', async () => {
  const kv = new MemKv();
  const { deps, published } = job(kv);
  assert.deepEqual(await runAnchorJob(deps), []);
  assert.equal(kv.sets.length, 0);
  assert.equal(published.length, 0);
});

test('job: without a space, anchors go to app storage only', async () => {
  const d = admin();
  await saveSettings(d, { projects: ['QA', 'OPS'] }, 'acc');
  const { deps, published } = job(d.kv);
  const rows = await runAnchorJob(deps);
  assert.deepEqual(rows.map((r) => [r.projectKey, r.issues, r.pageId, r.error]), [['OPS', 1, null, null], ['QA', 2, null, null]]);
  for (const r of rows) {
    const stored = await d.kv.get<Anchor>(r.storedAt);
    assert.equal(stored?.root, r.root);
    assert.deepEqual(await d.kv.get<Anchor>(latestKey(r.projectKey)), stored);
  }
  assert.equal(published.length, 0);
});

test('job: with a space, first run creates a page, later runs add versions to the same page', async () => {
  const d = admin();
  await saveSettings(d, { projects: ['QA'], spaceId: '65537' }, 'acc');
  const { deps, published } = job(d.kv);
  const r1 = await runAnchorJob(deps);
  const r2 = await runAnchorJob(deps);
  assert.equal(r1[0]!.pageId, '500');
  assert.equal(r2[0]!.pageId, '500');
  assert.deepEqual(published.map((p) => p.pageId), [undefined, '500']);
  assert.equal(await d.kv.get(pageKey('65537', 'QA')), '500');
  assert.notEqual(r1[0]!.storedAt, r2[0]!.storedAt, 'each anchor kept under its own key');
});

test('job: changing the space starts a new page there; the old page id is kept', async () => {
  const d = admin();
  await saveSettings(d, { projects: ['QA'], spaceId: '65537' }, 'acc');
  const { deps, published } = job(d.kv);
  await runAnchorJob(deps);
  await saveSettings(d, { projects: ['QA'], spaceId: '98305' }, 'acc');
  const rows = await runAnchorJob(deps);
  assert.deepEqual(published.map((p) => [p.spaceId, p.pageId]), [['65537', undefined], ['98305', undefined]]);
  assert.equal(rows[0]!.pageId, '501');
  assert.equal(await d.kv.get(pageKey('65537', 'QA')), '500');
});

test('job: a Confluence failure for one project is reported; anchor still stored; others continue', async () => {
  const d = admin();
  await saveSettings(d, { projects: ['OPS', 'QA'], spaceId: '65537' }, 'acc');
  const { deps } = job(d.kv, {
    publish: async ({ projectKey, pageId }) => {
      if (projectKey === 'OPS') throw new Error('Confluence create page: HTTP 403');
      return pageId ?? '700';
    },
  });
  const rows = await runAnchorJob(deps);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.error, 'Confluence create page: HTTP 403');
  assert.equal(rows[0]!.pageId, null);
  assert.ok(await d.kv.get(rows[0]!.storedAt), 'failed project anchor still in app storage');
  assert.equal(rows[1]!.pageId, '700');
  assert.equal(await d.kv.get(pageKey('65537', 'OPS')), undefined);
});

test('job never rewrites the settings (an admin save during a run is not lost)', async () => {
  const d = admin();
  await saveSettings(d, { projects: ['QA'], spaceId: '65537' }, 'acc');
  const { deps } = job(d.kv, {
    publish: async ({ pageId }) => {
      // admin saves new settings while the job is publishing
      await saveSettings(d, { projects: ['QA', 'OPS'], spaceId: '65537' }, 'acc-2');
      return pageId ?? '800';
    },
  });
  await runAnchorJob(deps);
  const s = await loadSettings(d.kv);
  assert.deepEqual(s.projects, ['OPS', 'QA']);
  assert.equal(s.updatedBy, 'acc-2');
  assert.equal(d.kv.sets.filter((k) => k === SETTINGS_KEY).length, 2, 'only the two admin saves wrote the settings');
});

test('anchor keys sort by time as text', () => {
  const keys = [9, 1_763_300_000_000, 10, 1_000].map((t) => anchorKey('QA', t));
  assert.deepEqual([...keys].sort(), [9, 10, 1_000, 1_763_300_000_000].map((t) => anchorKey('QA', t)));
});

// ---- run now / view -----------------------------------------------------------

test('runNow: admins only; summary counts Confluence failures', async () => {
  const d = admin();
  await saveSettings(d, { projects: ['OPS', 'QA'], spaceId: '65537' }, 'acc');
  const { deps } = job(d.kv, { publish: async ({ projectKey }) => { if (projectKey === 'QA') throw new Error('HTTP 500'); return '1'; } });
  const r = await runNow(d, deps);
  assert.equal(r.ok, true);
  assert.equal(r.summary, 'Took 2 anchor(s); 1 stored with a problem (Confluence or latest copy; see the rows).');

  const denied = await runNow({ ...d, isAdmin: async () => false }, deps);
  assert.equal(denied.ok, false);
  const empty = await runNow(admin(), job(new MemKv()).deps);
  assert.equal(empty.summary, 'No projects selected, so no anchor was taken.');
});

test('adminView: settings, choices and the latest anchor per project', async () => {
  const d = admin();
  await saveSettings(d, { projects: ['OPS', 'QA'], spaceId: '65537' }, 'acc');
  const before = await adminView(d);
  assert.ok(before.ok);
  if (!before.ok) return;
  assert.deepEqual(before.last.map((l) => [l.projectKey, l.createdAt, l.pageId]), [['OPS', null, null], ['QA', null, null]]);
  assert.equal(before.projects.length, 3);
  assert.equal(before.spaces.length, 2);
  const { deps } = job(d.kv);
  await runAnchorJob(deps);
  await runAnchorJob(deps);
  const after = await adminView(d);
  if (!after.ok) throw new Error('not admin');
  const qa = after.last.find((l) => l.projectKey === 'QA')!;
  assert.equal(qa.createdAt, 1_763_300_000_003, 'newest of the two runs');
  assert.equal(qa.issues, 2);
  assert.equal(qa.pageId, '501');
});

test('adminView: refused to anyone who is not a Jira administrator; nothing is read', async () => {
  const d = admin({ isAdmin: async () => false, listProjects: async () => assert.fail('listed projects'), listSpaces: async () => assert.fail('listed spaces') });
  await d.kv.set(SETTINGS_KEY, { v: 1, projects: ['QA'], spaceId: null, updatedAt: 1, updatedBy: '5b10a2844c20165700ede21a' });
  const v = await adminView(d);
  assert.deepEqual(v, { ok: false, error: 'NOT_ADMIN', summary: 'Only a Jira administrator can see these settings.' });
});
