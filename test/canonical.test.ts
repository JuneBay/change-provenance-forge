import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, CanonicalError } from '../src/chain/canonical';

test('object keys are sorted and undefined members dropped', () => {
  assert.equal(canonicalize({ b: 1, a: [true, null, 'x'], c: undefined }), '{"a":[true,null,"x"],"b":1}');
});

test('nested objects are sorted at every level', () => {
  assert.equal(canonicalize({ z: { y: 1, x: 2 }, a: {} }), '{"a":{},"z":{"x":2,"y":1}}');
});

test('same content in different key order gives the same bytes', () => {
  assert.equal(canonicalize({ a: 1, b: { c: 2, d: 3 } }), canonicalize({ b: { d: 3, c: 2 }, a: 1 }));
});

test('non-integer numbers are refused', () => {
  assert.throws(() => canonicalize({ a: 1.5 }), CanonicalError);
  assert.throws(() => canonicalize({ a: Number.NaN }), CanonicalError);
  assert.throws(() => canonicalize({ a: 2 ** 60 }), CanonicalError);
});

test('non-plain values are refused', () => {
  assert.throws(() => canonicalize({ a: new Date(0) }), CanonicalError);
  assert.throws(() => canonicalize({ a: () => 1 }), CanonicalError);
  assert.throws(() => canonicalize({ a: 1n }), CanonicalError);
});

test('strings with quotes, separators and non-ASCII text stay unambiguous', () => {
  // Joining fields with a separator would let a value containing it shift fields; JSON quoting cannot.
  assert.notEqual(canonicalize(['a|b', 'c']), canonicalize(['a', 'b|c']));
  assert.equal(canonicalize('하자 "점검"\n'), '"하자 \\"점검\\"\\n"');
});
