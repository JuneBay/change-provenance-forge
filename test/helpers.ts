import type { EntryDraft } from '../src/chain/types';

let n = 0;
export function draft(over: Partial<EntryDraft> = {}): EntryDraft {
  n++;
  return {
    kind: 'issue_updated',
    source: 'event',
    eventAt: 1_763_000_000_000 + n,
    actor: 'acc-alice',
    changelogId: String(10_000 + n),
    refId: null,
    changes: [{ field: 'status', fieldId: 'status', from: '1', fromString: 'To Do', to: '3', toString: 'In Progress' }],
    dedupeKey: null,
    ...over,
  };
}

export function clock(start = 1_763_100_000_000) {
  let t = start;
  return () => t++;
}
