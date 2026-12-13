// V2 device identity and canonical signing.
//
// The ECDSA P-256 keypair is generated inside the service worker and persisted
// as a NON-EXTRACTABLE CryptoKey in the service worker's own IndexedDB on the
// extension origin: content-script IndexedDB belongs to backloggd.com, and a
// key there would hand the site a signing oracle. Platforms that cannot persist
// CryptoKey objects fall back to an extractable JWK in chrome.storage.local,
// which the options UI flags (see getKeyStorageKind()).
//
// Plain script (no bundler): loads as QS2Identity in the service worker via
// importScripts and as a CommonJS module under Node for the unit tests.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.QS2Identity = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DB_NAME = 'bgd_qs2_identity';
  const DB_VERSION = 1;
  const DB_STORE = 'keys';
  const KEY_ID = 'device-key';
  const FALLBACK_JWK_KEY = 'bgd_qs2_device_key_jwk';
  const USERNAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

  function validateUsername(username) {
    return typeof username === 'string' && USERNAME_RE.test(username);
  }

  function utf8(text) {
    return new TextEncoder().encode(String(text));
  }

  function bytesToHex(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    }
    return out;
  }

  function bytesToBase64(bytes) {
    if (typeof btoa === 'function') {
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return btoa(bin);
    }
    // Node (tests) fallback.
    return Buffer.from(bytes).toString('base64');
  }

  function base64ToBytes(b64) {
    if (typeof atob === 'function') {
      const bin = atob(String(b64));
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return new Uint8Array(Buffer.from(String(b64), 'base64'));
  }

  function randomHex(cryptoApi, bytes) {
    const buf = new Uint8Array(bytes);
    cryptoApi.getRandomValues(buf);
    return bytesToHex(buf);
  }

  // 128-bit nonce per signed request (section 5.2).
  function newNonce(cryptoApi) {
    return randomHex(cryptoApi || globalThis.crypto, 16);
  }

  // Device id: not a secret, just globally unique. Generated when a challenge
  // starts and persisted with the device record on verify.
  function newDeviceId(cryptoApi) {
    return randomHex(cryptoApi || globalThis.crypto, 16);
  }

  async function sha256hex(cryptoApi, text) {
    const digest = await cryptoApi.subtle.digest('SHA-256', utf8(text));
    return bytesToHex(new Uint8Array(digest));
  }

  function normalizeOrigin(origin) {
    const raw = String(origin || '');
    if (!raw) return '';
    // The verifying server rebuilds this canonical line from its own request
    // URL (url.origin: scheme, host and port, never a path), so a serverUrl
    // carrying a path would sign a seventh line the server can never
    // reproduce and every signed request would fail invalid_signature.
    // Reduce to the bare origin; new URL().origin is a no-op for the bare and
    // trailing-slash forms every existing caller already uses.
    try {
      const parsed = new URL(raw);
      if (parsed.origin && parsed.origin !== 'null') return parsed.origin;
    } catch (_) { /* not an absolute URL: keep the old strip below */ }
    return raw.replace(/\/+$/, '');
  }

  // Request canonical (section 5.2):
  //   METHOD \n pathAndQuery \n bodyHash \n timestamp \n nonce \n deviceId
  //   [\n serverOrigin]
  // serverOrigin is appended when supplied (every production request does):
  // without it a signature is portable between servers, so an origin allowed
  // as serverUrl could replay it against production. The verifying server
  // must build the same string from its own normalized origin.
  async function canonicalRequest(cryptoApi, parts) {
    const p = parts || {};
    const body = p.body === undefined || p.body === null ? '' : String(p.body);
    const bodyHash = await sha256hex(cryptoApi, body);
    const lines = [
      String(p.method || 'GET').toUpperCase(),
      String(p.pathAndQuery || '/'),
      bodyHash,
      String(p.timestamp),
      String(p.nonce),
      String(p.deviceId),
    ];
    if (p.serverOrigin !== undefined && p.serverOrigin !== null && String(p.serverOrigin) !== '') {
      lines.push(normalizeOrigin(p.serverOrigin));
    }
    return lines.join('\n');
  }

  // Verify canonical (section 5.1 step 4):
  //   "QS-VERIFY" \n token \n deviceId \n serverOrigin
  function canonicalVerify(parts) {
    const p = parts || {};
    return [
      'QS-VERIFY',
      String(p.token),
      String(p.deviceId),
      normalizeOrigin(p.serverOrigin),
    ].join('\n');
  }

  // WebCrypto ECDSA-P256-SHA256; returns base64 of the raw r||s signature.
  async function signCanonical(cryptoApi, privateKey, canonical) {
    const sig = await cryptoApi.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      privateKey,
      utf8(canonical)
    );
    return bytesToBase64(new Uint8Array(sig));
  }

  async function verifyCanonical(cryptoApi, publicKey, canonical, signatureB64) {
    return cryptoApi.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      publicKey,
      base64ToBytes(signatureB64),
      utf8(canonical)
    );
  }

  async function generateKeypair(cryptoApi, extractable) {
    return cryptoApi.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      !!extractable,
      ['sign', 'verify']
    );
  }

  // Builds the signed headers for one request. Kept here so the canonical
  // string and the signature can never drift apart.
  async function buildSignedHeaders(cryptoApi, parts) {
    const p = parts || {};
    const canonical = await canonicalRequest(cryptoApi, p);
    const signature = await signCanonical(cryptoApi, p.privateKey, canonical);
    return {
      canonical: canonical,
      headers: {
        'X-QS-Device': String(p.deviceId),
        'X-QS-Timestamp': String(p.timestamp),
        'X-QS-Nonce': String(p.nonce),
        'X-QS-Signature': signature,
      },
    };
  }

  function createIdentity(options) {
    const opts = options || {};
    const chromeApi = opts.chrome || (typeof chrome !== 'undefined' ? chrome : null);
    const cryptoApi = opts.crypto || globalThis.crypto;
    const idbFactory = opts.indexedDB !== undefined
      ? opts.indexedDB
      : (typeof indexedDB !== 'undefined' ? indexedDB : null);

    let cached = null;
    let keyStorageKind = null;

    function storageGet(key) {
      return new Promise(function (resolve, reject) {
        chromeApi.storage.local.get(key, function (items) {
          const err = chromeApi.runtime && chromeApi.runtime.lastError;
          if (err) reject(new Error(err.message));
          else resolve(items || {});
        });
      });
    }
    function storageSet(items) {
      return new Promise(function (resolve, reject) {
        chromeApi.storage.local.set(items, function () {
          const err = chromeApi.runtime && chromeApi.runtime.lastError;
          if (err) reject(new Error(err.message));
          else resolve();
        });
      });
    }

    function openDb() {
      return new Promise(function (resolve, reject) {
        if (!idbFactory) { reject(new Error('indexeddb_unavailable')); return; }
        const req = idbFactory.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = function () {
          const db = req.result;
          if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
        };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error || new Error('indexeddb_open_failed')); };
      });
    }

    function idbGet() {
      return openDb().then(function (db) {
        return new Promise(function (resolve, reject) {
          const tx = db.transaction(DB_STORE, 'readonly');
          const req = tx.objectStore(DB_STORE).get(KEY_ID);
          req.onsuccess = function () { resolve(req.result || null); };
          req.onerror = function () { reject(req.error || new Error('indexeddb_read_failed')); };
        });
      });
    }

    function idbPut(record) {
      return openDb().then(function (db) {
        return new Promise(function (resolve, reject) {
          const tx = db.transaction(DB_STORE, 'readwrite');
          tx.objectStore(DB_STORE).put(record, KEY_ID);
          tx.oncomplete = function () { resolve(); };
          tx.onerror = function () { reject(tx.error || new Error('indexeddb_write_failed')); };
          tx.onabort = function () { reject(tx.error || new Error('indexeddb_write_aborted')); };
        });
      });
    }

    // Fallback ladder from section 5.1: extractable JWK in chrome.storage.local,
    // flagged in the UI via getKeyStorageKind() === 'storage-fallback'.
    async function loadFallback() {
      const items = await storageGet(FALLBACK_JWK_KEY);
      const jwk = items[FALLBACK_JWK_KEY];
      if (jwk && jwk.kty === 'EC' && jwk.d) {
        // Non-extractable in memory: signing needs no export, and the stored
        // JWK is already the weakest link (migration to IndexedDB is the fix).
        const privateKey = await cryptoApi.subtle.importKey(
          'jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']
        );
        keyStorageKind = 'storage-fallback';
        cached = {
          privateKey: privateKey,
          publicJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y },
          fallback: true,
        };
        return cached;
      }
      const pair = await generateKeypair(cryptoApi, true);
      const privateJwk = await cryptoApi.subtle.exportKey('jwk', pair.privateKey);
      const publicJwk = await cryptoApi.subtle.exportKey('jwk', pair.publicKey);
      await storageSet({ [FALLBACK_JWK_KEY]: privateJwk });
      keyStorageKind = 'storage-fallback';
      cached = { privateKey: pair.privateKey, publicJwk: publicJwk, fallback: true };
      return cached;
    }

    async function loadKeypair() {
      if (cached) return cached;
      let record = null;
      try {
        record = await idbGet();
      } catch (err) {
        if (err && err.message === 'indexeddb_unavailable') {
          // Platform without a CryptoKey-capable IndexedDB: the documented
          // extractable-JWK fallback is the only option.
          return loadFallback();
        }
        // A read FAILURE is not "no record": regenerating here would overwrite
        // an existing bound key and orphan this device's server identity.
        keyStorageKind = 'error';
        throw new Error('identity_read_failed: ' + String(err && err.message || err));
      }
      if (record && record.privateKey && record.publicJwk) {
        keyStorageKind = 'indexeddb';
        cached = { privateKey: record.privateKey, publicJwk: record.publicJwk, fallback: false };
        return cached;
      }
      if (record) {
        // Corrupt record: same reasoning as a read failure - never overwrite.
        keyStorageKind = 'error';
        throw new Error('identity_record_invalid');
      }
      // A stored fallback JWK is a bound identity (the server has seen its
      // public half - e.g. an earlier transient IDB write failure landed us
      // there). Consult it BEFORE generating a fresh key: the fresh key would
      // orphan the bound server identity on the next successful IDB write.
      const fallbackItems = await storageGet(FALLBACK_JWK_KEY);
      const storedJwk = fallbackItems[FALLBACK_JWK_KEY];
      if (storedJwk && storedJwk.kty === 'EC' && storedJwk.d) {
        return loadFallback();
      }
      let pair = null;
      try {
        // extractable=false: the private key can never be exported. The public
        // key is always exportable per WebCrypto.
        pair = await generateKeypair(cryptoApi, false);
      } catch (_) {
        return loadFallback();
      }
      let publicJwk = null;
      try {
        publicJwk = await cryptoApi.subtle.exportKey('jwk', pair.publicKey);
      } catch (_) {
        return loadFallback();
      }
      try {
        await idbPut({ privateKey: pair.privateKey, publicJwk: publicJwk });
        keyStorageKind = 'indexeddb';
      } catch (_) {
        return loadFallback();
      }
      cached = { privateKey: pair.privateKey, publicJwk: publicJwk, fallback: false };
      return cached;
    }

    // Single-flight: two concurrent first calls (double-click Connect, a
    // challenge racing a signed request on a fresh install) must await ONE
    // generation. Without this each generates a keypair and the loser is
    // orphaned while the server binds the winner - breaking the binding.
    let keypairPromise = null;
    function getKeypair() {
      if (cached) return Promise.resolve(cached);
      if (!keypairPromise) {
        keypairPromise = loadKeypair().then(function (kp) {
          keypairPromise = null;
          return kp;
        }, function (err) {
          keypairPromise = null;
          throw err;
        });
      }
      return keypairPromise;
    }

    async function exportJwk() {
      const kp = await getKeypair();
      return Object.assign({}, kp.publicJwk);
    }

    function getKeyStorageKind() {
      return keyStorageKind;
    }

    return {
      crypto: cryptoApi,
      validateUsername: validateUsername,
      getKeypair: getKeypair,
      exportJwk: exportJwk,
      getKeyStorageKind: getKeyStorageKind,
      canonicalRequest: function (parts) { return canonicalRequest(cryptoApi, parts); },
      canonicalVerify: canonicalVerify,
      signCanonical: function (privateKey, canonical) {
        return signCanonical(cryptoApi, privateKey, canonical);
      },
      verifyCanonical: function (publicKey, canonical, signature) {
        return verifyCanonical(cryptoApi, publicKey, canonical, signature);
      },
      buildSignedHeaders: function (parts) { return buildSignedHeaders(cryptoApi, parts); },
      sha256hex: function (text) { return sha256hex(cryptoApi, text); },
      newNonce: function () { return newNonce(cryptoApi); },
      newDeviceId: function () { return newDeviceId(cryptoApi); },
    };
  }

  return {
    DB_NAME: DB_NAME,
    FALLBACK_JWK_KEY: FALLBACK_JWK_KEY,
    validateUsername: validateUsername,
    normalizeOrigin: normalizeOrigin,
    sha256hex: sha256hex,
    canonicalRequest: canonicalRequest,
    canonicalVerify: canonicalVerify,
    signCanonical: signCanonical,
    verifyCanonical: verifyCanonical,
    generateKeypair: generateKeypair,
    buildSignedHeaders: buildSignedHeaders,
    newNonce: newNonce,
    newDeviceId: newDeviceId,
    bytesToHex: bytesToHex,
    bytesToBase64: bytesToBase64,
    base64ToBytes: base64ToBytes,
    createIdentity: createIdentity,
  };
});
