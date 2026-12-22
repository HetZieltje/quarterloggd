// Sync engine: queue upsert/cap, removals-as-tombstones, echo suppression,
// mode toggle, debounce, clamped LWW, retention-gap pull, migration.
'use strict';

const assert = require('node:assert/strict');
const { test } = require('./harness.js');
const { createRig } = require('./rig.js');
const fakes = require('./fakes.js');
const QS2Sync = require('../../background/sync.js');

const STARS = 'bgd_qs_stars_acct_111';

function postCalls(rig) {
  return rig.fetchFn.calls.filter(function (c) { return c.method === 'POST'; });
}

test('queue upsert keeps one entry per game with the latest values', async function () {
  const rig = createRig();
  const t0 = rig.clock.now;
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  await rig.engine.handleStorageChanged({ [STARS]: { oldValue: 3, newValue: 4 } });
  rig.clock.now += 10;
  await rig.engine.handleStorageChanged({ [STARS]: { oldValue: 4, newValue: 4.25 } });
  const queue = await rig.store.getQueue('acct');
  assert.equal(Object.keys(queue).length, 1);
  assert.deepEqual(queue['111'], { stars: 4.25, updatedAt: t0 + 10, deviceId: 'd1' });
});

test('queue cap 5000 blocks new games but still upserts existing ones', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.engine.refreshMode();
  const full = {};
  for (let i = 0; i < QS2Sync.QUEUE_CAP; i++) full[String(i)] = { stars: 1, updatedAt: 1, deviceId: 'd1' };
  await rig.seed({ [rig.QS2Store.queueKey('acct')]: full });
  await rig.engine.handleStorageChanged({ 'bgd_qs_stars_acct_99999': { newValue: 4 } });
  assert.equal((await rig.store.getQueue('acct'))['99999'], undefined);
  assert.equal((await rig.store.getSettings()).lastError, 'queue_full');
  await rig.engine.handleStorageChanged({ 'bgd_qs_stars_acct_1': { oldValue: 1, newValue: 2 } });
  const queue = await rig.store.getQueue('acct');
  assert.equal(Object.keys(queue).length, 5000);
  assert.equal(queue['1'].stars, 2);
});

test('removal is an event: oldValue present + newValue absent enqueues a tombstone', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  await rig.seed({ [STARS]: 4 });
  await rig.engine.handleStorageChanged({ [STARS]: { oldValue: 4 } });
  const queue = await rig.store.getQueue('acct');
  assert.equal(queue['111'].stars, 0);
});

test('echo suppression: applying server data does not re-enqueue it', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  await rig.store.apply('acct', '111', 4.25, { updatedAt: 500, deviceId: 'srv', syncedAt: 500 });
  await rig.engine.handleStorageChanged({ [STARS]: { oldValue: 3, newValue: 4.25 } });
  assert.deepEqual(await rig.store.getQueue('acct'), {});
  assert.equal((await rig.store.getMeta('acct', '111')).updatedAt, 500);
});

test('echo suppression survives a service-worker restart (persisted marker)', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.store.apply('acct', '111', 4.25, { updatedAt: 500, deviceId: 'srv', syncedAt: 500 });
  const store2 = rig.QS2Store.createStore({ chrome: rig.chrome, now: function () { return rig.clock.now; } });
  const engine2 = QS2Sync.createEngine({
    store: store2,
    identity: rig.identity,
    chrome: rig.chrome,
    fetchImpl: rig.fetchFn,
    now: function () { return rig.clock.now; },
    setTimeout: rig.timers.setTimeout,
    clearTimeout: rig.timers.clearTimeout,
    random: function () { return 0.5; },
  });
  await engine2.refreshMode();
  await engine2.handleStorageChanged({ [STARS]: { oldValue: 3, newValue: 4.25 } });
  assert.deepEqual(await store2.getQueue('acct'), {});
});

test('local mode keeps the engine disabled but still stamps meta.updatedAt', async function () {
  const rig = createRig();
  await rig.engine.handleStorageChanged({ [STARS]: { newValue: 4 } });
  assert.deepEqual(await rig.store.getQueue('acct'), {});
  const meta = await rig.store.getMeta('acct', '111');
  assert.equal(meta.updatedAt, rig.clock.now);
  assert.equal(rig.engine.getState(), 'disabled');
});

test('toggling back to local cancels the pending drain (no server writes)', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  await rig.engine.handleStorageChanged({ [STARS]: { newValue: 4 } });
  assert.equal(Object.keys(await rig.store.getQueue('acct')).length, 1);
  await rig.store.updateSettings({ storageMode: 'local' });
  await rig.engine.disableSync();
  await rig.timers.runAll();
  assert.equal(rig.fetchFn.calls.length, 0);
});

test('edits are debounced 2 s before the push', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  await rig.engine.handleStorageChanged({ [STARS]: { newValue: 4 } });
  assert.equal(postCalls(rig).length, 0);
  assert.deepEqual(rig.timers.pending().map(function (t) { return t.ms; }), [QS2Sync.DEBOUNCE_MS]);
  await rig.timers.runAll();
  assert.equal(postCalls(rig).length, 1);
  const sent = JSON.parse(postCalls(rig)[0].body);
  assert.deepEqual(sent.ratings, [{ gameId: '111', stars: 4, updatedAt: rig.clock.now, deviceId: 'd1' }]);
});

test('dirty-flag re-drain pushes edits that arrived during a push', async function () {
  let rig = null;
  let posts = 0;
  rig = createRig({
    fetch: async function (call) {
      if (call.method === 'POST') {
        posts++;
        if (posts === 1) {
          // A new edit lands while the first push is in flight.
          await rig.store.upsertQueue('acct', '222', { stars: 3, updatedAt: rig.clock.now, deviceId: 'd1' }, QS2Sync.QUEUE_CAP);
        }
      }
      return { status: 200, body: { ratings: [], accepted: 1, rejected: [] } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  await rig.engine.handleStorageChanged({ [STARS]: { newValue: 4 } });
  await rig.engine.drain();
  assert.equal(posts, 2);
  assert.deepEqual(await rig.store.getQueue('acct'), {});
});

test('pull clamps future updatedAt to receive time (clamped LWW)', async function () {
  let records = [];
  const rig = createRig({
    fetch: async function () { return { status: 200, body: { ratings: records } }; },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.store.setMeta('acct', '111', { updatedAt: rig.clock.now - 1000, deviceId: 'd1', syncedAt: null });
  records = [{ gameId: '111', stars: 4.5, updatedAt: rig.clock.now + 3600000, deviceId: 'srv' }];
  const res = await rig.engine.pull();
  assert.equal(res.ok, true);
  assert.equal(await rig.store.getStars('acct', '111'), 4.5);
  assert.equal((await rig.store.getMeta('acct', '111')).updatedAt, rig.clock.now);
});

test('pull applies a pulled tombstone (stars 0) over an older local rating', async function () {
  const rig = createRig({
    fetch: async function () {
      return { status: 200, body: { ratings: [{ gameId: '111', stars: 0, updatedAt: rig.clock.now, deviceId: 'srv' }] } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.store.apply('acct', '111', 4, { updatedAt: rig.clock.now - 1000, deviceId: 'd1', syncedAt: rig.clock.now - 1000 });
  const res = await rig.engine.pull();
  assert.equal(res.ok, true);
  // A tombstone removes the stars key (absent = no rating) and must not re-queue.
  assert.equal(await rig.store.getStars('acct', '111'), undefined);
  assert.deepEqual(await rig.store.getQueue('acct'), {});
  assert.equal((await rig.store.getMeta('acct', '111')).updatedAt, rig.clock.now);
});

test('pull re-queues a newer local rating that is missing from the queue', async function () {
  const rig = createRig({
    fetch: async function () {
      return { status: 200, body: { ratings: [{ gameId: '111', stars: 3, updatedAt: rig.clock.now - 5000, deviceId: 'srv' }] } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  // Local row is newer than the server copy but was never queued (lost queue /
  // already drained): the pull must re-queue it instead of dropping it.
  await rig.store.apply('acct', '111', 4.5, { updatedAt: rig.clock.now - 1000, deviceId: 'd1', syncedAt: null });
  await rig.engine.pull();
  assert.deepEqual((await rig.store.getQueue('acct'))['111'],
    { stars: 4.5, updatedAt: rig.clock.now - 1000, deviceId: 'd1' });
});

test('pull uses since=serverAt, and a full pull after the retention gap', async function () {
  const urls = [];
  const rig = createRig({
    fetch: async function (call) { urls.push(call.url); return { status: 200, body: { ratings: [] } }; },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  // A local capture keeps the incremental path: an empty account always
  // triggers the full-pull safety override.
  await rig.seed({ 'bgd_qs_stars_acct_1': 4 });
  await rig.store.setLastPullMeta('acct', rig.clock.now - 91 * 24 * 3600 * 1000, rig.clock.now - 91 * 24 * 3600 * 1000);
  await rig.engine.pull();
  assert.equal(urls.length, 1);
  assert.equal(urls[0].indexOf('since='), -1);
  urls.length = 0;
  await rig.store.setLastPullMeta('acct', rig.clock.now - 3600 * 1000, rig.clock.now - 3600 * 1000);
  await rig.engine.pull();
  assert.equal(urls.length, 1);
  const since = Number(/since=(\d+)/.exec(urls[0])[1]);
  assert.equal(since, rig.clock.now - 3600 * 1000 - QS2Sync.CLOCK_SKEW_MS);
});

test('pull anchors the watermark on serverNow, not the client clock', async function () {
  const urls = [];
  // Server clock is 10 minutes behind the client clock.
  const SKEW_MS = 10 * 60 * 1000;
  const rig = createRig({
    fetch: async function (call) {
      urls.push(call.url);
      return { status: 200, body: { ratings: [], serverNow: rig.clock.now - SKEW_MS } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  // A local capture keeps the incremental `since=` path (the empty-account
  // override would otherwise force a full pull).
  await rig.seed({ 'bgd_qs_stars_acct_1': 4 });
  const serverNowAtFirstPull = rig.clock.now - SKEW_MS;
  await rig.engine.pull();
  urls.length = 0;
  // The client clock advances 3 minutes; a client-anchored watermark would
  // skip every record the server received in that window.
  rig.clock.now += 3 * 60 * 1000;
  await rig.engine.pull();
  assert.equal(urls.length, 1);
  const since = Number(/since=(\d+)/.exec(urls[0])[1]);
  assert.equal(since, serverNowAtFirstPull - QS2Sync.CLOCK_SKEW_MS);
  assert.ok(since < rig.clock.now - 5 * 60 * 1000, 'since stays on the server frame');
});

test('lastPullAt is per account, not global', async function () {
  const urls = [];
  const rig = createRig({
    fetch: async function (call) { urls.push(call.url); return { status: 200, body: { ratings: [] } }; },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct1', { deviceId: 'd1' });
  await rig.bind('acct2', { deviceId: 'd2' });
  // acct1 has local data and a watermark; acct2 is empty. The first pull is a
  // full reconciliation for both accounts (the bounded full-reconcile baseline
  // is empty), so neither carries since= yet.
  await rig.seed({ 'bgd_qs_stars_acct1_1': 4 });
  await rig.store.setLastPullMeta('acct1', rig.clock.now - 3600 * 1000, rig.clock.now - 3600 * 1000);
  await rig.engine.pull();
  let pulls = urls.filter(function (u) { return u.indexOf('/v1/ratings') >= 0; });
  assert.equal(pulls.length, 2);
  assert.equal(pulls[0].indexOf('since='), -1, 'acct1 first pull is a full reconciliation');
  assert.equal(pulls[1].indexOf('since='), -1, 'acct2 empty: full pull');
  // The second pull: acct1's watermark now drives an incremental pull, while
  // acct2 stays empty and keeps taking the full-pull path.
  urls.length = 0;
  await rig.engine.pull();
  pulls = urls.filter(function (u) { return u.indexOf('/v1/ratings') >= 0; });
  assert.equal(pulls.length, 2);
  assert.ok(pulls[0].indexOf('since=') >= 0, 'acct1 has a watermark');
  assert.equal(pulls[1].indexOf('since='), -1, 'acct2 never pulled: full pull');
  assert.equal(await rig.store.getLastPullAt('acct1'), rig.clock.now);
  assert.equal(await rig.store.getLastPullAt('acct2'), rig.clock.now);
});

test('a behind-watermark rerating survives incremental pulls and is fixed by the full reconciliation', async function () {
  // The user's histogram bug: the server rerates game 111 from 4.75 to 4.5, but
  // the new record's received_at sits behind the pull watermark, so incremental
  // since= pulls skip it and the stale local capture keeps counting forever.
  // Only the bounded full reconciliation re-fetches the whole server set and
  // lets the merge overwrite the divergent local value.
  let serveOnFullOnly = false;
  const rig = createRig({
    fetch: async function (call) {
      const isFull = call.url.indexOf('since=') === -1;
      let ratings = [];
      if (serveOnFullOnly) {
        // The rerated record is behind the watermark: only a full pull sees it.
        if (isFull) ratings = [{ gameId: '111', stars: 4.5, updatedAt: rig.clock.now, deviceId: 'srv' }];
      } else {
        // Before the rerate lands the server holds the same value as local.
        ratings = [{ gameId: '111', stars: 4.75, updatedAt: rig.clock.now - 60000, deviceId: 'd1' }];
      }
      return { status: 200, body: { ratings: ratings, serverNow: rig.clock.now } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  // Stale local capture: synced (server once held it) at 4.75.
  await rig.store.apply('acct', '111', 4.75, { updatedAt: rig.clock.now - 60000, deviceId: 'd1', syncedAt: rig.clock.now - 60000 });
  // First pull is a full reconciliation: the server holds 4.75 too, so nothing
  // changes and the capture is not retired. This establishes the watermark and
  // the full-reconcile baseline.
  await rig.engine.pull();
  assert.equal(await rig.store.getStars('acct', '111'), 4.75);
  // The server rerates to 4.5, but the new record is behind the watermark.
  serveOnFullOnly = true;
  // An incremental pull inside the reconcile interval skips the behind-watermark
  // record and leaves the stale local capture untouched.
  await rig.engine.pull();
  assert.equal(await rig.store.getStars('acct', '111'), 4.75, 'incremental pull skips the behind-watermark rerate');
  // Once the reconcile interval elapses, the full reconciliation re-fetches the
  // whole server set, delivers the rerate, and overwrites the stale value.
  rig.clock.now += QS2Sync.FULL_RECONCILE_INTERVAL_MS + 1000;
  await rig.engine.pull();
  assert.equal(await rig.store.getStars('acct', '111'), 4.5, 'full reconciliation overwrites the stale local capture');
});

test('full reconciliation retires a synced local capture the server no longer holds', async function () {
  const rig = createRig({
    fetch: async function () { return { status: 200, body: { ratings: [], serverNow: rig.clock.now } }; },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  // A synced capture (server once held it) for game 111 at 4.75.
  await rig.store.apply('acct', '111', 4.75, { updatedAt: rig.clock.now - 10000, deviceId: 'd1', syncedAt: rig.clock.now - 10000 });
  // The server holds nothing for game 111.
  await rig.engine.pull();
  // The full reconciliation retired the synced capture the server dropped.
  assert.equal(await rig.store.getStars('acct', '111'), undefined);
  // It must not be re-queued: the server state is authoritative now.
  assert.deepEqual(await rig.store.getQueue('acct'), {});
});

test('clock-skewed local edits are not re-queued on every pull', async function () {
  // Client clock 60 s ahead of the server clock.
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'POST') return { status: 200, body: { accepted: 1, rejected: [] } };
      return {
        status: 200,
        body: {
          ratings: [{ gameId: '111', stars: 4, updatedAt: rig.clock.now - 60000, deviceId: 'd1' }],
          serverNow: rig.clock.now - 60000,
        },
      };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  await rig.engine.handleStorageChanged({ [STARS]: { newValue: 4 } });
  await rig.engine.drain();
  assert.equal(postCalls(rig).length, 1);
  await rig.engine.pull();
  await rig.engine.pull();
  assert.equal(postCalls(rig).length, 1, 'no re-push storm');
  assert.deepEqual(await rig.store.getQueue('acct'), {}, 'no re-queue storm');
});

test('disableSync stops the next push batch mid-drain', async function () {
  let posts = 0;
  let releaseFirst;
  const firstGate = new Promise(function (r) { releaseFirst = r; });
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'POST') {
        posts++;
        if (posts === 1) await firstGate;
        return { status: 200, body: { accepted: 1, rejected: [] } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  for (let i = 1; i <= 501; i++) {
    await rig.store.upsertQueue('acct', String(i), { stars: 4, updatedAt: rig.clock.now, deviceId: 'd1' }, QS2Sync.QUEUE_CAP);
  }
  const running = rig.engine.drain();
  for (let i = 0; i < 1000 && posts < 1; i++) await new Promise(function (r) { setImmediate(r); });
  rig.engine.disableSync();
  releaseFirst();
  await running;
  assert.equal(posts, 1, 'the second batch must not go out');
  const queue = await rig.store.getQueue('acct');
  assert.equal(Object.keys(queue).length, 1, 'unsent entries stay queued (block-never-drop)');
});

test('revoked device clears the binding and degrades instead of retrying', async function () {
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'POST') return { status: 401, body: { error: 'revoked_device' } };
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  await rig.engine.handleStorageChanged({ [STARS]: { newValue: 4 } });
  const res = await rig.engine.drain();
  assert.equal(res.ok, true, 'degraded, not failed');
  assert.equal(res.revoked, true);
  assert.equal(await rig.store.getDevice('acct'), null);
  assert.equal(await rig.store.getActiveAccount(), null);
  assert.equal(rig.engine.getState(), 'unbound');
  assert.equal((await rig.store.getSettings()).lastError, 'device_revoked');
  assert.equal(Object.keys(await rig.store.getQueue('acct')).length, 1, 'queue entries survive');
});

test('mode refresh owns the engine lifecycle: sync arms, local disables', async function () {
  const rig = createRig();
  await rig.bind('acct', { deviceId: 'd1' });
  // The storage write lands first (as chrome.storage would), then the event.
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.engine.handleStorageChanged({
    [rig.QS2Store.SETTINGS_KEY]: { oldValue: { storageMode: 'local' }, newValue: { storageMode: 'sync' } },
  });
  assert.equal(rig.engine.getState(), 'idle');
  assert.ok(rig.chrome._alarmCalls.active[QS2Sync.PULL_ALARM], 'sync mode re-arms the pull alarm');
  await rig.store.updateSettings({ storageMode: 'local' });
  await rig.engine.handleStorageChanged({
    [rig.QS2Store.SETTINGS_KEY]: { oldValue: { storageMode: 'sync' }, newValue: { storageMode: 'local' } },
  });
  assert.equal(rig.engine.getState(), 'disabled');
  assert.equal(rig.chrome._alarmCalls.active[QS2Sync.PULL_ALARM], undefined);
});

test('operation completion re-derives state without re-arming the mode', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  assert.equal(rig.engine.getState(), 'idle');
  // A revocation clears the binding; the mode alarm is not the operation's job.
  rig.chrome.alarms.clear(QS2Sync.PULL_ALARM);
  await rig.store.clearDevice('acct');
  await rig.engine.refreshState();
  assert.equal(rig.engine.getState(), 'unbound', 're-derived from storage, not left idle/pushing');
  assert.equal(rig.chrome._alarmCalls.active[QS2Sync.PULL_ALARM], undefined,
    'the completion path does not recreate the mode alarm');
});

test('a revoked device during pull clears the binding and leaves the engine unbound', async function () {
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'GET' && call.url.indexOf('/v1/ratings') >= 0) {
        return { status: 401, body: { error: 'revoked_device' } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  const res = await rig.engine.pull();
  assert.equal(res.ok, true, 'degraded, not failed');
  assert.equal(await rig.store.getDevice('acct'), null);
  assert.equal(await rig.store.getActiveAccount(), null);
  assert.equal(rig.engine.getState(), 'unbound');
  assert.equal((await rig.store.getSettings()).lastError, 'device_revoked');
});

test('revoking one of two devices re-derives idle from the remaining binding', async function () {
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'GET' && call.headers['X-QS-Device'] === 'd1') {
        return { status: 401, body: { error: 'revoked_device' } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.store.setDevice('other', {
    userId: 2, username: 'other', deviceId: 'd2', serverUrl: 'http://localhost:8787', boundAt: rig.clock.now,
  });
  await rig.engine.refreshMode();
  await rig.engine.pull();
  assert.equal(await rig.store.getDevice('acct'), null);
  assert.ok(await rig.store.getDevice('other'));
  assert.equal(rig.engine.getState(), 'idle');
});

test('pull records lastError when the 100k page guard truncates', async function () {
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'GET' && call.url.indexOf('/v1/ratings') >= 0) {
        return { status: 200, body: { ratings: [], cursor: '1', more: true } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  const res = await rig.engine.pull();
  assert.equal(res.ok, false);
  assert.equal((await rig.store.getSettings()).lastError, 'ratings_guard');
});

test('malformed successful ratings pages fail without advancing the pull watermark', async function () {
  const malformed = [null, { ratings: 'not-an-array' }, { more: true, cursor: 'next' }, { ratings: [], more: true, cursor: '' }];
  for (const body of malformed) {
    const rig = createRig({
      fetch: async function () { return { status: 200, body: body }; },
    });
    await rig.store.updateSettings({ storageMode: 'sync' });
    await rig.bind('acct', { deviceId: 'd1' });
    await rig.seed({ 'bgd_qs_stars_acct_111': 3.5 });
    const serverAt = rig.clock.now - 1000;
    await rig.store.setLastPullMeta('acct', serverAt, rig.clock.now);
    const res = await rig.engine.pull();
    assert.equal(res.ok, false);
    assert.equal(await rig.store.getStars('acct', '111'), 3.5, 'guard applies no ratings');
    assert.deepEqual(await rig.store.getLastPullMeta('acct'), {
      serverAt: serverAt,
      wallAt: rig.clock.now,
    });
    assert.equal((await rig.store.getSettings()).lastError, 'ratings_guard');
  }
});

test('an exact LWW tie with different values applies the server value', async function () {
  const rig = createRig({
    fetch: async function () {
      return {
        status: 200,
        body: { ratings: [{ gameId: '111', stars: 4, updatedAt: rig.clock.now, deviceId: 'd1' }] },
      };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.store.apply('acct', '111', 3, {
    updatedAt: rig.clock.now, deviceId: 'd1', syncedAt: rig.clock.now,
  });
  await rig.engine.pull();
  assert.equal(await rig.store.getStars('acct', '111'), 4);
});

test('an exact LWW tie does not resurrect a tombstoned capture', async function () {
  const rig = createRig({
    fetch: async function () {
      return {
        status: 200,
        body: { ratings: [{ gameId: '111', stars: 4, updatedAt: rig.clock.now, deviceId: 'd1' }] },
      };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  // A site-side deletion landed as a tombstone carrying the same stamp as the
  // server copy: the tie must keep the deletion instead of re-populating it.
  await rig.store.apply('acct', '111', 0, {
    updatedAt: rig.clock.now, deviceId: 'd1', syncedAt: null,
  });
  await rig.engine.pull();
  assert.equal(await rig.store.getStars('acct', '111'), undefined);
  assert.deepEqual(await rig.store.getMeta('acct', '111'), {
    updatedAt: rig.clock.now, deviceId: 'd1', syncedAt: null,
  });
});

test('revoked migration clears its binding without scheduling a drain', async function () {
  const rig = createRig({
    fetch: async function () { return { status: 401, body: { error: 'revoked_device' } }; },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.enableSync();
  assert.equal(await rig.store.getDevice('acct'), null);
  assert.equal(rig.engine.getState(), 'unbound');
  assert.equal(rig.timers.size(), 0);
});

test('pull queue_full is not cleared by the same successful pull', async function () {
  const rig = createRig({
    fetch: async function () {
      return {
        status: 200,
        body: { ratings: [{ gameId: '111', stars: 4, updatedAt: rig.clock.now, deviceId: 'srv' }] },
      };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.store.apply('acct', '111', 3, {
    updatedAt: rig.clock.now + 1000, deviceId: 'd1', syncedAt: null,
  });
  const queue = {};
  for (let i = 0; i < QS2Sync.QUEUE_CAP; i++) {
    queue[String(i + 1000)] = { stars: 1, updatedAt: 1, deviceId: 'd1' };
  }
  await rig.seed({ [rig.QS2Store.queueKey('acct')]: queue });
  await rig.engine.pull();
  assert.equal((await rig.store.getSettings()).lastError, 'queue_full');
});

test('successful pushes preserve a pull error and dead entries remain visible as an error', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  await rig.store.upsertQueue('acct', '111', {
    stars: 4, updatedAt: rig.clock.now, deviceId: 'd1',
  }, QS2Sync.QUEUE_CAP);
  await rig.store.setLastError('ratings_guard');
  await rig.engine.drain();
  assert.equal((await rig.store.getSettings()).lastError, 'ratings_guard');

  await rig.seed({
    [rig.QS2Store.queueKey('acct')]: {
      '222': { stars: 2, updatedAt: rig.clock.now, deviceId: 'd1', dead: true, lastError: 'invalid_updated_at' },
    },
  });
  await rig.store.setLastError(null);
  await rig.engine.drain();
  assert.equal((await rig.store.getSettings()).lastError, 'push_rejected: invalid_updated_at');
});

test('server failures arm durable pull retry and keep pull and push timers separate', async function () {
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'GET') return { status: 503, body: { error: 'server_down' } };
      return { status: 200, body: { accepted: 0, rejected: [{ gameId: '111', reason: 'invalid_updated_at' }] } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  await rig.store.upsertQueue('acct', '111', {
    stars: 4, updatedAt: rig.clock.now, deviceId: 'd1',
  }, QS2Sync.QUEUE_CAP);

  await rig.engine.pull();
  assert.ok(rig.chrome._alarmCalls.active[QS2Sync.RETRY_ALARM]);
  await rig.engine.drain();
  assert.equal(rig.timers.size(), 2);

  const postsBeforeRetry = postCalls(rig).length;
  await rig.engine.handleAlarm({ name: QS2Sync.RETRY_ALARM });
  assert.equal(postCalls(rig).length, postsBeforeRetry, 'a failed pull does not start a push');
});

test('share reconciliation keeps failed PATCH visible and clears revoked bindings', async function () {
  const failedPatch = createRig({
    fetch: async function (call) {
      if (call.method === 'PATCH') return { status: 500, body: { error: 'share_write_failed' } };
      return { status: 200, body: { ratings: [] } };
    },
  });
  await failedPatch.store.updateSettings({ storageMode: 'sync' });
  await failedPatch.bind('acct', { deviceId: 'd1' });
  await failedPatch.store.setSharePushPending(true);
  await failedPatch.engine.refreshMode();
  await failedPatch.engine.handleAlarm({ name: QS2Sync.PULL_ALARM });
  assert.equal(await failedPatch.store.getSharePushPending(), true);
  assert.equal((await failedPatch.store.getSettings()).lastError, 'share_write_failed');

  const revokedPatch = createRig({
    fetch: async function (call) {
      if (call.method === 'PATCH') return { status: 401, body: { error: 'revoked_device' } };
      return { status: 200, body: { ratings: [] } };
    },
  });
  await revokedPatch.store.updateSettings({ storageMode: 'sync' });
  await revokedPatch.bind('acct', { deviceId: 'd1' });
  await revokedPatch.store.setSharePushPending(true);
  await revokedPatch.engine.refreshMode();
  await revokedPatch.engine.handleAlarm({ name: QS2Sync.PULL_ALARM });
  assert.equal(await revokedPatch.store.getDevice('acct'), null);
  assert.equal((await revokedPatch.store.getSettings()).lastError, 'device_revoked');
});

test('Retry-After is capped and requests explicitly omit credentials', async function () {
  assert.equal(QS2Sync.parseRetryAfter({ 'Retry-After': '999999999' }), QS2Sync.BACKOFF_MAX_MS);
  const options = {};
  await QS2Sync.fetchJson('https://sync.example', '/v1/me', {
    fetchImpl: async function (_url, opts) {
      Object.assign(options, opts);
      return {
        status: 200, ok: true, headers: {},
        text: async function () { return '{}'; },
      };
    },
  });
  assert.equal(options.credentials, 'omit');
});

test('enableSync does not repeat the full pull right after migration', async function () {
  let ratingsGets = 0;
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'GET' && call.url.indexOf('/v1/ratings') >= 0) ratingsGets++;
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.seed({ 'bgd_qs_stars_acct_222': 2.75 });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.enableSync();
  assert.equal(ratingsGets, 1);
  // Already migrated: the normal pull path runs again.
  await rig.engine.enableSync();
  assert.equal(ratingsGets, 2);
});

test('migration is server-wins, queues local-only values, and skips the pull once migrated', async function () {
  const serverRecords = [{ gameId: '111', stars: 4.25, updatedAt: 500, deviceId: 'srv' }];
  const rig = createRig({
    fetch: async function () { return { status: 200, body: { ratings: serverRecords } }; },
  });
  await rig.seed({ 'bgd_qs_stars_acct_111': 3.5, 'bgd_qs_stars_acct_222': 2.75 });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();

  const first = await rig.engine.migrateIfNeeded('acct');
  assert.equal(first.ok, true);
  // Server wins for game 111 even though local capture had a value.
  assert.equal(await rig.store.getStars('acct', '111'), 4.25);
  assert.equal((await rig.store.getMeta('acct', '111')).updatedAt, 500);
  // Local-only game 222 is kept and enqueued with a real migration timestamp
  // (updatedAt 0 would be rejected by the server forever).
  assert.equal(await rig.store.getStars('acct', '222'), 2.75);
  assert.equal((await rig.store.getMeta('acct', '222')).updatedAt, rig.clock.now);
  const queue = await rig.store.getQueue('acct');
  assert.deepEqual(queue['222'], { stars: 2.75, updatedAt: rig.clock.now, deviceId: 'd1' });
  assert.equal(queue['111'], undefined);
  assert.equal(await rig.store.isMigrated('acct'), true);

  // 2.6.1 contract change: the skip path no longer returns bare. It skips
  // the pull/merge (zero fetches, unchanged) but runs the local-only
  // re-queue sweep; here nothing is unpushed-but-unqueued, so requeued 0
  // and the already-queued 222 entry is untouched.
  const callsBefore = rig.fetchFn.calls.length;
  const second = await rig.engine.migrateIfNeeded('acct');
  assert.deepEqual(second, { skipped: 'migrated', requeued: 0 });
  assert.equal(rig.fetchFn.calls.length, callsBefore);
  assert.deepEqual((await rig.store.getQueue('acct'))['222'],
    { stars: 2.75, updatedAt: rig.clock.now, deviceId: 'd1' });
});

const STARS222 = 'bgd_qs_stars_acct_222';

async function migratedRig(serverRecords) {
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'POST') return { status: 200, body: { accepted: 1, rejected: [] } };
      return { status: 200, body: { ratings: serverRecords } };
    },
  });
  await rig.seed({ 'bgd_qs_stars_acct_111': 3.5, [STARS222]: 2.75 });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  const res = await rig.engine.migrateIfNeeded('acct');
  assert.equal(res.ok, true);
  await rig.engine.drain(); // pushes 222; stamps syncedAt on acceptance
  assert.deepEqual(await rig.store.getQueue('acct'), {});
  return rig;
}

test('post-migration: a local-mode edit is re-queued by the skip-path sweep and pushed', async function () {
  const rig = await migratedRig([{ gameId: '111', stars: 4.25, updatedAt: 500, deviceId: 'srv' }]);
  assert.ok((await rig.store.getMeta('acct', '222')).syncedAt > 0, 'drain stamped syncedAt');

  // Switch to local and edit: meta stamped (syncedAt null), nothing queued.
  rig.clock.now += 1000;
  await rig.store.updateSettings({ storageMode: 'local' });
  await rig.seed({ [STARS222]: 4.5 });
  await rig.engine.handleStorageChanged({ [STARS222]: { oldValue: 2.75, newValue: 4.5 } });
  assert.deepEqual(await rig.store.getQueue('acct'), {});
  const meta = await rig.store.getMeta('acct', '222');
  assert.equal(meta.syncedAt, null);
  assert.equal(meta.updatedAt, rig.clock.now);

  // Back to sync: the older server record for 111's sibling never re-enters
  // via pull (since-watermark), so the sweep is what re-queues 222 - with
  // the meta stamp, and with zero fetches.
  await rig.store.updateSettings({ storageMode: 'sync' });
  const callsBefore = rig.fetchFn.calls.length;
  const res = await rig.engine.migrateIfNeeded('acct');
  assert.deepEqual(res, { skipped: 'migrated', requeued: 1 });
  assert.equal(rig.fetchFn.calls.length, callsBefore);
  assert.deepEqual((await rig.store.getQueue('acct'))['222'],
    { stars: 4.5, updatedAt: meta.updatedAt, deviceId: 'd1' });

  await rig.engine.drain();
  assert.deepEqual(await rig.store.getQueue('acct'), {});
  const pushed = JSON.parse(postCalls(rig).pop().body);
  assert.deepEqual(pushed.ratings, [{ gameId: '222', stars: 4.5, updatedAt: meta.updatedAt, deviceId: 'd1' }]);
  assert.ok((await rig.store.getMeta('acct', '222')).syncedAt > 0);

  // Already pushed and syncedAt-stamped: the sweep must not re-queue it.
  const again = await rig.engine.migrateIfNeeded('acct');
  assert.deepEqual(again, { skipped: 'migrated', requeued: 0 });
  assert.deepEqual(await rig.store.getQueue('acct'), {});
});

test('post-migration: a local-mode clear re-queues as a tombstone on re-enable', async function () {
  const rig = await migratedRig([]);
  rig.clock.now += 1000;
  await rig.store.updateSettings({ storageMode: 'local' });
  await new Promise(function (resolve) { rig.chrome.storage.local.remove([STARS222], resolve); });
  await rig.engine.handleStorageChanged({ [STARS222]: { oldValue: 2.75 } });
  assert.equal(await rig.store.getStars('acct', '222'), undefined);
  assert.deepEqual(await rig.store.getQueue('acct'), {});
  const meta = await rig.store.getMeta('acct', '222');
  assert.equal(meta.syncedAt, null);

  await rig.store.updateSettings({ storageMode: 'sync' });
  const res = await rig.engine.migrateIfNeeded('acct');
  assert.deepEqual(res, { skipped: 'migrated', requeued: 1 });
  assert.deepEqual((await rig.store.getQueue('acct'))['222'],
    { stars: 0, updatedAt: meta.updatedAt, deviceId: 'd1' });

  await rig.engine.drain();
  const pushed = JSON.parse(postCalls(rig).pop().body);
  assert.deepEqual(pushed.ratings, [{ gameId: '222', stars: 0, updatedAt: meta.updatedAt, deviceId: 'd1' }],
    'the tombstone reaches the server instead of leaving the server copy alive');
});

test('post-migration sweep: queue_full stamps nothing and retries on the next pass', async function () {
  const rig = await migratedRig([]);
  const full = {};
  for (let i = 0; i < QS2Sync.QUEUE_CAP; i++) full[String(100000 + i)] = { stars: 1, updatedAt: 1, deviceId: 'd1' };
  await rig.seed({ [rig.QS2Store.queueKey('acct')]: full });

  rig.clock.now += 1000;
  await rig.store.updateSettings({ storageMode: 'local' });
  await rig.seed({ [STARS222]: 4 });
  await rig.engine.handleStorageChanged({ [STARS222]: { oldValue: 2.75, newValue: 4 } });
  await rig.store.updateSettings({ storageMode: 'sync' });

  const res = await rig.engine.migrateIfNeeded('acct');
  assert.deepEqual(res, { ok: false, reason: 'queue_full' });
  assert.equal((await rig.store.getQueue('acct'))['222'], undefined);
  assert.equal((await rig.store.getMeta('acct', '222')).syncedAt, null,
    'nothing stamped on queue_full, so the next pass retries');
  assert.equal((await rig.store.getSettings()).lastError, 'queue_full');

  await rig.seed({ [rig.QS2Store.queueKey('acct')]: {} }); // space freed
  const retry = await rig.engine.migrateIfNeeded('acct');
  assert.deepEqual(retry, { skipped: 'migrated', requeued: 1 });
  assert.equal((await rig.store.getQueue('acct'))['222'].stars, 4);
});

test('migration queues an absent-capture clear as a tombstone', async function () {
  const rig = createRig({
    fetch: async function () {
      return {
        status: 200,
        body: {
          ratings: [{ gameId: '111', stars: 4, updatedAt: 500, deviceId: 'srv' }],
          serverNow: 500,
        },
      };
    },
  });
  // A local-mode clear: no capture key, only a meta with syncedAt null and a
  // stamp newer than the server copy.
  await rig.seed({
    [rig.QS2Store.metaKey('acct', '111')]: { updatedAt: 1000, deviceId: 'd1', syncedAt: null },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  const res = await rig.engine.migrateIfNeeded('acct');
  assert.equal(res.ok, true);
  assert.deepEqual((await rig.store.getQueue('acct'))['111'],
    { stars: 0, updatedAt: 1000, deviceId: 'd1' });
});

test('migration stays unmarked when a local-newer re-queue hits queue_full', async function () {
  const rig = createRig({
    fetch: async function () {
      return {
        status: 200,
        body: { ratings: [{ gameId: '111', stars: 2, updatedAt: 500, deviceId: 'srv' }] },
      };
    },
  });
  // A newer local rating with no queue entry: mergeRecord tries to re-queue it.
  await rig.seed({ 'bgd_qs_stars_acct_111': 4 });
  await rig.store.setMeta('acct', '111', { updatedAt: 1000, deviceId: 'd1', syncedAt: null });
  const full = {};
  for (let i = 0; i < QS2Sync.QUEUE_CAP; i++) full[String(100000 + i)] = { stars: 1, updatedAt: 1, deviceId: 'd1' };
  await rig.seed({ [rig.QS2Store.queueKey('acct')]: full });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  const res = await rig.engine.migrateIfNeeded('acct');
  assert.deepEqual(res, { ok: false, reason: 'queue_full' });
  assert.equal(await rig.store.isMigrated('acct'), false, 'the next pass retries');
  assert.equal((await rig.store.getSettings()).lastError, 'queue_full');
});

test('migration clamps merged stamps against the server clock', async function () {
  const serverNow = Date.UTC(2026, 11, 11, 12, 0, 0);
  const rig = createRig({
    now: serverNow - 10 * 60 * 1000, // local clock is 10 minutes behind the server
    fetch: async function () {
      return {
        status: 200,
        body: {
          ratings: [{ gameId: '111', stars: 4.5, updatedAt: serverNow + 10 * 60 * 1000, deviceId: 'srv' }],
          serverNow: serverNow,
        },
      };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.migrateIfNeeded('acct');
  assert.equal((await rig.store.getMeta('acct', '111')).updatedAt, serverNow,
    'the server frame is the ceiling, not the behind local clock');
});

test('cross-seam: migrated server-absent ratings pass the server validator', async function () {
  // The server's validation module is dependency-free Node ESM (server has
  // "type": "module"), so the extension-side test can import it directly.
  const validation = await import('../../server/src/validation.js');
  const rig = createRig({
    fetch: async function () { return { status: 200, body: { ratings: [] } }; },
  });
  await rig.seed({ 'bgd_qs_stars_acct_222': 2.75 });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  const res = await rig.engine.migrateIfNeeded('acct');
  assert.equal(res.ok, true);
  const entry = (await rig.store.getQueue('acct'))['222'];
  assert.ok(entry, 'migration queued the server-absent game');
  assert.equal(validation.isValidGameId('222'), true);
  assert.equal(validation.isValidStars(entry.stars), true);
  assert.equal(validation.isValidTimestamp(entry.updatedAt), true,
    'server rejects updatedAt 0 with invalid_updated_at');
});

test('429 honors Retry-After for the retry delay', async function () {
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'POST') {
        return { status: 429, headers: { 'Retry-After': '3' }, body: { error: 'rate_limited' } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  await rig.engine.handleStorageChanged({ [STARS]: { newValue: 4 } });
  await rig.engine.drain();
  const pending = rig.timers.pending();
  assert.ok(pending.some(function (t) { return t.ms === 3000; }), JSON.stringify(pending));
  assert.equal((await rig.store.getSettings()).lastError, 'rate_limited');
  assert.equal((await rig.store.getQueue('acct'))['111'].stars, 4);
});

test('rejected push keeps the entry with per-entry backoff and the server reason', async function () {
  let posts = 0;
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'POST') {
        posts++;
        return {
          status: 200,
          body: { accepted: 0, rejected: [{ gameId: '111', reason: 'invalid_updated_at' }] },
        };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  await rig.engine.handleStorageChanged({ [STARS]: { newValue: 4 } });
  await rig.engine.drain();
  const entry = (await rig.store.getQueue('acct'))['111'];
  assert.equal(entry.stars, 4);
  assert.equal(entry.attempts, 1);
  assert.equal(entry.lastError, 'invalid_updated_at');
  assert.equal(entry.retryAt, rig.clock.now + 1000);
  assert.equal((await rig.store.getSettings()).lastError, 'push_rejected: invalid_updated_at');
  assert.ok(rig.timers.pending().some(function (t) { return t.ms === 1000; }));

  // Backoff doubles per attempt and stops after the bounded attempt count:
  // the entry stays queued but is marked dead instead of retrying hot. The
  // clock must advance past each retryAt for the timer to push again.
  let guard = 0;
  while (rig.timers.size() && guard++ < 50) {
    rig.clock.now += 10 * 60 * 1000;
    await rig.timers.runNext();
  }
  assert.equal(posts, QS2Sync.PUSH_MAX_ATTEMPTS);
  const dead = (await rig.store.getQueue('acct'))['111'];
  assert.equal(dead.dead, true);
  assert.equal(dead.attempts, QS2Sync.PUSH_MAX_ATTEMPTS);
  assert.equal(dead.lastError, 'invalid_updated_at');
  await rig.engine.drain();
  assert.equal(posts, QS2Sync.PUSH_MAX_ATTEMPTS);
});

test('a stale push keeps the tombstone queued with a fresh stamp', async function () {
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'POST') {
        return { status: 200, body: { accepted: 1, rejected: [], stale: 1, serverNow: rig.clock.now } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  const entryAt = rig.clock.now - 5000;
  await rig.seed({
    [rig.QS2Store.queueKey('acct')]: {
      '111': { stars: 0, updatedAt: entryAt, deviceId: 'd1' },
    },
  });
  await rig.engine.drain();
  const entry = (await rig.store.getQueue('acct'))['111'];
  assert.ok(entry, 'the tombstone is not dropped as if written');
  assert.equal(entry.stars, 0);
  assert.equal(entry.updatedAt, rig.clock.now, 'retried with a tie-breaking stamp');
  assert.ok(entry.retryAt > rig.clock.now, 'scheduled, not retried hot');
  assert.equal(postCalls(rig).length, 1);
});

test('Legacy unscoped->scoped migration: fabricated edits for the empty account are never pushed', async function () {
  // v1.13.35 moved stars from bgd_qs_stars_<gameId> to
  // bgd_qs_stars_<account>_<gameId>; the sync listener sees both events. The
  // unscoped one is stamped and queued under the empty account, which has no
  // bound device, so it is benign bookkeeping that never reaches the server.
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  await rig.engine.handleStorageChanged({ 'bgd_qs_stars_123': { newValue: 4 } });
  const unscoped = await rig.store.getQueue('');
  assert.equal(unscoped['123'].stars, 4);
  assert.equal(unscoped['123'].updatedAt, rig.clock.now);
  await rig.engine.drain();
  assert.equal(postCalls(rig).length, 0);
  assert.equal((await rig.store.getQueue(''))['123'].stars, 4);
});

test('service-worker restart re-arms the durable retry alarm for pending backoff', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  // A previous push failure left this entry in per-entry backoff. The
  // in-memory retry timer died with the previous SW instance.
  const retryAt = rig.clock.now + 2000;
  await rig.seed({
    [rig.QS2Store.queueKey('acct')]: {
      '111': { stars: 4, updatedAt: 100, deviceId: 'd1', attempts: 1, retryAt: retryAt },
    },
  });
  const store2 = rig.QS2Store.createStore({ chrome: rig.chrome, now: function () { return rig.clock.now; } });
  const engine2 = QS2Sync.createEngine({
    store: store2,
    identity: rig.identity,
    chrome: rig.chrome,
    fetchImpl: rig.fetchFn,
    now: function () { return rig.clock.now; },
    setTimeout: rig.timers.setTimeout,
    clearTimeout: rig.timers.clearTimeout,
    random: function () { return 0.5; },
  });
  await engine2.start();
  const alarm = rig.chrome._alarmCalls.active[QS2Sync.RETRY_ALARM];
  assert.ok(alarm, 'one-shot retry alarm created on restart');
  assert.equal(alarm.scheduledTime, retryAt);
  // Disabling sync tears the durable wake-up down with everything else.
  engine2.disableSync();
  assert.equal(rig.chrome._alarmCalls.active[QS2Sync.RETRY_ALARM], undefined);
});

test('the durable retry alarm firing drains due entries and clears itself', async function () {
  let posts = 0;
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'POST') {
        posts++;
        if (posts === 1) {
          return { status: 200, body: { accepted: 0, rejected: [{ gameId: '111', reason: 'invalid_updated_at' }] } };
        }
      }
      return { status: 200, body: { ratings: [], accepted: 1, rejected: [] } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  await rig.engine.handleStorageChanged({ [STARS]: { newValue: 4 } });
  await rig.engine.drain();
  const entry = (await rig.store.getQueue('acct'))['111'];
  assert.ok(entry && entry.retryAt, 'entry is waiting on per-entry backoff');
  // The in-memory timer alone would be lost here; the alarm is the durable path.
  assert.ok(rig.chrome._alarmCalls.active[QS2Sync.RETRY_ALARM], 'retry alarm shadowing the timer');
  // The alarm fires after backoff: retry() pushes the due entry.
  rig.clock.now = entry.retryAt + 1;
  await rig.engine.handleAlarm({ name: QS2Sync.RETRY_ALARM });
  assert.equal(posts, 2);
  assert.deepEqual(await rig.store.getQueue('acct'), {});
  assert.equal(rig.chrome._alarmCalls.active[QS2Sync.RETRY_ALARM], undefined, 'no pending retry, no alarm');
});

test('a proof that disappears mid-drain stops the next push', async function () {
  let posts = 0;
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'POST') {
        posts++;
        if (posts === 1) {
          // A new edit lands while the first push is in flight, and the
          // proof is cleared before the next iteration.
          await rig.store.upsertQueue('acct', '222',
            { stars: 3, updatedAt: rig.clock.now, deviceId: 'd1' }, QS2Sync.QUEUE_CAP);
          await rig.store.clearProof('acct');
        }
      }
      return { status: 200, body: { ratings: [], accepted: 1, rejected: [] } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.store.setSession({ signedIn: true, username: 'acct', at: rig.clock.now });
  await rig.store.setProof({ userId: 1, username: 'acct', publicId: null, at: rig.clock.now, source: 'bind' });
  await rig.engine.refreshMode();
  await rig.engine.handleStorageChanged({ [STARS]: { newValue: 4 } });
  const res = await rig.engine.drain();
  assert.equal(res.skipped, 'unbound');
  assert.equal(posts, 1, 'the second batch is not pushed on the old authority');
  assert.ok((await rig.store.getQueue('acct'))['222'], 'the pending entry survives');
});

/* ---------------- shared constants and origin checks ---------------- */

test('shared timing constants come from keys.js', function () {
  const QS2Keys = require('../../background/keys.js');
  assert.equal(QS2Sync.TOMBSTONE_RETENTION_MS, QS2Keys.TOMBSTONE_RETENTION_MS);
  assert.equal(QS2Sync.PROOF_READ_TTL_MS, QS2Keys.PROOF_READ_TTL_MS);
  assert.equal(QS2Sync.PROOF_DEVICE_TTL_MS, QS2Keys.PROOF_DEVICE_TTL_MS);
});

test('signedRequest rejects a device whose server URL is outside the allowlist', async function () {
  const rig = createRig();
  await assert.rejects(
    rig.engine.signedRequest(
      { account: 'acct', username: 'acct', userId: 1, deviceId: 'd1', serverUrl: 'https://evil.example' },
      'GET', '/v1/ratings'),
    /invalid_server_url/);
  assert.equal(rig.fetchFn.calls.length, 0, 'no request leaves the extension');
  assert.equal((await rig.store.getSettings()).lastError, 'invalid_server_url');
});

test('a server URL with a path sends requests to its origin', async function () {
  const urls = [];
  const fetchImpl = async function (url) {
    urls.push(url);
    return { status: 200, ok: true, headers: {}, text: async function () { return '{}'; } };
  };
  await QS2Sync.fetchJson('https://sync.example/api/', '/v1/me', { fetchImpl: fetchImpl });
  assert.deepEqual(urls, ['https://sync.example/v1/me'],
    'the path is not appended to the configured base');

  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  const dev = await rig.bind('acct', { deviceId: 'd1', serverUrl: 'http://localhost:8787/api' });
  await rig.engine.signedRequest(dev, 'GET', '/v1/ratings');
  assert.equal(rig.fetchFn.calls[0].url, 'http://localhost:8787/v1/ratings',
    'the request origin matches the signed origin');
});

/* ---------------- pull pagination, clocks and races ---------------- */

test('pull treats cursor 0 as a real cursor and rejects a non-advancing one', async function () {
  const urls = [];
  let page = 0;
  const rig = createRig({
    fetch: async function (call) {
      urls.push(call.url);
      page++;
      if (page === 1) return { status: 200, body: { ratings: [], more: true, cursor: 0 } };
      return { status: 200, body: { ratings: [], more: false } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  const res = await rig.engine.pull();
  assert.equal(res.ok, true);
  assert.equal(urls.length, 2);
  assert.equal(urls[0].indexOf('cursor='), -1);
  assert.ok(urls[1].indexOf('cursor=0') >= 0, 'cursor 0 is sent, not dropped as falsy');

  let stuckPage = 0;
  const stuck = createRig({
    fetch: async function () {
      stuckPage++;
      return { status: 200, body: { ratings: [], more: true, cursor: '7' } };
    },
  });
  await stuck.store.updateSettings({ storageMode: 'sync' });
  await stuck.bind('acct', { deviceId: 'd1' });
  const stuckRes = await stuck.engine.pull();
  assert.equal(stuckRes.ok, false);
  assert.equal(stuckPage, 2, 'the repeated page is not fetched again');
  assert.equal((await stuck.store.getSettings()).lastError, 'ratings_guard');
});

test('mergeRecord re-reads a game when an edit landed after the pull preload', async function () {
  const rig = createRig({
    fetch: async function () {
      return {
        status: 200,
        body: { ratings: [{ gameId: '111', stars: 4, updatedAt: rig.clock.now, deviceId: 'srv' }] },
      };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.seed({ [STARS]: 3 });
  await rig.store.setMeta('acct', '111', { updatedAt: 100, deviceId: 'd1', syncedAt: null });
  const originalWithAccountLock = rig.store.withAccountLock;
  let armed = true;
  rig.store.withAccountLock = function (account, fn) {
    if (armed && account === 'acct') {
      armed = false;
      return (async function () {
        rig.clock.now += 10;
        // A real edit: the capture key is written, then its change event runs.
        await rig.seed({ [STARS]: 5 });
        await rig.engine.handleStorageChanged({ [STARS]: { oldValue: 3, newValue: 5 } });
        return originalWithAccountLock.call(rig.store, account, fn);
      })();
    }
    return originalWithAccountLock.call(rig.store, account, fn);
  };
  await rig.engine.pull();
  rig.store.withAccountLock = originalWithAccountLock;
  assert.equal(await rig.store.getStars('acct', '111'), 5, 'the older server value must not overwrite the edit');
  assert.equal((await rig.store.getMeta('acct', '111')).updatedAt, rig.clock.now);
});

test('a second edit during the same pull is re-read too', async function () {
  const rig = createRig({
    fetch: async function () {
      return {
        status: 200,
        body: {
          ratings: [
            { gameId: '111', stars: 4, updatedAt: rig.clock.now - 1000, deviceId: 'srv' },
            { gameId: '222', stars: 4, updatedAt: rig.clock.now - 1000, deviceId: 'srv' },
          ],
        },
      };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.seed({ 'bgd_qs_stars_acct_111': 3, 'bgd_qs_stars_acct_222': 3 });
  await rig.store.setMeta('acct', '111', { updatedAt: 100, deviceId: 'd1', syncedAt: null });
  await rig.store.setMeta('acct', '222', { updatedAt: 100, deviceId: 'd1', syncedAt: null });
  const originalWithAccountLock = rig.store.withAccountLock;
  let armed = true;
  rig.store.withAccountLock = function (account, fn) {
    if (armed && account === 'acct') {
      armed = false;
      return (async function () {
        rig.clock.now += 10;
        // Two edits land after the preload, before the first merge.
        await rig.seed({ 'bgd_qs_stars_acct_111': 5, 'bgd_qs_stars_acct_222': 5 });
        await rig.engine.handleStorageChanged({ 'bgd_qs_stars_acct_111': { oldValue: 3, newValue: 5 } });
        await rig.engine.handleStorageChanged({ 'bgd_qs_stars_acct_222': { oldValue: 3, newValue: 5 } });
        return originalWithAccountLock.call(rig.store, account, fn);
      })();
    }
    return originalWithAccountLock.call(rig.store, account, fn);
  };
  await rig.engine.pull();
  rig.store.withAccountLock = originalWithAccountLock;
  assert.equal(await rig.store.getStars('acct', '111'), 5);
  assert.equal(await rig.store.getStars('acct', '222'), 5,
    'the first re-read must not declare the second edit fresh');
});

test('a wipe between merges aborts the rest of the pull and keeps the next pull full', async function () {
  const rig = createRig({
    fetch: async function () {
      return {
        status: 200,
        body: {
          ratings: [
            { gameId: '111', stars: 4, updatedAt: rig.clock.now, deviceId: 'srv' },
            { gameId: '222', stars: 3, updatedAt: rig.clock.now, deviceId: 'srv' },
          ],
          serverNow: rig.clock.now + 1000,
        },
      };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  const originalApply = rig.store.apply;
  let wipeP = null;
  rig.store.apply = async function () {
    const result = await originalApply.apply(rig.store, arguments);
    // Start the wipe while the first merge still holds the account lock: it
    // runs between the two merges.
    if (!wipeP) wipeP = rig.store.deleteRatingsForAccount('acct');
    return result;
  };
  const res = await rig.engine.pull();
  await wipeP;
  rig.store.apply = originalApply;
  assert.equal(res.ok, true);
  assert.equal(await rig.store.getStars('acct', '222'), undefined,
    'the second record is not merged from the pre-wipe caches');
  assert.deepEqual(await rig.store.getLastPullMeta('acct'), { serverAt: 0, wallAt: 0 },
    'the watermark is not restored after the wipe');
});

test('pull clamps a future updatedAt against the server clock, not the local clock', async function () {
  const serverNow = Date.UTC(2026, 11, 11, 12, 0, 0);
  let records = [];
  const rig = createRig({
    now: serverNow - 10 * 60 * 1000, // local clock is 10 minutes behind the server
    fetch: async function () {
      return { status: 200, body: { ratings: records, serverNow: serverNow } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  records = [{ gameId: '111', stars: 4.5, updatedAt: serverNow + 10 * 60 * 1000, deviceId: 'srv' }];
  await rig.engine.pull();
  assert.equal((await rig.store.getMeta('acct', '111')).updatedAt, serverNow,
    'the server frame is the ceiling, not the behind local clock');
});

test('pull falls back to the Date header for the merge clock when serverNow is absent', async function () {
  const serverNow = Date.UTC(2026, 11, 11, 12, 0, 0);
  let records = [];
  const rig = createRig({
    now: serverNow - 10 * 60 * 1000,
    fetch: async function () {
      return {
        status: 200,
        headers: { date: new Date(serverNow).toUTCString() },
        body: { ratings: records },
      };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  records = [{ gameId: '111', stars: 4.5, updatedAt: serverNow + 10 * 60 * 1000, deviceId: 'srv' }];
  await rig.engine.pull();
  assert.equal((await rig.store.getMeta('acct', '111')).updatedAt, serverNow);
});

test('migration records the pull watermark before the migrated flag', async function () {
  const rig = createRig({
    fetch: async function () { return { status: 200, body: { ratings: [], serverNow: 7777 } }; },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  const writes = [];
  const local = rig.chrome.storage.local;
  const originalSet = local.set;
  local.set = function (items, cb) {
    writes.push(Object.keys(items));
    return originalSet(items, cb);
  };
  const res = await rig.engine.migrateIfNeeded('acct');
  local.set = originalSet;
  assert.equal(res.ok, true);
  assert.deepEqual(await rig.store.getLastPullMeta('acct'), { serverAt: 7777, wallAt: rig.clock.now });
  const pullIdx = writes.findIndex(function (keys) { return keys.indexOf(rig.QS2Store.lastPullKey('acct')) !== -1; });
  const migratedIdx = writes.findIndex(function (keys) { return keys.indexOf(rig.QS2Store.migratedKey('acct')) !== -1; });
  assert.ok(pullIdx >= 0, 'watermark written');
  assert.ok(migratedIdx > pullIdx, 'migrated flag written after the watermark');
});

/* ---------------- error ownership ---------------- */

test('a drain that frees the queue clears a queue_full recorded by the pull', async function () {
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'POST') return { status: 200, body: { accepted: 1, rejected: [] } };
      return {
        status: 200,
        body: { ratings: [{ gameId: '111', stars: 4, updatedAt: rig.clock.now, deviceId: 'srv' }] },
      };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.store.apply('acct', '111', 3, { updatedAt: rig.clock.now + 1000, deviceId: 'd1', syncedAt: null });
  const full = {};
  for (let i = 0; i < QS2Sync.QUEUE_CAP; i++) full[String(i + 1000)] = { stars: 1, updatedAt: 1, deviceId: 'd1' };
  await rig.seed({ [rig.QS2Store.queueKey('acct')]: full });
  await rig.engine.pull();
  assert.equal((await rig.store.getSettings()).lastError, 'queue_full');
  // Space frees up and the drain requeues the local edit.
  await rig.seed({ [rig.QS2Store.queueKey('acct')]: {} });
  await rig.engine.drain();
  assert.equal((await rig.store.getSettings()).lastError, null);
  assert.equal((await rig.store.getQueue('acct'))['111'].stars, 3);
});

test('a stale error with no surviving owner record is resolved by the next success', async function () {
  const rig = createRig({
    fetch: async function () { return { status: 200, body: { ratings: [] } }; },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  // A previous service worker instance recorded this; its owner map is gone.
  await rig.store.setLastError('http_503');
  const res = await rig.engine.pull();
  assert.equal(res.ok, true);
  assert.equal((await rig.store.getSettings()).lastError, null);
});

test('error ownership follows the newest record, not insertion order', async function () {
  let pullBroken = false;
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'POST') return { status: 500, body: { error: 'ratings_guard' } };
      if (pullBroken) return { status: 200, body: { ratings: [], more: true, cursor: '7' } };
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  await rig.store.upsertQueue('acct', '111',
    { stars: 4, updatedAt: rig.clock.now, deviceId: 'd1' }, QS2Sync.QUEUE_CAP);
  await rig.engine.drain(); // push records ratings_guard first
  rig.clock.now += 10;
  pullBroken = true;
  await rig.engine.pull(); // pull records the same code, newer
  pullBroken = false;
  const writes = [];
  const originalSetLastError = rig.store.setLastError;
  rig.store.setLastError = function (value) {
    writes.push(value);
    return originalSetLastError.apply(rig.store, arguments);
  };
  await rig.engine.pull(); // clean
  rig.store.setLastError = originalSetLastError;
  assert.ok(writes.indexOf(null) >= 0,
    'the newer pull record owns the error and is cleared, then the older record is restored');
});

/* ---------------- malformed input recording ---------------- */

test('a corrupt capture value is recorded as invalid_rating, not queued', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  await rig.engine.handleStorageChanged({ [STARS]: { oldValue: 3, newValue: 3.1 } });
  assert.equal((await rig.store.getSettings()).lastError, 'invalid_rating');
  assert.deepEqual(await rig.store.getQueue('acct'), {});
  assert.equal(await rig.store.getMeta('acct', '111'), null, 'no meta stamped for a rejected value');
});

test('malformed pulled records are skipped and surfaced as ratings_invalid_record', async function () {
  let bad = true;
  const rig = createRig({
    fetch: async function () {
      if (!bad) return { status: 200, body: { ratings: [] } };
      return {
        status: 200,
        body: {
          ratings: [
            { gameId: '111', stars: 4, updatedAt: rig.clock.now, deviceId: 'srv' },
            { gameId: 'not-a-game', stars: 3, updatedAt: rig.clock.now },
            { gameId: '222', stars: 9, updatedAt: rig.clock.now },
            { gameId: '333', stars: 3, updatedAt: 'bad' },
          ],
        },
      };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  const res = await rig.engine.pull();
  assert.equal(res.ok, true);
  assert.equal(await rig.store.getStars('acct', '111'), 4);
  assert.equal(await rig.store.getStars('acct', '222'), undefined);
  assert.equal((await rig.store.getSettings()).lastError, 'ratings_invalid_record');
  assert.equal(rig.engine.getState(), 'error');
  // The next clean pull clears the condition.
  bad = false;
  await rig.engine.pull();
  assert.equal((await rig.store.getSettings()).lastError, null);
});

/* ---------------- share reconciliation throttle ---------------- */

test('share reconciliation is throttled to once an hour', async function () {
  const meCalls = [];
  const rig = createRig({
    fetch: async function (call) {
      if (call.url.indexOf('/v1/me') >= 0 && call.method === 'GET') {
        meCalls.push(call);
        return { status: 200, body: { shareEnabled: true } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  await rig.engine.handleAlarm({ name: QS2Sync.PULL_ALARM });
  assert.equal(meCalls.length, 1);
  assert.equal(await rig.store.getShareCheckedAt(), rig.clock.now);
  await rig.engine.handleAlarm({ name: QS2Sync.PULL_ALARM });
  assert.equal(meCalls.length, 1, 'second alarm inside the hour is throttled');
  rig.clock.now += 60 * 60 * 1000;
  await rig.engine.handleAlarm({ name: QS2Sync.PULL_ALARM });
  assert.equal(meCalls.length, 2, 'the next hour reconciles again');
});

test('a successful share reconciliation clears its recorded error', async function () {
  let failPatch = true;
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'PATCH') {
        return failPatch
          ? { status: 500, body: { error: 'share_write_failed' } }
          : { status: 200, body: {} };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.store.setSharePushPending(true);
  await rig.engine.refreshMode();
  await rig.engine.handleAlarm({ name: QS2Sync.PULL_ALARM });
  assert.equal((await rig.store.getSettings()).lastError, 'share_write_failed');
  failPatch = false;
  await rig.engine.handleAlarm({ name: QS2Sync.PULL_ALARM });
  assert.equal(await rig.store.getSharePushPending(), false);
  assert.equal((await rig.store.getSettings()).lastError, null);
});

test('a share failure is recorded alone, not folded into the current error', async function () {
  const rig = createRig({
    fetch: async function (call) {
      if (call.method === 'PATCH') return { status: 500, body: { error: 'share_write_failed' } };
      if (call.method === 'GET') return { status: 500, body: { error: 'server_down' } };
      return { status: 200, body: { accepted: 0, rejected: [] } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.store.setSharePushPending(true);
  await rig.store.setLastError('http_503');
  await rig.engine.refreshMode();
  await rig.engine.handleAlarm({ name: QS2Sync.PULL_ALARM });
  assert.equal((await rig.store.getSettings()).lastError, 'share_write_failed',
    'the share code stays exactly queue_full-compatible, not concatenated');
});
