// Golden vectors: the client (background/identity.js) and the server
// (src/canonical.js) must produce IDENTICAL canonical strings for the same
// inputs. This file imports both implementations so the pairing is asserted
// directly, including the cases that previously diverged: a path-carrying
// origin, an opaque ('null') origin, and a trailing-slash origin.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import QS2Identity from '../../../background/identity.js';
import {
  buildRequestCanonical,
  buildVerifyCanonicalBound,
  normalizeOrigin,
} from '../../src/canonical.js';

const cryptoApi = globalThis.crypto;
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const RATINGS_SHA256 = '298368f91c5aaa608908e14157bdfe69161e892ab31a655254f0fb3e87dc5ec9';

const ORIGIN_CASES = [
  {
    label: 'path-carrying origin reduces to the bare origin',
    input: 'https://sync.example.com:8443/deep/path?x=1',
    expected: 'https://sync.example.com:8443',
  },
  {
    label: 'opaque origin falls back to the trailing-slash strip',
    input: 'file:///tmp/id',
    expected: 'file:///tmp/id',
  },
  {
    label: 'trailing-slash origin loses the slash',
    input: 'https://sync.example.com/',
    expected: 'https://sync.example.com',
  },
  {
    label: 'bare origin is unchanged',
    input: 'https://sync.example.com',
    expected: 'https://sync.example.com',
  },
  {
    label: 'unparseable input falls back to the trailing-slash strip',
    input: 'not a url///',
    expected: 'not a url',
  },
];

test('normalizeOrigin agrees on client and server for every origin shape', () => {
  for (const { label, input, expected } of ORIGIN_CASES) {
    assert.equal(normalizeOrigin(input), expected, `server: ${label}`);
    assert.equal(QS2Identity.normalizeOrigin(input), expected, `client: ${label}`);
  }
});

test('request canonical golden vector: path-carrying origin, identical both sides', async () => {
  const golden = [
    'POST',
    '/v1/ratings?since=123',
    RATINGS_SHA256,
    '1700000000000',
    'a'.repeat(32),
    'dev-1',
    'https://sync.example.com:8443',
  ].join('\n');
  const parts = {
    method: 'post',
    pathAndQuery: '/v1/ratings?since=123',
    body: '{"ratings":[]}',
    timestamp: 1700000000000,
    nonce: 'a'.repeat(32),
    deviceId: 'dev-1',
  };
  const client = await QS2Identity.canonicalRequest(cryptoApi, {
    ...parts,
    serverOrigin: 'https://sync.example.com:8443/deep/path?x=1',
  });
  const server = await buildRequestCanonical({
    ...parts,
    origin: 'https://sync.example.com:8443/deep/path?x=1',
  });
  assert.equal(client, golden);
  assert.equal(server, golden);
});

test('request canonical golden vector: opaque origin, identical both sides', async () => {
  const golden = [
    'GET',
    '/v1/me',
    EMPTY_SHA256,
    '1700000000000',
    'b'.repeat(32),
    'dev-2',
    'file:///tmp/id',
  ].join('\n');
  const parts = {
    method: 'GET',
    pathAndQuery: '/v1/me',
    body: '',
    timestamp: 1700000000000,
    nonce: 'b'.repeat(32),
    deviceId: 'dev-2',
  };
  const client = await QS2Identity.canonicalRequest(cryptoApi, {
    ...parts,
    serverOrigin: 'file:///tmp/id',
  });
  const server = await buildRequestCanonical({ ...parts, origin: 'file:///tmp/id' });
  assert.equal(client, golden);
  assert.equal(server, golden);
});

test('verify canonical golden vectors: identical both sides for every origin shape', () => {
  for (const { label, input, expected } of ORIGIN_CASES) {
    // Every caller signs the bound form, so the golden carries the carrier
    // (bio) and claim (0) lines between the device id and the origin.
    const golden = ['QS-VERIFY', 'BQDQS-TESTTOKEN', 'device-42', 'bio', '0', expected].join('\n');
    const client = QS2Identity.canonicalVerify({
      token: 'BQDQS-TESTTOKEN',
      deviceId: 'device-42',
      serverOrigin: input,
    });
    const server = buildVerifyCanonicalBound('BQDQS-TESTTOKEN', 'device-42', input, undefined, 'bio', false);
    assert.equal(client, golden, `client: ${label}`);
    assert.equal(server, golden, `server: ${label}`);
  }
});

test('verify canonical with siteUserId: one extra line before serverOrigin, identical both sides', () => {
  const golden = [
    'QS-VERIFY',
    'BQDQS-TESTTOKEN',
    'device-42',
    '1121379',
    'bio',
    '0',
    'https://sync.example.com',
  ].join('\n');
  const client = QS2Identity.canonicalVerify({
    token: 'BQDQS-TESTTOKEN',
    deviceId: 'device-42',
    siteUserId: 1121379,
    serverOrigin: 'https://sync.example.com/path',
  });
  const server = buildVerifyCanonicalBound(
    'BQDQS-TESTTOKEN',
    'device-42',
    'https://sync.example.com/path',
    1121379,
    'bio',
    false,
  );
  assert.equal(client, golden);
  assert.equal(server, golden);

  // Invalid/absent siteUserId omits that line entirely (six-line bound form).
  for (const bad of [undefined, null, 0, -1, 1.5, '1121379']) {
    const bound = ['QS-VERIFY', 'BQDQS-TESTTOKEN', 'device-42', 'bio', '0', 'https://sync.example.com'].join('\n');
    const c = QS2Identity.canonicalVerify({
      token: 'BQDQS-TESTTOKEN',
      deviceId: 'device-42',
      ...(bad === undefined ? {} : { siteUserId: bad }),
      serverOrigin: 'https://sync.example.com',
    });
    const s = buildVerifyCanonicalBound('BQDQS-TESTTOKEN', 'device-42', 'https://sync.example.com', bad, 'bio', false);
    assert.equal(c, bound, `client omits siteUserId=${String(bad)}`);
    assert.equal(s, bound, `server omits siteUserId=${String(bad)}`);
  }
});
