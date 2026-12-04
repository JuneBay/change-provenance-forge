import type { Entry } from '../src/chain/types';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize } from '../src/chain/canonical';
import { hashEntry } from '../src/chain/entry';
import { appendEntry, readChain } from '../src/chain/ledger';
import { makeAnchor } from '../src/chain/anchor';
import { verifyBundle, type Bundle } from '../src/chain/bundle';
import { MemoryStore } from '../src/store/memory';
import { clock, draft } from './helpers';
import * as standalone from '../tools/verify-bundle.mjs';

const VERIFIER = fileURLToPath(new URL('../tools/verify-bundle.mjs', import.meta.url));

async function makeBundle(): Promise<Bundle> {
  const store = new MemoryStore();
  const now = clock();
  const korean = [{ field: 'summary', fieldId: 'summary', from: null, fromString: '욕실 타일 들뜸', to: null, toString: '욕실 타일 들뜸 (재점검)' }];
  for (let i = 0; i < 4; i++) await appendEntry(store, '10001', draft(i === 2 ? { changes: korean } : {}), { now });
  for (let i = 0; i < 2; i++) await appendEntry(store, '10002', draft({ kind: 'comment_written', changelogId: null, refId: String(i), changes: [] }), { now });
  const a = await readChain(store, '10001');
  const b = await readChain(store, '10002');
  const anchor = makeAnchor('project:DEMO', [
    { issueId: '10001', seq: 3, hash: a.entries[2]!.hash },
    { issueId: '10002', seq: 2, hash: b.entries[1]!.hash },
  ], 1_763_200_000_000);
  return {
    format: 'issue-provenance-bundle',
    v: 1,
    exportedAt: 1_763_300_000_000,
    site: 'example.atlassian.net',
    issues: [
      { issueId: '10001', issueKey: 'DEMO-1', head: a.head ?? null, entries: a.entries },
      { issueId: '10002', issueKey: 'DEMO-2', head: b.head ?? null, entries: b.entries },
    ],
    anchors: [anchor],
  };
}

test('standalone verifier encodes and hashes exactly like the app', async () => {
  const b = await makeBundle();
  for (const i of b.issues) {
    for (const e of i.entries) {
      assert.equal(standalone.canonicalize(e), canonicalize(e));
      assert.equal(standalone.entryHash(e), hashEntry(e as Entry));
      assert.equal(standalone.entryHash(e), e.hash);
    }
  }
});

test('standalone verifier and app agree on an intact bundle and on a tampered one', async () => {
  const b = await makeBundle();
  assert.equal(verifyBundle(b).ok, true);
  assert.equal(standalone.verifyBundle(b).ok, true);

  const t: Bundle = structuredClone(b);
  (t.issues[0]!.entries[1] as Entry).actor = 'acc-mallory';
  const app = verifyBundle(t);
  const alone = standalone.verifyBundle(t);
  assert.equal(app.ok, false);
  assert.equal(alone.ok, false);
  assert.equal(app.issues[0]!.brokenAt, 2);
  assert.equal(alone.issues[0].brokenAt, 2);
  assert.equal(app.issues[0]!.reason, alone.issues[0].reason);
});

test('command line: exit 0 when intact, 1 when broken, 2 when unreadable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ipc-'));
  const b = await makeBundle();
  const good = join(dir, 'good.json');
  writeFileSync(good, JSON.stringify(b));
  const out = execFileSync(process.execPath, [VERIFIER, good], { encoding: 'utf8' });
  assert.match(out, /RESULT: intact/);
  assert.match(out, /OK {5}DEMO-1 \(10001\) — 4 entries, intact/);

  const t: Bundle = structuredClone(b);
  t.issues[0]!.entries.pop(); // drop the last entry; the head record still says 4
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, JSON.stringify(t));
  const r = spawnSync(process.execPath, [VERIFIER, bad], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /BROKEN DEMO-1 \(10001\) — BROKEN at entry 4: TAIL_MISSING/);

  const junk = join(dir, 'junk.json');
  writeFileSync(junk, '{not json');
  assert.equal(spawnSync(process.execPath, [VERIFIER, junk]).status, 2);
});
