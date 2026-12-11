// Canonical strings and sign/verify roundtrip.
'use strict';

const assert = require('node:assert/strict');
const { test } = require('./harness.js');
const { createRig } = require('./rig.js');
const QS2Identity = require('../../background/v2-identity.js');

const crypto = globalThis.crypto;
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

test('request canonical: exact field order and body hash', async function () {
  const body = '{"ratings":[]}';
  const bodyHash = await QS2Identity.sha256hex(crypto, body);
  const canonical = await QS2Identity.canonicalRequest(crypto, {
    method: 'post',
    pathAndQuery: '/v1/ratings?since=1',
    body: body,
    timestamp: 123,
    nonce: 'abc',
    deviceId: 'dev1',
  });
  assert.equal(canonical, ['POST', '/v1/ratings?since=1', bodyHash, '123', 'abc', 'dev1'].join('\n'));
});

test('request canonical: bodyless requests hash the empty string', async function () {
  const canonical = await QS2Identity.canonicalRequest(crypto, {
    method: 'GET',
    pathAndQuery: '/v1/ratings',
    timestamp: 1,
    nonce: 'n',
    deviceId: 'd',
  });
  assert.equal(canonical, ['GET', '/v1/ratings', EMPTY_SHA256, '1', 'n', 'd'].join('\n'));
});

test('verify canonical: QS-VERIFY\\ntoken\\ndeviceId\\nserverOrigin', function () {
  const canonical = QS2Identity.canonicalVerify({
    token: 'BQDQS-ABCDEFGH',
    deviceId: 'device-1',
    serverOrigin: 'http://localhost:8787/',
  });
  assert.equal(canonical, 'QS-VERIFY\nBQDQS-ABCDEFGH\ndevice-1\nhttp://localhost:8787');
});

test('sign/verify roundtrip with ECDSA P-256', async function () {
  const pair = await QS2Identity.generateKeypair(crypto, false);
  const canonical = 'QS-VERIFY\ntoken\ndev\nhttp://localhost:8787';
  const signature = await QS2Identity.signCanonical(crypto, pair.privateKey, canonical);
  assert.equal(await QS2Identity.verifyCanonical(crypto, pair.publicKey, canonical, signature), true);
  assert.equal(await QS2Identity.verifyCanonical(crypto, pair.publicKey, canonical + '\nx', signature), false);
});

test('buildSignedHeaders emits the four X-QS headers', async function () {
  const pair = await QS2Identity.generateKeypair(crypto, false);
  const built = await QS2Identity.buildSignedHeaders(crypto, {
    privateKey: pair.privateKey,
    deviceId: 'dev1',
    method: 'POST',
    pathAndQuery: '/v1/ratings',
    body: '{}',
    timestamp: 42,
    nonce: 'n1',
  });
  assert.equal(built.headers['X-QS-Device'], 'dev1');
  assert.equal(built.headers['X-QS-Timestamp'], '42');
  assert.equal(built.headers['X-QS-Nonce'], 'n1');
  assert.ok(built.headers['X-QS-Signature'].length > 0);
  assert.equal(await QS2Identity.verifyCanonical(crypto, pair.publicKey, built.canonical, built.headers['X-QS-Signature']), true);
});

test('username validation matches the server charset rule', function () {
  assert.equal(QS2Identity.validateUsername('TestUser'), true);
  assert.equal(QS2Identity.validateUsername('a_b-1'), true);
  assert.equal(QS2Identity.validateUsername(''), false);
  assert.equal(QS2Identity.validateUsername('a b'), false);
  assert.equal(QS2Identity.validateUsername('a/b'), false);
  assert.equal(QS2Identity.validateUsername('x'.repeat(33)), false);
});

// Minimal IndexedDB stand-in: opening succeeds, but the key read fails.
function createFailingIndexedDb() {
  const db = {
    objectStoreNames: { contains: function () { return true; } },
    transaction: function () {
      return {
        objectStore: function () {
          return {
            get: function () {
              const req = {};
              setImmediate(function () {
                req.error = new Error('idb_read_failed');
                if (req.onerror) req.onerror();
              });
              return req;
            },
          };
        },
      };
    },
  };
  return {
    open: function () {
      const req = { result: db };
      setImmediate(function () {
        if (req.onupgradeneeded) req.onupgradeneeded();
        if (req.onsuccess) req.onsuccess();
      });
      return req;
    },
  };
}

test('getKeypair throws on an IndexedDB read failure instead of regenerating the key', async function () {
  const rig = createRig();
  const identity = QS2Identity.createIdentity({
    chrome: rig.chrome,
    crypto: crypto,
    indexedDB: createFailingIndexedDb(),
  });
  await assert.rejects(function () { return identity.getKeypair(); }, /identity_read_failed/);
  assert.equal(identity.getKeyStorageKind(), 'error');
  // Never fell through to generating an extractable key over the existing one.
  const dump = rig.chrome.storage.local._dump();
  assert.equal(dump[QS2Identity.FALLBACK_JWK_KEY], undefined);
});

// Minimal IndexedDB stand-in: opens fine, the record is always absent, writes succeed.
function createEmptyIndexedDb() {
  const store = new Map();
  function makeDb() {
    const db = {
      objectStoreNames: { contains: function () { return true; } },
      transaction: function () {
        const tx = {};
        tx.objectStore = function () {
          return {
            get: function (key) {
              const req = {};
              setImmediate(function () {
                req.result = store.has(key) ? store.get(key) : null;
                if (req.onsuccess) req.onsuccess();
              });
              return req;
            },
            put: function (value, key) {
              setImmediate(function () {
                store.set(key, value);
                if (tx.oncomplete) tx.oncomplete();
              });
              return {};
            },
          };
        };
        return tx;
      },
    };
    return db;
  }
  return {
    open: function () {
      const req = { result: makeDb() };
      setImmediate(function () {
        if (req.onupgradeneeded) req.onupgradeneeded();
        if (req.onsuccess) req.onsuccess();
      });
      return req;
    },
  };
}

test('getKeypair adopts a stored fallback JWK instead of generating a fresh key', async function () {
  const rig = createRig();
  // What a previous transient IDB write failure left behind: the server has
  // already seen this public half, so this JWK IS the bound identity.
  const prior = await QS2Identity.generateKeypair(crypto, true);
  const priorJwk = await crypto.subtle.exportKey('jwk', prior.privateKey);
  await rig.seed({ [QS2Identity.FALLBACK_JWK_KEY]: priorJwk });

  const identity = QS2Identity.createIdentity({
    chrome: rig.chrome,
    crypto: crypto,
    indexedDB: createEmptyIndexedDb(), // IDB works now, record absent
  });
  const kp = await identity.getKeypair();
  assert.equal(identity.getKeyStorageKind(), 'storage-fallback');
  assert.equal(kp.fallback, true);
  // Same identity as the stored fallback - NOT a fresh non-extractable key
  // that would orphan the bound server identity.
  assert.equal(kp.publicJwk.x, priorJwk.x);
  assert.equal(kp.publicJwk.y, priorJwk.y);
});
