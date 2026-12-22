// Storage layer: settings defaults, capture key parsing, apply() atomicity and the
// persisted echo marker (ARCHITECTURE.md 6.1/8).
'use strict';

const assert = require('node:assert/strict');
const { test } = require('./harness.js');
const { createRig } = require('./rig.js');
const QS2Store = require('../../background/store.js');

test('settings default to local mode, showOthers/shareEnabled true', async function () {
  const rig = createRig();
  const settings = await rig.store.getSettings();
  assert.equal(settings.storageMode, 'local');
  assert.equal(settings.showOthers, true);
  assert.equal(settings.shareEnabled, true);
  assert.equal(settings.verboseDebug, false);
  assert.equal(settings.lastPullAt, 0);
  assert.equal(settings.lastError, null);
  assert.equal(settings.serverUrl, 'https://qs-sync.qs-sync.workers.dev');
});

test('settings patch keeps the verbose-debug flag across saves and reads', async function () {
  const rig = createRig();
  let settings = await rig.store.updateSettings({ verboseDebug: true });
  assert.equal(settings.verboseDebug, true);
  // The flag must survive a fresh read from storage, not just the save echo.
  const reloaded = await rig.store.getSettings();
  assert.equal(reloaded.verboseDebug, true);
  settings = await rig.store.updateSettings({ verboseDebug: false });
  assert.equal(settings.verboseDebug, false);
  // Non-boolean junk is dropped, leaving the stored value untouched.
  settings = await rig.store.updateSettings({ verboseDebug: 'yes' });
  assert.equal(settings.verboseDebug, false);
});

test('forgetScope drops every local record for one account and leaves others alone', async function () {
  const rig = createRig();
  await rig.store.apply('Alice', '111', 4, { updatedAt: 10, deviceId: null, syncedAt: null });
  await rig.store.apply('Bob', '222', 3, { updatedAt: 10, deviceId: null, syncedAt: null });
  await rig.store.setDevice('Alice', {
    userId: 1, username: 'Alice', deviceId: 'devA',
    serverUrl: 'https://qs-sync.qs-sync.workers.dev', boundAt: 1,
  });
  await rig.store.setLastPullMeta('Alice', 999, rig.clock.now);
  await rig.store.setProof({ userId: 1, publicId: null, username: 'Alice', at: 1, source: 'bind' });
  const result = await rig.store.forgetScope('Alice');
  assert.equal(result.wiped, 1);
  // Watermarks and the migrated flag are always in the removal list.
  assert.ok(result.dropped >= 2);
  const scopes = await rig.store.listScopes();
  assert.equal(scopes.length, 1);
  assert.equal(scopes[0].sid, 'Bob');
  assert.equal(scopes[0].stars, 1);
  const dev = await rig.store.getDevice('Alice');
  assert.equal(dev, null);
  assert.equal((await rig.store.get(null))[QS2Store.proofKey('alice')], undefined,
    'proof record dropped with the scope');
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
  settings = await rig.store.setLastError('another');
  assert.equal(settings.lastError, 'another');
  await rig.store.setLastPullMeta('acct', 12345, 12345);
  assert.deepEqual(await rig.store.getLastPullMeta('acct'), { serverAt: 12345, wallAt: 12345 });
  assert.deepEqual(await rig.store.getLastPullMeta('other'), { serverAt: 0, wallAt: 0 });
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

test('apply tombstone removes the capture stars key', async function () {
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

test('session widening keeps a valid sid, nulls garbage, and still drops unknown fields', async function () {
  const rig = createRig();
  await rig.store.setSession({
    username: 'Alice', signedIn: true, at: 12345, sid: 'Alice', verifiedUserId: 7, bogus: 'x',
  });
  assert.deepEqual(await rig.store.getSession(),
    { username: 'Alice', signedIn: true, at: 12345, sid: 'Alice' });
  await rig.store.setSession({ username: 'Alice', signedIn: true, at: 12346, sid: 'bad/sid' });
  assert.equal((await rig.store.getSession()).sid, null);
  await rig.store.setSession({ username: 'Alice', signedIn: true, at: 12347, sid: 42 });
  assert.equal((await rig.store.getSession()).sid, null);
  await rig.seed({ 'bgd_qs2_session': { username: 'Bob', signedIn: true, at: 9, sid: 'u:5', extra: 1 } });
  assert.deepEqual(await rig.store.getSession(),
    { username: 'Bob', signedIn: true, at: 9, sid: 'u:5' });
});

test('u:<identity> sids parse and list in isolation from bare-name prefixes', async function () {
  const rig = createRig();
  assert.deepEqual(QS2Store.parseStarsKey('bgd_qs_stars_u:5_111'), { account: 'u:5', gameId: '111' });
  assert.deepEqual(QS2Store.parseStarsKey('bgd_qs_stars_u:abcDEF0123_42'), { account: 'u:abcDEF0123', gameId: '42' });
  await rig.seed({
    'bgd_qs_stars_u:7_111': 4,
    'bgd_qs_stars_u:7_x_111': 2,
    'bgd_qs2_meta_u:7_111': { updatedAt: 1, deviceId: 'd', syncedAt: null },
    'bgd_qs2_meta_u:7_x_111': { updatedAt: 2, deviceId: 'd', syncedAt: null },
  });
  assert.deepEqual(await rig.store.listStars('u:7'), { '111': 4 });
  assert.deepEqual(Object.keys(await rig.store.listMeta('u:7')), ['111']);
});

test('registry lock: caller-holds bind inside withRegistryLock completes; internal ops compose under pending', async function () {
  const rig = createRig();
  await rig.seed({
    [QS2Store.PENDING_KEY]: {
      token: 't', username: 'Alice', deviceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      serverUrl: 'http://localhost:8787', expiresAt: rig.clock.now + 600000, createdAt: rig.clock.now,
    },
  });
  const committed = await rig.store.withPendingLock(async function () {
    return rig.store.withRegistryLock(async function () {
      const plan = await rig.store.planBind({
        verified: { userId: 7, publicId: null, username: 'Alice' },
        device: { deviceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', serverUrl: 'http://localhost:8787' },
      });
      return rig.store.commitBind(plan);
    });
  });
  assert.equal(committed.sid, 'Alice');
  assert.equal((await rig.store.getDevice('Alice')).userId, 7);
  // Internal-lock registry ops compose under the pending lock without
  // nesting registry; parks no longer exist.
  await rig.store.withPendingLock(async function () {
    const scopes = await rig.store.listScopes();
    assert.ok(Array.isArray(scopes));
  });
  assert.equal((await rig.store.listScopes()).length, 1, 'no park slots are written');
  assert.equal(typeof rig.store.parkDevice, 'undefined');
  assert.equal(typeof rig.store.listParked, 'undefined');
});

test('v2-keys exports the same constants and key strings the store re-exports', async function () {
  const QS2Keys = require('../../background/keys.js');
  const QS2Devices = require('../../background/devices.js');
  assert.equal(QS2Keys.PREFIX, 'bgd_qs2_');
  assert.equal(QS2Keys.SETTINGS_KEY, QS2Store.SETTINGS_KEY);
  // Shared timing and marker constants live in keys.js and are re-exported.
  assert.equal(QS2Keys.SCOPE_BOOT_KEY, 'bgd_qs2_registry_boot');
  assert.equal(QS2Store.SCOPE_BOOT_KEY, 'bgd_qs2_registry_boot');
  assert.equal(QS2Keys.SHARE_CHECK_KEY, 'bgd_qs2_share_checked');
  assert.equal(QS2Keys.TOMBSTONE_RETENTION_MS, 90 * 24 * 60 * 60 * 1000);
  assert.equal(QS2Keys.PROOF_READ_TTL_MS, 15 * 60 * 1000);
  assert.equal(QS2Keys.PROOF_DEVICE_TTL_MS, 60 * 1000);
  assert.equal(QS2Keys.PENDING_KEY, QS2Store.PENDING_KEY);
  assert.equal(QS2Keys.metaKey('acct', '111'), 'bgd_qs2_meta_acct_111');
  assert.equal(QS2Keys.devKey('acct'), 'bgd_qs2_dev_acct');
  assert.equal(QS2Keys.siteUserIdKey('acct'), 'bgd_qs2_siteuid_acct');
  assert.equal(QS2Store.siteUserIdKey('acct'), 'bgd_qs2_siteuid_acct');
  assert.deepEqual(QS2Keys.parseAccountKey('bgd_qs2_siteuid_acct'),
    { family: 'siteuid', account: 'acct' });
  assert.equal(QS2Keys.invalidQueueKey('acct'), 'bgd_qs2_invalid_queue_acct');
  assert.equal(QS2Keys.retiredKey('dev1'), 'bgd_qs2_retired_dev1');
  assert.deepEqual(QS2Keys.parseAccountKey('bgd_qs2_queue_acct'),
    { family: 'queue', account: 'acct' });
  assert.deepEqual(QS2Keys.parseAccountKey('bgd_qs2_invalid_queue_acct'),
    { family: 'invalid_queue', account: 'acct' });
  // The park slot and the removal signer are removed: no park APIs remain,
  // and a stale park record no longer blocks reuse.
  const rig = createRig();
  const t = rig.clock.now;
  await rig.seed({
    [rig.QS2Store.devKey('Alice')]: { userId: 7, publicId: 'P1', username: 'Alice', deviceId: 'reuse-device-id-00000000001', serverUrl: 'http://localhost:8787', boundAt: t - 1000 },
    [rig.QS2Store.scopeKey('alice')]: { sid: 'Alice', userId: 7, publicId: 'P1', username: 'Alice', at: t - 1000 },
    [rig.QS2Store.uidKey(7)]: { sid: 'Alice', userId: 7, publicId: 'P1' },
    [rig.QS2Store.pubKey('P1')]: { sid: 'Alice', userId: 7, publicId: 'P1' },
  });
  const decision = await rig.store.pickReuseDevice('Alice', 'http://localhost:8787');
  assert.equal(decision.reuse, true, 'reuse is not denied by a stale park record');
  assert.equal(typeof rig.store.parkDevice, 'undefined');
  assert.equal(typeof rig.store.listParked, 'undefined');
  assert.equal(typeof rig.store.pickRemovalSigner, 'undefined');
  assert.equal(typeof rig.store.previewCombine, 'undefined');
});

test('stale apply markers do not suppress a later real edit', async function () {
  const rig = createRig();
  await rig.store.apply('acct', '111', 4.25, { updatedAt: 10, deviceId: 'd1', syncedAt: 10 });
  rig.clock.now += QS2Store.ECHO_TTL_MS + 1;
  const store2 = QS2Store.createStore({ chrome: rig.chrome, now: function () { return rig.clock.now; } });
  assert.equal(await store2.isEcho('acct', 'bgd_qs_stars_acct_111', 4.25), false);
});

test('quota failures use a stable error and persist it in settings', async function () {
  const rig = createRig();
  const local = rig.chrome.storage.local;
  const originalGet = local.get;
  const originalSet = local.set;
  local.get = function (keys, cb) {
    setImmediate(function () { originalGet(keys, cb); });
  };
  local.set = function (items, cb) {
    if (items[QS2Store.queueKey('acct')]) {
      setImmediate(function () {
        rig.chrome.runtime.lastError = { message: 'QUOTA_BYTES quota exceeded' };
        cb();
        rig.chrome.runtime.lastError = null;
      });
      return;
    }
    return originalSet(items, cb);
  };
  await assert.rejects(rig.store.set({ [QS2Store.queueKey('acct')]: {} }), /storage_quota_exceeded/);
  assert.equal((await rig.store.getSettings()).lastError, 'storage_quota_exceeded');
});

test('device and meta reads reject corrupt data and meta writes normalize their shape', async function () {
  const rig = createRig();
  await rig.seed({
    [QS2Store.devKey('Bad')]: [],
    [QS2Store.devKey('Good')]: {
      userId: 7, username: 'Good', deviceId: 'good-device-00000000001',
      serverUrl: 'http://localhost:8787', boundAt: 1,
    },
    [QS2Store.metaKey('acct', '1')]: { updatedAt: 'bad', deviceId: {}, syncedAt: -1, extra: true },
  });
  assert.equal(await rig.store.getDevice('Bad'), null);
  assert.deepEqual((await rig.store.listDevices()).map(function (device) { return device.account; }), ['Good']);
  assert.deepEqual(await rig.store.getMeta('acct', '1'),
    { updatedAt: 0, deviceId: null, syncedAt: null });
  await rig.store.setMeta('acct', '2', 'invalid');
  assert.deepEqual(await rig.store.getMeta('acct', '2'),
    { updatedAt: 0, deviceId: null, syncedAt: null });
});

test('pending challenge records are validated and capped at fifteen minutes', async function () {
  const rig = createRig();
  await rig.store.setPending({
    token: 'challenge', username: 'Alice', deviceId: 'device-id-000000000000000001',
    serverUrl: 'https://qs-sync.qs-sync.workers.dev',
    createdAt: rig.clock.now, expiresAt: rig.clock.now + 60 * 60 * 1000,
    extra: 'dropped',
  });
  const pending = await rig.store.getPending();
  assert.equal(pending.expiresAt, rig.clock.now + 15 * 60 * 1000);
  assert.equal(pending.extra, undefined);
  await assert.rejects(rig.store.setPending({ token: 'arbitrary' }), /invalid_pending_challenge/);
  await rig.seed({ [QS2Store.PENDING_KEY]: { token: 'bad', expiresAt: rig.clock.now + 1000 } });
  assert.equal(await rig.store.getPending(), null);
  assert.equal((await rig.store.get(null))[QS2Store.PENDING_KEY], undefined);
});

test('site user id is stored per account, validated, kept on wipe and dropped on forgetScope', async function () {
  const rig = createRig();
  assert.equal(await rig.store.getSiteUserId('Alice'), null);
  assert.equal(await rig.store.setSiteUserId('Alice', 1121379), 1121379);
  assert.equal(await rig.store.setSiteUserId('Bob', '42'), 42);
  assert.equal(await rig.store.setSiteUserId('Bad', 0), null);
  assert.equal(await rig.store.setSiteUserId('Bad', 'nope'), null);
  assert.equal(await rig.store.setSiteUserId('', 5), null);
  assert.equal(await rig.store.getSiteUserId('Alice'), 1121379);
  assert.equal(await rig.store.getSiteUserId('Bad'), null);
  assert.equal(rig.chrome.storage.local._dump()['bgd_qs2_siteuid_Alice'], 1121379);

  await rig.seed({
    'bgd_qs_stars_Alice_111': 4.5,
    [QS2Store.lastPullKey('Alice')]: { serverAt: 900, wallAt: 800 },
  });
  await rig.bind('Alice', { username: 'Alice' });
  await rig.store.deleteRatingsForAccount('Alice');
  assert.equal(await rig.store.getSiteUserId('Alice'), 1121379, 'rating wipe keeps the identity anchor');

  await rig.store.forgetScope('Alice');
  assert.equal(await rig.store.getSiteUserId('Alice'), null, 'forgetScope drops the anchor');
  assert.equal(await rig.store.getSiteUserId('Bob'), 42, 'other account untouched');
  await rig.store.clearSiteUserId('Bob');
  assert.equal(await rig.store.getSiteUserId('Bob'), null);
});

test('queue reads quarantine invalid values and return only normalized entries', async function () {
  const rig = createRig();
  await rig.seed({
    [QS2Store.queueKey('acct')]: {
      '111': { stars: 4, updatedAt: 10, deviceId: 'd1', extra: 'drop' },
      '222': { stars: 3.1, updatedAt: 11, deviceId: 'd1' },
      invalid: { stars: 4, updatedAt: 12, deviceId: 'd1' },
    },
  });
  assert.deepEqual(await rig.store.getQueue('acct'),
    { '111': { stars: 4, updatedAt: 10, deviceId: 'd1' } });
  const dump = await rig.store.get(null);
  assert.equal(dump[QS2Store.queueKey('acct')]['222'], undefined);
  assert.equal(dump[QS2Store.invalidQueueKey('acct')]['222'].value.stars, 3.1);
  await rig.seed({ [QS2Store.queueKey('array')]: [{ stars: 4, updatedAt: 10, deviceId: 'd' }] });
  assert.deepEqual(await rig.store.getQueue('array'), {});
  assert.ok((await rig.store.get(null))[QS2Store.invalidQueueKey('array')].__container__);
});

test('capture star reads omit corrupt values', async function () {
  const rig = createRig();
  await rig.seed({
    'bgd_qs_stars_acct_111': 4.25,
    'bgd_qs_stars_acct_222': 3.1,
    'bgd_qs_stars_acct_333': '5',
  });
  assert.equal(await rig.store.getStars('acct', '111'), 4.25);
  assert.equal(await rig.store.getStars('acct', '222'), undefined);
  assert.deepEqual(await rig.store.listStars('acct'), { '111': 4.25 });
});

test('migration marker writes versioned state and accepts the legacy boolean', async function () {
  const rig = createRig();
  await rig.seed({ [QS2Store.migratedKey('legacy')]: true });
  assert.equal(await rig.store.isMigrated('legacy'), true);
  await rig.store.setMigrated('new');
  assert.deepEqual((await rig.store.get(null))[QS2Store.migratedKey('new')],
    { v: 1, at: rig.clock.now });
});

test('fresh bind clears migration and pull state so prior local ratings can be requeued', async function () {
  const rig = createRig();
  await rig.seed({
    'bgd_qs_stars_Alice_111': 4,
    [QS2Store.metaKey('Alice', '111')]: { updatedAt: 10, deviceId: 'old', syncedAt: 11 },
    [QS2Store.migratedKey('Alice')]: { v: 1, at: 11 },
    [QS2Store.lastPullKey('Alice')]: { serverAt: 11, wallAt: 11 },
  });
  const plan = await rig.store.planBind({
    verified: { userId: 7, publicId: null, username: 'Alice' },
    device: { deviceId: 'device-id-000000000000000001', serverUrl: 'https://qs-sync.qs-sync.workers.dev' },
  });
  assert.equal(plan.batch[QS2Store.migratedKey('Alice')], false);
  assert.equal(plan.batch[QS2Store.lastPullKey('Alice')], 0);
  await rig.store.commitBind(plan);
  assert.equal(await rig.store.isMigrated('Alice'), false);
  assert.equal(await rig.store.getLastPullAt('Alice'), 0);
});

test('dead queue entries are evicted before a full-live queue is refused', async function () {
  const rig = createRig();
  await rig.seed({
    [QS2Store.queueKey('acct')]: {
      '1': { stars: 3, updatedAt: 1, deviceId: 'd' },
      '2': { stars: 4, updatedAt: 2, deviceId: 'd' },
      '3': { stars: 0, updatedAt: 3, deviceId: 'd', dead: true },
    },
  });
  const result = await rig.store.upsertQueue('acct', '4',
    { stars: 5, updatedAt: 4, deviceId: 'd' }, 2);
  assert.deepEqual(result, { ok: false, reason: 'queue_full', size: 2 });
  assert.deepEqual(await rig.store.getQueue('acct'), {
    '1': { stars: 3, updatedAt: 1, deviceId: 'd' },
    '2': { stars: 4, updatedAt: 2, deviceId: 'd' },
  });
});

test('server URL allowlist gates device records and settings', async function () {
  const rig = createRig();
  await rig.seed({
    [QS2Store.devKey('BadOrigin')]: {
      userId: 1, username: 'BadOrigin', deviceId: 'd1', serverUrl: 'https://evil.example', boundAt: 1,
    },
    [QS2Store.devKey('Cleartext')]: {
      userId: 2, username: 'Cleartext', deviceId: 'd2', serverUrl: 'http://x', boundAt: 1,
    },
    [QS2Store.devKey('Loopback')]: {
      userId: 3, username: 'Loopback', deviceId: 'd3', serverUrl: 'http://localhost:8787', boundAt: 1,
    },
  });
  assert.equal(await rig.store.getDevice('BadOrigin'), null);
  assert.equal(await rig.store.getDevice('Cleartext'), null);
  assert.deepEqual((await rig.store.listDevices()).map(function (d) { return d.account; }), ['Loopback']);
  assert.equal(QS2Store.isAllowedServerUrl('https://qs-sync.qs-sync.workers.dev'), true);
  assert.equal(QS2Store.isAllowedServerUrl('https://any-deploy.workers.dev'), true);
  assert.equal(QS2Store.isAllowedServerUrl('http://127.0.0.1:8787'), true);
  assert.equal(QS2Store.isAllowedServerUrl('https://[::1]:8787'), true);
  assert.equal(QS2Store.isAllowedServerUrl('https://evil.example'), false);
  assert.equal(QS2Store.isAllowedServerUrl('http://x'), false);
  assert.equal(QS2Store.isAllowedServerUrl('ftp://localhost'), false);
  assert.equal(QS2Store.isAllowedServerUrl(''), false);
  assert.equal(QS2Store.isAllowedServerUrl(null), false);
  // A rejected URL is dropped by the settings normalizer, keeping the default.
  const settings = await rig.store.updateSettings({ serverUrl: 'https://evil.example' });
  assert.equal(settings.serverUrl, 'https://qs-sync.qs-sync.workers.dev');
});

test('persisted echo markers are retained until consumed or expired, not capped', async function () {
  const rig = createRig();
  for (let i = 1; i <= 20; i++) {
    await rig.store.apply('acct', String(i), 4, { updatedAt: i, deviceId: 'd', syncedAt: null });
  }
  const marker = (await rig.store.get(null))[QS2Store.applyKey('acct')];
  // The global FIFO cap is gone: a delayed echo of any retained key must still
  // be suppressible, so every marker survives until consumed or TTL-expired.
  assert.equal(marker.recent.length, 20);
  const keys = marker.recent.map(function (m) { return m.key; });
  assert.equal(keys[0], 'bgd_qs_stars_acct_1');
  assert.equal(keys[keys.length - 1], 'bgd_qs_stars_acct_20');
  // A fresh store instance reads the same retained set after a restart.
  const store2 = QS2Store.createStore({ chrome: rig.chrome, now: function () { return rig.clock.now; } });
  assert.equal(await store2.isEcho('acct', 'bgd_qs_stars_acct_20', 4), true);
  assert.equal(await store2.isEcho('acct', 'bgd_qs_stars_acct_1', 4), true);
});

test('a replayed apply keeps the newest echo marker, not the oldest', async function () {
  const rig = createRig();
  const starsKey = 'bgd_qs_stars_acct_111';
  await rig.store.apply('acct', '111', 4, { updatedAt: 1, deviceId: 'd', syncedAt: null });
  for (let i = 2; i <= 16; i++) {
    rig.clock.now += 10;
    await rig.store.apply('acct', String(i), 4, { updatedAt: i, deviceId: 'd', syncedAt: null });
  }
  rig.clock.now += 10;
  const replayAt = rig.clock.now;
  await rig.store.apply('acct', '111', 4, { updatedAt: 2, deviceId: 'd', syncedAt: null });
  const marker = (await rig.store.get(null))[QS2Store.applyKey('acct')];
  assert.equal(marker.recent.length, 16);
  const hits = marker.recent.filter(function (m) { return m.key === starsKey && m.stars === 4; });
  assert.equal(hits.length, 1, 'the replay marker survives the cap');
  assert.equal(hits[0].at, replayAt, 'and it is the freshest occurrence');
});

test('a rating wipe bumps the per-account wipe generation', async function () {
  const rig = createRig();
  await rig.seed({ 'bgd_qs_stars_acct_111': 4 });
  assert.equal(await rig.store.getWipeGeneration('acct'), 0);
  await rig.store.deleteRatingsForAccount('acct');
  assert.equal(await rig.store.getWipeGeneration('acct'), 1);
  assert.equal(rig.store.peekWipeGeneration('acct'), 1);
  await rig.store.deleteRatingsForAccount('acct');
  assert.equal(await rig.store.getWipeGeneration('acct'), 2);
  assert.equal(await rig.store.getWipeGeneration('other'), 0, 'per account');
});

test('queue merge keeps live entries pushable on equal stamps and prefers a live destination', async function () {
  const rig = createRig();
  const t = rig.clock.now;
  await rig.seed({
    [QS2Store.devKey('Alice')]: {
      userId: 7, username: 'Alice', deviceId: 'd-alice',
      serverUrl: 'http://localhost:8787', boundAt: t,
    },
    [QS2Store.devKey('bob')]: {
      userId: 7, username: 'bob', deviceId: 'd-bob',
      serverUrl: 'http://localhost:8787', boundAt: t - 1000,
    },
    [QS2Store.queueKey('Alice')]: {
      '111': { stars: 1, updatedAt: 100, deviceId: 'd1', dead: true, lastError: 'gone', attempts: 3, retryAt: 500 },
      '222': { stars: 3, updatedAt: 200, deviceId: 'a1' },
      '333': { stars: 1, updatedAt: 300, deviceId: 'a3' },
    },
    [QS2Store.queueKey('bob')]: {
      '111': { stars: 2, updatedAt: 100, deviceId: 'd1' },
      '222': { stars: 4, updatedAt: 200, deviceId: 'z9', dead: true, lastError: 'rejected', attempts: 4, retryAt: 600 },
      '333': { stars: 5, updatedAt: 400, deviceId: 's9' },
    },
  });
  await rig.store.autoJoinSameIdentity();
  const queue = (await rig.store.get(null))[QS2Store.queueKey('Alice')];
  // Equal stamp, destination dead, source live: the live entry wins.
  assert.deepEqual(queue['111'], { stars: 2, updatedAt: 100, deviceId: 'd1' });
  // Equal stamp, source dead but newer device id: the value is kept but the
  // terminal bookkeeping is not carried over the live destination entry.
  assert.deepEqual(queue['222'], { stars: 4, updatedAt: 200, deviceId: 'z9' });
  // A genuinely newer source still wins normally.
  assert.deepEqual(queue['333'], { stars: 5, updatedAt: 400, deviceId: 's9' });
});

test('setDeviceName reports a structured result and is a no-op without a binding', async function () {
  const rig = createRig();
  assert.deepEqual(await rig.store.setDeviceName('Machine'), { ok: false, error: 'not_bound' });
  await rig.bind('acct', { deviceId: 'd1' });
  assert.deepEqual(await rig.store.setDeviceName('  Machine  '), { ok: true, name: 'Machine' });
  assert.equal((await rig.store.getDevice('acct')).name, 'Machine');
  assert.deepEqual(await rig.store.setDeviceName(''), { ok: true, name: '' });
  assert.equal((await rig.store.getDevice('acct')).name, undefined);
});

test('share check stamp round trips and ignores non-positive values', async function () {
  const rig = createRig();
  assert.equal(await rig.store.getShareCheckedAt(), 0);
  await rig.store.setShareCheckedAt(0);
  assert.equal(await rig.store.getShareCheckedAt(), 0);
  await rig.store.setShareCheckedAt(rig.clock.now);
  assert.equal(await rig.store.getShareCheckedAt(), rig.clock.now);
});

