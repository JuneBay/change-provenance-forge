import type { Anchor, AnchorProblem } from './anchor';
import { anchorCoverage, checkAnchor } from './anchor';
import { isHex64 } from './hash';
import type { Head, StoredEntry } from './types';
import { verifyChain, type VerifyResult } from './verify';

/**
 * Evidence bundle: one JSON file a customer can hand to an auditor.
 * tools/verify-bundle.mjs checks it with no network access and no Atlassian
 * account. It contains the entries, the recorded heads and any anchors.
 *
 * The bundle cannot vouch for its own anchors: whoever edits the entries can
 * also delete or replace the anchors. An anchor only adds protection when its
 * root fingerprint is compared with a copy kept elsewhere (the Confluence page
 * history). Pass that root as `expectRoots` (CLI: --expect-root).
 *
 * The shape checks below are repeated word for word in the standalone
 * verifier; a bundle either side refuses is refused by both with the same
 * message (test/bundle_cli_guards.test.ts).
 */
export interface Bundle {
  format: 'issue-provenance-bundle';
  v: 1;
  exportedAt: number;
  site: string;
  issues: { issueId: string; issueKey: string; head: Head | null; entries: StoredEntry[] }[];
  /** Optional in the file; a missing list reads as no anchors (same as the standalone verifier). */
  anchors?: Anchor[];
}

/** How far one anchor fixes one issue: entries 1..seq; entries after seq are newer than the anchor. */
export interface AnchorFix {
  issueId: string;
  seq: number;
  /** Entries of this issue in the bundle. */
  entries: number;
}

export interface AnchorReport {
  root: string;
  createdAt: number;
  scope: string;
  /** Anchored issues present in the bundle (checked). */
  checked: string[];
  /** Anchored issues not in the bundle (not checked). */
  notInBundle: string[];
  /** One row per checked issue. */
  fixes: AnchorFix[];
  problems: AnchorProblem[];
}

export type ExpectReason = 'NOT_IN_BUNDLE' | 'ANCHOR_PROBLEM' | 'COVERS_NO_ISSUE';

export interface ExpectReport {
  root: string;
  ok: boolean;
  reason?: ExpectReason;
}

export interface BundleReport {
  ok: boolean;
  /** `anchoredBy` = how many anchors in the bundle cover this issue. */
  issues: (VerifyResult & { issueKey: string; anchoredBy: number })[];
  anchors: AnchorReport[];
  /** Anchors with at least one problem (kept for callers that only want problems). */
  anchorProblems: { anchorRoot: string; problems: AnchorProblem[] }[];
  /** One row per expected root; empty when none was given. */
  expected: ExpectReport[];
  /**
   * With expected roots: issues of the bundle that no matching expected root
   * covers. Any such issue makes the result "broken" — it could only be
   * checked against itself. Empty when no expected root was given.
   */
  notCovered: string[];
}

const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const isCount = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
/** Epoch milliseconds that Date can represent. */
const isTime = (x: unknown): x is number => isCount(x) && (x as number) <= 8_640_000_000_000_000;
/** Control characters, line/paragraph separators, bidirectional and zero-width marks, or longer than 255 characters (a label that could fake or reorder an output line). */
const hasCtrl = (s: string) => s.length > 255 || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/.test(s);

/** Throws with a readable message when the bundle cannot be checked at all (CLI exit 2). */
export function checkBundleShape(b: unknown): asserts b is Bundle {
  if (!isObj(b) || b.format !== 'issue-provenance-bundle' || b.v !== 1) throw new Error('not an issue-provenance bundle (v1)');
  if (!isTime(b.exportedAt)) throw new Error('exportedAt must be a time in milliseconds');
  if (typeof b.site !== 'string' || hasCtrl(b.site)) throw new Error('site must be a string without control or invisible characters, at most 255 characters');
  if (!Array.isArray(b.issues) || b.issues.length === 0) throw new Error('issues must be a non-empty list');
  const ids = new Set<string>();
  b.issues.forEach((i: unknown, n: number) => {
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
  anchors.forEach((a: unknown, n: number) => {
    const at = `anchor ${n + 1}`;
    if (!isObj(a)) throw new Error(`${at}: must be an object`);
    if (a.v !== 1) throw new Error(`${at}: v must be 1`);
    if (!isHex64(a.root)) throw new Error(`${at}: root must be a 64-character hex fingerprint`);
    if (!isTime(a.createdAt)) throw new Error(`${at}: createdAt must be a time in milliseconds`);
    if (typeof a.scope !== 'string') throw new Error(`${at}: scope must be a string`);
    if (hasCtrl(a.scope)) throw new Error(`${at}: scope contains control or invisible characters or is longer than 255 characters`);
    if (!Array.isArray(a.heads)) throw new Error(`${at}: heads must be a list`);
    const seen = new Set<string>();
    a.heads.forEach((h: unknown, m: number) => {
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

export function verifyBundle(b: Bundle, expectRoots: string[] = []): BundleReport {
  checkBundleShape(b);
  const roots = expectRoots.map(normalizeRoot);
  const rawAnchors = b.anchors ?? [];
  const chains = new Map(b.issues.map((i) => [i.issueId, i.entries]));
  const anchors: AnchorReport[] = rawAnchors.map((a) => {
    const cov = anchorCoverage(a, chains);
    return {
      root: a.root,
      createdAt: a.createdAt,
      scope: a.scope,
      ...cov,
      fixes: a.heads.filter((h) => chains.has(h.issueId)).map((h) => ({ issueId: h.issueId, seq: h.seq, entries: chains.get(h.issueId)!.length })),
      problems: checkAnchor(a, chains),
    };
  });
  const anchoredBy = new Map<string, number>();
  for (const a of anchors) for (const id of a.checked) anchoredBy.set(id, (anchoredBy.get(id) ?? 0) + 1);
  const issues = b.issues.map((i) => ({
    ...verifyChain(i.issueId, i.entries, i.head ?? undefined),
    issueKey: i.issueKey,
    anchoredBy: anchoredBy.get(i.issueId) ?? 0,
  }));
  const anchorProblems = anchors.filter((a) => a.problems.length > 0).map((a) => ({ anchorRoot: a.root, problems: a.problems }));
  const expected = roots.map((root) => expectRoot(anchors, root));
  const goodRoots = new Set(expected.filter((x) => x.ok).map((x) => x.root));
  const covered = new Set(anchors.filter((a) => goodRoots.has(a.root)).flatMap((a) => a.checked));
  const notCovered = roots.length === 0 ? [] : b.issues.map((i) => i.issueId).filter((id) => !covered.has(id));
  const ok = issues.every((i) => i.ok) && anchorProblems.length === 0 && expected.every((x) => x.ok) && notCovered.length === 0;
  return { ok, issues, anchors, anchorProblems, expected, notCovered };
}

function normalizeRoot(raw: string): string {
  const root = String(raw).trim().toLowerCase();
  if (!isHex64(root)) throw new Error(`expected root is not a 64-character hex fingerprint: ${raw}`);
  return root;
}

function expectRoot(anchors: AnchorReport[], root: string): ExpectReport {
  const a = anchors.find((x) => x.root === root);
  if (!a) return { root, ok: false, reason: 'NOT_IN_BUNDLE' };
  if (a.problems.length > 0) return { root, ok: false, reason: 'ANCHOR_PROBLEM' };
  if (a.checked.length === 0) return { root, ok: false, reason: 'COVERS_NO_ISSUE' };
  return { root, ok: true };
}
