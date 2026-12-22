// Storage delivery races against the REAL v2-store / v2-sync engine:
// delayed and reordered onChanged delivery, edits landing during an
// in-flight drain, and restart around a pending (unacknowledged) write.
// Control point: the controllable chrome.storage.local fake (fakes.js) can
// hold callbacks and onChanged events in queues the test releases in any
// order; fetch is a deferred promise the test resolves explicitly.
'use strict';

const assert = require('node:assert/strict');
const { test } = require('./harness.js');
const { createRig } = require('./rig.js');
const fakes = require('./fakes.js');
const QS2Sync = require('../../background/sync.js');

const STARS111 = 'bgd_qs_stars_acct_111';
const STARS222 = 'bgd_qs_stars_acct_222';

async function ticks(n) {
  for (let i = 0; i < (n || 20); i++) await fakes.flush();
}

async function until(fn, label) {
  for (let i = 0; i < 1000; i++) {
    if (await fn()) return;
    await fakes.flush();
  }
  throw new Error('waitFor timed out: ' + label);
}

function deferred() {
  let resolve = null;
  let reject = null;
  const promise = new Promise(function (res, rej) { resolve = res; reject = rej; });
  return { promise: promise, resolve: resolve, reject: reject };
}

function postCalls(rig) {
  return rig.fetchFn.calls.filter(function (c) { return c.method === 'POST'; });
}

function postBodies(rig) {
  return postCalls(rig).map(function (c) { return JSON.parse(c.body).ratings; });
}

async function setupSync(rig) {
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
}

/* ---------------- controllable fake itself ---------------- */

test('default fake stays synchronous: set callback and onChanged fire before set returns', async function () {
  const chrome = fakes.createFakeChrome();
  const seen = [];
  chrome.storage.onChanged.addListener(function (changes, area) {
    seen.push(['event', changes.foo && changes.foo.newValue, area]);
  });
  let cbArg = 'not-called';
  chrome.storage.local.set({ foo: 1 }, function () { cbArg = 'called'; seen.push(['cb']); });
  assert.equal(cbArg, 'called');
  assert.deepEqual(seen, [['cb'], ['event', 1, 'local']]);
  assert.equal(chrome._data.get('foo'), 1);
});

test('controllable fake holds callbacks: data commits eagerly, ack releases out of order', async function () {
  const chrome = fakes.createControllableFakeChrome();
  const control = chrome._control;
  control.setHoldCallbacks(true);
  const order = [];
  chrome.storage.local.set({ a: 1 }, function () { order.push('set-a'); });
  chrome.storage.local.set({ b: 2 }, function () { order.push('set-b'); });
  // Both writes are durable before either acknowledgement arrives.
  assert.equal(chrome._data.get('a'), 1);
  assert.equal(chrome._data.get('b'), 2);
  assert.deepEqual(order, []);
  assert.deepEqual(control.pendingCallbacks.map(function (p) { return p.op; }), ['set', 'set']);
  assert.equal(control.releaseCallbackAt(1), true);
  assert.deepEqual(order, ['set-b']);
  assert.equal(control.releaseNextCallback(), true);
  assert.deepEqual(order, ['set-b', 'set-a']);
  assert.equal(control.releaseNextCallback(), false);
});

test('controllable fake holds onChanged events and delivers them out of order', async function () {
  const chrome = fakes.createControllableFakeChrome();
  const control = chrome._control;
  const seen = [];
  chrome.storage.onChanged.addListener(function (changes) { seen.push(changes.k.newValue); });
  control.setHoldEvents(true);
  chrome.storage.local.set({ k: 'first' });
  chrome.storage.local.set({ k: 'second' });
  assert.deepEqual(seen, []);
  assert.equal(control.pendingEvents.length, 2);
  assert.equal(control.deliverEventAt(1), true);
  assert.deepEqual(seen, ['second']);
  assert.equal(control.deliverNextEvent(), true);
  assert.deepEqual(seen, ['second', 'first']);
});

/* ---------------- echo suppression under delayed delivery ---------------- */

test('echo suppression survives reordered onChanged delivery; a later genuine edit still queues', async function () {
  const rig = createRig({ controllableStorage: true });
  const control = rig.storageControl;
  await setupSync(rig);
  rig.chrome.storage.onChanged.addListener(function (changes, area) {
    return rig.engine.handleStorageChanged(changes, area);
  });
  const t0 = rig.clock.now;
  control.setHoldEvents(true);
  await rig.store.apply('acct', '111', 3, { updatedAt: t0 - 100, deviceId: 'srv', syncedAt: t0 });
  rig.clock.now += 10;
  const appliedAt = rig.clock.now - 90;
  await rig.store.apply('acct', '111', 4.5, { updatedAt: appliedAt, deviceId: 'srv', syncedAt: rig.clock.now });
  // Both apply events are held, in write order.
  assert.equal(control.pendingEvents.length, 2);
  assert.equal(control.pendingEvents[0].changes[STARS111].newValue, 3);
  assert.equal(control.pendingEvents[1].changes[STARS111].newValue, 4.5);

  rig.clock.now += 1000; // a clobber would stamp meta with this later time
  // Deliver the NEWER echo first, then the delayed older echo.
  assert.equal(control.deliverEventAt(1), true);
  await ticks();
  assert.deepEqual(await rig.store.getQueue('acct'), {});
  assert.equal(control.deliverNextEvent(), true);
  await ticks();
  assert.deepEqual(await rig.store.getQueue('acct'), {});
  const meta = await rig.store.getMeta('acct', '111');
  assert.equal(meta.updatedAt, appliedAt);
  assert.equal(meta.deviceId, 'srv');
  assert.equal(await rig.store.getStars('acct', '111'), 4.5);

  // A genuine later edit (different value) is not swallowed.
  rig.clock.now += 10;
  const editAt = rig.clock.now;
  rig.chrome.storage.local.set({ [STARS111]: 5 });
  assert.equal(control.pendingEvents.length, 1);
  assert.equal(control.deliverNextEvent(), true);
  await until(async function () {
    return (await rig.store.getQueue('acct'))['111'] !== undefined;
  }, 'genuine edit queued');
  assert.deepEqual((await rig.store.getQueue('acct'))['111'],
    { stars: 5, updatedAt: editAt, deviceId: 'd1' });
});

test('a held echo delivered after a restart (fresh store) is still suppressed from the persisted FIFO', async function () {
  const rig = createRig({ controllableStorage: true });
  const control = rig.storageControl;
  await setupSync(rig);
  const t0 = rig.clock.now;
  control.setHoldEvents(true);
  await rig.store.apply('acct', '111', 4.25, { updatedAt: t0 - 100, deviceId: 'srv', syncedAt: t0 });
  assert.equal(control.pendingEvents.length, 1);

  // "SW restart": fresh store/engine/timers over the same chrome + IndexedDB.
  const store2 = rig.QS2Store.createStore({ chrome: rig.chrome, now: function () { return rig.clock.now; } });
  const identity2 = rig.QS2Identity.createIdentity({
    chrome: rig.chrome, crypto: globalThis.crypto, indexedDB: rig.indexedDB,
  });
  const timers2 = fakes.createFakeTimers();
  const engine2 = QS2Sync.createEngine({
    store: store2,
    identity: identity2,
    chrome: rig.chrome,
    fetchImpl: rig.fetchFn,
    now: function () { return rig.clock.now; },
    setTimeout: timers2.setTimeout,
    clearTimeout: timers2.clearTimeout,
    random: function () { return 0.5; },
  });
  await engine2.refreshMode();
  rig.chrome.storage.onChanged.addListener(function (changes, area) {
    return engine2.handleStorageChanged(changes, area);
  });

  rig.clock.now += 1000;
  assert.equal(control.deliverNextEvent(), true);
  await ticks(40);
  assert.deepEqual(await store2.getQueue('acct'), {});
  assert.equal((await store2.getMeta('acct', '111')).updatedAt, t0 - 100);

  // The restarted engine still takes a genuine edit. (Delivering the echo
  // above rewrote the persisted marker, queueing a marker-only event ahead
  // of the stars event; deliver the event that carries the stars key.)
  rig.clock.now += 10;
  const editAt = rig.clock.now;
  rig.chrome.storage.local.set({ [STARS111]: 2 });
  const starsIdx = control.pendingEvents.findIndex(function (p) { return p.changes[STARS111] !== undefined; });
  assert.ok(starsIdx >= 0, 'stars event queued');
  assert.equal(control.deliverEventAt(starsIdx), true);
  await until(async function () {
    return (await store2.getQueue('acct'))['111'] !== undefined;
  }, 'genuine edit queued after restart');
  assert.deepEqual((await store2.getQueue('acct'))['111'],
    { stars: 2, updatedAt: editAt, deviceId: 'd1' });
});

/* ---------------- edits during an in-flight drain ---------------- */

test('an edit to another game during an in-flight push is retained and pushed by the re-drain', async function () {
  const gate = deferred();
  let posts = 0;
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'POST') {
        posts++;
        if (posts === 1) await gate.promise;
      }
      return { status: 200, body: { ratings: [], accepted: 1, rejected: [] } };
    },
  });
  await setupSync(rig);
  const t0 = rig.clock.now;
  await rig.engine.handleStorageChanged({ [STARS111]: { newValue: 4 } });

  const drainP = rig.engine.drain();
  await until(function () { return postCalls(rig).length === 1; }, 'first POST in flight');
  assert.deepEqual(postBodies(rig), [[{ gameId: '111', stars: 4, updatedAt: t0, deviceId: 'd1' }]]);

  // New edit lands while POST #1 is still in flight.
  rig.clock.now += 10;
  const t1 = rig.clock.now;
  await rig.engine.handleStorageChanged({ [STARS222]: { newValue: 3 } });
  const busy = await rig.engine.drain();
  assert.equal(busy.skipped, 'busy'); // dirty flag, not a second concurrent drain
  const midQueue = await rig.store.getQueue('acct');
  assert.deepEqual(midQueue['111'], { stars: 4, updatedAt: t0, deviceId: 'd1' });
  assert.deepEqual(midQueue['222'], { stars: 3, updatedAt: t1, deviceId: 'd1' });

  gate.resolve();
  await drainP;
  await until(function () { return postCalls(rig).length === 2; }, 're-drain POST');
  assert.deepEqual(postBodies(rig)[1], [{ gameId: '222', stars: 3, updatedAt: t1, deviceId: 'd1' }]);
  assert.deepEqual(await rig.store.getQueue('acct'), {});

  // The dirty-flag drain scheduled in drain()'s finally must not re-push.
  await rig.timers.runAll();
  assert.equal(postCalls(rig).length, 2);
});

test('a same-game edit during an in-flight push survives removal of the pushed snapshot and is re-pushed', async function () {
  const gate = deferred();
  let posts = 0;
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'POST') {
        posts++;
        if (posts === 1) await gate.promise;
      }
      return { status: 200, body: { ratings: [], accepted: 1, rejected: [] } };
    },
  });
  await setupSync(rig);
  const t0 = rig.clock.now;
  await rig.engine.handleStorageChanged({ [STARS111]: { newValue: 4 } });

  const drainP = rig.engine.drain();
  await until(function () { return postCalls(rig).length === 1; }, 'first POST in flight');

  rig.clock.now += 10;
  const t1 = rig.clock.now;
  await rig.engine.handleStorageChanged({ [STARS111]: { oldValue: 4, newValue: 5 } });
  assert.deepEqual((await rig.store.getQueue('acct'))['111'],
    { stars: 5, updatedAt: t1, deviceId: 'd1' });

  gate.resolve();
  await drainP;
  await ticks();
  // Real semantics: the snapshot guard kept the newer entry (removed == 0),
  // so the internal re-drain loop exited (pushedAny false) and the retained
  // edit waits for the debounce timer handleEdit armed during the flight.
  assert.equal(postCalls(rig).length, 1);
  assert.deepEqual((await rig.store.getQueue('acct'))['111'],
    { stars: 5, updatedAt: t1, deviceId: 'd1' });
  assert.equal((await rig.store.getMeta('acct', '111')).syncedAt, null);
  await rig.timers.runAll();
  assert.deepEqual(postBodies(rig), [
    [{ gameId: '111', stars: 4, updatedAt: t0, deviceId: 'd1' }],
    [{ gameId: '111', stars: 5, updatedAt: t1, deviceId: 'd1' }],
  ]);
  assert.deepEqual(await rig.store.getQueue('acct'), {});
  assert.deepEqual(await rig.store.getMeta('acct', '111'),
    { updatedAt: t1, deviceId: 'd1', syncedAt: t1 });
});

/* ---------------- restart around a pending storage write ---------------- */

test('restart around an unacknowledged queue write: durable entry is pushed exactly once by the new engine', async function () {
  const rig = createRig({ controllableStorage: true });
  const control = rig.storageControl;
  await setupSync(rig);
  const t0 = rig.clock.now;

  // Hold every storage callback, then drive a genuine edit until its queue
  // set() has committed its data but its acknowledgement is still held.
  control.setHoldCallbacks(true);
  const editP = rig.engine.handleStorageChanged({ [STARS111]: { newValue: 4 } });
  editP.catch(function () {}); // settles only when the stale ack is released below
  // Step the held get callbacks through so handleEdit reaches the queue
  // set(); stop as soon as that set is committed with its ack still held.
  let queueSetHeld = false;
  for (let i = 0; i < 1000 && !queueSetHeld; i++) {
    queueSetHeld = control.pendingCallbacks.some(function (p) {
      return p.op === 'set' && p.items && p.items[rig.QS2Store.queueKey('acct')] !== undefined;
    });
    if (!queueSetHeld && control.pendingCallbacks.length) control.releaseNextCallback();
    await fakes.flush();
  }
  assert.ok(queueSetHeld, 'queue set committed with held ack');
  assert.equal(rig.chrome._data.get(rig.QS2Store.queueKey('acct'))['111'].stars, 4);

  // "SW restart": new store/identity/engine/timers over the same chrome and
  // IndexedDB; holds lifted for the new instance (the stale ack stays queued
  // for the dead instance).
  control.setHoldCallbacks(false);
  const store2 = rig.QS2Store.createStore({ chrome: rig.chrome, now: function () { return rig.clock.now; } });
  const identity2 = rig.QS2Identity.createIdentity({
    chrome: rig.chrome, crypto: globalThis.crypto, indexedDB: rig.indexedDB,
  });
  const timers2 = fakes.createFakeTimers();
  const engine2 = QS2Sync.createEngine({
    store: store2,
    identity: identity2,
    chrome: rig.chrome,
    fetchImpl: rig.fetchFn,
    now: function () { return rig.clock.now; },
    setTimeout: timers2.setTimeout,
    clearTimeout: timers2.clearTimeout,
    random: function () { return 0.5; },
  });
  assert.deepEqual((await store2.getQueue('acct'))['111'],
    { stars: 4, updatedAt: t0, deviceId: 'd1' });

  await engine2.start(); // pull (empty) + scheduleDrain(0) on the fresh timers
  await timers2.runAll();
  assert.equal(postCalls(rig).length, 1);
  assert.deepEqual(postBodies(rig), [[{ gameId: '111', stars: 4, updatedAt: t0, deviceId: 'd1' }]]);
  assert.deepEqual(await store2.getQueue('acct'), {});

  // Releasing the dead instance's stale ack (and firing its debounce timer)
  // must not produce a second push: the queue it would drain is empty.
  control.flushCallbacks();
  await ticks(40);
  await rig.timers.runAll();
  await ticks();
  assert.equal(postCalls(rig).length, 1);
  assert.deepEqual(await store2.getQueue('acct'), {});
});

/* ----- regression: echo consumption must be atomic across stores ----- */

test('genuine edit back to a recently-applied value queues after its echo was consumed', async function () {
  const rig = createRig({ controllableStorage: true });
  const control = rig.storageControl;
  await setupSync(rig);
  rig.chrome.storage.onChanged.addListener(function (changes, area) {
    return rig.engine.handleStorageChanged(changes, area);
  });
  const t0 = rig.clock.now;
  control.setHoldEvents(true);

  // Server apply writes 4.5; deliver (consume) its echo.
  await rig.store.apply('acct', '111', 4.5, { updatedAt: t0 - 100, deviceId: 'srv', syncedAt: t0 });
  control.deliverNextEvent();
  await ticks(40);
  assert.deepEqual(await rig.store.getQueue('acct'), {});

  // Genuine edit to 3 queues.
  rig.clock.now += 10;
  rig.chrome.storage.local.set({ [STARS111]: 3 });
  let idx = control.pendingEvents.findIndex(function (p) { return p.changes[STARS111] !== undefined; });
  control.deliverEventAt(idx);
  await ticks(40);
  assert.equal((await rig.store.getQueue('acct'))['111'].stars, 3);

  // Genuine edit BACK to the applied 4.5 within the echo TTL must queue,
  // not be swallowed by a leftover echo record in any store.
  rig.clock.now += 10;
  rig.chrome.storage.local.set({ [STARS111]: 4.5 });
  idx = control.pendingEvents.findIndex(function (p) { return p.changes[STARS111] !== undefined; });
  control.deliverEventAt(idx);
  await ticks(40);
  const q = await rig.store.getQueue('acct');
  assert.equal(q['111'] && q['111'].stars, 4.5);
});

test('a concurrent apply during isEcho cannot steal the replacement echo marker', async function () {
  const rig = createRig();
  const t0 = rig.clock.now;
  // apply() through the rig store leaves only the persisted marker for the
  // fresh storeB (empty memory ring, empty consumedApplies).
  await rig.store.apply('acct', '111', 4, { updatedAt: t0 - 100, deviceId: 'srv', syncedAt: t0 });
  const storeB = rig.QS2Store.createStore({ chrome: rig.chrome, now: function () { return rig.clock.now; } });

  // Race: isEcho's persisted-marker read overlaps a same-(key,stars) apply.
  // Issuing both without awaiting reproduces the old read-then-cleanup
  // interleave: the apply's lock section lands between isEcho's marker read
  // and its consume.
  rig.clock.now += 10;
  const echoP = storeB.isEcho('acct', STARS111, 4);
  const applyP = storeB.apply('acct', '111', 4,
    { updatedAt: t0 - 90, deviceId: 'srv', syncedAt: rig.clock.now });
  assert.equal(await echoP, true, 'the delayed echo stays suppressed');
  await applyP;

  // The replacement apply's own echo stays suppressible in-instance (ring).
  assert.equal(await storeB.isEcho('acct', STARS111, 4), true);
  // ...and across a restart (the persisted marker must not have been
  // consumed by the racing isEcho).
  const storeC = rig.QS2Store.createStore({ chrome: rig.chrome, now: function () { return rig.clock.now; } });
  assert.equal(await storeC.isEcho('acct', STARS111, 4), true);
});

test('echo markers are retained until consumed or expired, not capped at sixteen', async function () {
  const rig = createRig();
  for (let i = 1; i <= 20; i++) {
    await rig.store.apply('acct', String(i), 4, { updatedAt: i, deviceId: 'd', syncedAt: null });
  }
  const marker = (await rig.store.get(null))[rig.QS2Store.applyKey('acct')];
  assert.equal(marker.recent.length, 20, 'no global FIFO eviction');
  // The oldest marker still suppresses its delayed echo after a restart.
  const store2 = rig.QS2Store.createStore({ chrome: rig.chrome, now: function () { return rig.clock.now; } });
  assert.equal(await store2.isEcho('acct', 'bgd_qs_stars_acct_1', 4), true);
});

/* ---------------- wipe vs pull-apply ---------------- */

test('an account wipe waits for an in-flight pull-apply instead of interleaving with it', async function () {
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'GET' && call.url.indexOf('/v1/ratings') >= 0) {
        return {
          status: 200,
          body: { ratings: [{ gameId: '111', stars: 4, updatedAt: rig.clock.now, deviceId: 'srv' }] },
        };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  await setupSync(rig);
  const originalApply = rig.store.apply;
  const applyStarted = deferred();
  const applyGate = deferred();
  rig.store.apply = async function () {
    applyStarted.resolve();
    await applyGate.promise;
    return originalApply.apply(rig.store, arguments);
  };
  const pullP = rig.engine.pull();
  await applyStarted.promise;
  let wipeDone = false;
  const wipeP = rig.store.deleteRatingsForAccount('acct').then(function (n) { wipeDone = true; return n; });
  await ticks(20);
  assert.equal(wipeDone, false, 'the wipe is excluded by the pull-apply account lock');
  applyGate.resolve();
  await pullP;
  const wiped = await wipeP;
  rig.store.apply = originalApply;
  assert.equal(wiped, 1);
  // If the wipe had run before the apply, the server rating would be back.
  assert.equal(await rig.store.getStars('acct', '111'), undefined);
  assert.equal(await rig.store.getMeta('acct', '111'), null);
});
