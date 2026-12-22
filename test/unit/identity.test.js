// Canonical strings and sign/verify roundtrip (ARCHITECTURE.md 5.1/5.2).
'use strict';

const assert = require('node:assert/strict');
const { test } = require('./harness.js');
const { createRig } = require('./rig.js');
const QS2Identity = require('../../background/identity.js');
const QS2Keys = require('../../background/keys.js');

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
    serverOrigin: 'http://localhost:8787',
  });
  assert.equal(canonical, ['POST', '/v1/ratings?since=1', bodyHash, '123', 'abc', 'dev1', 'http://localhost:8787'].join('\n'));
});

test('request canonical: bodyless requests hash the empty string', async function () {
  const canonical = await QS2Identity.canonicalRequest(crypto, {
    method: 'GET',
    pathAndQuery: '/v1/ratings',
    timestamp: 1,
    nonce: 'n',
    deviceId: 'd',
    serverOrigin: 'http://localhost:8787',
  });
  assert.equal(canonical, ['GET', '/v1/ratings', EMPTY_SHA256, '1', 'n', 'd', 'http://localhost:8787'].join('\n'));
});

test('request canonical: serverOrigin appends the normalized seventh line', async function () {
  const body = '{"ratings":[]}';
  const bodyHash = await QS2Identity.sha256hex(crypto, body);
  const base = {
    method: 'post',
    pathAndQuery: '/v1/ratings?since=1',
    body: body,
    timestamp: 123,
    nonce: 'abc',
    deviceId: 'dev1',
  };
  const six = ['POST', '/v1/ratings?since=1', bodyHash, '123', 'abc', 'dev1'];
  // No origin: the legacy six-field form is no longer built. The server stops
  // accepting it at the cutoff, so signing one would be a silent portability
  // hole; canonicalRequest refuses instead.
  await assert.rejects(function () { return QS2Identity.canonicalRequest(crypto, base); }, /identity_server_origin_required/);
  // A path-bearing, trailing-slash origin still signs the BARE origin: the
  // server rebuilds it from its own request URL, so a prefix here would make
  // every signed request fail invalid_signature.
  const withOrigin = await QS2Identity.canonicalRequest(crypto, Object.assign({}, base, {
    serverOrigin: 'https://qs-sync.qs-sync.workers.dev/prefix/',
  }));
  assert.equal(withOrigin, six.concat('https://qs-sync.qs-sync.workers.dev').join('\n'));
  assert.equal(withOrigin.split('\n').length, 7);
  assert.equal(withOrigin.split('\n')[6], 'https://qs-sync.qs-sync.workers.dev');
  // Same normalization as the verify canonical's serverOrigin edge cases.
  for (const raw of ['https://sync.example.com:8443/deep/path?x=1', 'https://sync.example.com/']) {
    const c = await QS2Identity.canonicalRequest(crypto, Object.assign({}, base, { serverOrigin: raw }));
    assert.equal(c.split('\n')[6], QS2Identity.normalizeOrigin(raw));
  }
});

test('verify canonical: bound form binds carrier and claim before serverOrigin', function () {
  const canonical = QS2Identity.canonicalVerify({
    token: 'BQDQS-ABCDEFGH',
    deviceId: 'device-1',
    serverOrigin: 'http://localhost:8787/',
  });
  assert.equal(canonical, 'QS-VERIFY\nBQDQS-ABCDEFGH\ndevice-1\nbio\n0\nhttp://localhost:8787');
});

test('verify canonical: siteUserId adds one line before carrier only when valid', function () {
  const base = {
    token: 'BQDQS-ABCDEFGH',
    deviceId: 'device-1',
    serverOrigin: 'http://localhost:8787/',
  };
  assert.equal(
    QS2Identity.canonicalVerify(Object.assign({ siteUserId: 1121379 }, base)),
    'QS-VERIFY\nBQDQS-ABCDEFGH\ndevice-1\n1121379\nbio\n0\nhttp://localhost:8787',
  );
  // Absent / non-positive-integer values leave the siteUserId line out.
  [undefined, null, 0, -1, 1.5, '1121379', 'abc', NaN, Infinity].forEach(function (bad) {
    assert.equal(
      QS2Identity.canonicalVerify(Object.assign({ siteUserId: bad }, base)),
      'QS-VERIFY\nBQDQS-ABCDEFGH\ndevice-1\nbio\n0\nhttp://localhost:8787',
      'siteUserId=' + String(bad),
    );
  });
});

test('verify canonical: carrier and claim are bound into the canonical', function () {
  const base = {
    token: 'BQDQS-ABCDEFGH',
    deviceId: 'device-1',
    serverOrigin: 'http://localhost:8787/',
  };
  assert.equal(
    QS2Identity.canonicalVerify(Object.assign({ carrier: 'list_title', claimNewAccount: true }, base)),
    'QS-VERIFY\nBQDQS-ABCDEFGH\ndevice-1\nlist_title\n1\nhttp://localhost:8787',
  );
  // An explicit bio carrier with no claim matches the default bound form.
  assert.equal(
    QS2Identity.canonicalVerify(Object.assign({ carrier: 'bio', claimNewAccount: false }, base)),
    'QS-VERIFY\nBQDQS-ABCDEFGH\ndevice-1\nbio\n0\nhttp://localhost:8787',
  );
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
    serverOrigin: 'https://qs-sync.qs-sync.workers.dev/prefix/',
  });
  assert.equal(built.headers['X-QS-Device'], 'dev1');
  assert.equal(built.headers['X-QS-Timestamp'], '42');
  assert.equal(built.headers['X-QS-Nonce'], 'n1');
  assert.ok(built.headers['X-QS-Signature'].length > 0);
  // The signed canonical is the shipped origin-bound form, normalized.
  const bodyHash = await QS2Identity.sha256hex(crypto, '{}');
  assert.equal(built.canonical,
    ['POST', '/v1/ratings', bodyHash, '42', 'n1', 'dev1', 'https://qs-sync.qs-sync.workers.dev'].join('\n'));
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

// Minimal IndexedDB stand-in with the two stores v2-identity uses. `stores`
// maps store name -> Map and is exposed so tests can inspect what was
// persisted; `failGet`/`failPut` name a store whose operation fails.
function createIndexedDb(options) {
  const opts = options || {};
  const stores = { keys: new Map(), 'fallback-keys': new Map() };
  let openCount = 0;
  if (opts.seed) {
    Object.keys(opts.seed).forEach(function (name) {
      const map = new Map();
      const entries = opts.seed[name];
      Object.keys(entries).forEach(function (key) { map.set(key, entries[key]); });
      stores[name] = map;
    });
  }
  function makeDb() {
    return {
      objectStoreNames: { contains: function (name) { return Object.prototype.hasOwnProperty.call(stores, name); } },
      transaction: function (name) {
        const tx = {};
        tx.objectStore = function () {
          return {
            get: function (key) {
              const req = {};
              setImmediate(function () {
                if (opts.failGet === name) {
                  req.error = new Error('idb_read_failed');
                  if (req.onerror) req.onerror();
                  return;
                }
                req.result = stores[name].has(key) ? stores[name].get(key) : null;
                if (req.onsuccess) req.onsuccess();
              });
              return req;
            },
            put: function (value, key) {
              setImmediate(function () {
                if (opts.failPut === name || (Array.isArray(opts.failPut) && opts.failPut.indexOf(name) !== -1)) {
                  tx.error = new Error('idb_write_failed');
                  if (tx.onerror) tx.onerror();
                  return;
                }
                stores[name].set(key, value);
                if (tx.oncomplete) tx.oncomplete();
              });
              return {};
            },
          };
        };
        return tx;
      },
    };
  }
  return {
    stores: stores,
    getOpenCount: function () { return openCount; },
    open: function () {
      openCount++;
      const req = { result: makeDb() };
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
  const idb = createIndexedDb({ failGet: 'keys' });
  const identity = QS2Identity.createIdentity({
    chrome: rig.chrome,
    crypto: crypto,
    indexedDB: idb,
  });
  await assert.rejects(function () { return identity.getKeypair(); }, /identity_read_failed/);
  assert.equal(identity.getKeyStorageKind(), 'error');
  // Never fell through to generating an extractable key over the existing one.
  const dump = rig.chrome.storage.local._dump();
  assert.equal(dump[QS2Identity.FALLBACK_JWK_KEY], undefined);
  assert.equal(idb.stores['fallback-keys'].size, 0);
});

test('without IndexedDB getKeypair hard-fails instead of persisting a private JWK to chrome.storage.local', async function () {
  const rig = createRig();
  const identity = QS2Identity.createIdentity({ chrome: rig.chrome, crypto: crypto, indexedDB: null });
  await assert.rejects(function () { return identity.getKeypair(); }, /identity_fallback_persist_failed/);
  assert.equal(identity.getKeyStorageKind(), 'error');
  // The plaintext private JWK must never land in ordinary extension storage.
  assert.equal(rig.chrome.storage.local._dump()[QS2Identity.FALLBACK_JWK_KEY], undefined);
});

test('a loose chrome.storage.local JWK with no IndexedDB is rejected and deleted (force rebind)', async function () {
  const rig = createRig();
  const prior = await QS2Identity.generateKeypair(crypto, true);
  const priorJwk = await crypto.subtle.exportKey('jwk', prior.privateKey);
  await rig.seed({ [QS2Identity.FALLBACK_JWK_KEY]: priorJwk });
  const identity = QS2Identity.createIdentity({ chrome: rig.chrome, crypto: crypto, indexedDB: null });
  await assert.rejects(function () { return identity.getKeypair(); }, /identity_storage_fallback_rejected/);
  assert.equal(identity.getKeyStorageKind(), 'error');
  assert.equal(rig.chrome.storage.local._dump()[QS2Identity.FALLBACK_JWK_KEY], undefined,
    'the exposed loose copy is sanitized');
});

test('an unwritable dedicated fallback store hard-fails instead of falling through to chrome.storage.local', async function () {
  const rig = createRig();
  const idb = createIndexedDb({ failPut: ['keys', 'fallback-keys'] });
  const identity = QS2Identity.createIdentity({ chrome: rig.chrome, crypto: crypto, indexedDB: idb });
  await assert.rejects(function () { return identity.getKeypair(); }, /identity_fallback_persist_failed/);
  assert.equal(identity.getKeyStorageKind(), 'error');
  assert.equal(rig.chrome.storage.local._dump()[QS2Identity.FALLBACK_JWK_KEY], undefined);
  assert.equal(idb.stores['fallback-keys'].size, 0);
});

test('a healthy CryptoKey record sanitizes a legacy loose storage JWK on load', async function () {
  const rig = createRig();
  const idb = createIndexedDb();
  const identity = QS2Identity.createIdentity({ chrome: rig.chrome, crypto: crypto, indexedDB: idb });
  const kp = await identity.getKeypair();
  assert.equal(identity.getKeyStorageKind(), 'indexeddb');
  // Simulate a pre-isolation leftover sitting in ordinary extension storage.
  const prior = await QS2Identity.generateKeypair(crypto, true);
  const priorJwk = await crypto.subtle.exportKey('jwk', prior.privateKey);
  await rig.seed({ [QS2Identity.FALLBACK_JWK_KEY]: priorJwk });
  const identity2 = QS2Identity.createIdentity({ chrome: rig.chrome, crypto: crypto, indexedDB: idb });
  const kp2 = await identity2.getKeypair();
  assert.equal(kp2.publicJwk.x, kp.publicJwk.x, 'the CryptoKey identity wins');
  assert.equal(rig.chrome.storage.local._dump()[QS2Identity.FALLBACK_JWK_KEY], undefined,
    'the loose copy is removed');
});

test('normalizeOrigin reduces path/opaque/trailing-slash origins like the server', function () {
  assert.equal(QS2Identity.normalizeOrigin('https://sync.example.com:8443/deep/path?x=1'), 'https://sync.example.com:8443');
  assert.equal(QS2Identity.normalizeOrigin('file:///tmp/id'), 'file:///tmp/id');
  assert.equal(QS2Identity.normalizeOrigin('https://sync.example.com/'), 'https://sync.example.com');
  assert.equal(QS2Identity.normalizeOrigin('https://sync.example.com'), 'https://sync.example.com');
  assert.equal(QS2Identity.normalizeOrigin('not a url///'), 'not a url');
  assert.equal(QS2Identity.normalizeOrigin(''), '');
});

test('a serverUrl with a path is rejected and normalized to a bare origin', function () {
  assert.equal(QS2Keys.isAllowedServerUrl('https://qs-sync.qs-sync.workers.dev'), true);
  assert.equal(QS2Keys.isAllowedServerUrl('https://qs-sync.qs-sync.workers.dev/'), true);
  assert.equal(QS2Keys.isAllowedServerUrl('http://127.0.0.1:8787'), true);
  // A prefix would be requested (/prefix/v1/...) but never signed, so every
  // signed request would fail invalid_signature.
  assert.equal(QS2Keys.isAllowedServerUrl('https://qs-sync.qs-sync.workers.dev/v1'), false);
  assert.equal(QS2Keys.isAllowedServerUrl('https://any-deploy.workers.dev/prefix/'), false);
  assert.equal(QS2Keys.isAllowedServerUrl('http://127.0.0.1:8787/dev'), false);
  assert.equal(QS2Keys.isAllowedServerUrl('https://qs-sync.qs-sync.workers.dev?x=1'), false);
  assert.equal(
    QS2Keys.normalizeServerUrl('https://qs-sync.qs-sync.workers.dev/prefix/'),
    'https://qs-sync.qs-sync.workers.dev');
  assert.equal(QS2Keys.normalizeServerUrl('http://localhost:8787/'), 'http://localhost:8787');
});

test('a CryptoKey write failure isolates the fallback JWK in the dedicated store', async function () {
  const rig = createRig();
  const idb = createIndexedDb({ failPut: 'keys' }); // IDB exists, cannot persist CryptoKey
  const identity = QS2Identity.createIdentity({ chrome: rig.chrome, crypto: crypto, indexedDB: idb });
  const kp = await identity.getKeypair();
  assert.equal(identity.getKeyStorageKind(), 'indexeddb-fallback');
  assert.equal(kp.fallback, true);
  const stored = idb.stores['fallback-keys'].get('device-key');
  assert.ok(stored && stored.d, 'the JWK lives in the dedicated store');
  assert.equal(stored.x, kp.publicJwk.x);
  assert.equal(rig.chrome.storage.local._dump()[QS2Identity.FALLBACK_JWK_KEY], undefined,
    'chrome.storage.local is not written when the dedicated store works');
});

test('a fresh fallback key is non-extractable in memory after its JWK is persisted', async function () {
  const rig = createRig();
  const idb = createIndexedDb({ failPut: 'keys' });
  const identity = QS2Identity.createIdentity({ chrome: rig.chrome, crypto: crypto, indexedDB: idb });
  const kp = await identity.getKeypair();
  assert.equal(kp.privateKey.extractable, false);
  assert.equal(idb.stores['fallback-keys'].get('device-key').d !== undefined, true);
});

test('identity caches its IndexedDB connection across reads and writes', async function () {
  const rig = createRig();
  const idb = createIndexedDb();
  const identity = QS2Identity.createIdentity({ chrome: rig.chrome, crypto: crypto, indexedDB: idb });
  await identity.getKeypair();
  assert.equal(idb.getOpenCount(), 1);
});

test('a blocked IndexedDB open rejects with a distinct error', async function () {
  const rig = createRig();
  const idb = {
    open: function () {
      const req = { error: null };
      setImmediate(function () { if (req.onblocked) req.onblocked(); });
      return req;
    },
  };
  const identity = QS2Identity.createIdentity({ chrome: rig.chrome, crypto: crypto, indexedDB: idb });
  await assert.rejects(function () { return identity.getKeypair(); }, /indexeddb_open_blocked/);
});

test('an invalid stored fallback JWK fails instead of generating a replacement', async function () {
  const rig = createRig();
  const invalidJwk = { kty: 'RSA' };
  const idb = createIndexedDb({ seed: { 'fallback-keys': { 'device-key': invalidJwk } } });
  const identity = QS2Identity.createIdentity({ chrome: rig.chrome, crypto: crypto, indexedDB: idb });
  await assert.rejects(function () { return identity.getKeypair(); }, /identity_fallback_record_invalid/);
  assert.equal(idb.stores['fallback-keys'].get('device-key'), invalidJwk);
  assert.equal(idb.stores.keys.size, 0);
});

test('a chrome storage read failure is reported as an identity fallback read error', async function () {
  const rig = createRig();
  rig.chrome.storage.local.get = function (keys, callback) {
    rig.chrome.runtime.lastError = { message: 'storage_denied' };
    callback({});
    rig.chrome.runtime.lastError = null;
  };
  const identity = QS2Identity.createIdentity({
    chrome: rig.chrome,
    crypto: crypto,
    indexedDB: createIndexedDb(),
  });
  await assert.rejects(function () { return identity.getKeypair(); }, /identity_fallback_read_failed: storage_denied/);
});

test('getKeypair adopts the fallback JWK from the dedicated store instead of regenerating', async function () {
  const rig = createRig();
  // What an earlier "cannot persist CryptoKey" platform left behind: the
  // server has already seen this public half, so this JWK IS the identity.
  const prior = await QS2Identity.generateKeypair(crypto, true);
  const priorJwk = await crypto.subtle.exportKey('jwk', prior.privateKey);
  const idb = createIndexedDb({ seed: { 'fallback-keys': { 'device-key': priorJwk } } });
  const identity = QS2Identity.createIdentity({ chrome: rig.chrome, crypto: crypto, indexedDB: idb });
  const kp = await identity.getKeypair();
  assert.equal(identity.getKeyStorageKind(), 'indexeddb-fallback');
  assert.equal(kp.fallback, true);
  // Same identity as the stored fallback - NOT a fresh non-extractable key
  // that would orphan the bound server identity.
  assert.equal(kp.publicJwk.x, priorJwk.x);
  assert.equal(kp.publicJwk.y, priorJwk.y);
  assert.equal(rig.chrome.storage.local._dump()[QS2Identity.FALLBACK_JWK_KEY], undefined);
});

test('a loose chrome.storage.local JWK is adopted and moved into the dedicated store', async function () {
  const rig = createRig();
  const prior = await QS2Identity.generateKeypair(crypto, true);
  const priorJwk = await crypto.subtle.exportKey('jwk', prior.privateKey);
  await rig.seed({ [QS2Identity.FALLBACK_JWK_KEY]: priorJwk });

  const idb = createIndexedDb(); // IDB works now, main record absent
  const identity = QS2Identity.createIdentity({ chrome: rig.chrome, crypto: crypto, indexedDB: idb });
  const kp = await identity.getKeypair();
  assert.equal(identity.getKeyStorageKind(), 'indexeddb-fallback');
  assert.equal(kp.publicJwk.x, priorJwk.x);
  assert.equal(kp.publicJwk.y, priorJwk.y);
  assert.equal(idb.stores['fallback-keys'].get('device-key').x, priorJwk.x);
  assert.equal(rig.chrome.storage.local._dump()[QS2Identity.FALLBACK_JWK_KEY], undefined,
    'the loose copy is removed after the move');
});
