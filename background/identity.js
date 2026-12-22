// Device identity and canonical signing (ARCHITECTURE.md section 5.1).
//
// The ECDSA P-256 keypair is generated inside the service worker and persisted
// as a NON-EXTRACTABLE CryptoKey in the service worker's own IndexedDB on the
// extension origin: content-script IndexedDB belongs to backloggd.com, and a
// key there would hand the site a signing oracle. Platforms that cannot persist
// CryptoKey objects fall back to an extractable JWK in a DEDICATED IndexedDB
// store (isolated from every other extension key). The private JWK is NEVER
// persisted to chrome.storage.local: every extension page can read that store,
// so a plaintext private key there would hand any extension-context reader a
// permanent signing identity. When IndexedDB is absent or unusable the
// fallback hard-fails instead of persisting silently (the device must rebind
// on a platform with IndexedDB); a legacy loose chrome.storage.local copy is
// migrated into the dedicated store and deleted when IndexedDB works, and
// rejected/deleted when it does not. The options UI flags the fallback (see
// getKeyStorageKind()).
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
  // v2: the dedicated fallback store. The upgrade creates it next to the
  // CryptoKey store, so an existing install gains it on the next open.
  const DB_VERSION = 2;
  const DB_STORE = 'keys';
  const FALLBACK_DB_STORE = 'fallback-keys';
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
    // The seventh line binds the signature to one server. Every production
    // caller supplies it, and a canonical without it is the legacy six-field
    // form the server stops accepting at the cutoff, so refuse to build one
    // rather than silently signing a portable request.
    if (p.serverOrigin === undefined || p.serverOrigin === null || String(p.serverOrigin) === '') {
      throw new Error('identity_server_origin_required');
    }
    lines.push(normalizeOrigin(p.serverOrigin));
    return lines.join('\n');
  }

  // A Backloggd numeric site user id: an optional positive safe integer read
  // from the signed-in widget-bar button's user_id attribute. Anything else
  // (missing, zero, negative, fractional, string) is treated as absent.
  function validSiteUserId(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
      ? value
      : null;
  }

  // Verify canonical (section 5.1 step 4), bound form:
  //   "QS-VERIFY" \n token \n deviceId \n [siteUserId \n] \n carrier \n claim \n serverOrigin
  // siteUserId is omitted entirely when absent. carrier and claim are the two
  // destructive body fields the server now binds into the canonical, so a
  // captured verify cannot be replayed with either changed; claim is '1' when
  // set, '0' otherwise. The server still accepts the legacy origin-bearing and
  // origin-less forms for a default request (bio carrier, no claim) during the
  // transition, but every caller signs the bound form so carrier/claim verifies
  // match from the first deploy.
  function canonicalVerify(parts) {
    const p = parts || {};
    const lines = [
      'QS-VERIFY',
      String(p.token),
      String(p.deviceId),
    ];
    const siteUserId = validSiteUserId(p.siteUserId);
    if (siteUserId !== null) lines.push(String(siteUserId));
    lines.push(String(p.carrier === undefined || p.carrier === null ? 'bio' : p.carrier));
    lines.push(p.claimNewAccount === true ? '1' : '0');
    lines.push(normalizeOrigin(p.serverOrigin));
    return lines.join('\n');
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
    let dbPromise = null;

    function logIdentityFailure(event, err) {
      try {
        if (globalThis.QS2Debug) {
          globalThis.QS2Debug.log(event, {
            error: String(err && err.message || err),
          });
        }
      } catch (_) { /* diagnostics must not change identity handling */ }
    }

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
    function storageRemove(key) {
      return new Promise(function (resolve, reject) {
        chromeApi.storage.local.remove(key, function () {
          const err = chromeApi.runtime && chromeApi.runtime.lastError;
          if (err) reject(new Error(err.message));
          else resolve();
        });
      });
    }

    function openDb() {
      if (dbPromise) return dbPromise;
      dbPromise = new Promise(function (resolve, reject) {
        if (!idbFactory) { reject(new Error('indexeddb_unavailable')); return; }
        const req = idbFactory.open(DB_NAME, DB_VERSION);
        let settled = false;
        req.onupgradeneeded = function () {
          const db = req.result;
          if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
          if (!db.objectStoreNames.contains(FALLBACK_DB_STORE)) db.createObjectStore(FALLBACK_DB_STORE);
        };
        req.onsuccess = function () {
          if (settled) {
            req.result.close();
            return;
          }
          settled = true;
          resolve(req.result);
        };
        req.onerror = function () {
          if (settled) return;
          settled = true;
          reject(req.error || new Error('indexeddb_open_failed'));
        };
        req.onblocked = function () {
          if (settled) return;
          settled = true;
          reject(new Error('indexeddb_open_blocked'));
        };
      }).catch(function (err) {
        dbPromise = null;
        throw err;
      });
      return dbPromise;
    }

    function idbGetFrom(storeName, key) {
      return openDb().then(function (db) {
        return new Promise(function (resolve, reject) {
          const tx = db.transaction(storeName, 'readonly');
          const req = tx.objectStore(storeName).get(key);
          req.onsuccess = function () { resolve(req.result || null); };
          req.onerror = function () { reject(req.error || new Error('indexeddb_read_failed')); };
        });
      });
    }

    function idbPutTo(storeName, key, record) {
      return openDb().then(function (db) {
        return new Promise(function (resolve, reject) {
          const tx = db.transaction(storeName, 'readwrite');
          tx.objectStore(storeName).put(record, key);
          tx.oncomplete = function () { resolve(); };
          tx.onerror = function () { reject(tx.error || new Error('indexeddb_write_failed')); };
          tx.onabort = function () { reject(tx.error || new Error('indexeddb_write_aborted')); };
        });
      });
    }

    function idbGet() { return idbGetFrom(DB_STORE, KEY_ID); }
    function idbPut(record) { return idbPutTo(DB_STORE, KEY_ID, record); }
    function idbGetFallbackJwk() { return idbGetFrom(FALLBACK_DB_STORE, KEY_ID); }
    function idbPutFallbackJwk(jwk) { return idbPutTo(FALLBACK_DB_STORE, KEY_ID, jwk); }

    function isPrivateJwk(jwk) {
      return !!(jwk && jwk.kty === 'EC' && jwk.d);
    }

    // Fallback ladder from section 5.1. The extractable JWK is isolated in the
    // dedicated IndexedDB store; chrome.storage.local is never a destination
    // for a private JWK. A loose storage copy is read only as a migration
    // source (see adoptFallback) when IndexedDB works. getKeyStorageKind()
    // reports which destination the current key came from.
    //
    // A read failure is never "no fallback": regenerating over a stored JWK
    // would orphan the server-bound identity, so it throws when neither
    // destination yields a copy.
    async function readFallbackJwk() {
      let idbError = null;
      if (idbFactory) {
        try {
          const jwk = await idbGetFallbackJwk();
          if (jwk !== null && jwk !== undefined) {
            if (!isPrivateJwk(jwk)) {
              const err = new Error('identity_fallback_record_invalid');
              logIdentityFailure('identity.fallback.invalid', err);
              throw err;
            }
            return { jwk: jwk, kind: 'indexeddb-fallback' };
          }
        } catch (err) {
          if (err && err.message === 'identity_fallback_record_invalid') throw err;
          idbError = err;
        }
      }
      let items;
      try {
        items = await storageGet(FALLBACK_JWK_KEY);
      } catch (err) {
        throw new Error('identity_fallback_read_failed: ' + String(err && err.message || err));
      }
      const jwk = items[FALLBACK_JWK_KEY];
      if (isPrivateJwk(jwk)) {
        if (!idbFactory) {
          // No dedicated store to migrate into: refuse to adopt a plaintext
          // private key loose in chrome.storage.local. Delete it so the
          // exposed state is sanitized and the next attempt must rebind.
          keyStorageKind = 'error';
          try { await storageRemove(FALLBACK_JWK_KEY); } catch (_) { /* hard error below is the signal */ }
          throw new Error('identity_storage_fallback_rejected');
        }
        return { jwk: jwk, kind: 'storage-fallback' };
      }
      if (idbError) {
        throw new Error('identity_fallback_read_failed: ' + String(idbError && idbError.message || idbError));
      }
      return null;
    }

    async function adoptFallback(stored) {
      let kind = stored.kind;
      if (kind === 'storage-fallback') {
        // Migration source only: a loose private JWK in chrome.storage.local
        // is never a usable resting place. Move it into the dedicated store
        // and delete the loose copy BEFORE adopting it; if the move fails,
        // hard-fail instead of silently signing with the loose copy at rest.
        // The JWK is unchanged, so the bound identity survives the move.
        try {
          await idbPutFallbackJwk(stored.jwk);
        } catch (err) {
          keyStorageKind = 'error';
          throw new Error('identity_fallback_migrate_failed: ' + String(err && err.message || err));
        }
        kind = 'indexeddb-fallback';
        try { await storageRemove(FALLBACK_JWK_KEY); } catch (_) { /* dedicated copy wins on later loads */ }
      }
      // Non-extractable in memory: signing needs no export, the persisted JWK
      // stays the weakest link. The stored JWK IS the bound identity (its
      // public half is already on the server): adopt it, never regenerate.
      const privateKey = await cryptoApi.subtle.importKey(
        'jwk', stored.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']
      );
      keyStorageKind = kind;
      cached = {
        privateKey: privateKey,
        publicJwk: { kty: 'EC', crv: 'P-256', x: stored.jwk.x, y: stored.jwk.y },
        fallback: true,
      };
      return cached;
    }

    // The dedicated IndexedDB store is the ONLY destination for a persisted
    // private JWK. Never fall through to chrome.storage.local: a plaintext
    // extractable key there is readable by every extension page. Absent or
    // unwritable IndexedDB is a hard error (fail loud, force rebind on a
    // platform with IndexedDB), never silent persistence.
    async function persistFallbackJwk(jwk) {
      if (!idbFactory) {
        keyStorageKind = 'error';
        throw new Error('identity_fallback_persist_failed: indexeddb_unavailable');
      }
      try {
        await idbPutFallbackJwk(jwk);
        return 'indexeddb-fallback';
      } catch (err) {
        keyStorageKind = 'error';
        throw new Error('identity_fallback_persist_failed: ' + String(err && err.message || err));
      }
    }

    async function loadFallback() {
      const stored = await readFallbackJwk();
      if (stored) return adoptFallback(stored);
      const pair = await generateKeypair(cryptoApi, true);
      const privateJwk = await cryptoApi.subtle.exportKey('jwk', pair.privateKey);
      const publicJwk = await cryptoApi.subtle.exportKey('jwk', pair.publicKey);
      keyStorageKind = await persistFallbackJwk(privateJwk);
      const privateKey = await cryptoApi.subtle.importKey(
        'jwk', privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']
      );
      cached = { privateKey: privateKey, publicJwk: publicJwk, fallback: true };
      return cached;
    }

    async function loadKeypair() {
      if (cached) return cached;
      let record = null;
      try {
        record = await idbGet();
      } catch (err) {
        if (err && err.message === 'indexeddb_unavailable') {
          // No IndexedDB at all: loadFallback hard-fails rather than persist
          // a private JWK to chrome.storage.local (see persistFallbackJwk).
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
        // Sanitize: a legacy loose private JWK in chrome.storage.local must
        // not outlive a healthy CryptoKey record. Best-effort only; a failed
        // cleanup leaves the state no worse than it was found.
        try {
          const items = await storageGet(FALLBACK_JWK_KEY);
          if (isPrivateJwk(items[FALLBACK_JWK_KEY])) await storageRemove(FALLBACK_JWK_KEY);
        } catch (_) { /* the healthy record above is authoritative */ }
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
      const storedFallback = await readFallbackJwk();
      if (storedFallback) return adoptFallback(storedFallback);
      let pair = null;
      // extractable=false: the private key can never be exported. The public
      // key is always exportable per WebCrypto. A generation failure may be
      // transient, so retry once before giving up: falling straight back to
      // an extractable key would silently downgrade this device forever.
      try {
        pair = await generateKeypair(cryptoApi, false);
      } catch (firstErr) {
        try {
          pair = await generateKeypair(cryptoApi, false);
        } catch (err) {
          logIdentityFailure('identity.keypair.generate_failed', firstErr);
          logIdentityFailure('identity.keypair.generate_failed', err);
          throw err;
        }
      }
      let publicJwk = null;
      try {
        publicJwk = await cryptoApi.subtle.exportKey('jwk', pair.publicKey);
      } catch (err) {
        logIdentityFailure('identity.keypair.public_export_failed', err);
        return loadFallback();
      }
      try {
        await idbPut({ privateKey: pair.privateKey, publicJwk: publicJwk });
        keyStorageKind = 'indexeddb';
      } catch (err) {
        logIdentityFailure('identity.keypair.persist_failed', err);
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
      validSiteUserId: validSiteUserId,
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
    validSiteUserId: validSiteUserId,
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
