// Shared test rig: fake chrome + real store/identity/engine wired to a
// controllable clock, fake timers and fake fetch.
'use strict';

const QS2Store = require('../../background/v2-store.js');
const QS2Identity = require('../../background/v2-identity.js');
const QS2Sync = require('../../background/v2-sync.js');
const QS2Pow = require('../../background/v2-pow.js');
const QS2Connect = require('../../background/v2-connect.js');
const fakes = require('./fakes.js');

function createRig(options) {
  const opts = options || {};
  const clock = { now: opts.now === undefined ? Date.UTC(2026, 11, 11, 12, 0, 0) : opts.now };
  const chrome = fakes.createFakeChrome();
  const store = QS2Store.createStore({ chrome: chrome, now: function () { return clock.now; } });
  const identity = QS2Identity.createIdentity({
    chrome: chrome,
    crypto: globalThis.crypto,
    indexedDB: null, // exercises the documented storage fallback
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
    store: store,
    identity: identity,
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
