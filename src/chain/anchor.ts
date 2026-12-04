// An anchor is a short record of "where every chain ended" at one moment,
// written somewhere the app's own storage cannot rewrite on its own: a
// Confluence page (whose versions Confluence keeps) or a file the customer
// downloads. Later, a chain only passes the anchor check if the anchored entry
// is still present, unchanged, at the anchored position, so a chain rebuilt
// with new fingerprints after an anchor was taken is caught.

import { LEAF_DOMAIN, ROOT_DOMAIN, hashCanonical, sha256hex } from './hash';

/** Anchors compare only entry numbers and fingerprints, so redacted entries (which keep both) are checked the same way. */
type Positioned = { seq: number; hash: string };

export interface AnchorHead {
  issueId: string;
  seq: number;
  hash: string;
}

export interface Anchor {
  v: 1;
  createdAt: number;
  scope: string;
  heads: AnchorHead[];
  root: string;
}

export function leafHash(h: AnchorHead): string {
  return hashCanonical(LEAF_DOMAIN, { issueId: h.issueId, seq: h.seq, hash: h.hash });
}

export function anchorRoot(heads: AnchorHead[]): string {
  const leaves = sortHeads(heads).map(leafHash);
  return sha256hex(ROOT_DOMAIN + leaves.join('\n'));
}

function sortHeads(heads: AnchorHead[]): AnchorHead[] {
  return [...heads].sort((a, b) => (a.issueId < b.issueId ? -1 : a.issueId > b.issueId ? 1 : 0));
}

export function makeAnchor(scope: string, heads: AnchorHead[], createdAt: number): Anchor {
  const sorted = sortHeads(heads);
  const ids = new Set<string>();
  for (const h of sorted) {
    if (ids.has(h.issueId)) throw new Error(`anchor: issue ${h.issueId} listed twice`);
    ids.add(h.issueId);
  }
  return { v: 1, createdAt, scope, heads: sorted, root: anchorRoot(sorted) };
}

export type AnchorProblem =
  | { issueId: string; problem: 'ROOT_MISMATCH' }
  | { issueId: string; problem: 'ANCHORED_ENTRY_MISSING'; seq: number }
  | { issueId: string; problem: 'ANCHORED_ENTRY_CHANGED'; seq: number };

/**
 * Check chains against an anchor. `chains` maps issueId → entries (already
 * verified on their own). An empty list means every anchored position that
 * could be checked is intact.
 *
 * An anchor covers a whole project, while a bundle may hold only some of its
 * issues (for example one issue exported from its panel). Anchored issues that
 * are not in `chains` are not a problem; they are simply not checked here and
 * are listed by `anchorCoverage` so a report can say so.
 */
export function checkAnchor(anchor: Anchor, chains: Map<string, Positioned[]>): AnchorProblem[] {
  const problems: AnchorProblem[] = [];
  if (anchorRoot(anchor.heads) !== anchor.root) problems.push({ issueId: '*', problem: 'ROOT_MISMATCH' });
  for (const h of anchor.heads) {
    const chain = chains.get(h.issueId);
    if (!chain || h.seq === 0) continue;
    const e = chain[h.seq - 1];
    if (!e || e.seq !== h.seq) problems.push({ issueId: h.issueId, problem: 'ANCHORED_ENTRY_MISSING', seq: h.seq });
    else if (e.hash !== h.hash) problems.push({ issueId: h.issueId, problem: 'ANCHORED_ENTRY_CHANGED', seq: h.seq });
  }
  return problems;
}

/** Which anchored issues are in `chains` (checked) and which are not (not checked). */
export function anchorCoverage(anchor: Anchor, chains: Map<string, Positioned[]>): { checked: string[]; notInBundle: string[] } {
  const checked: string[] = [];
  const notInBundle: string[] = [];
  for (const h of anchor.heads) (chains.has(h.issueId) ? checked : notInBundle).push(h.issueId);
  return { checked, notInBundle };
}
