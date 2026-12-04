// Canonical encoding for hashing.
//
// Every entry is hashed over a deterministic JSON form: object keys sorted by
// UTF-16 code unit order, no whitespace, `undefined` members dropped. Only
// integers are allowed as numbers so that the encoding never depends on how a
// runtime prints floating point values. The same rules are re-implemented in
// tools/verify-bundle.mjs (on purpose, so an auditor can read one small file)
// and a test checks that the two produce identical bytes.

export type Canonical =
  | null
  | boolean
  | number
  | string
  | Canonical[]
  | { [key: string]: Canonical | undefined };

export class CanonicalError extends Error {}

export function canonicalize(value: unknown): string {
  return enc(value, '$');
}

function enc(v: unknown, path: string): string {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'boolean':
      return v ? 'true' : 'false';
    case 'number':
      if (!Number.isSafeInteger(v)) throw new CanonicalError(`${path}: only safe integers are allowed, got ${v}`);
      return String(v);
    case 'string':
      return JSON.stringify(v);
    case 'object': {
      if (Array.isArray(v)) return '[' + v.map((x, i) => enc(x, `${path}[${i}]`)).join(',') + ']';
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) throw new CanonicalError(`${path}: only plain objects are allowed`);
      const obj = v as Record<string, unknown>;
      const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
      return '{' + keys.map((k) => JSON.stringify(k) + ':' + enc(obj[k], `${path}.${k}`)).join(',') + '}';
    }
    default:
      throw new CanonicalError(`${path}: unsupported type ${typeof v}`);
  }
}
