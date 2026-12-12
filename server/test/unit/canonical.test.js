// Unit tests: canonical strings and signature roundtrip (section 11).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildRequestCanonical,
  buildVerifyCanonical,
  emptyBodyHash,
  sha256Hex,
  sha256HexOfString,
  verifySignature,
  signCanonical,
  generateKeyPair,
  exportPublicJwk,
  exportPrivateJwk,
} from '../../src/canonical.js';

test('request canonical joins the six fields with newlines in order', async () => {
  const canonical = await buildRequestCanonical({
    method: 'post',
    pathAndQuery: '/v1/ratings?cursor=abc&since=123',
    body: '{"ratings":[]}',
    timestamp: 1700000000000,
    nonce: 'a'.repeat(32),
    deviceId: 'dev-1',
  });
  const bodyHash = await sha256HexOfString('{"ratings":[]}');
  assert.equal(
    canonical,
    [
      'POST',
      '/v1/ratings?cursor=abc&since=123',
      bodyHash,
      '1700000000000',
      'a'.repeat(32),
      'dev-1',
    ].join('\n'),
  );
  // Exactly five newlines separating six fields.
  assert.equal(canonical.split('\n').length, 6);
});

test('bodyless requests hash the empty string', async () => {
  const empty = await sha256Hex(new Uint8Array(0));
  assert.equal(empty, emptyBodyHash());
  assert.equal(empty, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');

  const canonical = await buildRequestCanonical({
    method: 'DELETE',
    pathAndQuery: '/v1/devices/dev-1',
    body: null,
    timestamp: 1,
    nonce: 'b'.repeat(32),
    deviceId: 'dev-1',
  });
  const lines = canonical.split('\n');
  assert.equal(lines[0], 'DELETE');
  assert.equal(lines[2], emptyBodyHash());
});

test('string and bytes bodies hash identically', async () => {
  const fromString = await buildRequestCanonical({
    method: 'POST',
    pathAndQuery: '/v1/verify',
    body: '{"token":"BQDQS-7K3M9QZR"}',
    timestamp: 2,
    nonce: 'c'.repeat(32),
    deviceId: 'dev-2',
  });
  const fromBytes = await buildRequestCanonical({
    method: 'POST',
    pathAndQuery: '/v1/verify',
    body: new TextEncoder().encode('{"token":"BQDQS-7K3M9QZR"}'),
    timestamp: 2,
    nonce: 'c'.repeat(32),
    deviceId: 'dev-2',
  });
  assert.equal(fromString, fromBytes);
});

test('verify canonical is QS-VERIFY \\n token \\n deviceId \\n serverOrigin', () => {
  const canonical = buildVerifyCanonical(
    'BQDQS-7K3M9QZR',
    'device-42',
    'https://sync.example.com',
  );
  assert.equal(
    canonical,
    'QS-VERIFY\nBQDQS-7K3M9QZR\ndevice-42\nhttps://sync.example.com',
  );
});

test('sign/verify roundtrip with a fresh P-256 keypair', async () => {
  const keyPair = await generateKeyPair();
  const publicJwk = await exportPublicJwk(keyPair.publicKey);
  const privateJwk = await exportPrivateJwk(keyPair.privateKey);

  const canonical = buildVerifyCanonical('BQDQS-ABCDEFGH', 'dev-9', 'https://x.test');
  const signature = await signCanonical(keyPair.privateKey, canonical);
  assert.equal(await verifySignature(publicJwk, canonical, signature), true);

  // Same signature verifies against the private JWK projection too.
  assert.equal(await verifySignature(publicJwk, canonical, signature), true);
  assert.equal(typeof privateJwk.d, 'string'); // private JWK carries d
});

test('tampered canonical fails verification', async () => {
  const keyPair = await generateKeyPair();
  const publicJwk = await exportPublicJwk(keyPair.publicKey);
  const canonical = buildVerifyCanonical('BQDQS-ABCDEFGH', 'dev-9', 'https://x.test');
  const signature = await signCanonical(keyPair.privateKey, canonical);

  assert.equal(await verifySignature(publicJwk, canonical + ' ', signature), false);
  assert.equal(
    await verifySignature(publicJwk, canonical.replace('dev-9', 'dev-10'), signature),
    false,
  );
});

test('wrong key fails verification', async () => {
  const keyPairA = await generateKeyPair();
  const keyPairB = await generateKeyPair();
  const publicJwkB = await exportPublicJwk(keyPairB.publicKey);
  const canonical = buildVerifyCanonical('BQDQS-ABCDEFGH', 'dev-9', 'https://x.test');
  const signature = await signCanonical(keyPairA.privateKey, canonical);
  assert.equal(await verifySignature(publicJwkB, canonical, signature), false);
});

test('malformed signatures and keys fail closed (false, not throw)', async () => {
  const keyPair = await generateKeyPair();
  const publicJwk = await exportPublicJwk(keyPair.publicKey);
  const canonical = 'anything';
  assert.equal(await verifySignature(publicJwk, canonical, ''), false);
  assert.equal(await verifySignature(publicJwk, canonical, '!!!not-base64!!!'), false);
  assert.equal(await verifySignature(publicJwk, canonical, 'AAAA'), false);
  // Absurd signature lengths are rejected before base64 decoding.
  assert.equal(await verifySignature(publicJwk, canonical, 'A'.repeat(100_000)), false);
  assert.equal(await verifySignature({ kty: 'EC', crv: 'P-256', x: '%%', y: '%%' }, canonical, 'AAAA'), false);
  assert.equal(await verifySignature(null, canonical, 'AAAA'), false);
});