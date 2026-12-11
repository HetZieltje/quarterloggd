// Unit tests: challenge token format (section 5.1 step 2, section 11).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  generateToken,
  isValidToken,
  TOKEN_PREFIX,
  TOKEN_RE,
} from '../../src/token.js';

test('token has the BQDQS- prefix and exactly 8 Crockford base32 chars', () => {
  const token = generateToken();
  assert.ok(token.startsWith(TOKEN_PREFIX));
  assert.equal(token.length, TOKEN_PREFIX.length + 8);
  assert.match(token, TOKEN_RE);
  assert.ok(isValidToken(token));
});

test('deterministic entropy source produces the expected encoding', () => {
  // 5 zero bytes -> eight '0' characters (index 0 of the Crockford alphabet).
  const token = generateToken((bytes) => bytes.fill(0));
  assert.equal(token, 'BQDQS-00000000');

  // 5 bytes of 0xFF -> every 5-bit group is 31 -> 'Z'.
  const token2 = generateToken((bytes) => bytes.fill(0xff));
  assert.equal(token2, 'BQDQS-ZZZZZZZZ');

  // LSB of the last byte lands in the final character: index 1 -> '1'.
  const token3 = generateToken((bytes) => {
    bytes.fill(0);
    bytes[4] = 0b00000001;
  });
  assert.equal(token3, 'BQDQS-00000001');
});

test('tokens are distinct across generations (entropy sanity)', () => {
  const seen = new Set();
  for (let i = 0; i < 500; i++) seen.add(generateToken());
  assert.equal(seen.size, 500);
});

test('format validation rejects near-miss tokens', () => {
  assert.ok(isValidToken('BQDQS-7K3M9QZR'));
  // Crockford base32 excludes I, L, O, U.
  assert.ok(!isValidToken('BQDQS-AAAAAAAI'));
  assert.ok(!isValidToken('BQDQS-AAAAAAAL'));
  assert.ok(!isValidToken('BQDQS-AAAAAAAO'));
  assert.ok(!isValidToken('BQDQS-AAAAAAAU'));
  // Wrong length, wrong prefix, lowercase, empty, non-string.
  assert.ok(!isValidToken('BQDQS-AAAAAAA'));
  assert.ok(!isValidToken('BQDQS-AAAAAAAAA'));
  assert.ok(!isValidToken('XXXQS-7K3M9QZR'));
  assert.ok(!isValidToken('BQDQS-7k3m9qzr'));
  assert.ok(!isValidToken(''));
  assert.ok(!isValidToken(null));
  assert.ok(!isValidToken(42));
});