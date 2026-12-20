// Delete all local data (2.5.17): the ratings-only browser wipe. Capture,
// queue, meta and the pull watermark go; bindings, registry, settings,
// session, the pending challenge and the migrated flag stay, so the account
// keeps syncing and the next pull is a full re-sync of the server batch
// instead of leaving the wipe sticky.
'use strict';

const assert = require('node:assert/strict');
const { test } = require('./harness.js');
const { createRig } = require('./rig.js');
const createRouter = require('../../background/sw.js');

function makeRouter(rig) {
  return createRouter({
    store: rig.store,
    identity: rig.identity,
    engine: rig.engine,
    chrome: rig.chrome,
    fetchJson: rig.QS2Sync.fetchJson,
    fetchImpl: rig.fetchFn,
    now: function () { return rig.clock.now; },
  });
}

async function seedCapture(rig, account, gameId) {
  await rig.seed({
    ['bgd_qs_stars_' + account + '_' + gameId]: 4.25,
    ['bgd_qs_log_' + account + '_' + gameId]: 'log-1',
  });
  await rig.store.setMeta(account, gameId, { updatedAt: 500, deviceId: 'd1', syncedAt: 500 });
  await rig.store.upsertQueue(account, gameId, { stars: 4.25, updatedAt: 500, deviceId: 'd1' }, 5000);
}

async function assertCaptureGone(rig, account) {
  assert.deepEqual(await rig.store.listStars(account), {});
  assert.deepEqual(await rig.store.listMeta(account), {});
  assert.deepEqual(await rig.store.getQueue(account), {});
  const all = await rig.store.get(null);
  const logLeft = Object.keys(all).some(function (k) {
    const p = rig.QS2Store.parseLogKey(k);
    return p && p.account === account;
  });
  assert.equal(logLeft, false, 'log keys for ' + account + ' must be gone');
}

// The pull watermark is deliberately absent: the wipe clears it so the next
// pull re-syncs the whole server batch (see the wipe tests below).
const KEPT_PREFIXES = [
  'bgd_qs2_dev_', 'bgd_qs2_scope_', 'bgd_qs2_uid_', 'bgd_qs2_pub_',
  'bgd_qs2_proof_', 'bgd_qs2_retired_', 'bgd_qs2_merge_', 'bgd_qs2_active_scope',
  'bgd_qs2_active_account', 'bgd_qs2_session', 'bgd_qs2_pending_challenge',
  'bgd_qs2_settings', 'bgd_qs2_migrated_', 'bgd_qs2_siteuid_',
  'bgd_qs2_combine_plan', 'bgd_qs2_share_push_pending', 'bgd_qs2_registry_boot',
];

async function keptSnapshot(store) {
  const all = await store.get(null);
  const out = {};
  Object.keys(all).sort().forEach(function (k) {
    if (KEPT_PREFIXES.some(function (p) { return k.indexOf(p) === 0; })) out[k] = all[k];
  });
  return out;
}

async function seedKeptState(rig) {
  await rig.seed({
    'bgd_qs2_scope_alice': { sid: 'Alice', userId: 7, publicId: null, username: 'Alice', at: rig.clock.now },
    'bgd_qs2_uid_7': { sid: 'Alice', userId: 7, publicId: null, username: 'Alice', at: rig.clock.now },
    'bgd_qs2_proof_alice': { userId: 7, publicId: null, username: 'Alice', at: rig.clock.now, source: 'bind' },
    [rig.QS2Store.SCOPE_BOOT_KEY]: { v: 1, at: rig.clock.now },
  });
  await rig.store.setSession({ username: 'Alice', signedIn: true, at: rig.clock.now, sid: 'Alice' });
  await rig.store.setPending({
    token: 'challenge', username: 'Alice', deviceId: 'device-id-000000000000000001',
    serverUrl: 'http://localhost:8787', expiresAt: rig.clock.now + 900000, createdAt: rig.clock.now,
  });
  await rig.store.updateSettings({ storageMode: 'sync', showOthers: false, shareEnabled: false });
  await rig.store.setLastError('keep_me');
  await rig.store.setLastPullMeta('Alice', 1700000000000, rig.clock.now);
  await rig.store.setMigrated('Alice');
  await rig.store.setSiteUserId('Alice', 1121379);
}

test('listAccountsWithData enumerates bound, local-only and fork accounts', async function () {
  const rig = createRig();
  await rig.bind('Alice', { username: 'Alice', deviceId: 'dev-a1' });
  await seedCapture(rig, 'Alice', '111');
  await rig.seed({
    'bgd_qs_stars_Bob_222': 3.5,
    'bgd_qs_log_Bob_222': 'log-2',
    'bgd_qs2_scope_bob': { sid: 'Bob', userId: null, publicId: null, username: 'Bob', at: rig.clock.now },
    'bgd_qs_stars_u:abc123_333': 5,
    'bgd_qs_stars_999': 2,
  });
  await rig.store.setMeta('Bob', '222', { updatedAt: 600, deviceId: null, syncedAt: null });
  const list = await rig.store.listAccountsWithData();
  const byAccount = {};
  list.forEach(function (e) { byAccount[e.account] = e; });
  assert.deepEqual(byAccount['Alice'], {
    account: 'Alice', name: 'Alice', ratings: 1, queued: 1, bound: true,
    lastUpdated: 500,
  });
  assert.deepEqual(byAccount['Bob'], {
    account: 'Bob', name: 'Bob', ratings: 1, queued: 0, bound: false,
    lastUpdated: 600,
  });
  assert.equal(byAccount['u:abc123'].ratings, 1);
  assert.equal(byAccount['u:abc123'].bound, false);
  assert.equal(byAccount[''], undefined, 'unscoped keys are not a per-account row');
});

test('deleteRatingsForAccount wipes capture+queue+meta for one account only', async function () {
  const rig = createRig();
  await rig.bind('Alice', { username: 'Alice', deviceId: 'dev-a1' });
  await seedCapture(rig, 'Alice', '111');
  await seedCapture(rig, 'Bob', '222');
  await seedKeptState(rig);
  const keptBefore = await keptSnapshot(rig.store);
  const deleted = await rig.store.deleteRatingsForAccount('Alice');
  assert.equal(deleted, 1);
  await assertCaptureGone(rig, 'Alice');
  assert.deepEqual(await rig.store.listStars('Bob'), { '222': 4.25 });
  assert.equal((await rig.store.getMeta('Bob', '222')).updatedAt, 500);
  assert.equal(Object.keys(await rig.store.getQueue('Bob')).length, 1);
  assert.ok(await rig.store.getDevice('Alice'), 'binding survives the wipe');
  assert.deepEqual(await keptSnapshot(rig.store), keptBefore);
});

test('wipe clears the pull watermark and keeps the migrated flag', async function () {
  const rig = createRig();
  await rig.bind('Alice', { username: 'Alice', deviceId: 'dev-a1' });
  await seedCapture(rig, 'Alice', '111');
  await rig.store.setLastPullMeta('Alice', 1700000000000, rig.clock.now);
  await rig.store.setMigrated('Alice');
  assert.equal(await rig.store.deleteRatingsForAccount('Alice'), 1);
  // The cleared watermark makes the next pull a full re-sync of the server
  // batch; the migrated flag still stops a legacy re-migration.
  assert.deepEqual(await rig.store.getLastPullMeta('Alice'), {
    serverAt: 0, wallAt: 0,
  });
  assert.equal(await rig.store.isMigrated('Alice'), true);
});

test('deleteAllRatings wipes every scope including fork and unscoped', async function () {
  const rig = createRig();
  await rig.bind('Alice', { username: 'Alice', deviceId: 'dev-a1' });
  await seedCapture(rig, 'Alice', '111');
  await seedCapture(rig, 'Bob', '222');
  await rig.seed({
    'bgd_qs_stars_Bob_223': 3,
    'bgd_qs_stars_u:abc123_333': 5,
    'bgd_qs_stars_999': 2,
    'bgd_qs_log_999': 'log-9',
  });
  await seedKeptState(rig);
  const keptBefore = await keptSnapshot(rig.store);
  const deleted = await rig.store.deleteAllRatings();
  assert.equal(deleted, 5);
  await assertCaptureGone(rig, 'Alice');
  await assertCaptureGone(rig, 'Bob');
  await assertCaptureGone(rig, 'u:abc123');
  assert.deepEqual(await rig.store.listStars(''), {});
  assert.deepEqual(await rig.store.listAccountsWithData(), []);
  assert.ok(await rig.store.getDevice('Alice'), 'binding survives the global wipe');
  assert.deepEqual(await keptSnapshot(rig.store), keptBefore);
});

test('delete on an absent account is 0; an invalid sid rejects', async function () {
  const rig = createRig();
  assert.deepEqual(await rig.store.listAccountsWithData(), []);
  assert.equal(await rig.store.deleteAllRatings(), 0);
  assert.equal(await rig.store.deleteRatingsForAccount('Nobody'), 0);
  await assert.rejects(rig.store.deleteRatingsForAccount('a/b'), /invalid_account/);
  await assert.rejects(rig.store.deleteRatingsForAccount(''), /invalid_account/);
});

test('router delete ops wipe browser-only and stay extension-sender only', async function () {
  const rig = createRig();
  await rig.bind('Alice', { username: 'Alice', deviceId: 'dev-a1' });
  await seedCapture(rig, 'Alice', '111');
  await seedCapture(rig, 'Bob', '222');
  const router = makeRouter(rig);

  assert.deepEqual(
    await router.handle({ type: 'qs2_deleteAccountRatings' }),
    { ok: false, error: 'invalid_account' });
  assert.deepEqual(
    await router.handle({ type: 'qs2_deleteAccountRatings', account: '' }),
    { ok: false, error: 'invalid_account' });
  // The router validates the sid itself now, so a malformed account is
  // invalid_account here rather than a store throw wrapped as internal_error.
  assert.deepEqual(
    await router.handle({ type: 'qs2_deleteAccountRatings', account: 'a/b' }),
    { ok: false, error: 'invalid_account' });

  // A content-script sender must never reach the wipe ops.
  assert.deepEqual(
    await router.handle(
      { type: 'qs2_deleteAllRatings' },
      { tab: { id: 1 }, url: 'https://backloggd.com/u/Alice' }),
    { ok: false, error: 'invalid_sender' });
  assert.deepEqual(await rig.store.listStars('Bob'), { '222': 4.25 });

  assert.deepEqual(
    await router.handle({ type: 'qs2_deleteAccountRatings', account: 'Alice' }),
    { ok: true, deleted: 1 });
  await assertCaptureGone(rig, 'Alice');
  assert.ok(await rig.store.getDevice('Alice'), 'account stays connected');
  assert.deepEqual(await rig.store.listStars('Bob'), { '222': 4.25 });

  assert.deepEqual(
    await router.handle({ type: 'qs2_deleteAllRatings' }),
    { ok: true, deleted: 1 });
  await assertCaptureGone(rig, 'Bob');
});

test('wipe removals are echo-suppressed, never queued as tombstones', async function () {
  const rig = createRig();
  await rig.bind('Alice', { username: 'Alice', deviceId: 'dev-a1' });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await seedCapture(rig, 'Alice', '111');
  assert.equal(await rig.store.deleteRatingsForAccount('Alice'), 1);
  // The removal event the service worker would deliver for the wipe must be
  // recognized as our own apply, not a user clear: no tombstone may be
  // queued (that would delete the server copy) and no meta re-stamped.
  await rig.engine.handleStorageChanged({
    'bgd_qs_stars_Alice_111': { oldValue: 4.25 },
  }, 'local');
  assert.deepEqual(await rig.store.getQueue('Alice'), {});
  assert.equal(await rig.store.getMeta('Alice', '111'), null);
});

test('qs2_getStatus exposes accountsWithData for the options delete list', async function () {
  const rig = createRig();
  await rig.bind('Alice', { username: 'Alice', deviceId: 'dev-a1' });
  await seedCapture(rig, 'Alice', '111');
  await rig.seed({ 'bgd_qs_stars_Bob_222': 3.5 });
  const router = makeRouter(rig);
  const res = await router.handle({ type: 'qs2_getStatus' });
  assert.equal(res.ok, true);
  const accounts = (res.status.accountsWithData || []).map(function (e) { return e.account; }).sort();
  assert.deepEqual(accounts, ['Alice', 'Bob']);
});
