// Storage layer: settings defaults, V1 key parsing, apply() atomicity and the
// persisted echo marker.
'use strict';

const assert = require('node:assert/strict');
const { test } = require('./harness.js');
const { createRig } = require('./rig.js');
const QS2Store = require('../../background/v2-store.js');

test('settings default to local mode, showOthers/shareEnabled true', async function () {
  const rig = createRig();
  const settings = await rig.store.getSettings();
  assert.equal(settings.storageMode, 'local');
  assert.equal(settings.showOthers, true);
  assert.equal(settings.shareEnabled, true);
  assert.equal(settings.lastPullAt, 0);
  assert.equal(settings.lastError, null);
  assert.equal(settings.serverUrl, 'https://qs-sync.qs-sync.workers.dev');
});

test('settings patch merges and rejects junk', async function () {
  const rig = createRig();
  let settings = await rig.store.updateSettings({ storageMode: 'sync', showOthers: false });
  assert.equal(settings.storageMode, 'sync');
  assert.equal(settings.showOthers, false);
  assert.equal(settings.shareEnabled, true);
  settings = await rig.store.updateSettings({ storageMode: 'bogus', shareEnabled: false });
  assert.equal(settings.storageMode, 'sync');
  assert.equal(settings.shareEnabled, false);
  settings = await rig.store.setLastError('boom');
  assert.equal(settings.lastError, 'boom');
  await rig.store.setLastPullAt('acct', 12345);
  assert.equal(await rig.store.getLastPullAt('acct'), 12345);
  assert.equal(await rig.store.getLastPullAt('other'), 0);
});

test('parseStarsKey handles unscoped, scoped and underscore usernames', function () {
  assert.deepEqual(QS2Store.parseStarsKey('bgd_qs_stars_123'), { account: '', gameId: '123' });
  assert.deepEqual(QS2Store.parseStarsKey('bgd_qs_stars_TestUser_123'), { account: 'TestUser', gameId: '123' });
  assert.deepEqual(QS2Store.parseStarsKey('bgd_qs_stars_my_name_2_123'), { account: 'my_name_2', gameId: '123' });
  assert.equal(QS2Store.parseStarsKey('bgd_qs_log_acct_123'), null);
  assert.equal(QS2Store.parseStarsKey('bgd_qs_stars_acct_notanid'), null);
});

test('apply writes stars, meta and marker in ONE set for a value', async function () {
  const rig = createRig();
  const local = rig.chrome.storage.local;
  const calls = [];
  const originalSet = local.set;
  local.set = function (items, cb) {
    calls.push(Object.keys(items).sort());
    return originalSet(items, cb);
  };
  await rig.store.apply('acct', '111', 4.25, { updatedAt: 10, deviceId: 'd1', syncedAt: 10 });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [
    'bgd_qs2_apply_acct',
    'bgd_qs2_meta_acct_111',
    'bgd_qs_stars_acct_111',
  ].sort());
  assert.equal(await rig.store.getStars('acct', '111'), 4.25);
});

test('apply tombstone removes the V1 stars key', async function () {
  const rig = createRig();
  await rig.seed({ 'bgd_qs_stars_acct_111': 4 });
  await rig.store.apply('acct', '111', 0, { updatedAt: 20, deviceId: 'd1', syncedAt: 20 });
  assert.equal(await rig.store.getStars('acct', '111'), undefined);
  assert.equal((await rig.store.getMeta('acct', '111')).updatedAt, 20);
});

test('persisted apply marker suppresses an echo after a worker restart', async function () {
  const rig = createRig();
  await rig.store.apply('acct', '111', 4.25, { updatedAt: 10, deviceId: 'd1', syncedAt: 10 });
  // A fresh store instance sees only the persisted marker (no memory ring).
  const store2 = QS2Store.createStore({ chrome: rig.chrome, now: function () { return rig.clock.now; } });
  assert.equal(await store2.isEcho('acct', 'bgd_qs_stars_acct_111', 4.25), true);
  assert.equal(await store2.isEcho('acct', 'bgd_qs_stars_acct_111', 3), false);
});

test('startup cleanup removes a lingering 2.1-2.2 bio marker and nothing else', async function () {
  const rig = createRig();
  await rig.seed({
    [QS2Store.LEGACY_BIO_MARKER_KEY]: 'pending',
    'bgd_qs_stars_acct_111': 4,
  });
  await rig.store.removeLegacyBioMarker();
  const dump = await rig.store.get(null);
  assert.equal(dump[QS2Store.LEGACY_BIO_MARKER_KEY], undefined);
  assert.equal(dump['bgd_qs_stars_acct_111'], 4);
  // Idempotent: a second startup with no marker is a no-op, not an error.
  await rig.store.removeLegacyBioMarker();
});

test('stale apply markers do not suppress a later real edit', async function () {
  const rig = createRig();
  await rig.store.apply('acct', '111', 4.25, { updatedAt: 10, deviceId: 'd1', syncedAt: 10 });
  rig.clock.now += QS2Store.ECHO_TTL_MS + 1;
  const store2 = QS2Store.createStore({ chrome: rig.chrome, now: function () { return rig.clock.now; } });
  assert.equal(await store2.isEcho('acct', 'bgd_qs_stars_acct_111', 4.25), false);
});
