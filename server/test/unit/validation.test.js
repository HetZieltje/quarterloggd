// Unit tests: input validation (sections 5.1, 7, 11 - charset injection).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  isValidUsername,
  isValidGameId,
  isValidDeviceId,
  isValidNonce,
  isValidStars,
  isValidTimestamp,
  normalizePublicJwk,
  USERNAME_RE,
  GAME_ID_RE,
} from '../../src/validation.js';

test('username accepts the documented charset and length bounds', () => {
  assert.ok(isValidUsername('Alice'));
  assert.ok(isValidUsername('a'));
  assert.ok(isValidUsername('user_name-99'));
  assert.ok(isValidUsername('A'.repeat(32)));
  assert.ok(!isValidUsername('A'.repeat(33)));
  assert.ok(!isValidUsername(''));
});

test('username rejects charset injection attempts', () => {
  const injections = [
    "bob'; DROP TABLE users;--",
    'bob OR 1=1',
    'bob\n/x',
    'bob/x',
    'bob%2Fevil',
    'bob..',
    'b ob',
    'b+ob',
    'b%00',
    '<script>',
    'b\u00f6b', // non-ASCII
    'b\u00e9b',
  ];
  for (const bad of injections) assert.ok(!isValidUsername(bad), `accepted ${JSON.stringify(bad)}`);
  assert.ok(!isValidUsername(null));
  assert.ok(!isValidUsername(42));
});

test('game_id is canonical: 1 to 12 digits, no leading zeros', () => {
  assert.ok(isValidGameId('0'));
  assert.ok(isValidGameId('1'));
  assert.ok(isValidGameId('12345'));
  assert.ok(isValidGameId('9'.repeat(12)));
  assert.ok(!isValidGameId(''.concat('9'.repeat(13))));
  assert.ok(!isValidGameId(''));
  assert.ok(!isValidGameId('12a45'));
  assert.ok(!isValidGameId('12.5'));
  assert.ok(!isValidGameId('-1'));
  assert.ok(!isValidGameId("1'; DROP TABLE ratings;--"));
  assert.ok(!isValidGameId(null));
  // "01" would store the same game twice under a different key.
  assert.ok(!isValidGameId('01'));
  assert.ok(!isValidGameId('000123'));
  assert.ok(!GAME_ID_RE.test('000123'));
});

test('device_id and nonce formats', () => {
  assert.ok(isValidDeviceId('dev_123-abc'));
  assert.ok(!isValidDeviceId(''));
  assert.ok(!isValidDeviceId('a/b'));
  assert.ok(!isValidDeviceId('d'.repeat(65)));
  assert.ok(isValidNonce('a'.repeat(32)));
  assert.ok(isValidNonce('0123456789abcdef0123456789abcdef'));
  assert.ok(!isValidNonce('a'.repeat(31)));
  assert.ok(!isValidNonce('a'.repeat(33)));
  assert.ok(!isValidNonce('g'.repeat(32)));
});

test('stars: 0 or 0.5..5 on the quarter grid', () => {
  assert.ok(isValidStars(0)); // tombstone
  assert.ok(!isValidStars(0.25));
  assert.ok(isValidStars(0.5));
  assert.ok(isValidStars(0.75));
  assert.ok(isValidStars(1));
  assert.ok(isValidStars(4.75));
  assert.ok(isValidStars(5));
  assert.ok(!isValidStars(0.1));
  assert.ok(!isValidStars(0.2));
  assert.ok(!isValidStars(5.25));
  assert.ok(!isValidStars(-0.25));
  assert.ok(!isValidStars(-1));
  assert.ok(!isValidStars(NaN));
  assert.ok(!isValidStars(Infinity));
  assert.ok(!isValidStars('4'));
  assert.ok(!isValidStars(null));
});

test('timestamps must be positive integers', () => {
  assert.ok(isValidTimestamp(1700000000000));
  assert.ok(!isValidTimestamp(0));
  assert.ok(!isValidTimestamp(-1));
  assert.ok(!isValidTimestamp(1.5));
  assert.ok(!isValidTimestamp('1700000000000'));
  assert.ok(!isValidTimestamp(null));
});

test('public JWK normalization keeps only the public part', () => {
  const good = normalizePublicJwk({
    kty: 'EC',
    crv: 'P-256',
    x: 'x'.repeat(43),
    y: 'y'.repeat(43),
    d: 'secret-scalar', // must be dropped
    ext: true,
    key_ops: ['verify'],
  });
  assert.ok(good);
  assert.equal(good.kty, 'EC');
  assert.equal(good.crv, 'P-256');
  assert.equal(good.d, undefined);
  assert.equal(good.x, 'x'.repeat(43));

  assert.equal(normalizePublicJwk({ kty: 'RSA', crv: 'P-256', x: 'a', y: 'b' }), null);
  assert.equal(normalizePublicJwk({ kty: 'EC', crv: 'P-384', x: 'a', y: 'b' }), null);
  assert.equal(normalizePublicJwk({ kty: 'EC', crv: 'P-256', x: 'a b', y: 'b' }), null);
  assert.equal(normalizePublicJwk({ kty: 'EC', crv: 'P-256', x: '', y: 'b' }), null);
  assert.equal(normalizePublicJwk(null), null);
  assert.equal(normalizePublicJwk('nope'), null);
});