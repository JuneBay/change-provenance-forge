// Boundary tests: bulk volume, concurrency, exhaustive and randomised tamper detection, malformed input.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendEntry, readChain } from '../src/chain/ledger';
import { verifyChain } from '../src/chain/verify';
import { compactValue, hashEntry, MAX_VALUE_CHARS } from '../src/chain/entry';
import { checkAnchor, makeAnchor } from '../src/chain/anchor';
import { verifyBundle, type Bundle } from '../src/chain/bundle';
import { canonicalize } from '../src/chain/canonical';
import { entryKey } from '../src/store/kvs';
import { MemoryStore } from '../src/store/memory';
import type { Entry } from '../src/chain/types';
import * as standalone from '../tools/verify-bundle.mjs';
import { clock, draft } from './helpers';

/** Small seeded PRNG so failures can be replayed. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function chain(n: number, issueId = '10001') {
  const store = new MemoryStore();
  const now = clock();
  for (let i = 0; i < n; i++) {
    const changes = i % 3 === 0
      ? [{ field: 'status', fieldId: 'status', from: '1', fromString: 'Open', to: '3', toString: 'Done' }, { field: 'labels', fieldId: 'labels', from: null, fromString: '', to: null, toString: 'audit 감사' }]
      : [{ field: 'priority', fieldId: 'priority', from: '2', fromString: 'Low', to: '1', toString: 'High' }];
    await appendEntry(store, issueId, draft({ changes, refId: i % 4 === 0 ? String(i) : null }), { now });
  }
  return { store, ...(await readChain(store, issueId)) };
}

// ---- volume -------------------------------------------------------------

test('volume: 200 issues × 20 entries, one anchor, bundle verifies in both verifiers', async () => {
  const store = new MemoryStore();
  const now = clock();
  const started = performance.now();
  for (let i = 0; i < 200; i++) for (let j = 0; j < 20; j++) await appendEntry(store, `I${i}`, draft({ dedupeKey: `cl.${i}.${j}` }), { now });
  const appendMs = performance.now() - started;
  const issues = [];
  const heads = [];
  for (let i = 0; i < 200; i++) {
    const c = await readChain(store, `I${i}`);
    assert.equal(c.entries.length, 20);
    issues.push({ issueId: `I${i}`, issueKey: `QA-${i + 1}`, head: c.head ?? null, entries: c.entries });
    heads.push({ issueId: `I${i}`, seq: 20, hash: c.entries[19]!.hash });
  }
  const bundle: Bundle = { format: 'issue-provenance-bundle', v: 1, exportedAt: 1, site: 'x', issues, anchors: [makeAnchor('project:QA', heads, 1)] };
  const t0 = performance.now();
  assert.equal(verifyBundle(bundle).ok, true);
  const verifyMs = performance.now() - t0;
  assert.equal(standalone.verifyBundle(JSON.parse(JSON.stringify(bundle))).ok, true);
  console.log(`  volume: 4,000 appends ${appendMs.toFixed(0)} ms · verify 4,000 entries + anchor ${verifyMs.toFixed(0)} ms · bundle ${(JSON.stringify(bundle).length / 1024).toFixed(0)} KiB`);
});

test('volume: one issue with 2,000 entries verifies, and an edit at entry 1,999 is found there', async () => {
  const { store, entries, head } = await chain(2000);
  assert.equal(verifyChain('10001', entries, head).ok, true);
  store.tamper('10001', 1999, (e) => (e.eventAt += 1));
  const r = verifyChain('10001', (await readChain(store, '10001')).entries, head);
  assert.equal(r.brokenAt, 1999);
});

// ---- concurrency ----------------------------------------------------------

function jitter(store: MemoryStore, seed: number) {
  const r = rng(seed);
  store.beforePut = () => new Promise((res) => setTimeout(res, Math.floor(r() * 3)));
}

test('concurrency: 30 issues × 8 writers at once, all interleaved, no entry lost or doubled', async () => {
  const store = new MemoryStore();
  jitter(store, 7);
  const now = clock();
  const jobs = [];
  for (let i = 0; i < 30; i++) for (let w = 0; w < 8; w++) jobs.push(appendEntry(store, `I${i}`, draft({ dedupeKey: `cl.${i}.${w}` }), { now }));
  const res = await Promise.all(jobs);
  assert.ok(res.every((r) => r.status === 'appended'));
  for (let i = 0; i < 30; i++) {
    const { entries, head } = await readChain(store, `I${i}`);
    assert.equal(entries.length, 8);
    assert.equal(verifyChain(`I${i}`, entries, head).ok, true);
    assert.deepEqual(head, { seq: 8, hash: entries[7]!.hash });
  }
});

test('concurrency: the same event delivered 10 times at once is recorded once', async () => {
  const store = new MemoryStore();
  jitter(store, 11);
  const d = draft({ dedupeKey: 'cl.4242' });
  const res = await Promise.all(Array.from({ length: 10 }, () => appendEntry(store, '10001', d)));
  assert.equal(res.filter((r) => r.status === 'appended').length, 1);
  assert.equal(res.filter((r) => r.status === 'duplicate').length, 9);
  assert.equal((await readChain(store, '10001')).entries.length, 1);
});

test('concurrency: if moving the head fails after the entry is written, the entry stays and a redelivery is not recorded twice', async () => {
  const store = new MemoryStore();
  const d = draft({ dedupeKey: 'cl.9001' });
  const realSetHead = store.setHead.bind(store);
  store.setHead = async () => {
    throw new Error('head write failed');
  };
  const first = await appendEntry(store, '10001', d);
  assert.equal(first.status, 'appended', 'the entry is written; the head is only a hint');
  store.setHead = realSetHead;
  assert.equal((await appendEntry(store, '10001', d)).status, 'duplicate');
  const { entries, head } = await readChain(store, '10001');
  assert.equal(entries.length, 1);
  assert.equal(head, undefined, 'head was never written');
  assert.equal(verifyChain('10001', entries, head).ok, true);
  const next = await appendEntry(store, '10001', draft());
  assert.equal(next.status === 'appended' && next.entry.seq, 2, 'next writer steps over the entry the head missed');
});

test('concurrency: a writer that keeps losing gives up after maxAttempts and frees its duplicate guard', async () => {
  const store = new MemoryStore();
  store.putEntryIfAbsent = async () => false; // every slot looks taken
  store.getEntry = async () => undefined; // ...but reads back empty
  await assert.rejects(appendEntry(store, '10001', draft({ dedupeKey: 'cl.1' }), { maxAttempts: 5 }), /no free slot after 5 attempts/);
  assert.deepEqual([...store.dedupe.values()].map((c) => c.released), [true], 'claim released, so a redelivery can retry at once');
  store.putEntryIfAbsent = MemoryStore.prototype.putEntryIfAbsent;
  store.getEntry = MemoryStore.prototype.getEntry;
  assert.equal((await appendEntry(store, '10001', draft({ dedupeKey: 'cl.1' }))).status, 'appended');
});

// ---- tamper detection -----------------------------------------------------

/** Every way of changing one value inside one entry. */
function mutations(e: Entry): [string, (x: Entry) => void][] {
  const m: [string, (x: Entry) => void][] = [
    ['v', (x) => ((x as { v: number }).v = 2)],
    ['issueId', (x) => (x.issueId = '10002')],
    ['seq', (x) => (x.seq += 1)],
    ['kind', (x) => (x.kind = 'issue_deleted')],
    ['source', (x) => (x.source = x.source === 'event' ? 'reconcile' : 'event')],
    ['eventAt', (x) => (x.eventAt += 1)],
    ['recordedAt', (x) => (x.recordedAt -= 1)],
    ['actor', (x) => (x.actor = x.actor === null ? 'acc-z' : null)],
    ['changelogId', (x) => (x.changelogId = x.changelogId === null ? '1' : null)],
    ['refId', (x) => (x.refId = x.refId === null ? '1' : null)],
    ['prev', (x) => (x.prev = flip(x.prev))],
    ['hash', (x) => (x.hash = flip(x.hash))],
    ['changes+', (x) => x.changes.push({ field: 'x', fieldId: null, from: null, fromString: null, to: null, toString: null })],
    ['changes-', (x) => x.changes.pop()],
  ];
  e.changes.forEach((_, i) => {
    for (const k of ['field', 'fieldId', 'from', 'fromString', 'to', 'toString'] as const) {
      m.push([`changes[${i}].${k}`, (x) => (x.changes[i]![k] = x.changes[i]![k] === null ? 'v' : x.changes[i]![k] + '·')]);
    }
  });
  return m;
}
const flip = (h: string) => (h[0] === '0' ? '1' : '0') + h.slice(1);

test('tamper: every single-value change in every entry is caught at or before that entry', async () => {
  const { entries, head } = await chain(12);
  let cases = 0;
  for (let i = 0; i < entries.length; i++) {
    for (const [name, mutate] of mutations(entries[i] as Entry)) {
      const copy = structuredClone(entries) as Entry[];
      mutate(copy[i]!);
      const r = verifyChain('10001', copy, head);
      assert.equal(r.ok, false, `entry ${i + 1}, ${name} not caught`);
      assert.ok(r.brokenAt! <= i + 2, `entry ${i + 1}, ${name} caught too late (${r.brokenAt})`);
      const s = standalone.verifyChain('10001', JSON.parse(JSON.stringify(copy)), head);
      assert.equal(s.ok, false);
      assert.equal(s.reason, r.reason, `entry ${i + 1}, ${name}: verifiers disagree`);
      cases++;
    }
  }
  console.log(`  tamper: ${cases} single-value changes, all caught, both verifiers agree`);
});

test('tamper: an edit with every later fingerprint recomputed passes the chain but fails the anchor', async () => {
  const { entries } = await chain(10);
  const anchor = makeAnchor('p', [{ issueId: '10001', seq: 10, hash: entries[9]!.hash }], 1);
  for (let i = 0; i < 10; i++) {
    const copy = structuredClone(entries) as Entry[];
    copy[i]!.actor = 'acc-mallory';
    for (let k = i; k < copy.length; k++) {
      if (k > 0) copy[k]!.prev = copy[k - 1]!.hash;
      copy[k]!.hash = hashEntry(copy[k]!);
    }
    assert.equal(verifyChain('10001', copy).ok, true);
    assert.deepEqual(checkAnchor(anchor, new Map([['10001', copy]])), [{ issueId: '10001', problem: 'ANCHORED_ENTRY_CHANGED', seq: 10 }]);
  }
});

test('tamper: swapping, duplicating or inserting entries is caught', async () => {
  const { entries, head } = await chain(6);
  const swap = structuredClone(entries);
  [swap[2], swap[3]] = [swap[3]!, swap[2]!];
  assert.equal(verifyChain('10001', swap, head).brokenAt, 3);
  const dup = structuredClone(entries);
  dup.splice(3, 0, structuredClone(dup[2]!));
  assert.equal(verifyChain('10001', dup, head).brokenAt, 4);
  const ins = structuredClone(entries);
  ins.splice(2, 0, { ...structuredClone(ins[1]!), seq: 3, actor: 'acc-z' });
  assert.equal(verifyChain('10001', ins).ok, false);
});

test('tamper: dropping the last entries is caught with the head record or an anchor — and not without either (documented limit)', async () => {
  const { entries, head } = await chain(5);
  const cut = entries.slice(0, 3);
  assert.equal(verifyChain('10001', cut, head).reason, 'TAIL_MISSING');
  const anchor = makeAnchor('p', [{ issueId: '10001', seq: 5, hash: entries[4]!.hash }], 1);
  assert.equal(checkAnchor(anchor, new Map([['10001', cut]]))[0]!.problem, 'ANCHORED_ENTRY_MISSING');
  assert.equal(verifyChain('10001', cut).ok, true, 'a shorter prefix alone is still a valid chain');
});

test('tamper: 2,000 random edits (seeded) are all caught', async () => {
  const { entries, head } = await chain(15);
  const r = rng(20261119);
  for (let n = 0; n < 2000; n++) {
    const copy = structuredClone(entries) as Entry[];
    const i = Math.floor(r() * copy.length);
    const ms = mutations(copy[i]!);
    const [name, mutate] = ms[Math.floor(r() * ms.length)]!;
    mutate(copy[i]!);
    // (recomputing after a 'hash' edit would just restore the original — not a tamper)
    if (name !== 'hash' && r() < 0.3) {
      // also try to cover it up by recomputing this entry's own fingerprint
      copy[i]!.hash = hashEntry(copy[i]!);
    }
    assert.equal(verifyChain('10001', copy, head).ok, false, `run ${n}: entry ${i + 1} ${name}`);
  }
});

// ---- malformed input --------------------------------------------------------

test('malformed: an entry whose values cannot be encoded is reported, not thrown', async () => {
  const { entries } = await chain(3);
  const bad = structuredClone(entries) as unknown as Record<string, unknown>[];
  bad[1]!.eventAt = 1.5;
  const r = verifyChain('10001', bad as unknown as Entry[]);
  assert.equal(r.ok, false);
  assert.equal(r.brokenAt, 2);
  assert.equal(r.reason, 'MALFORMED_ENTRY');
  const s = standalone.verifyChain('10001', bad);
  assert.equal(s.reason, 'MALFORMED_ENTRY');
});

test('malformed: missing fields or wrong types are caught, and a bundle with them still gets a report', async () => {
  const { entries, head } = await chain(3);
  for (const breakIt of [
    (e: Record<string, unknown>) => delete e.changes,
    (e: Record<string, unknown>) => (e.changes = 'none'),
    (e: Record<string, unknown>) => (e.seq = '2'),
    (e: Record<string, unknown>) => (e.hash = 123),
    (e: Record<string, unknown>) => (e.actor = { id: 'x' }),
  ]) {
    const copy = structuredClone(entries) as unknown as Record<string, unknown>[];
    breakIt(copy[1]!);
    assert.equal(verifyChain('10001', copy as unknown as Entry[], head).ok, false);
    const b = { format: 'issue-provenance-bundle', v: 1, exportedAt: 1, site: 'x', issues: [{ issueId: '10001', issueKey: 'QA-1', head, entries: copy }], anchors: [] };
    assert.equal(standalone.verifyBundle(b).ok, false);
  }
});

// ---- encoding boundaries ----------------------------------------------------

test('encoding: values at the size limit are kept, one character over is replaced by a digest', () => {
  const at = 'a'.repeat(MAX_VALUE_CHARS);
  assert.equal(compactValue(at), at);
  assert.match(compactValue(at + 'a')!, /^sha256:[0-9a-f]{64}:len=2001$/);
  assert.notEqual(compactValue('b'.repeat(3000)), compactValue('c'.repeat(3000)));
  assert.equal(compactValue(42), '42');
  assert.equal(compactValue(undefined), null);
});

test('encoding: Unicode is hashed exactly as given (no normalisation), identically in both verifiers', () => {
  const nfc = 'é'; // e-acute as one code point
  const nfd = 'é'; // e + combining acute accent
  assert.notEqual(canonicalize(nfc), canonicalize(nfd));
  for (const s of [nfc, nfd, '😀', '\ud800', '한글 "따옴표" \\ / \u0000  ', '']) {
    assert.equal(standalone.canonicalize({ s, k: [s] }), canonicalize({ s, k: [s] }), JSON.stringify(s));
  }
  // keys sort by UTF-16 code units in both
  const keys = { 'ä': 1, z: 2, 'Z': 3, '한': 4, '😀': 5, a: 6 };
  assert.equal(standalone.canonicalize(keys), canonicalize(keys));
});

test('encoding: KVS entry keys sort in chain order and refuse unsafe issue ids', () => {
  const ks = [1, 2, 9, 10, 11, 100, 9_999_999_999].map((s) => entryKey('10001', s));
  assert.deepEqual([...ks].sort(), ks);
  assert.throws(() => entryKey('100/01', 1));
  assert.throws(() => entryKey('', 1));
});

test('anchor boundaries: an empty anchor and a zero-length head are valid', () => {
  const empty = makeAnchor('p', [], 1);
  assert.deepEqual(checkAnchor(empty, new Map()), []);
  const zero = makeAnchor('p', [{ issueId: 'A', seq: 0, hash: '0'.repeat(64) }], 1);
  assert.deepEqual(checkAnchor(zero, new Map([['A', []]])), []);
});
