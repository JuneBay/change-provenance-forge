// Bundles that hold only some of an anchor's issues, and bundles whose anchors
// were removed or replaced.
import type { Entry } from '../src/chain/types';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendEntry, readChain } from '../src/chain/ledger';
import { makeAnchor, type Anchor } from '../src/chain/anchor';
import { verifyBundle, type Bundle, type BundleReport } from '../src/chain/bundle';
import { hashEntry } from '../src/chain/entry';
import { MemoryStore } from '../src/store/memory';
import { clock, draft } from './helpers';
import * as standalone from '../tools/verify-bundle.mjs';

const VERIFIER = fileURLToPath(new URL('../tools/verify-bundle.mjs', import.meta.url));

/** SALES-11 (3 entries) and SALES-12 (2 entries), one project anchor over both. */
async function project() {
  const store = new MemoryStore();
  const now = clock();
  for (let i = 0; i < 3; i++) await appendEntry(store, '10011', draft(), { now });
  for (let i = 0; i < 2; i++) await appendEntry(store, '10012', draft(), { now });
  const a = await readChain(store, '10011');
  const b = await readChain(store, '10012');
  const anchor = makeAnchor('project:SALES', [
    { issueId: '10011', seq: 3, hash: a.entries[2]!.hash },
    { issueId: '10012', seq: 2, hash: b.entries[1]!.hash },
  ], 1_763_200_000_000);
  const issue11 = { issueId: '10011', issueKey: 'SALES-11', head: a.head ?? null, entries: a.entries };
  const issue12 = { issueId: '10012', issueKey: 'SALES-12', head: b.head ?? null, entries: b.entries };
  return { anchor, issue11, issue12 };
}

function bundleOf(issues: Bundle['issues'], anchors: Anchor[] | undefined): Bundle {
  const b: Bundle = { format: 'issue-provenance-bundle', v: 1, exportedAt: 1_763_300_000_000, site: 'example.atlassian.net', issues };
  if (anchors) b.anchors = anchors;
  return structuredClone(b);
}

/** Both verifiers, compared field by field; returns the app's report. */
function both(b: Bundle, expect: string[] = []): BundleReport {
  const app = verifyBundle(structuredClone(b), expect);
  const alone = standalone.verifyBundle(structuredClone(b), expect);
  assert.equal(alone.ok, app.ok, 'same verdict');
  assert.deepEqual(alone.anchors, app.anchors, 'same anchor report');
  assert.deepEqual(alone.anchorProblems, app.anchorProblems);
  assert.deepEqual(alone.expected, app.expected);
  assert.deepEqual(
    alone.issues.map((i: { ok: boolean; brokenAt?: number; reason?: string; anchoredBy: number }) => [i.ok, i.brokenAt, i.reason, i.anchoredBy]),
    app.issues.map((i) => [i.ok, i.brokenAt, i.reason, i.anchoredBy]),
  );
  return app;
}

/** Rewrite one entry and every fingerprint after it, the way someone with storage access could. */
function rehashFrom(entries: Bundle['issues'][number]['entries'], seq: number, edit: (e: Bundle['issues'][number]['entries'][number]) => void) {
  edit(entries[seq - 1]!);
  for (let i = seq - 1; i < entries.length; i++) {
    if (i > 0) entries[i]!.prev = entries[i - 1]!.hash;
    entries[i]!.hash = hashEntry(entries[i] as Entry);
  }
}

test('one issue exported from a project anchor: intact, other issue listed as not checked', async () => {
  const { anchor, issue11 } = await project();
  const r = both(bundleOf([issue11], [anchor]));
  assert.equal(r.ok, true);
  assert.deepEqual(r.anchors[0]!.checked, ['10011']);
  assert.deepEqual(r.anchors[0]!.notInBundle, ['10012']);
  assert.equal(r.issues[0]!.anchoredBy, 1);
});

test('one issue exported: an edit inside the anchored part is still caught', async () => {
  const { anchor, issue11 } = await project();
  const b = bundleOf([issue11], [anchor]);
  rehashFrom(b.issues[0]!.entries, 2, (e) => ((e as Entry).actor = 'acc-mallory'));
  const last = b.issues[0]!.entries.at(-1)!;
  b.issues[0]!.head = { seq: last.seq, hash: last.hash };
  const r = both(b);
  assert.equal(r.issues[0]!.ok, true, 'chain alone looks intact');
  assert.equal(r.ok, false);
  assert.deepEqual(r.anchorProblems[0]!.problems, [{ issueId: '10011', problem: 'ANCHORED_ENTRY_CHANGED', seq: 3 }]);
});

test('anchor that covers none of the bundle issues: intact, but coverage 0 is reported and --expect-root fails', async () => {
  const { anchor, issue11 } = await project();
  const other = makeAnchor('project:OTHER', [{ issueId: '99999', seq: 1, hash: 'a'.repeat(64) }], 1_763_200_000_001);
  const b = bundleOf([issue11], [other]);
  const r = both(b);
  assert.equal(r.ok, true);
  assert.equal(r.issues[0]!.anchoredBy, 0);
  assert.deepEqual(r.anchors[0]!.checked, []);
  const e = both(b, [other.root]);
  assert.equal(e.ok, false);
  assert.deepEqual(e.expected, [{ root: other.root, ok: false, reason: 'COVERS_NO_ISSUE' }]);
  assert.equal(both(bundleOf([issue11], [anchor]), [anchor.root]).ok, true);
});

test('anchors removed or missing: intact on its own, broken against the expected root', async () => {
  const { anchor, issue11, issue12 } = await project();
  for (const anchors of [[], undefined]) {
    const b = bundleOf([issue11, issue12], anchors);
    const r = both(b);
    assert.equal(r.ok, true, 'without an outside copy the bundle cannot tell');
    assert.deepEqual(r.anchors, []);
    assert.equal(r.issues[0]!.anchoredBy, 0);
    const e = both(b, [anchor.root]);
    assert.equal(e.ok, false);
    assert.equal(e.expected[0]!.reason, 'NOT_IN_BUNDLE');
  }
});

test('anchor replaced after a rewrite: intact on its own, broken against the expected root', async () => {
  const { anchor, issue11 } = await project();
  const b = bundleOf([issue11], [anchor]);
  rehashFrom(b.issues[0]!.entries, 2, (e) => ((e as Entry).actor = 'acc-mallory'));
  const last = b.issues[0]!.entries.at(-1)!;
  b.issues[0]!.head = { seq: last.seq, hash: last.hash };
  b.anchors = [makeAnchor('project:SALES', [{ issueId: '10011', seq: 3, hash: last.hash }], anchor.createdAt)];
  assert.equal(both(b).ok, true);
  const e = both(b, [anchor.root]);
  assert.equal(e.ok, false);
  assert.equal(e.expected[0]!.reason, 'NOT_IN_BUNDLE');
});

test('anchor whose root was edited to the expected value is caught (ROOT_MISMATCH)', async () => {
  const { anchor, issue11 } = await project();
  const b = bundleOf([issue11], [anchor]);
  b.anchors![0]!.heads[0]!.seq = 2;
  const e = both(b, [anchor.root]);
  assert.equal(e.ok, false);
  assert.equal(e.expected[0]!.reason, 'ANCHOR_PROBLEM');
  assert.equal(e.anchorProblems[0]!.problems[0]!.problem, 'ROOT_MISMATCH');
});

test('expected root: case and spaces are ignored, a malformed value is refused by both', async () => {
  const { anchor, issue11 } = await project();
  const b = bundleOf([issue11], [anchor]);
  assert.equal(both(b, [`  ${anchor.root.toUpperCase()} `]).ok, true);
  assert.throws(() => verifyBundle(b, ['abc']), /64-character/);
  assert.throws(() => standalone.verifyBundle(b, ['abc']), /64-character/);
});

test('command line: anchors and roots are always printed; --expect-root sets the exit code', async () => {
  const { anchor, issue11, issue12 } = await project();
  const dir = mkdtempSync(join(tmpdir(), 'ipc-scope-'));
  const one = join(dir, 'SALES-11.json');
  writeFileSync(one, JSON.stringify(bundleOf([issue11], [anchor])));
  const run = (...args: string[]) => spawnSync(process.execPath, [VERIFIER, ...args], { encoding: 'utf8' });

  const r1 = run(one);
  assert.equal(r1.status, 0, r1.stdout);
  assert.match(r1.stdout, /OK {5}SALES-11 \(10011\) — 3 entries, intact; covered by 1 anchor\(s\)/);
  assert.match(r1.stdout, /taken 2025-11-15T09:46:40\.000Z \(project:SALES\): checked 1 issue\(s\), 1 not in this bundle \(not checked\)/);
  assert.ok(r1.stdout.includes(`root ${anchor.root}`), 'full root printed');
  assert.match(r1.stdout, /NOTE {3}anchors are only as good as their copy outside this file/);

  assert.equal(run(one, '--expect-root', anchor.root).status, 0);
  const wrong = run(one, '--expect-root', 'b'.repeat(64));
  assert.equal(wrong.status, 1);
  assert.match(wrong.stdout, /EXPECT b{64} — FAILED: no anchor with this root is in the bundle/);

  const none = join(dir, 'none.json');
  writeFileSync(none, JSON.stringify(bundleOf([issue11, issue12], [])));
  const r2 = run(none);
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /ANCHORS none in this bundle/);
  assert.equal(run(none, '--expect-root', anchor.root).status, 1);

  assert.equal(run(one, '--expect-root').status, 2, 'missing value');
  assert.equal(run(one, '--bogus').status, 2, 'unknown flag');
  assert.equal(run(one, '--expect-root', 'xyz').status, 2, 'malformed root');
});
