import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendEntry, readChain } from '../src/chain/ledger';
import { makeAnchor } from '../src/chain/anchor';
import { verifyBundle, type Bundle } from '../src/chain/bundle';
import { MemoryStore } from '../src/store/memory';
import { clock, draft } from './helpers';
import { forgeCopy } from '../tools/demo/forge-copy.mjs';
import * as standalone from '../tools/verify-bundle.mjs';

const TOOL = fileURLToPath(new URL('../tools/demo/forge-copy.mjs', import.meta.url));
const VERIFIER = fileURLToPath(new URL('../tools/verify-bundle.mjs', import.meta.url));

/** QA-12 with 5 entries; anchor taken after entry 4. */
async function bundle(): Promise<Bundle> {
  const store = new MemoryStore();
  const now = clock();
  for (let i = 0; i < 5; i++) await appendEntry(store, '10012', draft({ actor: i % 2 ? 'acc-bob' : 'acc-alice' }), { now });
  const c = await readChain(store, '10012');
  const anchor = makeAnchor('project:QA', [{ issueId: '10012', seq: 4, hash: c.entries[3]!.hash }], 1_763_200_000_000);
  return {
    format: 'issue-provenance-bundle',
    v: 1,
    exportedAt: 1_763_300_000_000,
    site: 'example.atlassian.net',
    issues: [{ issueId: '10012', issueKey: 'QA-12', head: c.head ?? null, entries: c.entries }],
    anchors: [anchor],
  };
}

function both(b: Bundle) {
  const app = verifyBundle(b);
  const alone = standalone.verifyBundle(b);
  assert.equal(app.ok, alone.ok, 'app and standalone verifier agree');
  assert.equal(app.issues[0]!.reason, alone.issues[0].reason);
  return alone;
}

test('edit only: verifier points at the edited entry (HASH_MISMATCH)', async () => {
  const b = await bundle();
  const before = structuredClone(b);
  const f = forgeCopy(b, { issue: 'QA-12', entry: 3, path: 'actor', value: 'acc-mallory' });
  assert.deepEqual(b, before, 'input bundle untouched');
  const r = both(f);
  assert.equal(r.ok, false);
  assert.equal(r.issues[0].brokenAt, 3);
  assert.equal(r.issues[0].reason, 'HASH_MISMATCH');
  assert.match(f.note, /^TEST COPY/);
});

test('recomputed fingerprints: chain passes alone, the earlier anchor catches it', async () => {
  const f = forgeCopy(await bundle(), { issue: 'QA-12', entry: 3, path: 'changes.0.toString', value: 'Done', rehash: true });
  const r = both(f);
  assert.equal(r.issues[0].ok, true, 'chain on its own looks intact');
  assert.equal(r.ok, false);
  assert.deepEqual(r.anchorProblems[0]!.problems, [{ issueId: '10012', problem: 'ANCHORED_ENTRY_CHANGED', seq: 4 }]);
});

test('known limit: an edit after the last anchor, with fingerprints recomputed, passes', async () => {
  const f = forgeCopy(await bundle(), { issue: 'QA-12', entry: 5, path: 'actor', value: 'acc-mallory', rehash: true });
  assert.equal(both(f).ok, true);
});

test('refuses unknown issue, entry, path and protected fields', async () => {
  const b = await bundle();
  const bad: [Record<string, unknown>, RegExp][] = [
    [{ issue: 'QA-99', entry: 1, path: 'actor' }, /not in the bundle/],
    [{ issue: 'QA-12', entry: 9, path: 'actor' }, /entry 9 is not in/],
    [{ issue: 'QA-12', entry: 1, path: 'hash' }, /cannot be edited/],
    [{ issue: 'QA-12', entry: 1, path: 'seq' }, /cannot be edited/],
    [{ issue: 'QA-12', entry: 1, path: 'changes.7.toString' }, /does not exist/],
    [{ issue: 'QA-12', entry: 1, path: 'changes.0.nothing' }, /does not exist/],
  ];
  for (const [o, re] of bad) assert.throws(() => forgeCopy(b, { value: 'x', ...o } as Parameters<typeof forgeCopy>[1]), re);
});

test('command line: forged copies make the verifier exit 1 with the expected lines', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ipc-demo-'));
  const src = join(dir, 'QA-12.bundle.json');
  writeFileSync(src, JSON.stringify(await bundle()));
  const ok = spawnSync(process.execPath, [VERIFIER, src], { encoding: 'utf8' });
  assert.equal(ok.status, 0);

  const edited = join(dir, 'edited.json');
  const t1 = spawnSync(process.execPath, [TOOL, src, edited, '--issue', 'QA-12', '--entry', '3', '--set', 'actor=acc-mallory'], { encoding: 'utf8' });
  assert.equal(t1.status, 0, t1.stderr);
  const v1 = spawnSync(process.execPath, [VERIFIER, edited], { encoding: 'utf8' });
  assert.equal(v1.status, 1);
  assert.match(v1.stdout, /BROKEN QA-12 \(10012\) — BROKEN at entry 3: HASH_MISMATCH/);

  const rehashed = join(dir, 'rehashed.json');
  const t2 = spawnSync(process.execPath, [TOOL, src, rehashed, '--issue', 'QA-12', '--entry', '3', '--set', 'eventAt=1763000000999', '--json', '--rehash'], { encoding: 'utf8' });
  assert.equal(t2.status, 0, t2.stderr);
  assert.equal(JSON.parse(readFileSync(rehashed, 'utf8')).issues[0].entries[2].eventAt, 1763000000999);
  const v2 = spawnSync(process.execPath, [VERIFIER, rehashed], { encoding: 'utf8' });
  assert.equal(v2.status, 1);
  assert.match(v2.stdout, /OK {5}QA-12 \(10012\) — 5 entries, intact/);
  assert.match(v2.stdout, /ANCHOR [0-9a-f]{12}… 10012: ANCHORED_ENTRY_CHANGED at entry 4/);

  const usage = spawnSync(process.execPath, [TOOL, src], { encoding: 'utf8' });
  assert.equal(usage.status, 2);
});
