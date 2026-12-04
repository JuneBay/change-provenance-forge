// Account index for personal data reporting (DESIGN §12).
//
//   u:<accountId>:<issueId>   the chain of this issue has entries naming the account
//   u:<accountId>:settings    the anchor settings name the account as `updatedBy`
//   c:<sha256 of accountId>   the account was reported closed (no raw id kept)
//
// One key per (account, place) rather than one list per account: KVS has no
// compare-and-set, so two events for one person on two issues at once (a bulk
// edit) would each rewrite the list and one issue would be lost.

import type { KeyValue } from './admin';
import { sha256hex } from './chain/hash';
import { accountsOf } from './chain/redact';
import { isUnknownAccount } from './chain/accountid';
import type { Entry } from './chain/types';

export const ACCOUNT_PREFIX = 'u:';
export const SETTINGS_REF = 'settings';
export const TOMBSTONE_PREFIX = 'c:';

export interface AccountRef {
  /** Oldest time the app stored data naming the account in this place (what the reporting API asks for). */
  updatedAt: number;
  /** The account is closed and this place still has to be erased. */
  closed?: true;
}

const SAFE = /^[a-zA-Z0-9:._\-#]+$/;

/**
 * Whether an account id can be part of a storage key under the app's own rule: the characters
 * KVS allows except whitespace, and at most 200 characters (KVS allows `[a-zA-Z0-9:._\s-#]`, 500 characters).
 */
export const canBeKey = (accountId: string) => SAFE.test(accountId) && accountId.length <= 200;

/** Account ids are kept, compared and reported in lower case, so one account written in two letter cases is one account. */
export const normId = (accountId: string) => accountId.toLowerCase();

export function accountKey(accountId: string, ref: string): string {
  if (!SAFE.test(accountId) || accountId.length > 200) throw new Error('account id has characters a storage key cannot hold');
  if (!SAFE.test(ref) || ref.includes(':')) throw new Error(`account index ref has unsupported characters: ${JSON.stringify(ref)}`);
  return `${ACCOUNT_PREFIX}${normId(accountId)}:${ref}`;
}

/** Account ids may contain ':' (older form); the ref never does. */
export function parseAccountKey(key: string): { accountId: string; ref: string } | null {
  if (!key.startsWith(ACCOUNT_PREFIX)) return null;
  const rest = key.slice(ACCOUNT_PREFIX.length);
  const cut = rest.lastIndexOf(':');
  if (cut <= 0 || cut === rest.length - 1) return null;
  return { accountId: rest.slice(0, cut), ref: rest.slice(cut + 1) };
}

/** SHA-256 of the account id, used where a key or value must not hold the id itself. */
export function accountHash(accountId: string): string {
  return sha256hex('IPC1-closed\n' + normId(accountId));
}

export function tombstoneKey(accountId: string): string {
  return `${TOMBSTONE_PREFIX}${accountHash(accountId)}`;
}

export async function isClosed(kv: KeyValue, accountId: string): Promise<boolean> {
  return (await kv.get(tombstoneKey(accountId))) !== undefined;
}

/**
 * Record that `ref` stores data naming the account as of `at`. Keeps the
 * oldest time, and marks the key closed when the account was already reported
 * closed (data about it keeps arriving, for example when someone unassigns a
 * closed account), so the next run erases it. Writes only when the value changes.
 */
export async function noteAccount(kv: KeyValue, accountId: string, ref: string, at: number): Promise<boolean> {
  if (isUnknownAccount(accountId)) return false;
  const key = accountKey(accountId, ref);
  const cur = await kv.get<AccountRef>(key);
  const closed = cur?.closed === true || (await isClosed(kv, accountId));
  const oldest = cur && typeof cur.updatedAt === 'number' ? Math.min(cur.updatedAt, at) : at;
  if (cur && cur.updatedAt === oldest && (cur.closed === true) === closed) return false;
  await kv.set(key, closed ? { updatedAt: oldest, closed: true } : { updatedAt: oldest });
  return true;
}

/** Index every account a new entry names. Failures are thrown together, without the account ids. */
export async function noteEntry(kv: KeyValue, entry: Entry): Promise<number> {
  let wrote = 0;
  const failed: string[] = [];
  for (const id of accountsOf(entry)) {
    try {
      if (await noteAccount(kv, id, entry.issueId, entry.recordedAt)) wrote++;
    } catch (e) {
      failed.push(e instanceof Error ? e.message : String(e));
    }
  }
  if (failed.length) throw new Error(`${failed.length} account(s) not indexed: ${failed.join('; ')}`);
  return wrote;
}
