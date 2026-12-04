import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerIssue, registryKey } from '../src/registry';
import type { KeyValue } from '../src/admin';

test('registry: writes once, skips repeats, rewrites when the key changes', async () => {
  const data = new Map<string, unknown>();
  let writes = 0;
  const kv: KeyValue = {
    get: async <T>(k: string) => data.get(k) as T | undefined,
    set: async (k, v) => {
      writes++;
      data.set(k, v);
    },
  };
  assert.equal(await registerIssue(kv, 'QA', '10012', 'QA-12'), true);
  for (let i = 0; i < 5; i++) assert.equal(await registerIssue(kv, 'QA', '10012', 'QA-12'), false);
  assert.equal(writes, 1);
  assert.equal(await registerIssue(kv, 'QA', '10012', 'QA-13'), true);
  assert.equal(data.get(registryKey('QA', '10012')), 'QA-13');
  assert.equal(writes, 2);
});
