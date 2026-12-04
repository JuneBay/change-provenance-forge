import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendEntry, readChain } from '../src/chain/ledger';
import { verifyChain } from '../src/chain/verify';
import { hashEntry } from '../src/chain/entry';
import { ZERO_HASH } from '../src/chain/hash';
import { MemoryStore } from '../src/store/memory';
import type { Entry } from '../src/chain/types';
import { clock, draft } from './helpers';

async function chainOf(store: MemoryStore, issueId: string, count: number) {
  const now = clock();
  for (let i = 0; i < count; i++) await appendEntry(store, issueId, draft(), { now });
  return readChain(store, issueId);
}

test('appended entries link to each other and verify', async () => {
  const store = new MemoryStore();
  const { entries, head } = await chainOf(store, '10001', 5);
  assert.equal(entries.length, 5);
  assert.equal(entries[0]!.prev, ZERO_HASH);
  for (let i = 1; i < 5; i++) assert.equal(entries[i]!.prev, entries[i - 1]!.hash);
  assert.deepEqual(head, { seq: 5, hash: entries[4]!.hash });
  const r = verifyChain('10001', entries, head);
  assert.equal(r.ok, true);
  assert.equal(r.head, entries[4]!.hash);
});

test('chains of different issues are independent', async () => {
  const store = new MemoryStore();
  await chainOf(store, 'A1', 3);
  await chainOf(store, 'B2', 2);
  assert.equal((await readChain(store, 'A1')).entries.length, 3);
  assert.equal((await readChain(store, 'B2')).entries.length, 2);
});

test('an edited entry is caught at that entry', async () => {
  const store = new MemoryStore();
  await chainOf(store, '10001', 5);
  store.tamper('10001', 3, (e) => (e.changes[0]!.toString = 'Done'));
  const { entries, head } = await readChain(store, '10001');
  const r = verifyChain('10001', entries, head);
  assert.equal(r.ok, false);
  assert.equal(r.brokenAt, 3);
  assert.equal(r.reason, 'HASH_MISMATCH');
});

test('an edited entry with a recomputed fingerprint is caught at the next entry', async () => {
  const store = new MemoryStore();
  await chainOf(store, '10001', 5);
  store.tamper('10001', 3, (e) => {
    e.actor = 'acc-mallory';
    e.hash = hashEntry(e);
  });
  const { entries } = await readChain(store, '10001');
  const r = verifyChain('10001', entries);
  assert.equal(r.brokenAt, 4);
  assert.equal(r.reason, 'PREV_MISMATCH');
});

test('a removed entry in the middle is caught', async () => {
  const store = new MemoryStore();
  await chainOf(store, '10001', 5);
  store.remove('10001', 3);
  const { entries, head } = await readChain(store, '10001');
  assert.equal(entries.length, 2, 'reading stops at the gap');
  const r = verifyChain('10001', entries, head);
  assert.equal(r.reason, 'TAIL_MISSING');
});

test('entries renumbered after a removal are caught', async () => {
  const store = new MemoryStore();
  const { entries } = await chainOf(store, '10001', 4);
  const shifted = [entries[0]!, entries[2]!, entries[3]!].map((e, i) => ({ ...e, seq: i + 1 })) as Entry[];
  const r = verifyChain('10001', shifted);
  assert.equal(r.ok, false);
  assert.equal(r.brokenAt, 2);
});

test('an entry copied from another issue is caught', async () => {
  const store = new MemoryStore();
  const a = await chainOf(store, 'A1', 2);
  const r = verifyChain('B2', a.entries);
  assert.equal(r.reason, 'WRONG_ISSUE');
});

test('the same delivery twice is appended once', async () => {
  const store = new MemoryStore();
  const d = draft({ dedupeKey: 'cl.555' });
  assert.equal((await appendEntry(store, '10001', d)).status, 'appended');
  assert.equal((await appendEntry(store, '10001', d)).status, 'duplicate');
  assert.equal((await readChain(store, '10001')).entries.length, 1);
});

test('20 writers at once on one issue produce one unbroken chain with no lost entries', async () => {
  const store = new MemoryStore();
  let races = 0;
  store.beforePut = async () => {
    // Yield so other writers interleave between reading the head and writing.
    await new Promise((r) => setImmediate(r));
  };
  const orig = store.putEntryIfAbsent.bind(store);
  store.putEntryIfAbsent = async (e) => {
    const ok = await orig(e);
    if (!ok) races++;
    return ok;
  };
  const now = clock();
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) => appendEntry(store, '10001', draft({ dedupeKey: `cl.${i}` }), { now })),
  );
  assert.ok(results.every((r) => r.status === 'appended'));
  assert.ok(races > 0, 'the test must actually create races');
  const { entries, head } = await readChain(store, '10001');
  assert.equal(entries.length, 20);
  assert.equal(verifyChain('10001', entries, head).ok, true);
  assert.equal(head!.seq, 20, 'head hint never moves backwards, whatever order writers finish in');
});

test('a stale head (writer stopped before moving it) is stepped over and repaired', async () => {
  const store = new MemoryStore();
  await chainOf(store, '10001', 3);
  const first = (await readChain(store, '10001')).entries[0]!;
  store.forceHead('10001', { seq: 1, hash: first.hash });
  const r = await appendEntry(store, '10001', draft());
  assert.equal(r.status, 'appended');
  assert.equal(r.status === 'appended' && r.entry.seq, 4);
  const { entries, head } = await readChain(store, '10001');
  assert.equal(verifyChain('10001', entries, head).ok, true);
  assert.deepEqual(head, { seq: 4, hash: entries[3]!.hash });
});

test('a head record that disagrees with the entries is caught', async () => {
  const store = new MemoryStore();
  const { entries } = await chainOf(store, '10001', 3);
  const r = verifyChain('10001', entries, { seq: 2, hash: 'f'.repeat(64) });
  assert.equal(r.reason, 'HEAD_MISMATCH');
});

test('a failed write releases the duplicate guard so the event can be retried', async () => {
  const store = new MemoryStore();
  const d = draft({ dedupeKey: 'cl.777' });
  store.beforePut = () => {
    throw new Error('storage unavailable');
  };
  await assert.rejects(appendEntry(store, '10001', d), /storage unavailable/);
  store.beforePut = undefined;
  assert.equal((await appendEntry(store, '10001', d)).status, 'appended');
});

test('an empty chain verifies', () => {
  const r = verifyChain('10001', []);
  assert.deepEqual(r, { issueId: '10001', ok: true, entries: 0, head: ZERO_HASH, redacted: [], redactions: [] });
});
