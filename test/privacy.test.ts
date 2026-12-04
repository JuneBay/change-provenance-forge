// Personal data reporting: account index, weekly report job,
// redaction of entries naming a closed account, and how both verifiers, the
// reconciliation, the Rovo actions and anchors treat redacted entries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountHash, accountKey, noteAccount, noteEntry, parseAccountKey, SETTINGS_REF, tombstoneKey, type AccountRef } from '../src/accounts';
import { saveSettings, SETTINGS_KEY, type AdminDeps } from '../src/admin';
import { checkAnchor, makeAnchor } from '../src/chain/anchor';
import { verifyBundle, type Bundle } from '../src/chain/bundle';
import { appendEntry, readChain } from '../src/chain/ledger';
import { reconcile, type JiraHistory } from '../src/chain/reconcile';
import { normalizeChanges } from '../src/chain/entry';
import { accountsOf, mentionsAccount, redactedDigest, redactedForm, redactionDraft } from '../src/chain/redact';
import { accountIdsIn, looksLikeAccountId } from '../src/chain/accountid';
import { isRedacted, type Entry, type RedactedEntry, type StoredEntry } from '../src/chain/types';
import { REDACTED_FIELDS, REDACTED_TEXT, verifyChain } from '../src/chain/verify';
import { BACKFILL_KEY, BATCH_GRACE_MS, CYCLE_KEY, DEFAULT_BUDGET_MS, eraseProgressKey, LEGACY_PENDING_KEY, PENDING_PER_KEY, readPending, REPORT_BATCH, REPORT_POS_KEY, runPersonalDataJob, type AccountUpdate, type IndexKv, type PrivacyDeps, type ReportAccount, type ReportResponse } from '../src/privacy';
import { projectSummary, verifyIssue, whoChanged } from '../src/rovo';
import { backfill, changesBy, issueStatus, onEvent, type Deps } from '../src/service';
import { MemoryStore } from '../src/store/memory';
import { clock } from './helpers';
import * as standalone from '../tools/verify-bundle.mjs';

const VERIFIER = fileURLToPath(new URL('../tools/verify-bundle.mjs', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'ipc-privacy-'));
let files = 0;

const ALICE = '5b10a2844c20165700ede21a';
const BOB = '5b10ac8d82e05b22cc7d4ef5';
const CAROL = '557058:f58131cb-b67d-43c7-b30d-6b58d40bd077';
const T0 = Date.UTC(2026, 11, 1, 9, 0, 0);

/** In-memory app storage with prefix listing, like KVS. */
class MemKv implements IndexKv {
  data = new Map<string, unknown>();
  sets: string[] = [];
  deletes: string[] = [];
  failSet?: (key: string) => boolean;
  async get<T>(key: string) {
    return structuredClone(this.data.get(key)) as T | undefined;
  }
  async set(key: string, value: unknown) {
    if (this.failSet?.(key)) throw new Error('storage unavailable');
    this.sets.push(key);
    this.data.set(key, structuredClone(value));
  }
  async delete(key: string) {
    this.deletes.push(key);
    this.data.delete(key);
  }
  async list<T>(prefix: string) {
    return [...this.data.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key, value: structuredClone(this.data.get(key)) as T }));
  }
  accountKeys() {
    return [...this.data.keys()].filter((k) => k.startsWith('u:')).sort();
  }
}

const statusItem = (from: string, to: string) => ({ field: 'status', fieldId: 'status', from: null, fromString: from, to: null, toString: to });
const assigneeItem = (from: string | null, fromName: string | null, to: string | null, toName: string | null) => ({ field: 'assignee', fieldId: 'assignee', from, fromString: fromName, to, toString: toName });

function setup() {
  const store = new MemoryStore();
  const kv = new MemKv();
  const histories = new Map<string, JiraHistory[]>();
  const deps: Deps = { store, now: clock(T0 + 10_000_000), getChangelog: async (id) => histories.get(id) ?? [], accounts: kv };
  let cl = 300;
  async function change(issueId: string, actor: string, items: unknown[], live = true) {
    const id = ++cl;
    const at = T0 + id * 1000;
    const h = histories.get(issueId) ?? [];
    h.push({ id: String(id), created: new Date(at).toISOString(), author: { accountId: actor }, items });
    histories.set(issueId, h);
    if (live) await onEvent(deps, { eventType: 'avi:jira:updated:issue', timestamp: String(at), atlassianId: actor, issue: { id: issueId, key: `LEO-${issueId}` }, changelog: { id: String(id), items } });
    return String(id);
  }
  return { store, kv, histories, deps, change };
}

function response(status: number, body: unknown = null, headers: Record<string, string> = {}): ReportResponse {
  return { status, header: (n) => headers[n] ?? null, text: async () => (body === null ? '' : typeof body === 'string' ? body : JSON.stringify(body)) };
}

/** Fake reporting API: answers from a map (200 with accounts, or 204 when nothing to do), records every call. */
function fakeReport(answers: Record<string, 'updated' | 'closed'>) {
  const calls: ReportAccount[][] = [];
  const report = async (accounts: ReportAccount[]): Promise<ReportResponse> => {
    calls.push(accounts);
    const list: AccountUpdate[] = accounts.filter((a) => answers[a.accountId]).map((a) => ({ accountId: a.accountId, status: answers[a.accountId]! }));
    return list.length ? response(200, { accounts: list }) : response(204);
  };
  return { calls, report };
}

function jobDeps(store: MemoryStore, kv: MemKv, report: PrivacyDeps['report'], now = () => T0 + 99_000_000): PrivacyDeps & { lines: string[] } {
  const lines: string[] = [];
  return { kv, store, now, report, log: (l) => lines.push(l), lines };
}

/** Issue 64104 with three entries: Alice alone, Alice assigns Bob, Carol alone. */
async function threeEntries() {
  const s = setup();
  await s.change('64104', ALICE, [statusItem('To Do', 'In Progress')]);
  await s.change('64104', ALICE, [assigneeItem(null, null, BOB, 'Bob Example')]);
  await s.change('64104', CAROL, [statusItem('In Progress', 'Done')]);
  return s;
}

function bundleOf(issueId: string, issueKey: string, entries: StoredEntry[], head: { seq: number; hash: string } | undefined, anchors: Bundle['anchors'] = []): Bundle {
  return { format: 'issue-provenance-bundle', v: 1, exportedAt: T0, site: 'example.atlassian.net', issues: [{ issueId, issueKey, head: head ?? null, entries }], anchors };
}

function cli(b: unknown, ...args: string[]) {
  const f = join(dir, `b${++files}.json`);
  writeFileSync(f, JSON.stringify(b));
  const r = spawnSync(process.execPath, [VERIFIER, f, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

// ---- account matching and index ------------------------------------------------

test('account ids: the two Atlassian forms are recognised in from/to; display names and other values are not', () => {
  assert.equal(looksLikeAccountId(ALICE), true);
  assert.equal(looksLikeAccountId(CAROL), true);
  for (const v of ['Bob Example', '10000', 'acc-alice', 'sha256:ab:len=3', null, 5]) assert.equal(looksLikeAccountId(v), false, String(v));
});

test('index: a live event adds one key per account it names (actor, assignee from/to); display names are not keys', async () => {
  const { kv, store } = await threeEntries();
  assert.deepEqual(kv.accountKeys(), [accountKey(CAROL, '64104'), accountKey(ALICE, '64104'), accountKey(BOB, '64104')].sort());
  const { entries } = await readChain(store, '64104');
  assert.deepEqual(accountsOf(entries[1]!).sort(), [ALICE, BOB].sort());
  assert.deepEqual(parseAccountKey(accountKey(CAROL, '64104')), { accountId: CAROL, ref: '64104' });
  const alice = await kv.get<{ updatedAt: number }>(accountKey(ALICE, '64104'));
  assert.equal(alice!.updatedAt, (entries[0] as Entry).recordedAt, 'updatedAt = the oldest entry naming the account');
});

test('index: writes only when something changes', async () => {
  const s = await threeEntries();
  const { entries } = await readChain(s.store, '64104');
  const before = s.kv.sets.length;
  assert.equal(await noteEntry(s.kv, entries[0] as Entry), 0, 'an older entry adds nothing');
  assert.equal(s.kv.sets.length, before);
});

test('index: a failed index write does not fail the append; it is logged', async () => {
  const s = setup();
  s.kv.failSet = () => true;
  const logged: string[] = [];
  const orig = console.error;
  console.error = (m: string) => logged.push(m);
  try {
    const res = await onEvent(s.deps, { eventType: 'avi:jira:updated:issue', timestamp: String(T0), atlassianId: ALICE, issue: { id: '7' }, changelog: { id: '9', items: [statusItem('A', 'B')] } });
    assert.equal('status' in res && res.status, 'appended');
  } finally {
    console.error = orig;
  }
  assert.equal((await readChain(s.store, '7')).entries.length, 1);
  assert.equal(logged.length, 1);
  assert.match(logged[0]!, /Issue 7 entry 1 recorded, but the account index was not updated/);
  assert.ok(!logged[0]!.includes(ALICE), 'the account id is not written to the log');
});

test('index: Fill in from Jira history indexes the accounts of the filled-in entries', async () => {
  const s = setup();
  await s.change('500', BOB, [assigneeItem(null, null, CAROL, 'Carol')], false);
  const r = await backfill(s.deps, '500');
  assert.equal(r.appended, 1);
  assert.deepEqual(s.kv.accountKeys(), [accountKey(CAROL, '500'), accountKey(BOB, '500')].sort());
});

test('index: saving the anchor settings indexes the admin who saved (updatedBy)', async () => {
  const kv = new MemKv();
  const deps: AdminDeps = { kv, now: () => T0, isAdmin: async () => true, listProjects: async () => [{ id: '1', key: 'LEO', name: 'Leo' }], listSpaces: async () => [] };
  const r = await saveSettings(deps, { projects: ['LEO'] }, ALICE);
  assert.equal(r.ok, true);
  assert.deepEqual(await kv.get(accountKey(ALICE, SETTINGS_REF)), { updatedAt: T0 });
});

// ---- weekly job ----------------------------------------------------------------

test('job: closed account → its entries are redacted in place, the chain stays intact, other entries are untouched, its keys are deleted', async () => {
  const { store, kv } = await threeEntries();
  const before = await readChain(store, '64104');
  const { report, calls } = fakeReport({ [ALICE]: 'closed', [BOB]: 'updated' });
  const deps = jobDeps(store, kv, report);
  const res = await runPersonalDataJob(deps);

  assert.equal(res.accounts, 3);
  assert.equal(res.reported, 3);
  assert.equal(res.closed, 1);
  assert.equal(res.updated, 1);
  assert.equal(res.redactedEntries, 2);
  assert.deepEqual(res.errors, []);
  assert.equal(calls.length, 1);
  const sent = calls[0]!.find((a) => a.accountId === ALICE)!;
  assert.equal(sent.updatedAt, new Date((before.entries[0] as Entry).recordedAt).toISOString(), 'the oldest time data naming Alice was stored');

  const after = await readChain(store, '64104');
  assert.equal(isRedacted(after.entries[0]!), true);
  assert.equal(isRedacted(after.entries[1]!), true, 'entry 2 names Alice as actor (and Bob as assignee): the whole personal part goes');
  assert.deepEqual(after.entries[2], before.entries[2], 'Carol entry untouched');
  const red = after.entries[1] as RedactedEntry;
  assert.deepEqual(Object.keys(red).sort(), [...REDACTED_FIELDS].sort());
  assert.equal(red.hash, before.entries[1]!.hash);
  assert.equal(red.prev, before.entries[1]!.prev);
  assert.deepEqual(red.redacted, { reason: 'account_closed', at: T0 + 99_000_000 });
  assert.ok(!JSON.stringify(after.entries.slice(0, 2)).includes(ALICE));
  assert.ok(!JSON.stringify(after.entries.slice(0, 2)).includes('Bob Example'));

  const rec = after.entries[3] as Entry;
  assert.equal(rec.kind, 'redaction_record');
  assert.equal(rec.source, 'app');
  assert.deepEqual(rec.redaction!.entries.map((x) => x.seq), [1, 2], 'a redaction record lists the redacted entries');
  assert.equal(rec.redaction!.entries[1]!.kept, redactedDigest(red));
  const v = verifyChain('64104', after.entries, after.head);
  assert.equal(v.ok, true);
  assert.deepEqual(v.redacted, [1, 2]);
  assert.deepEqual(v.redactions, [{ seq: 1, record: 4 }, { seq: 2, record: 4 }]);
  assert.deepEqual(after.head, { seq: 4, hash: rec.hash });

  assert.deepEqual(kv.accountKeys(), [accountKey(CAROL, '64104'), accountKey(BOB, '64104')].sort(), 'Alice keys deleted, others kept');
  assert.match(deps.lines.join('\n'), /3 reported, 1 updated \(nothing rewritten\), 1 closed; 2 entr\(ies\) redacted/);
  assert.ok(!deps.lines.join('\n').includes(ALICE), 'no account ids in the log');
});

test('job: updated account → nothing is rewritten', async () => {
  const { store, kv } = await threeEntries();
  const before = structuredClone([...store.entries.entries()]);
  const { report } = fakeReport({ [ALICE]: 'updated', [BOB]: 'updated', [CAROL]: 'updated' });
  const res = await runPersonalDataJob(jobDeps(store, kv, report));
  assert.equal(res.updated, 3);
  assert.equal(res.redactedEntries, 0);
  assert.deepEqual([...store.entries.entries()], before);
  assert.equal(kv.accountKeys().length, 3);
});

test('job: an anchor taken before the redaction still matches after it; a second run does nothing more', async () => {
  const { store, kv } = await threeEntries();
  const before = await readChain(store, '64104');
  const anchor = makeAnchor('project:LEO', [{ issueId: '64104', seq: 3, hash: before.entries[2]!.hash }], T0);
  const anchorMid = makeAnchor('project:LEO', [{ issueId: '64104', seq: 2, hash: before.entries[1]!.hash }], T0);
  const { report } = fakeReport({ [ALICE]: 'closed' });
  await runPersonalDataJob(jobDeps(store, kv, report));
  const after = await readChain(store, '64104');
  assert.deepEqual(checkAnchor(anchor, new Map([['64104', after.entries]])), []);
  assert.deepEqual(checkAnchor(anchorMid, new Map([['64104', after.entries]])), [], 'an anchor that lists the redacted entry itself still matches');
  const again = await runPersonalDataJob(jobDeps(store, kv, report));
  assert.equal(again.redactedEntries, 0);
  assert.equal(again.closed, 0, 'Alice is no longer indexed, so she is not reported again');
});

test('job: closed account named in the anchor settings → updatedBy is cleared; settings by another admin since are left alone', async () => {
  const store = new MemoryStore();
  const kv = new MemKv();
  const deps: AdminDeps = { kv, now: () => T0, isAdmin: async () => true, listProjects: async () => [{ id: '1', key: 'LEO', name: 'Leo' }], listSpaces: async () => [] };
  await saveSettings(deps, { projects: ['LEO'] }, ALICE);
  const { report } = fakeReport({ [ALICE]: 'closed' });
  const res = await runPersonalDataJob(jobDeps(store, kv, report));
  assert.equal(res.settingsCleared, 1);
  const s = await kv.get<Record<string, unknown>>(SETTINGS_KEY);
  assert.equal(s!.updatedBy, null);
  assert.deepEqual(s!.projects, ['LEO'], 'the rest of the settings is kept');
  assert.deepEqual(kv.accountKeys(), []);

  // Bob saved, then Carol saved: Bob's settings key is dropped without reporting him.
  await saveSettings(deps, { projects: ['LEO'] }, BOB);
  await saveSettings(deps, { projects: ['LEO'] }, CAROL);
  const second = fakeReport({ [BOB]: 'closed' });
  const res2 = await runPersonalDataJob(jobDeps(store, kv, second.report));
  assert.deepEqual(second.calls.flat().map((a) => a.accountId), [CAROL]);
  assert.equal(res2.settingsCleared, 0);
  assert.equal((await kv.get<Record<string, unknown>>(SETTINGS_KEY))!.updatedBy, CAROL);
});

test('job: reports 90 accounts per request', async () => {
  const store = new MemoryStore();
  const kv = new MemKv();
  for (let i = 0; i < 200; i++) kv.data.set(accountKey(i.toString(16).padStart(24, '0'), '1'), { updatedAt: T0 });
  const { report, calls } = fakeReport({});
  const res = await runPersonalDataJob(jobDeps(store, kv, report));
  assert.equal(REPORT_BATCH, 90);
  assert.deepEqual(calls.map((c) => c.length), [90, 90, 20]);
  assert.equal(res.reported, 200);
});

test('job: a 429 answer is logged with its status, nothing is erased, and the next run waits for Retry-After', async () => {
  const { store, kv } = await threeEntries();
  const before = structuredClone([...store.entries.entries()]);
  const body = { errorType: 'RATE_LIMITED', errorMessage: `slow down, alice@example.com ${ALICE}` };
  const deps = jobDeps(store, kv, async () => response(429, body, { 'Retry-After': '3600' }));
  const res = await runPersonalDataJob(deps);
  assert.equal(res.reported, 0);
  assert.match(res.errors[0]!, /personal data report \(accounts 1–3 of 3\): HTTP 429; no report before 3600 s have passed/);
  const logged = deps.lines.join(' ');
  assert.ok(!logged.includes('alice@example.com') && !logged.includes(ALICE), 'no personal data from the answer in the log');
  assert.deepEqual([...store.entries.entries()], before);
  assert.equal(kv.accountKeys().length, 3);

  const again = fakeReport({});
  const res2 = await runPersonalDataJob(jobDeps(store, kv, again.report, () => T0 + 99_000_000 + 60_000));
  assert.equal(again.calls.length, 0, 'within the Retry-After time nothing is sent');
  assert.match(res2.errors[0]!, /not sent: the API asked to wait until/);
  const res3 = await runPersonalDataJob(jobDeps(store, kv, again.report, () => T0 + 99_000_000 + 3_600_001));
  assert.equal(res3.reported, 3);
});

test('job: other error answers log the status and errorType only; a 200 without an accounts list is an error', async () => {
  const { store, kv } = await threeEntries();
  const d1 = jobDeps(store, kv, async () => response(400, { errorType: 'INVALID_ACCOUNT', errorMessage: `bad ${ALICE}` }));
  const r1 = await runPersonalDataJob(d1);
  assert.match(r1.errors[0]!, /HTTP 400 INVALID_ACCOUNT$/);
  assert.ok(!d1.lines.join(' ').includes(ALICE));
  const r2 = await runPersonalDataJob(jobDeps(store, kv, async () => response(200, { nothing: true })));
  assert.match(r2.errors[0]!, /HTTP 200 without an accounts list/);
  assert.equal(r2.reported, 0);
  const r3 = await runPersonalDataJob(jobDeps(store, kv, async () => response(503, '<html>down</html>')));
  assert.match(r3.errors[0]!, /HTTP 503$/);
});

test('job: the Cycle-Period header is recorded and logged as received', async () => {
  const { store, kv } = await threeEntries();
  const deps = jobDeps(store, kv, async () => response(204, null, { 'Cycle-Period': '336' }));
  const res = await runPersonalDataJob(deps);
  assert.equal(res.cyclePeriod, '336');
  assert.deepEqual(await kv.get(CYCLE_KEY), { value: '336', seenAt: T0 + 99_000_000 });
  assert.match(deps.lines[0]!, /Cycle-Period header: 336\.$/);
});

test('job: a summary line is written even when listing the index fails', async () => {
  const { store, kv } = await threeEntries();
  kv.list = async () => {
    throw new Error('storage unavailable');
  };
  const deps = jobDeps(store, kv, fakeReport({}).report);
  const res = await runPersonalDataJob(deps);
  assert.ok(res.errors.some((e) => /job stopped: storage unavailable/.test(e)));
  assert.match(deps.lines[0]!, /^Personal data report: 0 account\(s\) indexed/);
});

test('job: erasure left over (time budget) is marked closed and finished next run without asking again', async () => {
  const { store, kv } = await threeEntries();
  let t = T0 + 99_000_000;
  const { report } = fakeReport({ [ALICE]: 'closed' });
  // The clock jumps past the budget right after the report call.
  const deps = jobDeps(store, kv, async (a) => {
    const r = await report(a);
    t += 60_000;
    return r;
  }, () => t);
  const first = await runPersonalDataJob(deps, { budgetMs: 15_000 });
  assert.equal(first.redactedEntries, 0);
  assert.equal(first.pending, 1);
  assert.deepEqual((await readPending(kv)).ids, [ALICE], 'the account not reached is kept in the pending list');
  assert.ok(await kv.get(accountKey(ALICE, '64104')), 'its index key stays');

  // Next run: Alice is reported as updated (or not at all); the marked key is still erased.
  const later = fakeReport({});
  const second = await runPersonalDataJob(jobDeps(store, kv, later.report));
  assert.equal(second.redactedEntries, 2);
  assert.equal(second.pending, 0);
  assert.equal(await kv.get(accountKey(ALICE, '64104')), undefined);
  assert.deepEqual(await readPending(kv), { ids: [], keys: [] }, 'the pending list is cleared');
  assert.equal(verifyChain('64104', (await readChain(store, '64104')).entries).ok, true);
});

test('job: backfill indexes chains written before the index existed, a bounded number of issues per run', async () => {
  const store = new MemoryStore();
  const kv = new MemKv();
  const now = clock(T0);
  // Chains written before the account index existed: entries and registry only.
  for (const id of ['11', '12', '13', '14', '15']) {
    await appendEntry(store, id, { kind: 'issue_updated', source: 'event', eventAt: T0, actor: ALICE, changelogId: `${id}0`, refId: null, changes: [], dedupeKey: null }, { now });
    kv.data.set(`x:LEO:${id}`, `LEO-${id}`);
  }
  await appendEntry(store, '13', { kind: 'issue_updated', source: 'event', eventAt: T0, actor: BOB, changelogId: '131', refId: null, changes: [assigneeItem(BOB, 'Bob', CAROL, 'Carol')], dedupeKey: null }, { now });
  kv.data.set(SETTINGS_KEY, { v: 1, projects: ['LEO'], spaceId: null, updatedAt: T0, updatedBy: BOB });

  const runs: { done: boolean; n: number }[] = [];
  for (let i = 0; i < 4; i++) {
    const res = await runPersonalDataJob(jobDeps(store, kv, fakeReport({}).report), { backfillIssues: 2 });
    runs.push({ done: res.backfill.done, n: res.backfill.issuesThisRun });
  }
  assert.deepEqual(runs, [{ done: false, n: 2 }, { done: false, n: 2 }, { done: true, n: 1 }, { done: true, n: 0 }]);
  const state = await kv.get<{ done: boolean; issues: number; after: string }>(BACKFILL_KEY);
  assert.equal(state!.done, true);
  assert.equal(state!.issues, 5);
  assert.deepEqual(kv.accountKeys(), [
    ...['11', '12', '13', '14', '15'].map((i) => accountKey(ALICE, i)),
    accountKey(BOB, '13'),
    accountKey(BOB, SETTINGS_REF),
    accountKey(CAROL, '13'),
  ].sort());
});

// ---- verifiers -------------------------------------------------------------------

async function redactedBundle() {
  const { store, kv } = await threeEntries();
  const before = await readChain(store, '64104');
  const anchor = makeAnchor('project:LEO', [{ issueId: '64104', seq: 3, hash: before.entries[2]!.hash }], T0);
  await runPersonalDataJob(jobDeps(store, kv, fakeReport({ [ALICE]: 'closed' }).report));
  const after = await readChain(store, '64104');
  return { bundle: bundleOf('64104', 'LEO-23', after.entries, after.head, [anchor]), anchor };
}

test('verifiers: a bundle with redacted entries verifies in both, with the same result; the anchor taken before still matches', async () => {
  const { bundle, anchor } = await redactedBundle();
  const app = verifyBundle(bundle, [anchor.root]);
  const alone = standalone.verifyBundle(bundle, [anchor.root]);
  assert.equal(app.ok, true);
  assert.equal(alone.ok, true);
  assert.deepEqual(app.issues[0]!.redacted, [1, 2]);
  assert.deepEqual(alone.issues[0].redacted, [1, 2]);
  assert.equal(standalone.REDACTED_TEXT, REDACTED_TEXT);

  const r = cli(bundle, '--expect-root', anchor.root);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^OK {5}LEO-23 \(64104\) — 4 entries, intact, 2 redacted; covered by 1 anchor\(s\)$/m);
  assert.ok(r.out.includes(`REDACTED LEO-23 (64104) entry 1 (listed in redaction record entry 4): ${REDACTED_TEXT}
`));
  assert.match(r.out, /^REDACTED LEO-23 \(64104\) entry 2 \(listed in redaction record entry 4\): /m);
  assert.match(r.out, /fixes LEO-23 \(64104\) up to entry 3 of 4; entries 4–4 are newer than this anchor and not fixed by it/);
  assert.match(r.out, /RESULT: intact/);
});

test('verifiers: tampering with a redacted entry is caught, with the same reason in both', async () => {
  const { bundle } = await redactedBundle();
  const cases: [string, (e: Record<string, unknown>) => void, number, string][] = [
    ['prev changed', (e) => (e.prev = 'f'.repeat(64)), 2, 'PREV_MISMATCH'],
    ['hash changed', (e) => (e.hash = 'f'.repeat(64)), 3, 'PREV_MISMATCH'],
    ['hash not hex', (e) => (e.hash = 'nope'), 2, 'BAD_HASH_FORMAT'],
    ['actor kept', (e) => (e.actor = ALICE), 2, 'EXTRA_FIELD'],
    ['changes kept', (e) => (e.changes = []), 2, 'EXTRA_FIELD'],
    ['extra field', (e) => (e.note = 'x'), 2, 'EXTRA_FIELD'],
    ['kind missing', (e) => delete e.kind, 2, 'MALFORMED_ENTRY'],
    ['other reason', (e) => ((e.redacted as Record<string, unknown>).reason = 'tidy'), 2, 'MALFORMED_ENTRY'],
    ['bad time', (e) => ((e.redacted as Record<string, unknown>).at = -1), 2, 'MALFORMED_ENTRY'],
    ['redacted not an object', (e) => (e.redacted = true), 2, 'MALFORMED_ENTRY'],
    ['extra key in redacted', (e) => ((e.redacted as Record<string, unknown>).by = ALICE), 2, 'EXTRA_FIELD'],
    ['eventAt not a time', (e) => (e.eventAt = 'yesterday'), 2, 'MALFORMED_ENTRY'],
    ['seq changed', (e) => (e.seq = 7), 2, 'SEQ_GAP'],
    ['moved to another issue', (e) => (e.issueId = '1'), 2, 'WRONG_ISSUE'],
  ];
  for (const [name, edit, at, reason] of cases) {
    const t = structuredClone(bundle);
    edit(t.issues[0]!.entries[1] as unknown as Record<string, unknown>);
    const app = verifyBundle(t);
    const alone = standalone.verifyBundle(t);
    assert.equal(app.ok, false, name);
    assert.equal(app.issues[0]!.reason, reason, name);
    assert.equal(app.issues[0]!.brokenAt, at, name);
    assert.equal(alone.issues[0].reason, reason, name);
    assert.equal(alone.issues[0].brokenAt, at, name);
  }
  // Changing a kept field of a redacted entry: its digest no longer matches the record.
  for (const [name, edit] of [
    ['eventAt', (e: Record<string, unknown>) => (e.eventAt = 1)],
    ['kind', (e: Record<string, unknown>) => (e.kind = 'issue_deleted')],
    ['source', (e: Record<string, unknown>) => (e.source = 'reconcile')],
    ['changelogId', (e: Record<string, unknown>) => (e.changelogId = '999')],
    ['refId', (e: Record<string, unknown>) => (e.refId = '5')],
    ['recordedAt', (e: Record<string, unknown>) => (e.recordedAt = 2)],
    ['redacted.at', (e: Record<string, unknown>) => ((e.redacted as Record<string, unknown>).at = 3)],
  ] as const) {
    const t = structuredClone(bundle);
    edit(t.issues[0]!.entries[1] as unknown as Record<string, unknown>);
    for (const r of [verifyBundle(t).issues[0]!, standalone.verifyBundle(t).issues[0]]) {
      assert.equal(r.reason, 'REDACTION_MISMATCH', name);
      assert.equal(r.brokenAt, 2, name);
    }
  }
});

test('verifiers: a bundle without redacted entries prints exactly as before', async () => {
  const { store } = await threeEntries();
  const c = await readChain(store, '64104');
  const r = cli(bundleOf('64104', 'LEO-23', c.entries, c.head));
  assert.equal(r.code, 0);
  assert.match(r.out, /^OK {5}LEO-23 \(64104\) — 3 entries, intact; covered by 0 anchor\(s\)$/m);
  assert.ok(!r.out.includes('REDACTED'));
});

// Attacks by someone who can write the app storage.
async function plainChain() {
  const store = new MemoryStore();
  for (let i = 0; i < 3; i++) {
    await appendEntry(store, '7', { kind: 'issue_updated', source: 'event', eventAt: 1000 + i, actor: ALICE, changelogId: String(i), refId: null, changes: [statusItem('a', 'b')], dedupeKey: null }, { now: () => 5000 });
  }
  return { store, ...(await readChain(store, '7')) };
}
const both = (entries: unknown[], head?: { seq: number; hash: string }) => [verifyChain('7', entries as StoredEntry[], head), standalone.verifyChain('7', entries, head)];

test('attack: redacting an entry and changing its kept fields, without a redaction record, is caught', async () => {
  const { entries, head } = await plainChain();
  const r = redactedForm(entries[1] as Entry, 9999) as unknown as Record<string, unknown>;
  Object.assign(r, { eventAt: 1, kind: 'issue_deleted', changelogId: '999', source: 'reconcile', recordedAt: 2 });
  for (const v of both([entries[0], r, entries[2]], head)) {
    assert.equal(v.ok, false);
    assert.equal(v.reason, 'REDACTION_NOT_RECORDED');
    assert.equal(v.brokenAt, 2);
  }
});

test('attack: an entry changed in storage (HASH_MISMATCH) and then marked as redacted is still broken', async () => {
  const { entries, head } = await plainChain();
  const t = structuredClone(entries[2]) as Entry;
  t.changes[0]!.toString = 'EVIL';
  assert.equal(verifyChain('7', [entries[0]!, entries[1]!, t], head).reason, 'HASH_MISMATCH');
  for (const v of both([entries[0], entries[1], redactedForm(t, 1)], head)) {
    assert.equal(v.reason, 'REDACTION_NOT_RECORDED');
    assert.equal(v.brokenAt, 3, 'the head entry, which an anchor lists');
  }
});

test('attack: a redacted entry with an unknown kind or source is refused', async () => {
  const { entries } = await plainChain();
  const k = redactedForm(entries[0] as Entry, 1) as unknown as Record<string, unknown>;
  k.kind = 'anything';
  for (const v of both([k, entries[1], entries[2]])) assert.equal(v.reason, 'MALFORMED_ENTRY');
  const s2 = redactedForm(entries[0] as Entry, 1) as unknown as Record<string, unknown>;
  s2.source = 'x';
  for (const v of both([s2, entries[1], entries[2]])) assert.equal(v.reason, 'MALFORMED_ENTRY');
});

test('attack: a redaction record that is itself redacted, or lists the wrong entries, leaves the redaction unrecorded', async () => {
  const { store } = await plainChain();
  const e2 = (await readChain(store, '7')).entries[1] as Entry;
  const form = redactedForm(e2, 50);
  await appendEntry(store, '7', redactionDraft([form], 50), { now: () => 6000 });
  await store.redactEntry(form);
  const c = await readChain(store, '7');
  for (const v of both(c.entries, c.head)) assert.equal(v.ok, true);

  // The record (entry 4) turned into a redacted entry: it no longer lists entry 2.
  const rec = c.entries[3] as Entry;
  const asRedacted = { ...redactedForm({ ...rec, kind: 'issue_updated' }, 1) };
  for (const v of both([c.entries[0], c.entries[1], c.entries[2], asRedacted])) assert.equal(v.ok, false);

  // A record listing a later entry, or the same entry twice, is malformed.
  for (const entries of [[{ seq: 4, kept: 'a'.repeat(64) }], [{ seq: 2, kept: 'a'.repeat(64) }, { seq: 2, kept: 'b'.repeat(64) }]]) {
    const bad = structuredClone(c.entries) as Entry[];
    bad[3]!.redaction!.entries = entries;
    for (const v of both(bad)) assert.equal(v.reason, 'MALFORMED_ENTRY');
  }
});

test('redaction of the head entry: the chain and the head record still check', async () => {
  const { store, entries } = await plainChain();
  const form = redactedForm(entries[2] as Entry, 50);
  await appendEntry(store, '7', redactionDraft([form], 50), { now: () => 6000 });
  await store.redactEntry(form);
  const c = await readChain(store, '7');
  for (const v of both(c.entries, c.head)) {
    assert.equal(v.ok, true);
    assert.deepEqual(v.redacted, [3]);
  }
  // A head record that still points at entry 3 (the record's head update was lost) also checks.
  for (const v of both(c.entries, { seq: 3, hash: entries[2]!.hash })) assert.equal(v.ok, true);
});

// ---- reconcile, panel status, Rovo ------------------------------------------------

test('reconcile: a redacted change counts as redacted, not as matched or different, and Fill in does not bring it back', async () => {
  const s = await threeEntries();
  await runPersonalDataJob(jobDeps(s.store, s.kv, fakeReport({ [ALICE]: 'closed' }).report));
  const { entries } = await readChain(s.store, '64104');
  const r = reconcile(entries, s.histories.get('64104')!);
  assert.deepEqual(r, { notWitnessed: [], missingFromJira: [], differs: [], matched: 1, redacted: 2 });
  const fill = await backfill(s.deps, '64104');
  assert.equal(fill.appended, 0);
  assert.equal((await readChain(s.store, '64104')).entries.length, 4, 'three changes and the redaction record');
  const status = await issueStatus(s.deps, '64104');
  assert.equal(status.intact, true);
  assert.deepEqual(status.verify.redacted, [1, 2]);
});

test('Rovo: verify-issue, who-changed and project-summary name redacted entries as removed after account closure', async () => {
  const s = await threeEntries();
  await runPersonalDataJob(jobDeps(s.store, s.kv, fakeReport({ [ALICE]: 'closed' }).report));
  const v = await verifyIssue(s.deps, '64104', 'LEO-23');
  assert.equal(v.record.intact, true);
  assert.deepEqual(v.removedAfterAccountClosure, [1, 2]);
  assert.equal(v.comparedWithJira.removedAfterAccountClosure, 2);
  assert.equal(
    v.summary,
    'LEO-23: change record intact (4 entries). 2 entries removed after account closure: the removed content cannot be checked; the fields kept are checked only against the redaction record, ' +
      'and a redaction record written by someone with access to the app storage cannot be told apart from a real one. ' +
      'Matches Jira history (1 change). 2 changes not compared: removed after account closure.',
  );

  const all = await whoChanged(s.deps, '64104', 'LEO-23', undefined, undefined);
  assert.ok(all.ok);
  if (!all.ok) return;
  assert.deepEqual(all.changes.map((c) => [c.entry, c.account, c.field, c.note ?? null]), [
    [3, CAROL, 'status', null],
    [2, null, 'issue_updated', 'removed after account closure'],
    [1, null, 'issue_updated', 'removed after account closure'],
  ]);
  assert.match(all.summary, /2 entries removed after account closure \(listed without account or values\)\.$/);

  const st = await whoChanged(s.deps, '64104', 'LEO-23', 'status', undefined);
  assert.ok(st.ok);
  if (!st.ok) return;
  assert.equal(st.total, 1);
  assert.match(st.summary, /2 entries removed after account closure; whether they changed "status" cannot be told\.$/);

  const rows = await changesBy(s.deps, '64104', 'status');
  assert.deepEqual(rows.map((r) => [r.seq, r.removed]), [[1, true], [2, true], [3, false]]);

  const p = await projectSummary(s.deps, 'LEO', [{ issueId: '64104', issueKey: 'LEO-23' }]);
  assert.equal(p.removedAfterAccountClosure, 2);
  assert.equal(p.summary, 'LEO: checked 1 issue(s); 1 intact, 0 broken; 0 differ from Jira history. 2 entries removed after account closure.');
});

test('Rovo: outputs without redacted entries keep their wording', async () => {
  const s = setup();
  await s.change('9', ALICE, [statusItem('Open', 'Done')]);
  const v = await verifyIssue(s.deps, '9', 'LEO-9');
  assert.equal(v.summary, 'LEO-9: change record intact (1 entry). Matches Jira history (1 change).');
  assert.deepEqual(v.removedAfterAccountClosure, []);
  const p = await projectSummary(s.deps, 'LEO', [{ issueId: '9', issueKey: 'LEO-9' }]);
  assert.equal(p.summary, 'LEO: checked 1 issue(s); 1 intact, 0 broken; 0 differ from Jira history.');
});

test('mentionsAccount: actor, from or to; a redacted entry names nobody', async () => {
  const { store } = await threeEntries();
  const { entries } = await readChain(store, '64104');
  const e2 = entries[1] as Entry;
  assert.equal(mentionsAccount(e2, ALICE), true);
  assert.equal(mentionsAccount(e2, BOB), true);
  assert.equal(mentionsAccount(e2, CAROL), false);
  assert.equal(mentionsAccount(redactedForm(e2, T0), ALICE), false);
});

// ---- display names of user fields ------------------------------------------------

test('names: a user field change is stored with account ids only; other fields keep their text', async () => {
  const s = setup();
  await s.change('20', ALICE, [assigneeItem(BOB, 'Bob Example', CAROL, 'Carol Example'), statusItem('Open', 'Done')]);
  const e = (await readChain(s.store, '20')).entries[0] as Entry;
  const assignee = e.changes.find((c) => c.field === 'assignee')!;
  assert.deepEqual([assignee.from, assignee.fromString, assignee.to, assignee.toString], [BOB, null, CAROL, null]);
  assert.deepEqual(e.changes.find((c) => c.field === 'status')!.toString, 'Done');
  const w = await whoChanged(s.deps, '20', 'LEO-20', 'assignee', undefined);
  assert.ok(w.ok);
  if (w.ok) assert.deepEqual([w.changes[0]!.from, w.changes[0]!.to], [BOB, CAROL], 'the account id is shown where the name was');
  assert.equal((await issueStatus(s.deps, '20')).reconcile.matched, 1);
});

test('names: an entry recorded with names before this change still matches Jira history', async () => {
  const store = new MemoryStore();
  const withNames = [{ field: 'assignee', fieldId: 'assignee', from: null, fromString: null, to: BOB, toString: 'Bob Example' }];
  await appendEntry(store, '21', { kind: 'issue_updated', source: 'event', eventAt: T0, actor: ALICE, changelogId: '77', refId: null, changes: withNames, dedupeKey: null });
  const { entries } = await readChain(store, '21');
  const r = reconcile(entries, [{ id: '77', created: T0, author: { accountId: ALICE }, items: [assigneeItem(null, null, BOB, 'Bob Example')] }]);
  assert.deepEqual(r, { notWitnessed: [], missingFromJira: [], differs: [], matched: 1, redacted: 0 });
  assert.equal(verifyChain('21', entries).ok, true, 'the old entry keeps its fingerprint');
});

test('accountsOf: one id when the actor is also a field value; names without an id are not accounts; other id forms', () => {
  const base = { v: 1, issueId: '1', seq: 1, kind: 'issue_updated', source: 'event', eventAt: 1, recordedAt: 1, changelogId: null, refId: null, prev: '0'.repeat(64), hash: '0'.repeat(64) } as const;
  const dup: Entry = { ...base, actor: ALICE, changes: [{ field: 'assignee', fieldId: 'assignee', from: ALICE, fromString: null, to: null, toString: null }] };
  assert.deepEqual(accountsOf(dup), [ALICE]);
  const nameOnly: Entry = { ...base, actor: CAROL, changes: [{ field: 'Reporter', fieldId: 'reporter', from: null, fromString: 'Alice X', to: null, toString: null }] };
  assert.deepEqual(accountsOf(nameOnly), [CAROL], 'a name with no id cannot be tied to an account');
  const qm = 'qm:1a2b3c4d-1234-1234-1234-123456789012:abc';
  const other: Entry = { ...base, actor: null, changes: [{ field: 'assignee', fieldId: 'assignee', from: qm, fromString: null, to: 'ug:abc', toString: null }] };
  assert.deepEqual(accountsOf(other), [qm]);
  const empty: Entry = { ...base, actor: null, changes: [] };
  assert.deepEqual(accountsOf(empty), []);
});

// ---- closed accounts that come back, races, time budget -----------------------------

test('closed account named again later: the new place is marked closed and erased next run without reporting it', async () => {
  const s = await threeEntries();
  await runPersonalDataJob(jobDeps(s.store, s.kv, fakeReport({ [ALICE]: 'closed' }).report));
  const stones = [...s.kv.data.keys()].filter((k) => k.startsWith('c:'));
  assert.equal(stones.length, 1);
  assert.ok(!stones[0]!.includes(ALICE) && !JSON.stringify(s.kv.data.get(stones[0]!)).includes(ALICE), 'the tombstone holds no account id');

  // Carol unassigns Alice on another issue after Alice was closed.
  await s.change('64200', CAROL, [assigneeItem(ALICE, null, null, null)]);
  assert.deepEqual((await s.kv.get<AccountRef>(accountKey(ALICE, '64200')))!.closed, true);

  const next = fakeReport({});
  const res = await runPersonalDataJob(jobDeps(s.store, s.kv, next.report));
  assert.ok(!next.calls.flat().some((a) => a.accountId === ALICE), 'a closed account is not reported again');
  assert.equal(res.redactedEntries, 1);
  assert.equal(await s.kv.get(accountKey(ALICE, '64200')), undefined);
  const c = await readChain(s.store, '64200');
  assert.equal(verifyChain('64200', c.entries, c.head).ok, true);
  assert.equal(isRedacted(c.entries[0]!), true);
});

test('an index write during the erasure keeps the key for the next run', async () => {
  const s = await threeEntries();
  let once = true;
  s.store.beforePut = async (e) => {
    // While the redaction record is written, another event notes Alice again (a later time, so only `closed` changes).
    if (once && e.kind === 'redaction_record') {
      once = false;
      await s.kv.set(accountKey(ALICE, '64104'), { updatedAt: 1, closed: true });
    }
  };
  const res = await runPersonalDataJob(jobDeps(s.store, s.kv, fakeReport({ [ALICE]: 'closed' }).report));
  assert.equal(res.redactedEntries, 2);
  assert.equal(res.pending, 1);
  assert.ok(await s.kv.get(accountKey(ALICE, '64104')), 'changed meanwhile, so not deleted');
  const res2 = await runPersonalDataJob(jobDeps(s.store, s.kv, fakeReport({}).report));
  assert.equal(res2.pending, 0);
  assert.equal(await s.kv.get(accountKey(ALICE, '64104')), undefined);
});

test('time budget: a long erasure is spread over runs; the chain checks after every run', async () => {
  const s = setup();
  for (let i = 0; i < 12; i++) await s.change('30', ALICE, [statusItem(`s${i}`, `s${i + 1}`)]);
  let t = T0 + 99_000_000;
  const tick = () => (t += 1000);
  let first = true;
  const report: PrivacyDeps['report'] = async (a) => (first ? ((first = false), response(200, { accounts: a.map((x) => ({ accountId: x.accountId, status: 'closed' })) })) : response(204));
  let total = 0;
  const redactingRuns: number[] = [];
  for (let run = 0; run < 30 && s.kv.accountKeys().length > 0; run++) {
    const res = await runPersonalDataJob(jobDeps(s.store, s.kv, report, tick), { budgetMs: 8000 });
    total += res.redactedEntries;
    if (res.redactedEntries > 0) redactingRuns.push(res.redactedEntries);
    const c = await readChain(s.store, '30');
    assert.equal(verifyChain('30', c.entries, c.head).ok, true, `run ${run}`);
  }
  assert.ok(redactingRuns.length >= 2, `entries redacted per run: ${redactingRuns.join(', ')}`);
  assert.equal(total, 12);
  assert.equal(s.kv.accountKeys().length, 0);
});

test('backfill: an issue whose reads keep failing is skipped after three runs and logged; the others are indexed', async () => {
  const store = new MemoryStore();
  const kv = new MemKv();
  for (const id of ['41', '42']) {
    await appendEntry(store, id, { kind: 'issue_updated', source: 'event', eventAt: T0, actor: ALICE, changelogId: id, refId: null, changes: [], dedupeKey: null });
    kv.data.set(`x:LEO:${id}`, `LEO-${id}`);
  }
  const get = store.getEntry.bind(store);
  store.getEntry = async (issueId, seq) => {
    if (issueId === '41') throw new Error('storage read failed');
    return get(issueId, seq);
  };
  const lines: string[] = [];
  const done: boolean[] = [];
  for (let run = 0; run < 3; run++) {
    const deps = jobDeps(store, kv, fakeReport({}).report);
    done.push((await runPersonalDataJob(deps)).backfill.done);
    lines.push(...deps.lines);
  }
  assert.deepEqual(done, [false, false, true]);
  assert.equal(lines.filter((l) => /^Account index backfill: issue 41 after entry 0 failed \([12] of 3\)/.test(l)).length, 2);
  assert.ok(lines.some((l) => l.startsWith('Account index backfill skipped issue 41 after entry 0, 3 failed runs: storage read failed')));
  assert.deepEqual(kv.accountKeys(), [accountKey(ALICE, '42')]);
});

test('backfill: a read failure mid-chain keeps the accounts seen before it, and the next run continues', async () => {
  const store = new MemoryStore();
  const kv = new MemKv();
  for (let i = 0; i < 50; i++) {
    await appendEntry(store, '8', { kind: 'issue_updated', source: 'event', eventAt: T0, actor: i === 30 ? BOB : ALICE, changelogId: String(i), refId: null, changes: i === 45 ? [assigneeItem(null, null, CAROL, null)] : [], dedupeKey: null });
  }
  kv.data.set('x:LEO:8', 'LEO-8');
  const get = store.getEntry.bind(store);
  let fail = true;
  store.getEntry = async (i, q) => {
    if (fail && q === 40) throw new Error('read failed');
    return get(i, q);
  };
  const r1 = await runPersonalDataJob(jobDeps(store, kv, fakeReport({}).report));
  assert.equal(r1.backfill.done, false);
  assert.deepEqual(kv.accountKeys(), [accountKey(BOB, '8'), accountKey(ALICE, '8')].sort(), 'accounts of entries 1–39 kept');
  assert.deepEqual((await kv.get<{ cur: unknown }>(BACKFILL_KEY))!.cur, { key: 'x:LEO:8', seq: 39, fails: 1 });
  fail = false;
  const r2 = await runPersonalDataJob(jobDeps(store, kv, fakeReport({}).report));
  assert.equal(r2.backfill.done, true);
  assert.ok(await kv.get(accountKey(CAROL, '8')), 'entry 46, after the failed read, is indexed on the next run');
});

test('time budget: once it is used up the erasure stops; accounts not reached are kept in the pending list', async () => {
  const store = new MemoryStore();
  const kv = new MemKv();
  let t = T0;
  const deps: Deps = { store, now: () => t, getChangelog: async () => [], accounts: kv };
  const ids: string[] = [];
  for (let a = 0; a < 30; a++) {
    const acc = a.toString(16).padStart(2, '0') + '10a2844c20165700ede21a';
    ids.push(acc);
    for (const iss of ['1', '2']) {
      await onEvent(deps, { eventType: 'avi:jira:updated:issue', timestamp: String(t), atlassianId: acc, issue: { id: iss, key: `L-${iss}` }, changelog: { id: String(a * 10 + Number(iss)), items: [statusItem('a', 'b')] } });
    }
  }
  const report: PrivacyDeps['report'] = async (accs) => response(200, { accounts: accs.map((x) => ({ accountId: x.accountId, status: 'closed' })) });
  const lines: string[] = [];
  const tick = () => (t += 1000);
  const res = await runPersonalDataJob({ kv, store, now: tick, report, log: (l) => lines.push(l) }, { budgetMs: 20_000 });
  assert.ok(t - T0 <= 20_000 + 8_000, `the run stops within 8 clock reads of its budget (used ${(t - T0) / 1000} s)`);
  assert.equal(res.errors.length, 1, res.errors.join(' | '));
  assert.match(res.errors[0]!, /^time budget used up: \d+ closed account\(s\) not erased this run$/);
  const pending = new Set((await readPending(kv)).ids);
  assert.ok(pending.size > 0);
  assert.ok(ids.every((id) => kv.data.has(tombstoneKey(id)) || pending.has(id)), 'every closed account is either marked or pending');
  for (const iss of ['1', '2']) {
    const c = await readChain(store, iss);
    assert.equal(verifyChain(iss, c.entries, c.head).ok, true);
  }
  assert.equal(lines.filter((l) => l.startsWith('Personal data report failed')).length, 1);
});

test('account ids in upper case and in list values (multi-user fields): names dropped, every id indexed and found', async () => {
  const UP = ALICE.toUpperCase();
  const [upper] = normalizeChanges([{ field: 'assignee', fieldId: 'assignee', from: UP, fromString: 'Alice', to: null, toString: null }]);
  assert.deepEqual([upper!.from, upper!.fromString], [UP, null]);
  const multi = normalizeChanges([{ field: 'Approvers', fieldId: 'customfield_10003', from: `[${ALICE}]`, fromString: '[Alice]', to: `[${ALICE}, ${BOB}]`, toString: '[Alice, Bob]' }]);
  assert.deepEqual([multi[0]!.fromString, multi[0]!.toString], [null, null]);
  const mixed = normalizeChanges([{ field: 'Labels', fieldId: 'labels', from: `[${ALICE}, urgent]`, fromString: 'keep', to: '[]', toString: '[]' }]);
  assert.equal(mixed[0]!.fromString, 'keep', 'a list with a part that is not an id is not account ids');
  assert.deepEqual(accountIdsIn(`[${ALICE}, urgent]`), []);

  const s = setup();
  await s.change('50', CAROL, [{ field: 'Approvers', fieldId: 'customfield_10003', from: null, fromString: null, to: `[${ALICE}, ${BOB}]`, toString: '[Alice, Bob]' }]);
  const e = (await readChain(s.store, '50')).entries[0] as Entry;
  assert.deepEqual(accountsOf(e).sort(), [CAROL, ALICE, BOB].sort());
  assert.ok(await s.kv.get(accountKey(BOB, '50')), 'each id of a list value is indexed');
  assert.equal(mentionsAccount(e, BOB), true);
  assert.equal(mentionsAccount({ ...e, changes: [{ ...e.changes[0]!, to: UP }] }, ALICE), true, 'letter case does not matter');

  const res = await runPersonalDataJob(jobDeps(s.store, s.kv, fakeReport({ [BOB]: 'closed' }).report));
  assert.equal(res.redactedEntries, 1, 'an account named inside a list value is found');
  const c = await readChain(s.store, '50');
  assert.equal(verifyChain('50', c.entries, c.head).ok, true);
});

test('a redaction that fails after its record was written does not add a new record on every run', async () => {
  const s = await threeEntries();
  const real = s.store.redactEntry.bind(s.store);
  let fail = true;
  s.store.redactEntry = async (r) => (fail ? 'missing' : real(r));
  for (let run = 0; run < 3; run++) await runPersonalDataJob(jobDeps(s.store, s.kv, fakeReport({ [ALICE]: 'closed' }).report));
  const records = () => readChain(s.store, '64104').then((c) => c.entries.filter((e) => !isRedacted(e) && e.kind === 'redaction_record').length);
  assert.equal(await records(), 1, 'three failing runs, one record');
  fail = false;
  const res = await runPersonalDataJob(jobDeps(s.store, s.kv, fakeReport({}).report));
  assert.equal(res.redactedEntries, 2);
  assert.equal(await records(), 1, 'the existing record is reused');
  const c = await readChain(s.store, '64104');
  assert.equal(verifyChain('64104', c.entries, c.head).ok, true);
});

/** App storage where every call costs `ms` on a shared clock (list: per 100 keys). */
class SlowKv extends MemKv {
  constructor(public clk: { t: number }, public ms: number) {
    super();
  }
  override async get<T>(k: string) {
    this.clk.t += this.ms;
    return super.get<T>(k);
  }
  override async set(k: string, v: unknown) {
    this.clk.t += this.ms;
    return super.set(k, v);
  }
  override async delete(k: string) {
    this.clk.t += this.ms;
    return super.delete(k);
  }
  override async list<T>(p: string) {
    const r = await super.list<T>(p);
    this.clk.t += this.ms * Math.max(1, Math.ceil(r.length / 100));
    return r;
  }
}

test('slow storage: 2,000 indexed accounts at 30 ms per call are all reported within the budget', async () => {
  const clk = { t: T0 };
  const kv = new SlowKv(clk, 30);
  kv.data.set(BACKFILL_KEY, { v: 1, done: true, after: null, cur: null, issues: 0, settings: true, finishedAt: 1 });
  for (let i = 0; i < 2000; i++) kv.data.set(accountKey((i + 1).toString(16).padStart(24, '0'), String(10_000 + i)), { updatedAt: 1000 });
  let calls = 0;
  const report: PrivacyDeps['report'] = async () => {
    calls++;
    clk.t += 500;
    return response(204);
  };
  const res = await runPersonalDataJob({ kv, store: new MemoryStore(), now: () => clk.t, report, log: () => {} });
  assert.equal(res.reported, 2000);
  assert.equal(calls, 23);
  assert.deepEqual(res.errors, []);
  assert.ok(clk.t - T0 < DEFAULT_BUDGET_MS, `${(clk.t - T0) / 1000} s`);

  // With a budget too small for every request, reporting stops at the clock and says how far it got.
  const clk2 = { t: T0 };
  const kv2 = new SlowKv(clk2, 30);
  kv2.data = new Map(kv.data);
  const res2 = await runPersonalDataJob({ kv: kv2, store: new MemoryStore(), now: () => clk2.t, report: async () => ((clk2.t += 500), response(204)), log: () => {} }, { budgetMs: 5000 });
  assert.ok(res2.reported > 0 && res2.reported < 2000);
  assert.match(res2.errors[0]!, /^personal data report: time budget used up after \d+ of 2000 accounts$/);
  assert.ok(clk2.t - T0 < 5000 + 1000);
});

test('slow storage: the backfill of one long chain resumes by entry number across runs', async () => {
  const clk = { t: T0 };
  const kv = new MemKv();
  const store = new MemoryStore();
  for (let i = 0; i < 450; i++) {
    await appendEntry(store, '77', { kind: 'issue_updated', source: 'event', eventAt: T0, actor: i === 400 ? BOB : ALICE, changelogId: String(i), refId: null, changes: [], dedupeKey: null }, { now: () => T0 + i });
  }
  kv.data.set('x:LEO:77', 'LEO-77');
  const get = store.getEntry.bind(store);
  let reads = 0;
  store.getEntry = async (issueId, seq) => {
    reads++;
    clk.t += 1000;
    return get(issueId, seq);
  };
  const states: (number | null)[] = [];
  for (let run = 0; run < 10; run++) {
    const res = await runPersonalDataJob({ kv, store, now: () => clk.t, report: async () => response(204), log: () => {} }, { budgetMs: 800_000 });
    const st = await kv.get<{ cur: { seq: number } | null; done: boolean }>(BACKFILL_KEY);
    states.push(st!.done ? null : st!.cur!.seq);
    if (res.backfill.done) break;
  }
  assert.deepEqual(states, [200, 400, null], 'saved every 200 entries and at the clock; each run continues');
  assert.equal(reads, 451, 'no entry read twice (450 entries and the empty slot after them)');
  assert.ok(await kv.get(accountKey(BOB, '77')), 'the account named in entry 401 is indexed');
});

test('letter case: an account written in two cases is one account in the index, the report, the closed marker and the settings', async () => {
  const UP = ALICE.toUpperCase();
  const s = setup();
  await s.change('81', ALICE, [assigneeItem(null, null, UP, 'Alice')]);
  const e = (await readChain(s.store, '81')).entries[0] as Entry;
  assert.deepEqual(accountsOf(e), [ALICE]);
  assert.deepEqual(s.kv.accountKeys(), [accountKey(ALICE, '81')]);
  assert.equal(accountKey(UP, '81'), accountKey(ALICE, '81'));
  assert.equal(tombstoneKey(UP), tombstoneKey(ALICE));

  const deps: AdminDeps = { kv: s.kv, now: () => T0, isAdmin: async () => true, listProjects: async () => [{ id: '1', key: 'LEO', name: 'Leo' }], listSpaces: async () => [] };
  await saveSettings(deps, { projects: ['LEO'] }, UP);
  const f = fakeReport({ [ALICE]: 'closed' });
  const res = await runPersonalDataJob(jobDeps(s.store, s.kv, f.report));
  assert.deepEqual(f.calls.flat().map((a) => a.accountId), [ALICE], 'reported once, in lower case');
  assert.equal(res.redactedEntries, 1);
  assert.equal(res.settingsCleared, 1, 'updatedBy written in upper case is cleared');

  // Later someone unassigns the upper-case form: the new key is marked closed at once.
  await s.change('82', CAROL, [assigneeItem(UP, 'Alice', null, null)]);
  assert.deepEqual(await s.kv.get(accountKey(ALICE, '82')), { updatedAt: (await s.kv.get<AccountRef>(accountKey(ALICE, '82')))!.updatedAt, closed: true });
});

test('the placeholder account "unknown" is never indexed or reported', async () => {
  const s = setup();
  await s.change('90', 'unknown', [assigneeItem(null, null, ALICE, null)]);
  const e = (await readChain(s.store, '90')).entries[0] as Entry;
  assert.deepEqual(accountsOf(e), [ALICE]);
  assert.deepEqual(s.kv.accountKeys(), [accountKey(ALICE, '90')]);
  assert.equal(await noteAccount(s.kv, 'UNKNOWN', SETTINGS_REF, T0), false);
  const deps: AdminDeps = { kv: s.kv, now: () => T0, isAdmin: async () => true, listProjects: async () => [{ id: '1', key: 'LEO', name: 'Leo' }], listSpaces: async () => [] };
  await saveSettings(deps, { projects: ['LEO'] }, 'unknown');
  const f = fakeReport({});
  await runPersonalDataJob(jobDeps(s.store, s.kv, f.report));
  assert.deepEqual(f.calls.flat().map((a) => a.accountId), [ALICE]);
});

async function closedOnLongChain(n: number, issue = '5') {
  const kv = new MemKv();
  const store = new MemoryStore();
  for (let i = 0; i < n; i++) {
    await appendEntry(store, issue, { kind: 'issue_updated', source: 'event', eventAt: T0 + i, actor: ALICE, changelogId: String(i), refId: null, changes: [], dedupeKey: null }, { now: () => T0 });
  }
  kv.data.set(BACKFILL_KEY, { v: 1, done: true, after: null, cur: null, issues: 0, settings: true, finishedAt: 1 });
  kv.data.set(accountKey(ALICE, issue), { updatedAt: T0, closed: true });
  return { kv, store };
}
const recordsOf = async (store: MemoryStore, issue: string) =>
  (await readChain(store, issue)).entries.filter((e): e is Entry => !isRedacted(e) && e.kind === 'redaction_record');

test('erase: a write that fails mid-batch keeps the count, and later runs reuse the record (no entry listed twice)', async () => {
  const { kv, store } = await closedOnLongChain(450);
  const real = store.redactEntry.bind(store);
  let calls = 0;
  store.redactEntry = async (r) => {
    if (++calls > 50) throw new Error('storage unavailable');
    return real(r);
  };
  let t = T0 + 1e9;
  const r1 = await runPersonalDataJob(jobDeps(store, kv, fakeReport({}).report, () => (t += 1)));
  assert.equal(r1.redactedEntries, 50, 'the 50 written before the failure are counted');
  assert.match(r1.errors.join(' | '), /erasure for a closed account \(issue 5\): storage unavailable/);
  store.redactEntry = real;
  let total = r1.redactedEntries;
  for (let run = 0; run < 6 && kv.data.has(accountKey(ALICE, '5')); run++) total += (await runPersonalDataJob(jobDeps(store, kv, fakeReport({}).report, () => (t += 1)))).redactedEntries;
  assert.equal(total, 450);
  const listed = (await recordsOf(store, '5')).flatMap((r) => r.redaction!.entries.map((x) => x.seq));
  assert.equal(listed.length, 450, 'each redacted entry is listed by exactly one record');
  assert.equal(new Set(listed).size, 450);
  const c = await readChain(store, '5');
  assert.equal(verifyChain('5', c.entries, c.head).ok, true);
  assert.equal(kv.data.has(eraseProgressKey(ALICE, '5')), false, 'progress key deleted when the issue is finished');
});

test('erase: a stopped run leaves a progress key (position and its record); the next run resumes and deletes it', async () => {
  const { kv, store } = await closedOnLongChain(30, '6');
  let k = 0;
  await runPersonalDataJob(jobDeps(store, kv, fakeReport({}).report, () => (k++ < 20 ? T0 : T0 + 1e12)), { budgetMs: 1000 });
  const prog = await kv.get<{ seq: number; records?: number[] }>(eraseProgressKey(ALICE, '6'));
  assert.ok(prog, 'progress saved');
  assert.deepEqual(prog!.records, [31], 'the record written for the batch is remembered');
  await runPersonalDataJob(jobDeps(store, kv, fakeReport({}).report, () => T0 + 2e12));
  assert.equal(kv.data.has(eraseProgressKey(ALICE, '6')), false);
  assert.equal(kv.data.has(accountKey(ALICE, '6')), false);
  assert.equal((await readChain(store, '6')).entries.filter((e) => isRedacted(e)).length, 30);
  const listed = (await recordsOf(store, '6')).flatMap((r) => r.redaction!.entries.map((x) => x.seq));
  assert.equal(listed.length, 30, 'the remembered record was reused, not written again');
  const c = await readChain(store, '6');
  assert.equal(verifyChain('6', c.entries, c.head).ok, true);
});

test('erase: a progress key with a position skips the entries before it', async () => {
  const { kv, store } = await closedOnLongChain(30, '4');
  await kv.set(eraseProgressKey(ALICE, '4'), { seq: 20 });
  const get = store.getEntry.bind(store);
  const read: number[] = [];
  store.getEntry = async (i, q) => (read.push(q), get(i, q));
  const res = await runPersonalDataJob(jobDeps(store, kv, fakeReport({}).report, () => T0 + 2e12));
  assert.equal(res.redactedEntries, 10, 'only entries 21–30');
  assert.ok(read.every((q) => q > 20), `read ${Math.min(...read)}`);
  assert.equal(kv.data.has(eraseProgressKey(ALICE, '4')), false);
});

test('erase: under slow storage a batch stops at the grace time after the budget and the next run finishes it', async () => {
  const { kv, store } = await closedOnLongChain(250, '9');
  const clk = { t: T0 };
  const real = store.redactEntry.bind(store);
  store.redactEntry = async (r) => {
    clk.t += 2000;
    return real(r);
  };
  const budgetMs = 10_000;
  const res = await runPersonalDataJob(jobDeps(store, kv, fakeReport({}).report, () => clk.t), { budgetMs });
  assert.ok(clk.t - T0 <= budgetMs + BATCH_GRACE_MS + 2000, `past the budget by ${(clk.t - T0 - budgetMs) / 1000} s`);
  assert.ok(res.redactedEntries > 0 && res.redactedEntries < 200);
  assert.ok(res.errors.some((e) => /time budget used up within a batch/.test(e)));
  store.redactEntry = real;
  for (let run = 0; run < 5 && kv.data.has(accountKey(ALICE, '9')); run++) await runPersonalDataJob(jobDeps(store, kv, fakeReport({}).report, () => T0 + 1e12));
  const listed = (await recordsOf(store, '9')).flatMap((r) => r.redaction!.entries.map((x) => x.seq));
  assert.equal(new Set(listed).size, listed.length, 'no entry listed twice');
  assert.equal((await readChain(store, '9')).entries.filter((e) => isRedacted(e)).length, 250);
});

test('index keys written in upper case by an earlier version are read as the same account and erased', async () => {
  const { kv, store } = await closedOnLongChain(3, '7');
  kv.data.delete(accountKey(ALICE, '7'));
  const legacy = `u:${ALICE.toUpperCase()}:7`;
  kv.data.set(legacy, { updatedAt: T0 });
  kv.data.set(accountKey(ALICE, '8'), { updatedAt: T0 + 5 });
  const f = fakeReport({ [ALICE]: 'closed' });
  const res = await runPersonalDataJob(jobDeps(store, kv, f.report));
  assert.deepEqual(f.calls.flat(), [{ accountId: ALICE, updatedAt: new Date(T0).toISOString() }], 'one account, lower case, oldest time of both keys');
  assert.equal(res.closed, 1);
  assert.equal(res.redactedEntries, 3);
  assert.equal(kv.data.has(legacy), false, 'the upper-case key is deleted');
  assert.deepEqual(kv.accountKeys(), []);
});

test('pending list: 6,000 closed accounts not reached are kept in keys under the value size limit and all erased later', async () => {
  const store = new MemoryStore();
  class CappedKv extends MemKv {
    override async set(k: string, v: unknown) {
      if (JSON.stringify(v).length > 240 * 1024) throw new Error('value too large');
      return super.set(k, v);
    }
  }
  const kv = new CappedKv();
  kv.data.set(BACKFILL_KEY, { v: 1, done: true, after: null, cur: null, issues: 0, settings: true, finishedAt: 1 });
  const ids: string[] = [];
  for (let i = 0; i < 6000; i++) {
    const id = `557058:${i.toString(16).padStart(8, '0')}-b67d-43c7-b30d-6b58d40bd077`;
    ids.push(id);
    kv.data.set(accountKey(id, String(i + 1)), { updatedAt: T0 });
  }
  let n = 0;
  const res = await runPersonalDataJob(jobDeps(store, kv, fakeReport(Object.fromEntries(ids.map((id) => [id, 'closed' as const]))).report, () => (n++ > 200 ? T0 + 1e12 : T0)), { budgetMs: 1000 });
  assert.ok(!res.errors.some((e) => /job stopped/.test(e)), res.errors.join(' | '));
  const p = await readPending(kv);
  assert.equal(p.keys.length, Math.ceil(p.ids.length / PENDING_PER_KEY));
  const marked = [...kv.data.keys()].filter((k) => k.startsWith('c:')).length;
  assert.ok(p.ids.length > 5000 && marked + p.ids.length >= 6000, `${p.ids.length} pending, ${marked} marked`);

  const later = fakeReport({});
  await runPersonalDataJob(jobDeps(store, kv, later.report, () => T0 + 2e12));
  assert.equal(later.calls.length, 0, 'pending accounts are erased without being reported again');
  assert.deepEqual(kv.accountKeys(), []);
  assert.deepEqual(await readPending(kv), { ids: [], keys: [] });
});

test('backfill: failed index writes do not lose accounts; the issue is read again from the last entry fully written', async () => {
  const store = new MemoryStore();
  const kv = new MemKv();
  for (let i = 0; i < 10; i++) {
    await appendEntry(store, '8', { kind: 'issue_updated', source: 'event', eventAt: T0, actor: i < 5 ? ALICE : BOB, changelogId: String(i), refId: null, changes: [], dedupeKey: null });
  }
  kv.data.set('x:LEO:8', 'LEO-8');
  let n = 0;
  kv.failSet = (k) => k.startsWith('u:') && n++ < 2;
  const runs: boolean[] = [];
  const lines: string[] = [];
  for (let run = 0; run < 2; run++) {
    const deps = jobDeps(store, kv, fakeReport({}).report);
    runs.push((await runPersonalDataJob(deps)).backfill.done);
    lines.push(...deps.lines);
  }
  assert.deepEqual(runs, [false, true], 'the first run does not mark the issue done');
  assert.ok(lines.some((l) => /^Account index backfill: issue 8 after entry 0 failed \(1 of 3\): 2 index write\(s\) failed/.test(l)));
  assert.deepEqual(kv.accountKeys(), [accountKey(ALICE, '8'), accountKey(BOB, '8')].sort());
});

test('backfill: a read failure and then a failed write keep every account for the next run', async () => {
  const store = new MemoryStore();
  const kv = new MemKv();
  for (let i = 0; i < 10; i++) {
    await appendEntry(store, '8', { kind: 'issue_updated', source: 'event', eventAt: T0, actor: i < 5 ? ALICE : BOB, changelogId: String(i), refId: null, changes: [], dedupeKey: null });
  }
  kv.data.set('x:LEO:8', 'LEO-8');
  const get = store.getEntry.bind(store);
  let readFail = true;
  store.getEntry = async (i, q) => {
    if (q === 8 && readFail) {
      readFail = false;
      throw new Error('read failed');
    }
    return get(i, q);
  };
  let n = 0;
  kv.failSet = (k) => k.startsWith('u:') && n++ < 1;
  for (let run = 0; run < 3; run++) await runPersonalDataJob(jobDeps(store, kv, fakeReport({}).report));
  assert.deepEqual(kv.accountKeys(), [accountKey(ALICE, '8'), accountKey(BOB, '8')].sort());
});

test('backfill: an id that cannot be a storage key is skipped and logged without the id; the other accounts are kept', async () => {
  const store = new MemoryStore();
  const kv = new MemKv();
  await appendEntry(store, '8', { kind: 'issue_updated', source: 'event', eventAt: T0, actor: 'bad id with space', changelogId: '0', refId: null, changes: [], dedupeKey: null });
  await appendEntry(store, '8', { kind: 'issue_updated', source: 'event', eventAt: T0, actor: ALICE, changelogId: '1', refId: null, changes: [], dedupeKey: null });
  kv.data.set('x:LEO:8', 'LEO-8');
  const deps = jobDeps(store, kv, fakeReport({}).report);
  const res = await runPersonalDataJob(deps);
  assert.equal(res.backfill.done, true);
  assert.deepEqual(kv.accountKeys(), [accountKey(ALICE, '8')]);
  const line = deps.lines.find((l) => l.includes('cannot be a storage key'));
  assert.equal(line, 'Account index backfill: issue 8: 1 account id(s) that cannot be a storage key were skipped');
});

test('slow reporting: closed accounts already known are erased before reporting, and reporting continues where it stopped', async () => {
  const clk = { t: T0 };
  const kv = new SlowKv(clk, 30);
  const store = new MemoryStore();
  kv.data.set(BACKFILL_KEY, { v: 1, done: true, after: null, cur: null, issues: 0, settings: true, finishedAt: 1 });
  const hexId = (i: number) => i.toString(16).padStart(24, '0');
  for (let i = 0; i < 2000; i++) kv.data.set(accountKey(hexId(i), String(100_000 + i)), i < 100 ? { updatedAt: T0, closed: true } : { updatedAt: T0 });
  for (let i = 0; i < 100; i++) {
    await appendEntry(store, String(100_000 + i), { kind: 'issue_updated', source: 'event', eventAt: T0, actor: hexId(i), changelogId: String(i), refId: null, changes: [], dedupeKey: null }, { now: () => T0 });
  }
  const seen: string[][] = [];
  const report: PrivacyDeps['report'] = async (accs) => {
    seen.push(accs.map((a) => a.accountId));
    clk.t += 180_000; // each request takes as long as one outbound request may
    return response(204);
  };
  const r1 = await runPersonalDataJob({ kv, store, now: () => clk.t, report, log: () => {} });
  assert.equal(r1.redactedEntries, 100, 'the 100 known closed accounts are erased although reporting uses up the budget');
  assert.ok(r1.reported > 0 && r1.reported < 1900, `${r1.reported} reported`);
  const pos = await kv.get<{ after: string }>(REPORT_POS_KEY);
  assert.equal(pos!.after, accountHash(seen.at(-1)!.at(-1)!), 'the position is the hash of the last account reported');

  const before = seen.length;
  clk.t += 7 * 24 * 3600 * 1000;
  await runPersonalDataJob({ kv, store, now: () => clk.t, report, log: () => {} });
  assert.ok(accountHash(seen[before]![0]!) > pos!.after, 'the next run starts after the saved position');
});

test('pending list: the single key an earlier version wrote is read, merged and deleted', async () => {
  const { kv, store } = await closedOnLongChain(3, '7');
  kv.data.set(accountKey(ALICE, '7'), { updatedAt: T0 });
  kv.data.set(LEGACY_PENDING_KEY, [ALICE]);
  const f = fakeReport({});
  const res = await runPersonalDataJob(jobDeps(store, kv, f.report));
  assert.equal(res.redactedEntries, 3, 'the account in the old key is erased');
  assert.equal(f.calls.flat().length, 0, 'and not reported again');
  assert.equal(kv.data.has(LEGACY_PENDING_KEY), false);
  assert.deepEqual(await readPending(kv), { ids: [], keys: [] });
});

test('erase: an account stopped by the clock in step 2 goes on in step 3 of the same run', async () => {
  const clk = { t: T0 };
  const kv = new MemKv();
  const store = new MemoryStore();
  kv.data.set(BACKFILL_KEY, { v: 1, done: true, after: null, cur: null, issues: 0, settings: true, finishedAt: 1 });
  for (let i = 0; i < 2; i++) {
    await appendEntry(store, `9${i}`, { kind: 'issue_updated', source: 'event', eventAt: T0, actor: ALICE, changelogId: String(i), refId: null, changes: [], dedupeKey: null }, { now: () => T0 });
    kv.data.set(accountKey(ALICE, `9${i}`), { updatedAt: T0, closed: true });
  }
  const get = store.getEntry.bind(store);
  store.getEntry = async (i, q) => {
    clk.t += 100_000; // each read takes 100 s: step 2 (until 300 s) is cut inside the second issue
    return get(i, q);
  };
  const res = await runPersonalDataJob(jobDeps(store, kv, fakeReport({}).report, () => clk.t));
  assert.equal(res.redactedEntries, 2, 'both issues are erased in this run');
  assert.deepEqual(kv.accountKeys(), []);
  assert.deepEqual((await readPending(kv)).ids, []);
});

test('reporting position: holds a hash, not an account id, also when that account is then erased', async () => {
  const clk = { t: T0 };
  const kv = new MemKv();
  const store = new MemoryStore();
  kv.data.set(BACKFILL_KEY, { v: 1, done: true, after: null, cur: null, issues: 0, settings: true, finishedAt: 1 });
  const hexId = (i: number) => i.toString(16).padStart(24, '0');
  for (let i = 0; i < 200; i++) kv.data.set(accountKey(hexId(i), `1${i}`), { updatedAt: T0 });
  // The account reported last in the first request is answered closed.
  let lastOfFirst: string | null = null;
  let mode: 'slow' | 'fail' = 'slow';
  const report: PrivacyDeps['report'] = async (a) => {
    if (mode === 'fail') return response(500, { errorType: 'X' });
    clk.t += 610_000;
    lastOfFirst ??= a.at(-1)!.accountId;
    return response(200, { accounts: [{ accountId: lastOfFirst, status: 'closed' }] });
  };
  await runPersonalDataJob(jobDeps(store, kv, report, () => clk.t));
  const pos = await kv.get<{ after: string }>(REPORT_POS_KEY);
  assert.deepEqual(pos, { after: accountHash(lastOfFirst!) });
  assert.ok(!JSON.stringify(pos).includes(lastOfFirst!), 'no account id in the position');
  mode = 'fail';
  for (let run = 0; run < 2; run++) {
    clk.t += 7 * 86_400_000;
    await runPersonalDataJob(jobDeps(store, kv, report, () => clk.t));
  }
  assert.equal(kv.data.has(accountKey(lastOfFirst!, '1' + String(parseInt(lastOfFirst!, 16)))), false, 'the closed account is erased');
  assert.ok(![...kv.data.entries()].some(([k, v]) => k.startsWith('m:') && JSON.stringify(v).includes(lastOfFirst!)), 'no m: key holds its id');
});

test('reporting position: one written by an earlier version as a raw account id is deleted at once, even when nothing is reported', async () => {
  for (const mode of ['fail', 'retry-wait'] as const) {
    const s = await threeEntries();
    s.kv.data.set(REPORT_POS_KEY, { after: ALICE });
    if (mode === 'retry-wait') s.kv.data.set('m:report-retry', { notBefore: T0 + 2e12 });
    const res = await runPersonalDataJob(jobDeps(s.store, s.kv, async () => response(500, { errorType: 'X' })));
    assert.equal(res.reported, 0, mode);
    assert.equal(s.kv.data.has(REPORT_POS_KEY), false, `${mode}: the raw id is gone`);
  }
});

test('erase: one issue with more than one batch (450 entries) is finished in one run', async () => {
  const { kv, store } = await closedOnLongChain(450, '3');
  const res = await runPersonalDataJob(jobDeps(store, kv, fakeReport({}).report, () => T0 + 1e12));
  assert.equal(res.redactedEntries, 450);
  assert.deepEqual(kv.accountKeys(), []);
  assert.equal((await recordsOf(store, '3')).length, 3, 'three batches of at most 200');
});

test('erase: an account cut by the clock before its second issue goes on from that issue', async () => {
  const clk = { t: T0 };
  const kv = new MemKv();
  const store = new MemoryStore();
  kv.data.set(BACKFILL_KEY, { v: 1, done: true, after: null, cur: null, issues: 0, settings: true, finishedAt: 1 });
  const add = async (issue: string, n: number) => {
    for (let i = 0; i < n; i++) {
      await appendEntry(store, issue, { kind: 'issue_updated', source: 'event', eventAt: T0, actor: ALICE, changelogId: `${issue}${i}`, refId: null, changes: [], dedupeKey: null }, { now: () => T0 });
    }
    kv.data.set(accountKey(ALICE, issue), { updatedAt: T0, closed: true });
  };
  await add('90', 2);
  await add('91', 1);
  const get = store.getEntry.bind(store);
  store.getEntry = async (i, q) => {
    clk.t += 100_000; // three reads of issue 90 end exactly at the step-2 limit (300 s)
    return get(i, q);
  };
  const res = await runPersonalDataJob(jobDeps(store, kv, fakeReport({}).report, () => clk.t));
  assert.equal(res.redactedEntries, 3, 'issue 90 (2) in step 2, issue 91 (1) after reporting');
  assert.equal(res.pending, 0);
  assert.deepEqual(kv.accountKeys(), []);
  assert.deepEqual((await readPending(kv)).ids, []);
});
