// Weekly personal data reporting job (DESIGN §12). Storage, the chain store and
// the reporting request are injected; the Forge wiring is in index.ts.

import { ACCOUNT_PREFIX, accountHash, canBeKey, normId, noteAccount, parseAccountKey, SETTINGS_REF, TOMBSTONE_PREFIX, tombstoneKey, type AccountRef } from './accounts';
import { SETTINGS_KEY, type KeyValue } from './admin';
import { appendEntry } from './chain/ledger';
import { accountsOf, MAX_REDACTED_PER_RECORD, mentionsAccount, redactedDigest, redactedForm, redactionDraft } from './chain/redact';
import { isRedacted, type Entry } from './chain/types';
import { isUnknownAccount } from './chain/accountid';
import { safeDetail } from './logsafe';
import type { ChainStore } from './store/types';

export interface IndexKv extends KeyValue {
  delete(key: string): Promise<void>;
  /** Every key with this prefix and its value (all pages). */
  list<T>(prefix: string): Promise<{ key: string; value: T }[]>;
}

export interface ReportAccount {
  accountId: string;
  updatedAt: string;
}
export interface AccountUpdate {
  accountId: string;
  status: 'updated' | 'closed';
}

/** The answer of POST /app/report-accounts, as far as the job needs it. */
export interface ReportResponse {
  status: number;
  header(name: string): string | null;
  text(): Promise<string>;
}

export interface PrivacyDeps {
  kv: IndexKv;
  store: ChainStore;
  now: () => number;
  /** One request to the personal data reporting API (at most REPORT_BATCH accounts). */
  report: (accounts: ReportAccount[]) => Promise<ReportResponse>;
  log: (line: string) => void;
}

export interface PrivacyJobOptions {
  /** No new step starts after this long. */
  budgetMs?: number;
  /** At most this many issues are read by the backfill in one run. */
  backfillIssues?: number;
}

export const BACKFILL_KEY = 'm:account-index';
/** Set after a 429 answer: { notBefore: epoch ms }. */
export const RETRY_KEY = 'm:report-retry';
/** Last Cycle-Period header seen: { value, seenAt }. */
export const CYCLE_KEY = 'm:report-cycle';
export const REPORT_BATCH = 90;
/**
 * The function runs with timeoutSeconds 900 (manifest.yml; the most Forge allows for scheduled triggers).
 * After the budget, an erasure batch under way may write until BATCH_GRACE_MS more; the rest of the 900 s
 * covers one report request in flight and the summary log.
 */
export const DEFAULT_BUDGET_MS = 600_000;
export const BATCH_GRACE_MS = 120_000;
export const DEFAULT_BACKFILL_ISSUES = 100;
/** Runs in a row whose read of the same issue failed before the backfill skips that issue. */
export const BACKFILL_TRIES = 3;
/** Closed accounts the last run did not reach (account ids); the next run erases them first. */
export const PENDING_PREFIX = 'm:closed-pending:';
/** The single pending-list key an earlier version wrote; read once, merged, then deleted. */
export const LEGACY_PENDING_KEY = 'm:closed-pending';
/**
 * Where reporting stopped (the budget ran out or a request failed): { after: accountHash }. Accounts are
 * reported in the order of their hash, so the position holds no account id; the next run continues after it.
 */
export const REPORT_POS_KEY = 'm:report-pos';
/** Ids per pending-list key: 1,000 ids of at most 200 characters stay under the 240 KiB value limit. */
export const PENDING_PER_KEY = 1000;

/** The pending list, from all its keys. */
export async function readPending(kv: IndexKv): Promise<{ ids: string[]; keys: string[] }> {
  const rows = await kv.list<unknown>(PENDING_PREFIX);
  const legacy = await kv.get<unknown>(LEGACY_PENDING_KEY);
  if (legacy !== undefined) rows.push({ key: LEGACY_PENDING_KEY, value: legacy });
  const ids = rows.flatMap((r) => (Array.isArray(r.value) ? r.value.filter((x): x is string => typeof x === 'string') : []));
  return { ids, keys: rows.map((r) => r.key) };
}

/** Replace the pending list by these ids, in keys of PENDING_PER_KEY ids each. */
async function writePending(kv: IndexKv, ids: string[], oldKeys: string[]): Promise<void> {
  const keys: string[] = [];
  for (let i = 0; i * PENDING_PER_KEY < ids.length; i++) {
    const key = `${PENDING_PREFIX}${String(i).padStart(4, '0')}`;
    await kv.set(key, ids.slice(i * PENDING_PER_KEY, (i + 1) * PENDING_PER_KEY));
    keys.push(key);
  }
  for (const k of oldKeys) if (!keys.includes(k)) await kv.delete(k);
}

export interface BackfillState {
  v: 1;
  done: boolean;
  /** Last registry key (x:<projectKey>:<issueId>) finished; keys are handled in sorted order. */
  after: string | null;
  /** The issue being read when the last run stopped, the last entry number indexed in it, and failed reads there. */
  cur: { key: string; seq: number; fails?: number } | null;
  issues: number;
  settings: boolean;
  finishedAt: number | null;
}

const FRESH: BackfillState = { v: 1, done: false, after: null, cur: null, issues: 0, settings: false, finishedAt: null };

export interface PrivacyJobResult {
  backfill: { done: boolean; issuesThisRun: number };
  accounts: number;
  reported: number;
  updated: number;
  closed: number;
  redactedEntries: number;
  settingsCleared: number;
  /** Places of closed accounts left for the next run. */
  pending: number;
  /** Raw Cycle-Period header of the last answer, if any. */
  cyclePeriod: string | null;
  /** One line per failure, without account ids. */
  errors: string[];
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

class OutOfTime extends Error {
  constructor() {
    super('time budget used up');
  }
}

/** Index chains written before the account index existed; bounded per run, resumes where the last run stopped. */
export async function backfillAccountIndex(deps: PrivacyDeps, maxIssues: number, deadline: number): Promise<{ done: boolean; issuesThisRun: number }> {
  const raw = await deps.kv.get<BackfillState>(BACKFILL_KEY);
  const state: BackfillState = raw && typeof raw === 'object' ? { ...FRESH, ...raw } : { ...FRESH };
  if (state.done) return { done: true, issuesThisRun: 0 };

  if (!state.settings) {
    const s = await deps.kv.get<{ updatedBy?: unknown; updatedAt?: unknown }>(SETTINGS_KEY);
    if (s && typeof s.updatedBy === 'string' && s.updatedBy !== '') {
      await noteAccount(deps.kv, s.updatedBy, SETTINGS_REF, typeof s.updatedAt === 'number' ? s.updatedAt : deps.now());
    }
    state.settings = true;
  }

  // Sorted here, so progress depends neither on the order KVS returns keys in nor on a cursor kept across runs.
  // Entries are read one by one and progress is saved by entry number, so a long chain resumes where it stopped.
  const keys = (await deps.kv.list<string>('x:')).map((r) => r.key).sort();
  let n = 0;
  let finished = true;
  const save = () => deps.kv.set(BACKFILL_KEY, state);
  for (const key of keys) {
    if (state.after !== null && key <= state.after) continue;
    if (n >= maxIssues || deps.now() >= deadline) {
      finished = false;
      break;
    }
    const issueId = key.split(':')[2];
    const startSeq = state.cur?.key === key ? state.cur.seq : 0;
    const fails = state.cur?.key === key ? (state.cur.fails ?? 0) : 0;
    // `indexed` = last entry whose accounts are all written; only it is saved, so a failure resumes from there.
    let indexed = startSeq;
    let read = startSeq;
    let badIds = 0;
    const oldest = new Map<string, number>();
    /** Write the accounts seen since the last flush; returns an error text when a write failed. */
    const flush = async (): Promise<string | null> => {
      const errors: string[] = [];
      for (const [id, at] of oldest) {
        if (!canBeKey(id)) {
          badIds++;
          continue;
        }
        try {
          await noteAccount(deps.kv, id, issueId!, at);
        } catch (e) {
          errors.push(safeDetail(message(e)));
        }
      }
      if (errors.length) return `${errors.length} index write(s) failed: ${errors[0]}`;
      oldest.clear();
      indexed = read;
      return null;
    };
    let stopped = false;
    let failed: string | null = null;
    if (issueId) {
      try {
        for (;;) {
          if (deps.now() >= deadline) {
            stopped = true;
            break;
          }
          const e = await deps.store.getEntry(issueId, read + 1);
          if (!e) break;
          read++;
          if (!isRedacted(e)) for (const id of accountsOf(e)) oldest.set(id, Math.min(oldest.get(id) ?? Infinity, e.recordedAt));
          if (read % 200 === 0) {
            failed = await flush();
            if (failed) break;
            state.cur = { key, seq: indexed, ...(fails ? { fails } : {}) };
            await save();
          }
        }
      } catch (e) {
        failed = safeDetail(message(e));
      }
      // The accounts read before a stop or a read failure are written too (not after a failed write).
      if (!failed || !failed.includes('index write')) {
        const f = await flush();
        if (f) failed = failed ? `${failed}; ${f}` : f;
      }
    }
    if (badIds) deps.log(`Account index backfill: issue ${issueId}: ${badIds} account id(s) that cannot be a storage key were skipped`);
    if (failed !== null && fails + 1 < BACKFILL_TRIES) {
      // Try this issue again next run, from the last entry whose accounts are all written.
      deps.log(`Account index backfill: issue ${issueId} after entry ${indexed} failed (${fails + 1} of ${BACKFILL_TRIES}): ${failed}`);
      state.cur = { key, seq: indexed, fails: fails + 1 };
      await save();
      finished = false;
      break;
    }
    if (failed !== null) deps.log(`Account index backfill skipped issue ${issueId} after entry ${indexed}, ${BACKFILL_TRIES} failed runs: ${failed}`);
    if (stopped) {
      state.cur = { key, seq: indexed, ...(fails ? { fails } : {}) };
      await save();
      finished = false;
      break;
    }
    state.after = key;
    state.cur = null;
    state.issues++;
    n++;
    await save();
  }
  if (finished) {
    state.done = true;
    state.finishedAt = deps.now();
    await deps.kv.set(BACKFILL_KEY, state);
  }
  return { done: state.done, issuesThisRun: n };
}

interface Place {
  ref: string;
  /** The index key as stored (older versions wrote account ids in the case they arrived in). */
  key: string;
  /** Value of the index key when it was read, to tell whether it changed meanwhile. */
  seen: AccountRef;
}
interface Indexed {
  oldest: number;
  places: Place[];
}

async function readIndex(kv: IndexKv): Promise<Map<string, Indexed>> {
  const out = new Map<string, Indexed>();
  for (const r of await kv.list<AccountRef>(ACCOUNT_PREFIX)) {
    const p = parseAccountKey(r.key);
    if (!p || !r.value || typeof r.value.updatedAt !== 'number') continue;
    const id = normId(p.accountId);
    if (isUnknownAccount(id)) continue;
    const cur = out.get(id) ?? { oldest: Infinity, places: [] };
    cur.oldest = Math.min(cur.oldest, r.value.updatedAt);
    cur.places.push({ ref: p.ref, key: r.key, seen: r.value });
    out.set(id, cur);
  }
  return out;
}

/** Parse one answer. Returns the updates, or throws with a message that holds no personal data. */
async function readAnswer(deps: PrivacyDeps, res: ReportResponse, out: PrivacyJobResult): Promise<AccountUpdate[]> {
  const cycle = res.header('Cycle-Period');
  if (cycle !== null) {
    out.cyclePeriod = safeDetail(cycle, 40);
    await deps.kv.set(CYCLE_KEY, { value: out.cyclePeriod, seenAt: deps.now() });
  }
  if (res.status === 204) return [];
  if (res.status === 429) {
    const secs = Number(res.header('Retry-After'));
    if (Number.isFinite(secs) && secs > 0) await deps.kv.set(RETRY_KEY, { notBefore: deps.now() + secs * 1000 });
    throw new Error(`HTTP 429${Number.isFinite(secs) && secs > 0 ? `; no report before ${secs} s have passed` : ''}`);
  }
  let body: unknown = null;
  try {
    body = JSON.parse(await res.text());
  } catch {
    // not JSON
  }
  if (res.status !== 200) {
    const type = body && typeof body === 'object' && typeof (body as { errorType?: unknown }).errorType === 'string' ? (body as { errorType: string }).errorType : '';
    throw new Error(`HTTP ${res.status}${type ? ` ${safeDetail(type, 60)}` : ''}`);
  }
  const list = body && typeof body === 'object' ? (body as { accounts?: unknown }).accounts : undefined;
  if (!Array.isArray(list)) throw new Error('HTTP 200 without an accounts list');
  return list.filter(
    (u): u is AccountUpdate =>
      !!u && typeof u === 'object' && typeof (u as AccountUpdate).accountId === 'string' && ((u as AccountUpdate).status === 'updated' || (u as AccountUpdate).status === 'closed'),
  );
}

/** Where an erasure of one account in one issue got to (entries 1..seq need nothing more); deleted when done. */
export function eraseProgressKey(accountId: string, issueId: string): string {
  return `m:erase:${accountHash(accountId)}:${issueId}`;
}

/**
 * Redact the entries of one issue that name the account, at most
 * MAX_REDACTED_PER_RECORD per call. Entries are read one by one with a clock
 * check, from where the last run stopped. The redaction record goes into the
 * chain first, so a redacted entry is never stored without one. Returns how
 * many were redacted and whether the issue is finished.
 */
async function eraseFromIssue(
  deps: PrivacyDeps,
  issueId: string,
  accountId: string,
  deadline: number,
): Promise<{ n: number; done: boolean; error?: string; /** Stopped by the clock (not by the batch size or a failure). */ stopped?: boolean }> {
  const progKey = eraseProgressKey(accountId, issueId);
  const prog = await deps.kv.get<{ seq?: unknown; records?: unknown }>(progKey);
  const from = prog && typeof prog.seq === 'number' ? prog.seq : 0;
  const records: number[] = prog && Array.isArray(prog.records) ? prog.records.filter((x): x is number => Number.isSafeInteger(x)) : [];
  // An entry an earlier record lists (a run that stopped, or a write that failed) is redacted with that
  // record's time, so its digest matches and no new record is needed for it. Records this erasure wrote are
  // remembered in the progress key, because they lie at the end of the chain, past where a scan may stop.
  const listed = new Map<number, { at: number; kept: string }[]>();
  const note = (e: Entry) => {
    for (const it of e.redaction!.entries) listed.set(it.seq, [...(listed.get(it.seq) ?? []), { at: e.redaction!.at, kept: it.kept }]);
  };
  for (const seq of records) {
    const r = await deps.store.getEntry(issueId, seq);
    if (r && !isRedacted(r) && r.redaction) note(r);
  }
  const targets: Entry[] = [];
  let scanned = from;
  let end = false;
  let outOfTime = false;
  for (;;) {
    if (deps.now() >= deadline) {
      outOfTime = true;
      break;
    }
    const e = await deps.store.getEntry(issueId, scanned + 1);
    if (!e) {
      end = true;
      break;
    }
    if (!isRedacted(e) && e.redaction) {
      if (!records.includes(e.seq)) note(e);
    } else if (!isRedacted(e) && mentionsAccount(e, accountId)) {
      if (targets.length === MAX_REDACTED_PER_RECORD) break;
      targets.push(e);
    }
    scanned++;
  }
  let n = 0;
  if (targets.length) {
    const at = deps.now();
    const forms = targets.map((e) => {
      for (const l of listed.get(e.seq) ?? []) {
        const f = redactedForm(e, l.at);
        if (redactedDigest(f) === l.kept) return { form: f, isNew: false };
      }
      return { form: redactedForm(e, at), isNew: true };
    });
    const fresh = forms.filter((f) => f.isNew).map((f) => f.form);
    if (fresh.length) {
      const res = await appendEntry(deps.store, issueId, redactionDraft(fresh, at), { now: deps.now });
      if (res.status === 'appended') {
        records.push(res.entry.seq);
        await deps.kv.set(progKey, { seq: from, records });
      }
    }
    // A found batch is finished past the budget, up to BATCH_GRACE_MS more. If it stops, its record stays
    // remembered and the next run redacts the rest of the batch with it. (A record listing entries still
    // whole is accepted by the verifiers.)
    for (const { form: f } of forms) {
      if (deps.now() >= deadline + BATCH_GRACE_MS) return { n, done: false, stopped: true, error: 'time budget used up within a batch' };
      let res: string;
      try {
        res = await deps.store.redactEntry(f);
      } catch (e) {
        return { n, done: false, error: safeDetail(message(e)) };
      }
      if (res === 'redacted') n++;
      else if (res === 'mismatch' || res === 'missing') {
        return { n, done: false, error: `issue ${issueId} entry ${f.seq}: slot ${res === 'missing' ? 'is empty' : 'holds a different fingerprint'}; not redacted` };
      }
    }
  }
  if (end) {
    if (prog || records.length) await deps.kv.delete(progKey);
    return { n, done: true };
  }
  // The whole batch is redacted: the records it used are no longer needed.
  if (scanned > from || records.length) await deps.kv.set(progKey, { seq: scanned });
  return { n, done: false, stopped: outOfTime };
}

async function eraseFromSettings(kv: IndexKv, accountId: string): Promise<boolean> {
  const s = await kv.get<Record<string, unknown>>(SETTINGS_KEY);
  if (!s || typeof s !== 'object' || typeof s.updatedBy !== 'string' || normId(s.updatedBy) !== normId(accountId)) return false;
  await kv.set(SETTINGS_KEY, { ...s, updatedBy: null });
  return true;
}

const sameRef = (a: AccountRef | undefined, b: AccountRef) => !!a && a.updatedAt === b.updatedAt && (a.closed === true) === (b.closed === true);

export async function runPersonalDataJob(deps: PrivacyDeps, opts: PrivacyJobOptions = {}): Promise<PrivacyJobResult> {
  const start = deps.now();
  const budget = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const deadline = start + budget;
  const inTime = () => {
    if (deps.now() >= deadline) throw new OutOfTime();
  };
  const out: PrivacyJobResult = {
    backfill: { done: false, issuesThisRun: 0 },
    accounts: 0,
    reported: 0,
    updated: 0,
    closed: 0,
    redactedEntries: 0,
    settingsCleared: 0,
    pending: 0,
    cyclePeriod: null,
    errors: [],
  };

  try {
    try {
      out.backfill = await backfillAccountIndex(deps, opts.backfillIssues ?? DEFAULT_BACKFILL_ISSUES, start + Math.floor(budget / 4));
    } catch (e) {
      out.errors.push(`account index backfill: ${safeDetail(message(e))}`);
    }

    inTime();
    const index = await readIndex(deps.kv);
    const settings = await deps.kv.get<{ updatedBy?: unknown }>(SETTINGS_KEY);
    const stones = new Set((await deps.kv.list(TOMBSTONE_PREFIX)).map((r) => r.key));
    const pending = await readPending(deps.kv);
    const pendingIds = new Set(pending.ids.map(normId));
    const toErase = new Map<string, Place[]>();
    for (const [id, x] of index) {
      // A settings key whose account the settings no longer name (another admin saved since) is dropped, not reported.
      const stale = x.places.find((p) => p.ref === SETTINGS_REF && (typeof settings?.updatedBy !== 'string' || normId(settings.updatedBy) !== id));
      if (stale) {
        inTime();
        await deps.kv.delete(stale.key);
        x.places = x.places.filter((p) => p !== stale);
      }
      if (x.places.length === 0) {
        index.delete(id);
        continue;
      }
      if (pendingIds.has(id) || x.places.some((p) => p.seen.closed === true) || stones.has(tombstoneKey(id))) toErase.set(id, x.places);
    }
    out.accounts = index.size;

    // Accounts are erased one at a time. When `until` is reached the loop stops and returns how many accounts it
    // finished; an account cut by the clock is not counted (it stays in the queue with the places left).
    const eraseQueue = async (queue: [string, Place[]][], until: number): Promise<number> => {
      let i = 0;
      for (; i < queue.length && deps.now() < until; i++) {
        const [accountId, places] = queue[i]!;
        // First: later index writes for this account see it as closed (noteAccount), so nothing arriving during or after the erasure is lost.
        await deps.kv.set(tombstoneKey(accountId), { at: start });
        let notDone = 0;
        let cut = false;
        for (const [pi, p] of places.entries()) {
          // The loop condition just read the clock for the first place.
          if (pi > 0 && deps.now() >= until) {
            // Not reached: the account stays in the queue with the places left (a later phase or the pending list).
            queue[i] = [accountId, places.slice(pi)];
            cut = true;
            break;
          }
          let done = false;
          try {
            if (p.ref === SETTINGS_REF) {
              if (await eraseFromSettings(deps.kv, accountId)) out.settingsCleared++;
              done = true;
            } else {
              // One call does at most one batch; go on while there is time, so a long issue uses the budget.
              for (;;) {
                const r = await eraseFromIssue(deps, p.ref, accountId, until);
                out.redactedEntries += r.n;
                done = r.done;
                if (r.error) out.errors.push(`erasure for a closed account (issue ${p.ref}): ${safeDetail(r.error)}`);
                if (r.stopped || (!r.done && !r.error && deps.now() >= until)) cut = true;
                if (r.done || r.stopped || r.error || deps.now() >= until) break;
              }
            }
          } catch (e) {
            out.errors.push(`erasure for a closed account (${p.ref === SETTINGS_REF ? 'anchor settings' : `issue ${p.ref}`}): ${safeDetail(message(e))}`);
          }
          if (done) {
            const now = await deps.kv.get<AccountRef>(p.key);
            if (sameRef(now, p.seen)) {
              await deps.kv.delete(p.key);
              continue;
            }
          }
          if (cut) {
            // Stopped by the clock inside this place: the account goes on in a later phase from this place.
            queue[i] = [accountId, places.slice(pi)];
            break;
          }
          // Left for the next run: unfinished, failed, or new data arrived meanwhile. The closed marker
          // written above already makes the next run erase this place.
          notDone++;
        }
        out.pending += notDone;
        if (cut) break;
      }
      return i;
    };

    // DESIGN §12 step 2: accounts already known to be closed (marker, pending list, closed flag) are erased first,
    // until half of the budget and for at least a quarter of it, so a week whose reporting uses up the budget still erases them.
    const known = [...toErase.entries()];
    const knownUntil = Math.min(deadline, Math.max(start + Math.floor(budget / 2), deps.now() + Math.floor(budget / 4)));
    const knownDone = await eraseQueue(known, knownUntil);

    // DESIGN §12 step 3: report the other accounts, continuing after the hash position where the last run stopped.
    const fresh = new Map<string, Place[]>();
    // A position that is not a hash (version 3.5.0 stored the account id itself) is dropped at once, whatever happens next.
    const pos = await deps.kv.get<{ after?: unknown }>(REPORT_POS_KEY);
    const after = pos && typeof pos.after === 'string' && /^[0-9a-f]{64}$/.test(pos.after) ? pos.after : null;
    if (pos !== undefined && after === null) await deps.kv.delete(REPORT_POS_KEY);
    const retry = await deps.kv.get<{ notBefore?: unknown }>(RETRY_KEY);
    if (retry && typeof retry.notBefore === 'number' && deps.now() < retry.notBefore) {
      out.errors.push(`personal data report not sent: the API asked to wait until ${new Date(retry.notBefore).toISOString()}`);
    } else {
      const byHash = [...index.keys()]
        .filter((id) => !toErase.has(id))
        .map((id) => ({ id, h: accountHash(id) }))
        .sort((a, b) => (a.h < b.h ? -1 : a.h > b.h ? 1 : 0));
      const order = after === null ? byHash : [...byHash.filter((x) => x.h > after), ...byHash.filter((x) => x.h <= after)];
      const accounts = order.map(({ id }) => ({ accountId: id, updatedAt: new Date(index.get(id)!.oldest).toISOString() }));
      let last: string | null = null;
      let complete = true;
      for (let i = 0; i < accounts.length; i += REPORT_BATCH) {
        if (deps.now() >= deadline) {
          out.errors.push(`personal data report: time budget used up after ${out.reported} of ${accounts.length} accounts`);
          complete = false;
          break;
        }
        const batch = accounts.slice(i, i + REPORT_BATCH);
        let updates: AccountUpdate[];
        try {
          updates = await readAnswer(deps, await deps.report(batch), out);
        } catch (e) {
          out.errors.push(`personal data report (accounts ${i + 1}–${i + batch.length} of ${accounts.length}): ${safeDetail(message(e))}`);
          complete = false;
          break;
        }
        out.reported += batch.length;
        last = batch[batch.length - 1]!.accountId;
        const sent = new Set(batch.map((a) => a.accountId));
        for (const u of updates) {
          const id = normId(u.accountId);
          if (!sent.has(id)) continue;
          if (u.status === 'updated') out.updated++;
          else {
            out.closed++;
            fresh.set(id, index.get(id)!.places);
          }
        }
      }
      if (!complete && last !== null) await deps.kv.set(REPORT_POS_KEY, { after: accountHash(last) });
      else if (complete && after !== null) await deps.kv.delete(REPORT_POS_KEY);
    }

    // End of step 3: the rest of the known accounts, then those reported closed in this run, until the budget ends.
    const rest = [...known.slice(knownDone), ...fresh.entries()];
    const restDone = await eraseQueue(rest, deadline);
    const left = rest.slice(restDone);

    // Accounts not reached are kept in the pending list, so the next run erases them first without asking again.
    if (left.length) {
      await writePending(deps.kv, left.map(([accountId]) => accountId), pending.keys);
      out.pending += left.reduce((n, [, places]) => n + places.length, 0);
      out.errors.push(`time budget used up: ${left.length} closed account(s) not erased this run`);
    } else if (pending.keys.length) {
      await writePending(deps.kv, [], pending.keys);
    }
  } catch (e) {
    out.errors.push(e instanceof OutOfTime ? 'time budget used up; the rest is left for the next run' : `job stopped: ${safeDetail(message(e))}`);
  } finally {
    deps.log(
      `Personal data report: ${out.accounts} account(s) indexed, ${out.reported} reported, ${out.updated} updated (nothing rewritten), ${out.closed} closed; ` +
        `${out.redactedEntries} entr(ies) redacted, ${out.settingsCleared} settings cleared, ${out.pending} place(s) left for the next run; ` +
        `backfill ${out.backfill.done ? 'done' : `in progress (${out.backfill.issuesThisRun} issue(s) this run)`}` +
        (out.cyclePeriod !== null ? `; Cycle-Period header: ${out.cyclePeriod}` : '') +
        '.',
    );
    for (const err of out.errors) deps.log(`Personal data report failed: ${err}`);
  }
  return out;
}
