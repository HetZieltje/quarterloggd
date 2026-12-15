// Shared test rig: fake chrome + real store/identity/engine wired to a
// controllable clock, fake timers and fake fetch.
'use strict';

const QS2Store = require('../../background/v2-store.js');
const QS2Identity = require('../../background/v2-identity.js');
const QS2Sync = require('../../background/v2-sync.js');
const QS2Pow = require('../../background/v2-pow.js');
const QS2Connect = require('../../background/v2-connect.js');
const fakes = require('./fakes.js');

// Minimal IndexedDB stand-in for the two stores v2-identity uses. CryptoKey
// objects are stored as-is (inert handles under Node), matching the real
// non-extractable persistence path. The private JWK is never persisted to
// chrome.storage.local, so the rig must offer IndexedDB like production.
function createFakeIndexedDb() {
  const stores = { keys: new Map(), 'fallback-keys': new Map() };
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
                req.result = stores[name].has(key) ? stores[name].get(key) : null;
                if (req.onsuccess) req.onsuccess();
              });
              return req;
            },
            put: function (value, key) {
              setImmediate(function () {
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

function createRig(options) {
  const opts = options || {};
  const clock = { now: opts.now === undefined ? Date.UTC(2026, 11, 11, 12, 0, 0) : opts.now };
  // opts.chrome supplies a ready-made fake (takes precedence); otherwise
  // opts.chromeOptions / opts.controllableStorage shape the default fake.
  // The default remains the synchronous fake (no holds) unless requested.
  const chrome = opts.chrome || fakes.createFakeChrome(
    opts.chromeOptions || (opts.controllableStorage ? { controllable: true } : undefined));
  const store = QS2Store.createStore({ chrome: chrome, now: function () { return clock.now; } });
  const indexedDB = opts.indexedDB !== undefined ? opts.indexedDB : createFakeIndexedDb();
  const identity = QS2Identity.createIdentity({
    chrome: chrome,
    crypto: globalThis.crypto,
    indexedDB: indexedDB,
  });
  const timers = fakes.createFakeTimers();
  let handlerFn = opts.fetch || async function () {
    return { status: 200, body: { ratings: [], accepted: 0, rejected: 0 } };
  };
  const fetchFn = fakes.createFakeFetch(function (call) { return handlerFn(call); });
  const engine = QS2Sync.createEngine({
    store: store,
    identity: identity,
    chrome: chrome,
    fetchImpl: fetchFn,
    now: function () { return clock.now; },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    random: function () { return 0.5; }, // deterministic jitter
  });

  async function seed(items) {
    await new Promise(function (resolve) { chrome.storage.local.set(items, resolve); });
  }

  async function bind(account, overrides) {
    const rec = Object.assign({
      userId: 1,
      username: account,
      deviceId: 'device-' + account,
      serverUrl: 'http://localhost:8787',
      boundAt: clock.now,
    }, overrides || {});
    await store.setDevice(account, rec);
    await store.setActiveAccount(account);
    return rec;
  }

  return {
    clock: clock,
    chrome: chrome,
    storageControl: chrome._control || null,
    store: store,
    identity: identity,
    indexedDB: indexedDB,
    timers: timers,
    fetchFn: fetchFn,
    engine: engine,
    seed: seed,
    bind: bind,
    // Swap the fake fetch behavior mid-test (early suites replaced the whole
    // rig; the relayed-read tests branch per call instead).
    setFetch: function (fn) { handlerFn = fn; },
    QS2Store: QS2Store,
    QS2Identity: QS2Identity,
    QS2Sync: QS2Sync,
    QS2Pow: QS2Pow,
    QS2Connect: QS2Connect,
  };
}

module.exports = { createRig: createRig };
