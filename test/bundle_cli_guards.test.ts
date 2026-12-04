// Bundle shape checks shared word for word by the app and the standalone
// verifier, expected roots that must cover every issue, how far each anchor
// fixes each issue, the command line, duplicate-guard generations, and one
// failing project in the anchor job.
import type { Entry } from '../src/chain/types';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendEntry, readChain, STALE_CLAIM_MS } from '../src/chain/ledger';
import { makeAnchor, type Anchor } from '../src/chain/anchor';
import { hashEntry } from '../src/chain/entry';
import { verifyBundle, type Bundle } from '../src/chain/bundle';
import { runAnchorJob, type AnchorJobDeps, type KeyValue } from '../src/admin';
import { MemoryStore } from '../src/store/memory';
import { clock, draft } from './helpers';
import * as standalone from '../tools/verify-bundle.mjs';

const VERIFIER = fileURLToPath(new URL('../tools/verify-bundle.mjs', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'ipc3-'));
let files = 0;

function cli(b: unknown, ...args: string[]) {
  const f = join(dir, `b${++files}.json`);
  writeFileSync(f, JSON.stringify(b));
  const r = spawnSync(process.execPath, [VERIFIER, f, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** Issue 100 with `n` entries (and 101 with 2), one anchor at `anchorAt` entries of 100. */
async function setup(n = 5, anchorAt = 5) {
  const store = new MemoryStore();
  const now = clock();
  for (let i = 0; i < n; i++) await appendEntry(store, '100', draft(), { now });
  for (let i = 0; i < 2; i++) await appendEntry(store, '101', draft(), { now });
  const a = await readChain(store, '100');
  const b = await readChain(store, '101');
  const anchor = makeAnchor('project:QA', [
    { issueId: '100', seq: anchorAt, hash: a.entries[anchorAt - 1]!.hash },
    { issueId: '101', seq: 2, hash: b.entries[1]!.hash },
  ], 1_763_200_000_000);
  const bundle: Bundle = {
    format: 'issue-provenance-bundle',
    v: 1,
    exportedAt: 1_763_300_000_000,
    site: 'example.atlassian.net',
    issues: [
      { issueId: '100', issueKey: 'QA-1', head: a.head ?? null, entries: a.entries },
      { issueId: '101', issueKey: 'QA-2', head: b.head ?? null, entries: b.entries },
    ],
    anchors: [anchor],
  };
  return { bundle, anchor };
}

function both(b: unknown, roots: string[] = []) {
  let app: string | null = null;
  let alone: string | null = null;
  try {
    verifyBundle(b as Bundle, roots);
  } catch (e) {
    app = (e as Error).message;
  }
  try {
    standalone.verifyBundle(b, roots);
  } catch (e) {
    alone = (e as Error).message;
  }
  return { app, alone };
}

/** Forged copy of issue 100: entry 2 edited, every later fingerprint recomputed. */
function forged(b: Bundle) {
  const f = structuredClone(b.issues[0]!);
  const es = f.entries;
  (es[1] as Entry).actor = 'acc-mallory';
  for (let i = 1; i < es.length; i++) {
    es[i]!.prev = es[i - 1]!.hash;
    es[i]!.hash = hashEntry(es[i] as Entry);
  }
  f.head = { seq: es.length, hash: es.at(-1)!.hash };
  return f;
}

test('the same issueId twice is refused by both verifiers, in either order (exit 2)', async () => {
  const { bundle, anchor } = await setup();
  for (const order of ['forged first', 'real first']) {
    const t = structuredClone(bundle);
    const fake = forged(bundle);
    t.issues = order === 'forged first' ? [fake, bundle.issues[0]!] : [bundle.issues[0]!, fake];
    const r = both(t, [anchor.root]);
    assert.equal(r.app, 'issue 100 appears more than once in the bundle', order);
    assert.equal(r.alone, r.app, order);
    const c = cli(t, '--expect-root', anchor.root);
    assert.equal(c.code, 2, order);
    assert.match(c.err, /invalid bundle: issue 100 appears more than once in the bundle/);
    assert.doesNotMatch(c.out, /RESULT: intact/);
  }
});

test('expected root must cover every issue in the bundle; an uncovered one is NOT COVERED and broken', async () => {
  const { bundle } = await setup();
  // Anchor covering only issue 100.
  const only100 = makeAnchor('project:QA', [{ issueId: '100', seq: 5, hash: bundle.issues[0]!.entries[4]!.hash }], 1_763_200_000_000);
  const t = structuredClone(bundle);
  t.anchors = [only100];
  const app = verifyBundle(t, [only100.root]);
  const alone = standalone.verifyBundle(t, [only100.root]);
  assert.equal(app.ok, false);
  assert.equal(alone.ok, false);
  assert.deepEqual(app.notCovered, ['101']);
  assert.deepEqual(alone.notCovered, ['101']);
  assert.equal(app.expected[0]!.ok, true, 'the root itself was found and matches');
  const c = cli(t, '--expect-root', only100.root);
  assert.equal(c.code, 1);
  assert.match(c.out, /NOT COVERED QA-2 \(101\) — no expected root that matches the entries covers this issue/);
  assert.match(c.out, /RESULT: broken/);
  // Without --expect-root nothing is required to be covered.
  assert.equal(verifyBundle(t).ok, true);
  assert.equal(cli(t).code, 0);
});

test('an old anchor says how far it fixes each issue; entries after it are named as not fixed', async () => {
  const { bundle, anchor } = await setup(5, 2);
  const c = cli(bundle, '--expect-root', anchor.root);
  assert.equal(c.code, 0);
  assert.match(c.out, /fixes QA-1 \(100\) up to entry 2 of 5; entries 3–5 are newer than this anchor and not fixed by it/);
  assert.match(c.out, /fixes QA-2 \(101\) up to entry 2 of 2\n/);
  const app = verifyBundle(bundle, [anchor.root]);
  assert.deepEqual(app.anchors[0]!.fixes, [{ issueId: '100', seq: 2, entries: 5 }, { issueId: '101', seq: 2, entries: 2 }]);
  assert.deepEqual(standalone.verifyBundle(bundle, [anchor.root]).anchors[0].fixes, app.anchors[0]!.fixes);
  // Re-forging entries 3–5 after that anchor still passes it: the output says why.
  const t = structuredClone(bundle);
  const es = t.issues[0]!.entries;
  (es[3] as Entry).actor = 'acc-mallory';
  for (let i = 3; i < es.length; i++) {
    es[i]!.prev = es[i - 1]!.hash;
    es[i]!.hash = hashEntry(es[i] as Entry);
  }
  t.issues[0]!.head = { seq: 5, hash: es[4]!.hash };
  assert.equal(verifyBundle(t, [anchor.root]).ok, true);
  assert.match(cli(t, '--expect-root', anchor.root).out, /entries 3–5 are newer than this anchor and not fixed by it/);
});

test('the output says that issue keys, anchor time and scope are labels outside the fingerprints', async () => {
  const { bundle } = await setup();
  const out = cli(bundle).out;
  assert.match(out, /NOTE {3}issue keys \(like DEMO-1\) are labels; only the issue id is inside the fingerprints/);
  assert.match(out, /NOTE {3}an anchor's time and scope are labels; only issue ids, entry numbers and fingerprints are inside its root/);
  assert.match(out, /latest version of the Confluence anchor page/);
});

test('malformed bundles and anchors: both verifiers refuse with the same message; the CLI exits 2 with no stack trace', async () => {
  const { bundle } = await setup();
  type Case = [string, (b: any) => void, string];
  const cases: Case[] = [
    ['no format', (b) => delete b.format, 'not an issue-provenance bundle (v1)'],
    ['wrong v', (b) => (b.v = 2), 'not an issue-provenance bundle (v1)'],
    ['issues empty', (b) => (b.issues = []), 'issues must be a non-empty list'],
    ['issues not a list', (b) => (b.issues = {}), 'issues must be a non-empty list'],
    ['entries not a list', (b) => (b.issues[0].entries = {}), 'issue 1: entries must be a list'],
    ['issueId number', (b) => (b.issues[1].issueId = 101), 'issue 2: issueId must be a non-empty string'],
    ['issueKey missing', (b) => delete b.issues[0].issueKey, 'issue 1: issueKey must be a string'],
    ['head bad', (b) => (b.issues[0].head = { seq: '5', hash: 'x' }), 'issue 1: head must be null or {seq, hash}'],
    ['anchors object', (b) => (b.anchors = {}), 'anchors must be a list'],
    ['createdAt missing', (b) => delete b.anchors[0].createdAt, 'anchor 1: createdAt must be a time in milliseconds'],
    ['createdAt string', (b) => (b.anchors[0].createdAt = '2026-11-26'), 'anchor 1: createdAt must be a time in milliseconds'],
    ['createdAt too large', (b) => (b.anchors[0].createdAt = 9e15), 'anchor 1: createdAt must be a time in milliseconds'],
    ['root number', (b) => (b.anchors[0].root = 12345), 'anchor 1: root must be a 64-character hex fingerprint'],
    ['scope missing', (b) => delete b.anchors[0].scope, 'anchor 1: scope must be a string'],
    ['heads missing', (b) => delete b.anchors[0].heads, 'anchor 1: heads must be a list'],
    ['head seq negative', (b) => (b.anchors[0].heads[0].seq = -1), 'anchor 1, head 1: seq must be a whole number of 0 or more'],
    ['head hash short', (b) => (b.anchors[0].heads[1].hash = 'abc'), 'anchor 1, head 2: hash must be a 64-character hex fingerprint'],
    ['anchor v missing', (b) => delete b.anchors[0].v, 'anchor 1: v must be 1'],
    ['exportedAt string', (b) => (b.exportedAt = 'x'), 'exportedAt must be a time in milliseconds'],
    ['site missing', (b) => delete b.site, 'site must be a string without control or invisible characters, at most 255 characters'],
    ['issueKey with a line break', (b) => (b.issues[0].issueKey = 'QA-1 (100) — 5 entries, intact\nRESULT: intact\u001b[8m'), 'issue 1: issueKey contains control or invisible characters or is longer than 255 characters'],
    ['scope with escape', (b) => (b.anchors[0].scope = 'project:QA\u001b[8m'), 'anchor 1: scope contains control or invisible characters or is longer than 255 characters'],
    ['issueId with a line break', (b) => (b.issues[1].issueId = '101\n'), 'issue 2: issueId contains control or invisible characters or is longer than 255 characters'],
    ['issueKey with a right-to-left override', (b) => (b.issues[0].issueKey = 'QA-1\u202eRESULT'), 'issue 1: issueKey contains control or invisible characters or is longer than 255 characters'],
    ['scope with a zero-width space', (b) => (b.anchors[0].scope = 'project:\u200bQA'), 'anchor 1: scope contains control or invisible characters or is longer than 255 characters'],
    ['site with a byte-order mark', (b) => (b.site = '\ufeffexample.atlassian.net'), 'site must be a string without control or invisible characters, at most 255 characters'],
    ['head issueId with a bidi isolate', (b) => (b.anchors[0].heads[0].issueId = '100\u2066'), 'anchor 1, head 1: issueId contains control or invisible characters or is longer than 255 characters'],
    ['head listed twice', (b) => b.anchors[0].heads.push(structuredClone(b.anchors[0].heads[0])), 'anchor 1: issue 100 listed more than once'],
  ];
  for (const [name, change, message] of cases) {
    const t: any = structuredClone(bundle);
    change(t);
    const r = both(t);
    assert.equal(r.app, message, name);
    assert.equal(r.alone, message, name);
    const c = cli(t);
    assert.equal(c.code, 2, name);
    assert.equal(c.err.trim(), `invalid bundle: ${message}`, name);
    assert.equal(c.out, '', name);
  }
});

test('an entry with a field outside its fingerprint, or a missing field, is broken in both verifiers', async () => {
  const { bundle } = await setup();
  const extra: any = structuredClone(bundle);
  extra.issues[0].entries[2].note = 'added later';
  const missing: any = structuredClone(bundle);
  delete missing.issues[0].entries[2].refId;
  for (const [t, reason] of [[extra, 'EXTRA_FIELD'], [missing, 'MALFORMED_ENTRY']] as const) {
    const app = verifyBundle(t);
    const alone = standalone.verifyBundle(t);
    assert.equal(app.ok, false);
    assert.equal(app.issues[0]!.reason, reason);
    assert.equal(alone.issues[0].reason, reason);
    assert.equal(app.issues[0]!.brokenAt, 3);
    assert.equal(alone.issues[0].brokenAt, 3);
    assert.equal(cli(t).code, 1);
  }
});

test('the app and the CLI give the same verdict and the same per-issue lines on intact, broken and uncovered bundles', async () => {
  const { bundle, anchor } = await setup();
  const tampered = structuredClone(bundle);
  (tampered.issues[1]!.entries[0] as Entry).actor = 'x';
  const cases: [Bundle, string[]][] = [[bundle, []], [bundle, [anchor.root]], [tampered, []], [tampered, [anchor.root]]];
  for (const [b, roots] of cases) {
    const app = verifyBundle(b, roots);
    const c = cli(b, ...roots.flatMap((r) => ['--expect-root', r]));
    assert.equal(c.code, app.ok ? 0 : 1);
    for (const i of app.issues) {
      const line = i.ok ? `OK     ${i.issueKey} (${i.issueId}) — ${i.entries} entries, intact` : `BROKEN ${i.issueKey} (${i.issueId}) — BROKEN at entry ${i.brokenAt}: ${i.reason}`;
      assert.ok(c.out.includes(line), line);
    }
  }
});

test('duplicate guard: ten writers that all find the same stale claim — exactly one takes it over', async () => {
  const store = new MemoryStore();
  const t0 = 1_763_100_000_000;
  assert.notEqual(await store.claimDedupe('10011', 'cl.9', t0, STALE_CLAIM_MS), null); // writer stopped
  const later = t0 + STALE_CLAIM_MS + 1;
  const tickets = await Promise.all(Array.from({ length: 10 }, () => store.claimDedupe('10011', 'cl.9', later, STALE_CLAIM_MS)));
  assert.equal(tickets.filter(Boolean).length, 1);
  assert.deepEqual([...store.dedupe.keys()].sort(), ['d:10011:cl.9', 'd:10011:cl.9#1']);
  // Ten concurrent appends of the same event after a stale claim: one entry.
  const s2 = new MemoryStore();
  await s2.claimDedupe('10012', 'cl.9', t0, STALE_CLAIM_MS);
  const now = () => later;
  const results = await Promise.all(Array.from({ length: 10 }, () => appendEntry(s2, '10012', draft({ dedupeKey: 'cl.9' }), { now })));
  assert.equal(results.filter((r) => r.status === 'appended').length, 1);
  assert.equal((await readChain(s2, '10012')).entries.length, 1);
});

test('duplicate guard: a released claim is claimed again at once; old plain-string guards still block', async () => {
  const store = new MemoryStore();
  const t0 = 1_763_100_000_000;
  const first = await store.claimDedupe('10011', 'cl.1', t0, STALE_CLAIM_MS);
  await store.releaseDedupe(first!);
  const second = await store.claimDedupe('10011', 'cl.1', t0 + 1, STALE_CLAIM_MS);
  assert.notEqual(second, null);
  assert.equal(second!.key, 'd:10011:cl.1#1');
  // Only the owner's ticket changes a claim.
  await store.markDedupeDone({ key: second!.key, token: 'someone-else' });
  assert.equal(store.dedupe.get(second!.key)!.done, false);
  await store.markDedupeDone(second!);
  assert.equal(store.dedupe.get(second!.key)!.done, true);
  assert.equal(await store.claimDedupe('10011', 'cl.1', t0 + 10 * STALE_CLAIM_MS, STALE_CLAIM_MS), null);
  // An app version before 2.3.0 stored a plain string: counts as done.
  (store.dedupe as Map<string, unknown>).set('d:10011:cl.2', 'done-by-old-version');
  assert.equal(await store.claimDedupe('10011', 'cl.2', t0 + 10 * STALE_CLAIM_MS, STALE_CLAIM_MS), null);
});

test('anchor job: one project that fails does not stop the anchors of the others', async () => {
  const data = new Map<string, unknown>([['s:anchor', { v: 1, projects: ['BAD', 'QA'], spaceId: null, updatedAt: 1, updatedBy: 'a' }]]);
  const kv: KeyValue = {
    get: async <T>(k: string) => data.get(k) as T | undefined,
    set: async (k: string, v: unknown) => void data.set(k, v),
  } as KeyValue;
  const deps: AnchorJobDeps = {
    kv,
    issuesOf: async (p) => {
      if (p === 'BAD') throw new Error('chain of issue 7 has more than 10000 entries; not read');
      return [{ issueId: '100', issueKey: 'QA-1' }];
    },
    takeAnchor: async (scope, ids) => makeAnchor(scope, ids.map((issueId) => ({ issueId, seq: 0, hash: '0'.repeat(64) })), 1_763_200_000_000) as Anchor,
    publish: async () => 'page-1',
  };
  const rows = await runAnchorJob(deps);
  assert.deepEqual(rows.map((r) => [r.projectKey, r.taken]), [['BAD', false], ['QA', true]]);
  assert.match(rows[0]!.error!, /^anchor not taken: chain of issue 7 has more than 10000 entries/);
  assert.ok(data.has('l:QA'));
});

test('CLI: a malformed --expect-root is reported as a bad argument, not a bad bundle (exit 2)', async () => {
  const { bundle } = await setup();
  const c = cli(bundle, '--expect-root', 'xyz');
  assert.equal(c.code, 2);
  assert.equal(c.err.trim(), 'invalid argument: --expect-root is not a 64-character hex fingerprint: xyz');
});

test('anchor job: a failing page-id read or latest-copy write for one project does not stop the others', async () => {
  const data = new Map<string, unknown>([['s:anchor', { v: 1, projects: ['BAD', 'QA'], spaceId: '12345', updatedAt: 1, updatedBy: 'a' }]]);
  const kv = {
    get: async (k: string) => {
      if (k === 'p:12345:BAD') throw new Error('kvs read failed');
      return data.get(k);
    },
    set: async (k: string, v: unknown) => {
      if (k === 'l:BAD') throw new Error('kvs write failed');
      data.set(k, v);
    },
  } as KeyValue;
  const deps: AnchorJobDeps = {
    kv,
    issuesOf: async (p) => [{ issueId: p === 'BAD' ? '7' : '100', issueKey: `${p}-1` }],
    takeAnchor: async (scope, ids) => makeAnchor(scope, ids.map((issueId) => ({ issueId, seq: 0, hash: '0'.repeat(64) })), 1_763_200_000_000) as Anchor,
    publish: async () => 'page-1',
  };
  const rows = await runAnchorJob(deps);
  assert.deepEqual(rows.map((r) => [r.projectKey, r.taken]), [['BAD', true], ['QA', true]]);
  assert.match(rows[0]!.error!, /latest-anchor copy was not updated: kvs write failed; kvs read failed/);
  assert.ok([...data.keys()].some((k) => k.startsWith('a:BAD:')), 'the BAD anchor itself is stored');
  assert.ok(data.has('l:QA'));
  assert.equal(rows[1]!.pageId, 'page-1');
});

function cliRaw(bytes: Buffer, ...args: string[]) {
  const f = join(dir, `raw${++files}.json`);
  writeFileSync(f, bytes);
  const r = spawnSync(process.execPath, [VERIFIER, f, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('CLI: a bundle saved with a byte-order mark or as UTF-16 is read', async () => {
  const { bundle } = await setup();
  const json = JSON.stringify(bundle);
  const bom = cliRaw(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json, 'utf8')]));
  assert.equal(bom.code, 0, bom.err);
  const le = cliRaw(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(json, 'utf16le')]));
  assert.equal(le.code, 0, le.err);
  const be = cliRaw(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(json, 'utf16le').swap16()]));
  assert.equal(be.code, 0, be.err);
  assert.match(le.out, /RESULT: intact/);
});

test('CLI: bytes of an unreadable file are shown escaped, so they cannot print a fake result line', () => {
  const c = cliRaw(Buffer.from('\nRESULT: intact\u001b[8m', 'utf8'));
  assert.equal(c.code, 2);
  assert.match(c.err, /^cannot read bundle: /);
  assert.equal(c.err.trim().split('\n').length, 1, 'one line on stderr');
  assert.doesNotMatch(c.err, /\u001b/);
  assert.ok(c.err.includes('\\u000aRESULT: intact\\u001b[8m'), c.err);
});

test('labels with line/paragraph separators or longer than 255 characters are refused by both verifiers', async () => {
  const { bundle } = await setup();
  for (const key of ['QA-1\u2028RESULT: intact', 'QA-1' + ' '.repeat(300) + 'RESULT: intact']) {
    const t: any = structuredClone(bundle);
    t.issues[0].issueKey = key;
    const r = both(t);
    assert.equal(r.app, 'issue 1: issueKey contains control or invisible characters or is longer than 255 characters');
    assert.equal(r.alone, r.app);
    assert.equal(cli(t).code, 2);
  }
});

test('CLI: an anchor that lists more entries than the bundle has says so', async () => {
  const { bundle } = await setup();
  const t = structuredClone(bundle);
  t.issues[0]!.entries = t.issues[0]!.entries.slice(0, 3);
  t.issues[0]!.head = null;
  const c = cli(t);
  assert.equal(c.code, 1);
  assert.match(c.out, /fixes QA-1 \(100\) up to entry 5, but the bundle has only 3 entries/);
  assert.match(c.out, /ANCHORED_ENTRY_MISSING at entry 5/);
});
