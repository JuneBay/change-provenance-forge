#!/usr/bin/env node
// Standalone verifier for a Change Provenance evidence bundle.
//
//   node verify-bundle.mjs <bundle.json> [--expect-root <fingerprint>]...
//   exit 0 = intact, 1 = broken (or an expected root is missing), 2 = unreadable
//
// No dependencies, no network, no Atlassian account. It re-implements the
// canonical encoding and the hash rules on purpose, so that it can be read
// and checked on its own. The app's test suite checks that this file and the
// app agree byte for byte.
//
// A bundle cannot vouch for its own anchors: whoever edits the entries can also
// delete or replace them. Compare each anchor root printed below with the
// Confluence page history, or pass that root with --expect-root.

import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ENTRY_DOMAIN = 'IPC1-entry\n';
const LEAF_DOMAIN = 'IPC1-leaf\n';
const ROOT_DOMAIN = 'IPC1-root\n';
const REDACTED_DOMAIN = 'IPC1-redacted\n';
const ZERO = '0'.repeat(64);
const HEX64 = /^[0-9a-f]{64}$/;

export function canonicalize(v) {
  if (v === null) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error('non-integer number in entry');
    return String(v);
  }
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonicalize).join(',') + ']';
  if (typeof v === 'object') {
    const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalize(v[k])).join(',') + '}';
  }
  throw new Error('unsupported value type: ' + typeof v);
}

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

export function entryHash(e) {
  const body = {
    v: e.v, issueId: e.issueId, seq: e.seq, kind: e.kind, source: e.source,
    eventAt: e.eventAt, recordedAt: e.recordedAt, actor: e.actor,
    changelogId: e.changelogId, refId: e.refId, changes: e.changes,
    redaction: e.redaction, // only on redaction records; dropped when undefined
    prev: e.prev,
  };
  return sha256(ENTRY_DOMAIN + canonicalize(body));
}

// Digest of a redacted entry as stored; a redaction record lists it.
export const redactedDigest = (e) => sha256(REDACTED_DOMAIN + canonicalize(e));

// Same field sets, kinds, rules and reasons as the app (src/chain/verify.ts).
const ENTRY_FIELDS = ['v', 'issueId', 'seq', 'kind', 'source', 'eventAt', 'recordedAt', 'actor', 'changelogId', 'refId', 'changes', 'prev', 'hash'];
const RECORD_FIELDS = [...ENTRY_FIELDS, 'redaction'];
const REDACTED_FIELDS = ['v', 'issueId', 'seq', 'kind', 'source', 'eventAt', 'recordedAt', 'changelogId', 'refId', 'prev', 'hash', 'redacted'];
const CHANGE_KINDS = [
  'issue_created', 'issue_updated', 'issue_deleted', 'comment_written', 'comment_deleted', 'attachment_created',
  'attachment_deleted', 'worklog_created', 'worklog_updated', 'worklog_deleted', 'reconciled_change',
];
const MAX_RECORD_ITEMS = 500;
export const REDACTED_TEXT =
  'removed after account closure. The removed content cannot be checked; the fields kept are checked only against the redaction record, ' +
  'and a redaction record written by someone with access to the app storage cannot be told apart from a real one';

const isTimeValue = (x) => Number.isSafeInteger(x) && x >= 0 && x <= 8_640_000_000_000_000;
const isStrOrNull = (x) => x === null || typeof x === 'string';
const isPlain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const onlyKeys = (o, keys) =>
  !keys.every((k) => Object.hasOwn(o, k)) ? 'MALFORMED_ENTRY' : Object.keys(o).some((k) => !keys.includes(k)) ? 'EXTRA_FIELD' : null;

function redactedShape(e) {
  if (!isPlain(e.redacted)) return 'MALFORMED_ENTRY';
  const bad = onlyKeys(e.redacted, ['reason', 'at']);
  if (bad) return bad;
  if (e.redacted.reason !== 'account_closed' || !isTimeValue(e.redacted.at)) return 'MALFORMED_ENTRY';
  if (!CHANGE_KINDS.includes(e.kind) || (e.source !== 'event' && e.source !== 'reconcile')) return 'MALFORMED_ENTRY';
  if (!isTimeValue(e.eventAt) || !isTimeValue(e.recordedAt)) return 'MALFORMED_ENTRY';
  if (!isStrOrNull(e.changelogId) || !isStrOrNull(e.refId)) return 'MALFORMED_ENTRY';
  return null;
}

function recordShape(e) {
  if (e.source !== 'app' || e.actor !== null || e.changelogId !== null || e.refId !== null) return 'MALFORMED_ENTRY';
  if (!Array.isArray(e.changes) || e.changes.length !== 0) return 'MALFORMED_ENTRY';
  const r = e.redaction;
  if (!isPlain(r)) return 'MALFORMED_ENTRY';
  const bad = onlyKeys(r, ['reason', 'at', 'entries']);
  if (bad) return bad;
  if (r.reason !== 'account_closed' || !isTimeValue(r.at)) return 'MALFORMED_ENTRY';
  if (!Array.isArray(r.entries) || r.entries.length === 0 || r.entries.length > MAX_RECORD_ITEMS) return 'MALFORMED_ENTRY';
  let last = 0;
  for (const it of r.entries) {
    if (!isPlain(it)) return 'MALFORMED_ENTRY';
    const b = onlyKeys(it, ['seq', 'kept']);
    if (b) return b;
    if (!Number.isSafeInteger(it.seq) || it.seq <= last || it.seq >= e.seq || !isHex64(it.kept)) return 'MALFORMED_ENTRY';
    last = it.seq;
  }
  return null;
}

export function verifyChain(issueId, entries, head) {
  let prev = ZERO;
  const redacted = [];
  const redactions = [];
  const pending = new Map();
  const listedOther = new Set();
  /** @param {boolean} ok @param {{ brokenAt?: number, reason?: string, head?: string }} [more] */
  const result = (ok, more = {}) => ({ ok, entries: entries.length, head: prev, redacted, redactions, ...more });
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const fail = (reason) => result(false, { brokenAt: i + 1, reason });
    if (!isPlain(e)) return fail('MALFORMED_ENTRY');
    const isRed = Object.hasOwn(e, 'redacted');
    const isRec = !isRed && e.kind === 'redaction_record';
    const bad = onlyKeys(e, isRed ? REDACTED_FIELDS : isRec ? RECORD_FIELDS : ENTRY_FIELDS);
    if (bad) return fail(bad);
    if (e.v !== 1) return fail('UNSUPPORTED_VERSION');
    if (e.issueId !== issueId) return fail('WRONG_ISSUE');
    if (e.seq !== i + 1) return fail('SEQ_GAP');
    if (!isHex64(e.hash) || !isHex64(e.prev)) return fail('BAD_HASH_FORMAT');
    if (e.prev !== prev) return fail('PREV_MISMATCH');
    if (isRed) {
      // Fingerprint kept as written (the next entry and anchors still check it); kept fields must match a later record.
      const shape = redactedShape(e);
      if (shape) return fail(shape);
      let d;
      try {
        d = redactedDigest(e);
      } catch {
        return fail('MALFORMED_ENTRY');
      }
      pending.set(e.seq, d);
      redacted.push(e.seq);
      prev = e.hash;
      continue;
    }
    if (isRec) {
      const shape = recordShape(e);
      if (shape) return fail(shape);
    }
    let h;
    try {
      h = entryHash(e);
    } catch {
      return fail('MALFORMED_ENTRY');
    }
    if (h !== e.hash) return fail('HASH_MISMATCH');
    if (isRec) {
      for (const it of e.redaction.entries) {
        if (pending.get(it.seq) === it.kept) {
          pending.delete(it.seq);
          redactions.push({ seq: it.seq, record: e.seq });
        } else listedOther.add(it.seq);
      }
    }
    prev = e.hash;
  }
  if (pending.size > 0) {
    let seq = Infinity;
    for (const k of pending.keys()) if (k < seq) seq = k;
    return result(false, { head: seq > 1 ? entries[seq - 2].hash : ZERO, brokenAt: seq, reason: listedOther.has(seq) ? 'REDACTION_MISMATCH' : 'REDACTION_NOT_RECORDED' });
  }
  if (head) {
    if (head.seq > entries.length) return result(false, { brokenAt: entries.length + 1, reason: 'TAIL_MISSING' });
    if (head.seq > 0 && entries[head.seq - 1].hash !== head.hash) return result(false, { brokenAt: head.seq, reason: 'HEAD_MISMATCH' });
  }
  return result(true);
}

export function anchorRoot(heads) {
  const sorted = [...heads].sort((a, b) => (a.issueId < b.issueId ? -1 : a.issueId > b.issueId ? 1 : 0));
  const leaves = sorted.map((h) => sha256(LEAF_DOMAIN + canonicalize({ issueId: h.issueId, seq: h.seq, hash: h.hash })));
  return sha256(ROOT_DOMAIN + leaves.join('\n'));
}

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const isCount = (x) => Number.isSafeInteger(x) && x >= 0;
const isTime = (x) => isCount(x) && x <= 8_640_000_000_000_000;
// Control characters, line/paragraph separators, bidirectional and zero-width marks, or longer than 255 characters
// (a label that could fake or reorder an output line).
const hasCtrl = (s) => s.length > 255 || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/.test(s);
const isHex64 = (x) => typeof x === 'string' && HEX64.test(x);

// Same checks and messages as checkBundleShape in the app (src/chain/bundle.ts).
export function checkBundleShape(b) {
  if (!isObj(b) || b.format !== 'issue-provenance-bundle' || b.v !== 1) throw new Error('not an issue-provenance bundle (v1)');
  if (!isTime(b.exportedAt)) throw new Error('exportedAt must be a time in milliseconds');
  if (typeof b.site !== 'string' || hasCtrl(b.site)) throw new Error('site must be a string without control or invisible characters, at most 255 characters');
  if (!Array.isArray(b.issues) || b.issues.length === 0) throw new Error('issues must be a non-empty list');
  const ids = new Set();
  b.issues.forEach((i, n) => {
    const at = `issue ${n + 1}`;
    if (!isObj(i)) throw new Error(`${at}: must be an object`);
    if (typeof i.issueId !== 'string' || i.issueId === '') throw new Error(`${at}: issueId must be a non-empty string`);
    if (hasCtrl(i.issueId)) throw new Error(`${at}: issueId contains control or invisible characters or is longer than 255 characters`);
    if (typeof i.issueKey !== 'string') throw new Error(`${at}: issueKey must be a string`);
    if (hasCtrl(i.issueKey)) throw new Error(`${at}: issueKey contains control or invisible characters or is longer than 255 characters`);
    if (!Array.isArray(i.entries)) throw new Error(`${at}: entries must be a list`);
    const h = i.head;
    if (h !== null && h !== undefined && (!isObj(h) || !isCount(h.seq) || !isHex64(h.hash))) throw new Error(`${at}: head must be null or {seq, hash}`);
    if (ids.has(i.issueId)) throw new Error(`issue ${i.issueId} appears more than once in the bundle`);
    ids.add(i.issueId);
  });
  const anchors = b.anchors ?? [];
  if (!Array.isArray(anchors)) throw new Error('anchors must be a list');
  anchors.forEach((a, n) => {
    const at = `anchor ${n + 1}`;
    if (!isObj(a)) throw new Error(`${at}: must be an object`);
    if (a.v !== 1) throw new Error(`${at}: v must be 1`);
    if (!isHex64(a.root)) throw new Error(`${at}: root must be a 64-character hex fingerprint`);
    if (!isTime(a.createdAt)) throw new Error(`${at}: createdAt must be a time in milliseconds`);
    if (typeof a.scope !== 'string') throw new Error(`${at}: scope must be a string`);
    if (hasCtrl(a.scope)) throw new Error(`${at}: scope contains control or invisible characters or is longer than 255 characters`);
    if (!Array.isArray(a.heads)) throw new Error(`${at}: heads must be a list`);
    const seen = new Set();
    a.heads.forEach((h, m) => {
      const hat = `${at}, head ${m + 1}`;
      if (!isObj(h)) throw new Error(`${hat}: must be an object`);
      if (typeof h.issueId !== 'string' || h.issueId === '') throw new Error(`${hat}: issueId must be a non-empty string`);
      if (hasCtrl(h.issueId)) throw new Error(`${hat}: issueId contains control or invisible characters or is longer than 255 characters`);
      if (!isCount(h.seq)) throw new Error(`${hat}: seq must be a whole number of 0 or more`);
      if (!isHex64(h.hash)) throw new Error(`${hat}: hash must be a 64-character hex fingerprint`);
      if (seen.has(h.issueId)) throw new Error(`${at}: issue ${h.issueId} listed more than once`);
      seen.add(h.issueId);
    });
  });
}

export function verifyBundle(b, expectRoots = []) {
  checkBundleShape(b);
  const roots = expectRoots.map((raw) => {
    const root = String(raw).trim().toLowerCase();
    if (!HEX64.test(root)) throw new Error('expected root is not a 64-character hex fingerprint: ' + raw);
    return root;
  });
  const rawAnchors = b.anchors ?? [];
  const chains = new Map(b.issues.map((i) => [i.issueId, i.entries]));
  const anchors = rawAnchors.map((a) => {
    const problems = [];
    const checked = [];
    const notInBundle = [];
    const fixes = [];
    if (anchorRoot(a.heads) !== a.root) problems.push({ issueId: '*', problem: 'ROOT_MISMATCH' });
    for (const h of a.heads) {
      const chain = chains.get(h.issueId);
      if (!chain) { notInBundle.push(h.issueId); continue; } // not in this bundle: not checked, not a problem
      checked.push(h.issueId);
      fixes.push({ issueId: h.issueId, seq: h.seq, entries: chain.length });
      if (h.seq === 0) continue;
      const e = chain[h.seq - 1];
      if (!e || e.seq !== h.seq) problems.push({ issueId: h.issueId, problem: 'ANCHORED_ENTRY_MISSING', seq: h.seq });
      else if (e.hash !== h.hash) problems.push({ issueId: h.issueId, problem: 'ANCHORED_ENTRY_CHANGED', seq: h.seq });
    }
    return { root: a.root, createdAt: a.createdAt, scope: a.scope, checked, notInBundle, fixes, problems };
  });
  const anchoredBy = new Map();
  for (const a of anchors) for (const id of a.checked) anchoredBy.set(id, (anchoredBy.get(id) ?? 0) + 1);
  const issues = b.issues.map((i) => ({
    ...verifyChain(i.issueId, i.entries, i.head),
    issueKey: i.issueKey,
    issueId: i.issueId,
    anchoredBy: anchoredBy.get(i.issueId) ?? 0,
  }));
  const anchorProblems = anchors.filter((a) => a.problems.length).map((a) => ({ anchorRoot: a.root, problems: a.problems }));
  const expected = roots.map((root) => {
    const a = anchors.find((x) => x.root === root);
    if (!a) return { root, ok: false, reason: 'NOT_IN_BUNDLE' };
    if (a.problems.length) return { root, ok: false, reason: 'ANCHOR_PROBLEM' };
    if (!a.checked.length) return { root, ok: false, reason: 'COVERS_NO_ISSUE' };
    return { root, ok: true };
  });
  const goodRoots = new Set(expected.filter((x) => x.ok).map((x) => x.root));
  const covered = new Set(anchors.filter((a) => goodRoots.has(a.root)).flatMap((a) => a.checked));
  const notCovered = roots.length === 0 ? [] : b.issues.map((i) => i.issueId).filter((id) => !covered.has(id));
  const ok = issues.every((i) => i.ok) && anchorProblems.length === 0 && expected.every((x) => x.ok) && notCovered.length === 0;
  return { ok, issues, anchors, anchorProblems, expected, notCovered };
}

const EXPECT_TEXT = {
  NOT_IN_BUNDLE: 'no anchor with this root is in the bundle',
  ANCHOR_PROBLEM: 'the anchor is in the bundle but does not match the entries',
  COVERS_NO_ISSUE: 'the anchor covers none of the issues in this bundle',
};

// Error messages can quote the file's own bytes (JSON.parse does): show control and invisible characters as escapes.
const printable = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

// Larger files are refused (exit 2) rather than risking the process running out of memory, which would end it without 0/1/2.
export const MAX_FILE_BYTES = 100 * 1024 * 1024;

// A file saved by an editor or shell may start with a byte-order mark, or be UTF-16 (Windows PowerShell 5.1 `>`).
export function readText(path, maxBytes = MAX_FILE_BYTES) {
  const size = statSync(path).size;
  if (size > maxBytes) throw new Error(`file is ${size} bytes; at most ${maxBytes} are read`);
  const buf = readFileSync(path);
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf[0] === 0xfe && buf[1] === 0xff) return Buffer.from(buf.subarray(2)).swap16().toString('utf16le');
  const text = buf.toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function main() {
  const args = process.argv.slice(2);
  const expectRoots = [];
  let path;
  let badArgs = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--expect-root' && i + 1 < args.length) expectRoots.push(args[++i]);
    else if (!path && !args[i].startsWith('--')) path = args[i];
    else badArgs = true; // unknown flag, missing value or a second path
  }
  if (!path || badArgs) {
    console.error('usage: node verify-bundle.mjs <bundle.json> [--expect-root <fingerprint>]...');
    process.exit(2);
  }
  for (const raw of expectRoots) {
    if (!HEX64.test(String(raw).trim().toLowerCase())) {
      console.error('invalid argument: --expect-root is not a 64-character hex fingerprint:', printable(raw));
      process.exit(2);
    }
  }
  let bundle;
  try {
    bundle = JSON.parse(readText(path));
  } catch (e) {
    console.error('cannot read bundle:', printable(e.message));
    process.exit(2);
  }
  let report;
  try {
    report = verifyBundle(bundle, expectRoots);
  } catch (e) {
    console.error('invalid bundle:', printable(e.message));
    process.exit(2);
  }
  const keyOf = new Map(report.issues.map((i) => [i.issueId, i.issueKey]));
  const label = (id) => `${keyOf.get(id)} (${id})`;
  for (const i of report.issues) {
    const removed = i.redacted.length ? `, ${i.redacted.length} redacted` : '';
    const where = i.ok ? `${i.entries} entries, intact${removed}` : `BROKEN at entry ${i.brokenAt}: ${i.reason}`;
    console.log(`${i.ok ? 'OK    ' : 'BROKEN'} ${label(i.issueId)} — ${where}; covered by ${i.anchoredBy} anchor(s)`);
    const recordOf = new Map(i.redactions.map((r) => [r.seq, r.record]));
    for (const seq of i.redacted) {
      const rec = recordOf.get(seq);
      console.log(`REDACTED ${label(i.issueId)} entry ${seq}${rec ? ` (listed in redaction record entry ${rec})` : ''}: ${REDACTED_TEXT}`);
    }
  }
  console.log('NOTE   issue keys (like DEMO-1) are labels; only the issue id is inside the fingerprints');
  if (report.anchors.length === 0) console.log('ANCHORS none in this bundle — each chain was checked only against itself');
  for (const a of report.anchors) {
    const skipped = a.notInBundle.length ? `, ${a.notInBundle.length} not in this bundle (not checked)` : '';
    console.log(`ANCHOR ${a.root.slice(0, 12)}… taken ${new Date(a.createdAt).toISOString()} (${a.scope}): checked ${a.checked.length} issue(s)${skipped}`);
    console.log(`       root ${a.root}`);
    for (const f of a.fixes) {
      if (f.seq > f.entries) {
        console.log(`       fixes ${label(f.issueId)} up to entry ${f.seq}, but the bundle has only ${f.entries} entries`);
        continue;
      }
      const newer = f.entries > f.seq ? `; entries ${f.seq + 1}–${f.entries} are newer than this anchor and not fixed by it` : '';
      console.log(`       fixes ${label(f.issueId)} up to entry ${f.seq} of ${f.entries}${newer}`);
    }
    for (const p of a.problems) console.log(`ANCHOR ${a.root.slice(0, 12)}… ${p.issueId}: ${p.problem}${p.seq ? ' at entry ' + p.seq : ''}`);
  }
  if (report.anchors.length) console.log("NOTE   an anchor's time and scope are labels; only issue ids, entry numbers and fingerprints are inside its root");
  for (const x of report.expected) console.log(`EXPECT ${x.root} — ${x.ok ? 'found and matches' : 'FAILED: ' + EXPECT_TEXT[x.reason]}`);
  for (const id of report.notCovered) console.log(`NOT COVERED ${label(id)} — no expected root that matches the entries covers this issue`);
  if (report.expected.length === 0) console.log('NOTE   anchors are only as good as their copy outside this file: compare each root with the latest version of the Confluence anchor page, or pass --expect-root');
  console.log(report.ok ? 'RESULT: intact' : 'RESULT: broken');
  process.exit(report.ok ? 0 : 1);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (invokedDirectly) {
  try {
    main();
  } catch (e) {
    console.error('cannot check bundle:', printable(e && e.message ? e.message : String(e)));
    process.exit(2);
  }
}
