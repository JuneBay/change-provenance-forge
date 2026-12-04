/**
 * Duplicate guard shared by the KVS store and the in-memory store.
 *
 * The only conditional write KVS offers is "create only if absent"; there is
 * no conditional delete or compare-and-set. So a guard key, once
 * created, is never deleted or taken over in place. Instead each guard has
 * generations:
 *
 *   gen 0  <base>
 *   gen n  <base>#<n>    (n ≥ 1)
 *
 * A writer walks the generations from 0. It wins the first one it can create.
 * A generation that exists blocks the writer (duplicate) unless it was
 * released (the append failed) or it is stale (never marked done, older than
 * `staleAfterMs`); then the writer moves on to the next generation. Two
 * writers that both find the same stale generation race for the next one with
 * "create only if absent", so at most one of them wins it.
 *
 * Only the owner (same token) ever changes an existing generation, to mark it
 * done or released.
 */
export interface GuardKv {
  get(key: string): Promise<unknown>;
  /** true = created; false = the key already existed (it holds another value). */
  createIfAbsent(key: string, value: GuardClaim): Promise<boolean>;
  set(key: string, value: GuardClaim): Promise<void>;
}

export interface GuardClaim {
  at: number;
  token: string;
  done: boolean;
  /** The append failed; the next writer may claim the next generation at once. */
  released?: boolean;
}

export interface DedupeTicket {
  key: string;
  token: string;
}

/** A writer that sees more stale or released generations than this stops and reports it. */
export const MAX_GUARD_GENERATIONS = 50;

export const guardGenKey = (base: string, gen: number) => (gen === 0 ? base : `${base}#${gen}`);

/**
 * Whether an existing generation blocks the writer. A plain string (an early
 * guard format still in storage) counts as done: its entry was written in
 * almost every case, and a second entry for an old change is worse than
 * leaving it alone. A claim without `released` was not released.
 */
function blocks(c: unknown, now: number, staleAfterMs: number): boolean {
  if (typeof c !== 'object' || c === null) return true;
  const g = c as Partial<GuardClaim>;
  if (g.done === true) return true;
  if (g.released === true) return false;
  if (typeof g.at !== 'number') return true;
  return now - g.at <= staleAfterMs;
}

export async function claimGuard(kv: GuardKv, base: string, now: number, staleAfterMs: number, token: string): Promise<DedupeTicket | null> {
  // '#' separates the generation; a base containing it could collide with another key's generation.
  if (base.includes('#')) throw new Error(`duplicate guard key may not contain '#': ${base}`);
  for (let gen = 0; gen < MAX_GUARD_GENERATIONS; gen++) {
    const key = guardGenKey(base, gen);
    if (await kv.createIfAbsent(key, { at: now, token, done: false })) return { key, token };
    const cur = await kv.get(key);
    if (blocks(cur, now, staleAfterMs)) return null;
  }
  throw new Error(`duplicate guard ${base}: more than ${MAX_GUARD_GENERATIONS} stale or released claims`);
}

async function update(kv: GuardKv, t: DedupeTicket, change: Partial<GuardClaim>): Promise<void> {
  const cur = (await kv.get(t.key)) as GuardClaim | undefined;
  if (!cur || typeof cur !== 'object' || cur.token !== t.token) return;
  await kv.set(t.key, { ...cur, ...change });
}

export const markGuardDone = (kv: GuardKv, t: DedupeTicket) => update(kv, t, { done: true });
export const releaseGuard = (kv: GuardKv, t: DedupeTicket) => update(kv, t, { released: true });
