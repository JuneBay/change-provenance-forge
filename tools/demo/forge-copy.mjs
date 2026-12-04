#!/usr/bin/env node
// TEST TOOL — NOT PART OF THE APP. It makes a deliberately falsified copy of an
// evidence bundle, to show in the demo that the verifier catches it.
//
//   node tools/demo/forge-copy.mjs in.json out.json --issue QA-12 --entry 3 --set actor=acc-mallory
//   node tools/demo/forge-copy.mjs in.json out.json --issue QA-12 --entry 3 --set actor=acc-mallory --rehash
//
// Without --rehash: only the value changes, so the entry no longer matches its
// fingerprint (verifier: HASH_MISMATCH at that entry).
// With --rehash: the edited entry and every entry after it get new fingerprints,
// and the recorded chain end is moved to match. The chain then passes on its own;
// only an anchor taken earlier still shows the change (ANCHORED_ENTRY_CHANGED).
//
// --set path=value   path is a top-level field (actor, eventAt, ...) or a dotted
//                    path into changes (changes.0.toString). Add --json to parse
//                    the value as JSON (numbers, null).

import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { entryHash } from '../verify-bundle.mjs';

const EDITABLE = new Set(['kind', 'source', 'eventAt', 'recordedAt', 'actor', 'changelogId', 'refId', 'changes']);

function setPath(obj, path, value) {
  const parts = path.split('.');
  if (!EDITABLE.has(parts[0])) throw new Error(`field "${parts[0]}" cannot be edited with this tool`);
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = /^\d+$/.test(parts[i]) ? Number(parts[i]) : parts[i];
    if (cur[k] === undefined || cur[k] === null || typeof cur[k] !== 'object') throw new Error(`path "${path}" does not exist`);
    cur = cur[k];
  }
  const last = /^\d+$/.test(parts.at(-1)) ? Number(parts.at(-1)) : parts.at(-1);
  if (!(last in cur)) throw new Error(`path "${path}" does not exist`);
  cur[last] = value;
}

/** Returns a new bundle; the input is not changed. */
export function forgeCopy(bundle, { issue, entry, path, value, rehash = false }) {
  const out = structuredClone(bundle);
  const target = out.issues.find((i) => i.issueKey === issue || i.issueId === issue);
  if (!target) throw new Error(`issue ${issue} is not in the bundle`);
  const e = target.entries[entry - 1];
  if (!e || e.seq !== entry) throw new Error(`entry ${entry} is not in ${issue}`);
  setPath(e, path, value);
  if (rehash) {
    for (let i = entry - 1; i < target.entries.length; i++) {
      const cur = target.entries[i];
      if (i > entry - 1) cur.prev = target.entries[i - 1].hash;
      cur.hash = entryHash(cur);
    }
    const last = target.entries.at(-1);
    if (target.head && last) target.head = { ...target.head, seq: last.seq, hash: last.hash };
  }
  out.note = `TEST COPY — falsified with tools/demo/forge-copy.mjs (${rehash ? 'fingerprints recomputed' : 'value edited only'})`;
  return out;
}

function main(argv) {
  const [inPath, outPath, ...rest] = argv;
  const opt = (name) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const set = opt('--set');
  const entry = Number(opt('--entry'));
  const issue = opt('--issue');
  if (!inPath || !outPath || !set || !issue || !Number.isInteger(entry) || entry < 1 || !set.includes('=')) {
    console.error('usage: node tools/demo/forge-copy.mjs in.json out.json --issue KEY --entry N --set path=value [--json] [--rehash]');
    process.exit(2);
  }
  const eq = set.indexOf('=');
  const path = set.slice(0, eq);
  const raw = set.slice(eq + 1);
  const value = rest.includes('--json') ? JSON.parse(raw) : raw;
  const rehash = rest.includes('--rehash');
  const bundle = JSON.parse(readFileSync(inPath, 'utf8'));
  writeFileSync(outPath, JSON.stringify(forgeCopy(bundle, { issue, entry, path, value, rehash }), null, 2));
  console.log(`TEST COPY written to ${outPath}: ${issue} entry ${entry} ${path} changed${rehash ? ', fingerprints recomputed' : ''}.`);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (invokedDirectly) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
}
