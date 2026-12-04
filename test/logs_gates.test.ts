// Log scrubbing, the verifier's file size cap, the Fill in permission gate,
// and the documented limit that a redaction record written with storage access passes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { errorSummary, safeDetail } from '../src/logsafe';
import { mayFillIn } from '../src/access';
import { appendEntry, readChain } from '../src/chain/ledger';
import { buildEntry } from '../src/chain/entry';
import { redactedForm, redactionDraft } from '../src/chain/redact';
import { verifyChain } from '../src/chain/verify';
import { makeAnchor, checkAnchor } from '../src/chain/anchor';
import type { Entry } from '../src/chain/types';
import { MemoryStore } from '../src/store/memory';
import * as standalone from '../tools/verify-bundle.mjs';

const A = '5b10a2844c20165700ede21a';

test('safeDetail removes e-mail addresses and account ids in any form and case, and cuts to 100 characters', () => {
  const out = safeDetail(
    `user jane.doe@example.com id ${A} ${A.toUpperCase()} 557058:f58131cb-b67d-43c7-b30d-6b58d40bd077 qm:f58131cb-b67d-43c7-b30d-6b58d40bd077:ab12 "accountId":"712020:ABCDEF12-1234-1234-1234-123456789012"`,
  );
  assert.equal(out, 'user <email> id <account> <account> <account> <account> "accountId":"<account>"');
  assert.equal(safeDetail('x'.repeat(500)).length, 100);
  assert.equal(safeDetail('a\n\n  b'), 'a b');
});

test('errorSummary logs error codes, not messages, when the body has them', () => {
  assert.equal(errorSummary(JSON.stringify({ errors: [{ status: 403, code: 'PERMISSION_DENIED', title: `Jane Doe (${A}) may not` }] })), 'PERMISSION_DENIED');
  assert.equal(errorSummary(JSON.stringify({ errorType: 'RATE_LIMITED', errorMessage: 'jane@example.com' })), 'RATE_LIMITED');
  assert.equal(errorSummary(JSON.stringify({ errorMessages: ['Jane Doe cannot'], errors: {} })), '1 error message(s)');
  assert.equal(errorSummary('<html>Service unavailable for jane@example.com</html>'), '<html>Service unavailable for <email></html>');
  assert.equal(errorSummary(JSON.stringify({ errors: { assignee: "User 'Jane Doe' cannot be assigned" } })), 'errors in assignee', 'field names only, not the messages');
  assert.equal(errorSummary(JSON.stringify({ errorMessages: ['x'], errors: { assignee: 'Jane Doe', reporter: 'Joe' } })), 'errors in assignee, reporter; 1 error message(s)');
});

test('verifier: a file larger than the cap is refused before it is read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ipc-cap-'));
  const f = join(dir, 'b.json');
  writeFileSync(f, '{"format":"issue-provenance-bundle"}');
  assert.throws(() => standalone.readText(f, 10), /^Error: file is 36 bytes; at most 10 are read$/);
  assert.equal(standalone.readText(f, 36), '{"format":"issue-provenance-bundle"}');
  assert.equal(standalone.MAX_FILE_BYTES, 100 * 1024 * 1024);
});

test('Fill in: only an account with EDIT_ISSUES on the issue; no caller, nothing asked', async () => {
  const asked: string[][] = [];
  const check = async (acc: string, ids: string[], perm: string) => {
    asked.push([acc, ids.join(','), perm]);
    return new Set(acc === 'editor' ? ids : []);
  };
  assert.equal(await mayFillIn(check, 'editor', '10001'), true);
  assert.equal(await mayFillIn(check, 'viewer', '10001'), false);
  assert.equal(await mayFillIn(check, null, '10001'), false);
  assert.deepEqual(asked, [['editor', '10001', 'EDIT_ISSUES'], ['viewer', '10001', 'EDIT_ISSUES']]);
});

test('documented limit: someone with storage access can redact any entry and write a matching record; it verifies, and an earlier anchor still matches', async () => {
  const store = new MemoryStore();
  for (let i = 0; i < 4; i++) {
    await appendEntry(store, '7', { kind: 'issue_updated', source: 'event', eventAt: 1000 + i, actor: A, changelogId: String(i), refId: null, changes: [], dedupeKey: null }, { now: () => 5000 });
  }
  const { entries } = await readChain(store, '7');
  const E = entries as Entry[];
  const anchor = makeAnchor('p', [{ issueId: '7', seq: 4, hash: E[3]!.hash }], 9000);
  const forged = { ...redactedForm(E[1]!, 9999), eventAt: 1, kind: 'issue_deleted' as const, changelogId: '999' };
  const chain = [E[0]!, forged, E[2]!, E[3]!];
  const record = buildEntry('7', 5, E[3]!.hash, redactionDraft([forged], 9999), 9999);
  const all = [...chain, record];
  assert.equal(verifyChain('7', all).ok, true);
  assert.equal(standalone.verifyChain('7', all).ok, true);
  assert.deepEqual(verifyChain('7', all).redacted, [2], 'shown as redacted');
  assert.deepEqual(checkAnchor(anchor, new Map([['7', all]])), [], 'the earlier anchor fixes entry 4; the record is entry 5, newer than the anchor');
});
