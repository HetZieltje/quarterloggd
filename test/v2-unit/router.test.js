// Message router protocol (binding contract for the options page).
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

test('unknown message type -> {ok:false, error:"unknown_type"}', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  assert.deepEqual(await router.handle({ type: 'qs2_nope' }), { ok: false, error: 'unknown_type' });
  assert.deepEqual(await router.handle({}), { ok: false, error: 'unknown_type' });
});

test('qs2_getSettings returns the defaults', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  const res = await router.handle({ type: 'qs2_getSettings' });
  assert.equal(res.ok, true);
  assert.equal(res.settings.storageMode, 'local');
  assert.equal(res.settings.showOthers, true);
  assert.equal(res.settings.shareEnabled, true);
});

test('qs2_setSettings validates and persists', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  assert.deepEqual(
    await router.handle({ type: 'qs2_setSettings', patch: { storageMode: 'weird' } }),
    { ok: false, error: 'invalid_storage_mode' }
  );
  const res = await router.handle({ type: 'qs2_setSettings', patch: { showOthers: false, shareEnabled: false } });
  assert.equal(res.ok, true);
  assert.equal(res.settings.showOthers, false);
  assert.equal(res.settings.shareEnabled, false);
  assert.equal((await rig.store.getSettings()).showOthers, false);
});

test('challenge -> verify binds the device record', async function () {
  let rig = null;
  rig = createRig({
    fetch: async function (call) {
      if (call.url.indexOf('/v1/challenge') >= 0) {
        return { status: 200, body: { token: 'BQDQS-TEST1234', expiresAt: rig.clock.now + 900000 } };
      }
      if (call.url.indexOf('/v1/verify') >= 0) {
        return { status: 200, body: { userId: 7, username: 'TestUser' } };
      }
      return { status: 200, body: { ratings: [], accepted: 0, rejected: 0 } };
    },
  });
  const router = makeRouter(rig);
  assert.deepEqual(
    await router.handle({ type: 'qs2_startChallenge', username: 'bad name' }),
    { ok: false, error: 'invalid_username' }
  );
  const challenge = await router.handle({ type: 'qs2_startChallenge', username: 'TestUser' });
  assert.equal(challenge.ok, true);
  assert.equal(challenge.token, 'BQDQS-TEST1234');
  const pending = await rig.store.getPending();
  assert.equal(pending.deviceId.length, 32);

  const verified = await router.handle({ type: 'qs2_verify', token: 'BQDQS-TEST1234' });
  assert.equal(verified.ok, true);
  assert.equal(verified.username, 'TestUser');
  const device = await rig.store.getDevice('TestUser');
  assert.equal(device.userId, 7);
  assert.equal(device.deviceId, pending.deviceId);
  assert.equal(await rig.store.getPending(), null);
  assert.equal(await rig.store.getActiveAccount(), 'TestUser');

  assert.deepEqual(
    await router.handle({ type: 'qs2_verify', token: 'BQDQS-NOTPEND' }),
    { ok: false, error: 'no_pending_challenge' }
  );
});

test('qs2_export / qs2_import roundtrip honors updatedAt (LWW)', async function () {
  const rig = createRig();
  await rig.bind('acct', { username: 'TestUser', deviceId: 'd1' });
  await rig.seed({ 'bgd_qs_stars_acct_111': 4.25 });
  await rig.store.setMeta('acct', '111', { updatedAt: 500, deviceId: 'd1', syncedAt: 500 });
  const router = makeRouter(rig);

  const exported = await router.handle({ type: 'qs2_export' });
  assert.equal(exported.ok, true);
  assert.equal(exported.data.format, 'bgd-qs-ratings');
  assert.equal(exported.data.version, 1);
  assert.equal(exported.data.exportedBy, 'TestUser');
  assert.deepEqual(exported.data.ratings, [{ gameId: '111', stars: 4.25, updatedAt: 500 }]);

  const importDoc = {
    format: 'bgd-qs-ratings',
    version: 1,
    ratings: [
      { gameId: '111', stars: 3, updatedAt: 100 }, // older: must not clobber
      { gameId: '222', stars: 2.75, updatedAt: 600 }, // newer: wins
    ],
  };
  const imported = await router.handle({ type: 'qs2_import', text: JSON.stringify(importDoc) });
  assert.equal(imported.ok, true);
  assert.equal(imported.imported, 1);
  assert.equal(imported.skipped, 1);
  assert.equal(await rig.store.getStars('acct', '111'), 4.25);
  assert.equal(await rig.store.getStars('acct', '222'), 2.75);

  const bad = await router.handle({ type: 'qs2_import', text: JSON.stringify({ format: 'nope' }) });
  assert.deepEqual(bad, { ok: false, error: 'invalid_format' });
});

test('qs2_getProfileRatings validates, clamps and caches', async function () {
  let calls = 0;
  const rig = createRig({
    fetch: async function (call) {
      if (call.url.indexOf('/v1/users/') >= 0) {
        calls++;
        return {
          status: 200,
          body: { ratings: [{ gameId: '111', stars: 4.25 }, { gameId: 'x', stars: 4 }, { gameId: '222', stars: 9 }] },
        };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  const router = makeRouter(rig);
  const first = await router.handle({ type: 'qs2_getProfileRatings', username: 'TestUser' });
  assert.equal(first.ok, true);
  assert.deepEqual(first.ratings, [{ gameId: '111', stars: 4.25 }]);
  const second = await router.handle({ type: 'qs2_getProfileRatings', username: 'quarterstar' });
  assert.equal(second.cached, true);
  assert.equal(calls, 1);
  assert.deepEqual(
    await router.handle({ type: 'qs2_getProfileRatings', username: '../x' }),
    { ok: false, error: 'invalid_username' }
  );
});
