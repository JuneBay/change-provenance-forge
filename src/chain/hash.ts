import { createHash } from 'node:crypto';
import { canonicalize } from './canonical';

/** Domain-separation prefixes. Bump the version when the entry format changes. */
export const ENTRY_DOMAIN = 'IPC1-entry\n';
export const LEAF_DOMAIN = 'IPC1-leaf\n';
export const ROOT_DOMAIN = 'IPC1-root\n';
export const VALUE_DOMAIN = 'IPC1-value\n';
/** Digest of a redacted entry as stored, listed in a redaction record. */
export const REDACTED_DOMAIN = 'IPC1-redacted\n';

export const ZERO_HASH = '0'.repeat(64);

export function sha256hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function hashCanonical(domain: string, value: unknown): string {
  return sha256hex(domain + canonicalize(value));
}

export function isHex64(s: unknown): s is string {
  return typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
}
