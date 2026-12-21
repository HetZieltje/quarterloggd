// Message router protocol (binding contract for the options page).
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('./harness.js');
const { createRig } = require('./rig.js');
const createRouter = require('../../background/sw.js');

test('debug logging redacts known tokens in bare strings and innocuous fields', function () {
  const entries = [];
  const removed = [];
  let settingsListener = null;
  const sandbox = {
    console: { info: function () { entries.push(Array.prototype.slice.call(arguments)); } },
    setTimeout: function () { return 1; },
    clearTimeout: function () {},
    chrome: {
      storage: {
        local: {
          get: function (keys, callback) {
            callback({ bgd_qs2_settings: { verboseDebug: true }, bgd_qs2_debuglog: [] });
          },
          set: function (_items, callback) { if (callback) callback(); },
          remove: function (key, callback) { removed.push(key); if (callback) callback(); },
        },
        onChanged: { addListener: function (listener) { settingsListener = listener; } },
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(require.resolve('../../background/debug.js'), 'utf8'), sandbox);
  sandbox.QS2Debug.log('bare', 'BQDQS-ABCDEFGH');
  sandbox.QS2Debug.log('innocuous', { label: 'BQDQS-ABCDEFGH' });
  sandbox.QS2Debug.log('paths', {
    url: 'https://backloggd.com/users/SomeUser/path?token=BQDQS-ABCDEFGH',
  });

  assert.equal(entries[1][2], '[redacted]');
  assert.deepEqual(JSON.parse(JSON.stringify(entries[2][2])), { label: '[redacted]' });
  assert.equal(entries[3][2].url, 'https://backloggd.com/users/[redacted]/path');
  settingsListener({ bgd_qs2_settings: { newValue: { verboseDebug: false } } }, 'local');
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.QS2Debug.events())), []);
  assert.ok(removed.indexOf('bgd_qs2_debuglog') !== -1);
});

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

test('router catches return a stable error code instead of raw exception text', async function () {
  const rig = createRig();
  rig.store.getSettings = async function () { throw new Error('private failure details'); };
  const router = makeRouter(rig);
  assert.deepEqual(await router.handle({ type: 'qs2_getSettings' }),
    { ok: false, error: 'internal_error' });
});

test('debug log retrieval returns no retained text while verbose debugging is off', async function () {
  const rig = createRig();
  await rig.seed({ bgd_qs2_debuglog: [{ t: 'old', ev: 'event', data: 'retained' }] });
  assert.deepEqual(await makeRouter(rig).handle({ type: 'qs2_getDebugLog' }),
    { ok: true, text: '' });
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

async function verifyWithSiteSignature(rig, canonical, signature) {
  const kp = await rig.identity.getKeypair();
  const publicKey = await globalThis.crypto.subtle.importKey(
    'jwk', kp.publicJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  return rig.QS2Identity.verifyCanonical(globalThis.crypto, publicKey, canonical, signature);
}

function postedJsonAt(rig, url) {
  const call = rig.fetchFn.calls.find(function (c) { return c.url === url; });
  assert.ok(call, 'expected a fetch to ' + url);
  return JSON.parse(call.body);
}

const BACKLOGGD_HOME = 'https://backloggd.com/';

test('verify scrapes the signed-in homepage and signs, sends and stores siteUserId', async function () {
  let rig = null;
  rig = createRig({
    fetch: async function (call) {
      if (call.url === BACKLOGGD_HOME) {
        return {
          status: 200,
          body: '<!doctype html><html><body>' +
            '<button id="quick-access-toggle" type="button" user_id="1121379">Account</button>' +
            // Lowercase here on purpose: the pending username is TestUser,
            // and the match must be case-insensitive.
            '<nav><a href="/u/testuser">My Profile</a></nav>' +
            '</body></html>',
        };
      }
      if (call.url.indexOf('/v1/challenge') >= 0) {
        return { status: 200, body: { token: 'BQDQS-TEST1234', expiresAt: rig.clock.now + 900000 } };
      }
      if (call.url.indexOf('/v1/verify') >= 0) {
        return { status: 200, body: { userId: 7, username: 'TestUser', siteUserId: 1121379 } };
      }
      return { status: 200, body: { ratings: [], accepted: 0, rejected: 0 } };
    },
  });
  const router = makeRouter(rig);
  const challenge = await router.handle({ type: 'qs2_startChallenge', username: 'TestUser' });
  assert.equal(challenge.ok, true);
  const pending = await rig.store.getPending();
  const verified = await router.handle({ type: 'qs2_verify', token: 'BQDQS-TEST1234' });
  assert.equal(verified.ok, true);
  assert.equal(verified.username, 'TestUser');

  const homeIdx = rig.fetchFn.calls.findIndex(function (c) { return c.url === BACKLOGGD_HOME; });
  const verifyIdx = rig.fetchFn.calls.findIndex(function (c) { return c.url.indexOf('/v1/verify') >= 0; });
  assert.ok(homeIdx >= 0 && verifyIdx > homeIdx, 'homepage scraped before /v1/verify');
  const scrape = rig.fetchFn.calls[homeIdx];
  assert.equal(scrape.method, 'GET');
  assert.equal(scrape.credentials, 'include');
  assert.equal(scrape.headers.accept.indexOf('text/html'), 0);

  const body = postedJsonAt(rig, rig.fetchFn.calls[verifyIdx].url);
  assert.equal(body.token, 'BQDQS-TEST1234');
  assert.equal(body.deviceId, pending.deviceId);
  assert.equal(body.siteUserId, 1121379);
  const origin = rig.QS2Identity.normalizeOrigin(pending.serverUrl);
  assert.equal(
    await verifyWithSiteSignature(rig,
      'QS-VERIFY\nBQDQS-TEST1234\n' + pending.deviceId + '\n1121379\nbio\n0\n' + origin,
      body.signature),
    true,
    'signature covers the bound canonical including siteUserId, carrier and claim');
  assert.equal(
    await verifyWithSiteSignature(rig,
      'QS-VERIFY\nBQDQS-TEST1234\n' + pending.deviceId + '\n1121379\n' + origin,
      body.signature),
    false,
    'signature does not verify over the legacy five-line form without carrier and claim');
  assert.equal(await rig.store.getSiteUserId(await rig.store.getActiveAccount()), 1121379);
});

test('verify omits siteUserId when the loaded homepage has no signed-in button', async function () {
  let rig = null;
  rig = createRig({
    fetch: async function (call) {
      if (call.url === BACKLOGGD_HOME) {
        return { status: 200, body: '<html><body data-authenticated="false"><a href="/login">Sign in</a></body></html>' };
      }
      if (call.url.indexOf('/v1/challenge') >= 0) {
        return { status: 200, body: { token: 'BQDQS-TEST1234', expiresAt: rig.clock.now + 900000 } };
      }
      if (call.url.indexOf('/v1/verify') >= 0) {
        return { status: 200, body: { userId: 7, username: 'TestUser' } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  // A previously stored id must not be resent when the fresh page load says signed out.
  const resolved = await rig.store.resolveScope('TestUser', { create: true });
  await rig.store.setSiteUserId(resolved.sid, 1121379);
  const router = makeRouter(rig);
  const challenge = await router.handle({ type: 'qs2_startChallenge', username: 'TestUser' });
  assert.equal(challenge.ok, true);
  const pending = await rig.store.getPending();
  const verified = await router.handle({ type: 'qs2_verify', token: 'BQDQS-TEST1234' });
  assert.equal(verified.ok, true);

  const body = postedJsonAt(rig, rig.fetchFn.calls.find(function (c) { return c.url.indexOf('/v1/verify') >= 0; }).url);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'siteUserId'), false);
  assert.equal(
    await verifyWithSiteSignature(rig,
      'QS-VERIFY\nBQDQS-TEST1234\n' + pending.deviceId + '\nbio\n0\n' +
        rig.QS2Identity.normalizeOrigin(pending.serverUrl),
      body.signature),
    true);
});

test('verify reuses the stored siteUserId only when the homepage fetch fails', async function () {
  let homeDown = false;
  let rig = null;
  rig = createRig({
    fetch: async function (call) {
      if (call.url === BACKLOGGD_HOME) {
        if (homeDown) return { status: 503, body: 'down' };
        return {
          status: 200,
          body: '<button id="quick-access-toggle" user_id="1121379">' +
            '<nav><a href="/u/TestUser">My Profile</a></nav>',
        };
      }
      if (call.url.indexOf('/v1/challenge') >= 0) {
        return { status: 200, body: { token: 'BQDQS-TEST1234', expiresAt: rig.clock.now + 900000 } };
      }
      if (call.url.indexOf('/v1/verify') >= 0) {
        return { status: 200, body: { userId: 7, username: 'TestUser', siteUserId: 1121379 } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  const router = makeRouter(rig);
  await router.handle({ type: 'qs2_startChallenge', username: 'TestUser' });
  const first = await router.handle({ type: 'qs2_verify', token: 'BQDQS-TEST1234' });
  assert.equal(first.ok, true);
  const before = rig.fetchFn.calls.filter(function (c) { return c.url.indexOf('/v1/verify') >= 0; }).length;
  homeDown = true;
  await router.handle({ type: 'qs2_startChallenge', username: 'TestUser' });
  const second = await router.handle({ type: 'qs2_verify', token: 'BQDQS-TEST1234' });
  assert.equal(second.ok, true);
  const verifyCall = rig.fetchFn.calls.filter(function (c) { return c.url.indexOf('/v1/verify') >= 0; })[before];
  assert.equal(JSON.parse(verifyCall.body).siteUserId, 1121379);
});

test('verify omits siteUserId when the signed-in homepage account is not the pending username', async function () {
  let rig = null;
  rig = createRig({
    fetch: async function (call) {
      if (call.url === BACKLOGGD_HOME) {
        return {
          status: 200,
          body: '<button id="quick-access-toggle" user_id="1121379">Account</button>' +
            '<nav><a href="/u/SomeoneElse">My Profile</a></nav>',
        };
      }
      if (call.url.indexOf('/v1/challenge') >= 0) {
        return { status: 200, body: { token: 'BQDQS-TEST1234', expiresAt: rig.clock.now + 900000 } };
      }
      if (call.url.indexOf('/v1/verify') >= 0) {
        return { status: 200, body: { userId: 7, username: 'TestUser' } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  const router = makeRouter(rig);
  const challenge = await router.handle({ type: 'qs2_startChallenge', username: 'TestUser' });
  assert.equal(challenge.ok, true);
  const pending = await rig.store.getPending();
  const verified = await router.handle({ type: 'qs2_verify', token: 'BQDQS-TEST1234' });
  assert.equal(verified.ok, true);
  const body = postedJsonAt(rig, rig.fetchFn.calls.find(function (c) {
    return c.url.indexOf('/v1/verify') >= 0;
  }).url);
  // The widget id belongs to WhoeverElse who is signed in, not to TestUser.
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'siteUserId'), false);
  assert.equal(
    await verifyWithSiteSignature(rig,
      'QS-VERIFY\nBQDQS-TEST1234\n' + pending.deviceId + '\nbio\n0\n' +
        rig.QS2Identity.normalizeOrigin(pending.serverUrl),
      body.signature),
    true,
    'the bound canonical is what gets signed');
});

test('challenge expiry defaults to 15 minutes and verify preserves retry-after', async function () {
  const rig = createRig();
  rig.setFetch(function (call) {
    if (call.url.indexOf('/v1/challenge') >= 0) {
      return { status: 200, body: { token: 'BQDQS-TEST1234', expiresAt: 0 } };
    }
    if (call.url.indexOf('/v1/verify') >= 0) {
      return {
        status: 429,
        body: { error: 'rate_limited' },
        headers: { 'retry-after': '90' },
      };
    }
    return { status: 200, body: {} };
  });
  const router = makeRouter(rig);
  const challenge = await router.handle({ type: 'qs2_startChallenge', username: 'TestUser' });
  assert.equal(challenge.ok, true);
  assert.equal(challenge.expiresAt, rig.clock.now + 15 * 60 * 1000);
  assert.equal((await rig.store.getPending()).expiresAt, challenge.expiresAt);
  const verify = await router.handle({ type: 'qs2_verify', token: challenge.token });
  assert.equal(verify.error, 'rate_limited');
  assert.equal(verify.retryAfterSeconds, 90);
});

test('qs2_getStatus reports the devices array with the active device marked current', async function () {
  const rig = createRig();
  await rig.bind('acct', { username: 'TestUser', deviceId: 'd1' });
  await rig.store.setDevice('acct2', {
    userId: 2, username: 'Other', deviceId: 'd2', serverUrl: 'http://localhost:8787', boundAt: rig.clock.now - 10,
  });
  const router = makeRouter(rig);
  const res = await router.handle({ type: 'qs2_getStatus' });
  assert.equal(res.ok, true);
  assert.equal(res.status.devices.length, 2);
  const active = res.status.devices.find(function (d) { return d.deviceId === 'd1'; });
  assert.equal(active.current, true);
  assert.equal(active.name, 'TestUser');
  assert.equal(res.status.devices.find(function (d) { return d.deviceId === 'd2'; }).current, false);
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
  assert.equal(exported.data.version, 2);
  assert.equal(exported.data.exportedBy, 'TestUser');
  assert.deepEqual(exported.data.accounts[0].ratings, [{ gameId: '111', stars: 4.25, updatedAt: 500 }]);
  // options.js reads response.text / response.ratings (v2-e2e finding)
  assert.equal(typeof exported.text, 'string');
  assert.deepEqual(JSON.parse(exported.text), exported.data);
  assert.deepEqual(exported.ratings, exported.data.accounts[0].ratings);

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
  // Reading the same profile again is answered from the cache the first read
  // filled, so the router makes no second network round trip.
  const second = await router.handle({ type: 'qs2_getProfileRatings', username: 'TestUser' });
  assert.equal(second.cached, true);
  assert.equal(calls, 1);
  assert.deepEqual(
    await router.handle({ type: 'qs2_getProfileRatings', username: '../x' }),
    { ok: false, error: 'invalid_username' }
  );
});

test('profile cache keys on the resolved user id when the read tier returns one', async function () {
  let calls = 0;
  const rig = createRig({
    fetch: async function (call) {
      if (call.url.indexOf('/v1/users/') >= 0) {
        calls++;
        return { status: 200, body: { userId: 42, ratings: [{ gameId: '111', stars: 4 }] } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  const router = makeRouter(rig);
  const first = await router.handle({ type: 'qs2_getProfileRatings', username: 'TestUser' });
  assert.equal(first.cached, false);
  // A different name for the SAME user (the read tier returns userId 42 for
  // both) shares the user-keyed cache entry, so the second read is cached. It
  // still costs one fetch: the router must ask the server that quarterloggd is
  // user 42 before it can reuse the entry.
  const second = await router.handle({ type: 'qs2_getProfileRatings', username: 'quarterloggd' });
  assert.equal(second.cached, true);
  assert.equal(calls, 2);
  // Now that quarterloggd's id hint is remembered, a third read takes the fast
  // path and makes no further fetch.
  const third = await router.handle({ type: 'qs2_getProfileRatings', username: 'quarterloggd' });
  assert.equal(third.cached, true);
  assert.equal(calls, 2);
});

test('profile lookup uses the signed read tier when a device is bound', async function () {
  const calls = [];
  const rig = createRig({
    fetch: async function (call) {
      calls.push(call);
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.bind('acct', { deviceId: 'd1' });
  const router = makeRouter(rig);
  await router.handle({ type: 'qs2_getProfileRatings', username: 'TestUser' });
  const lookup = calls.find(function (c) { return c.url.indexOf('/v1/users/') >= 0; });
  assert.ok(lookup);
  assert.equal(lookup.headers['X-QS-Device'], 'd1');
  assert.ok(lookup.headers['X-QS-Signature']);
});

test('profile lookup stays anonymous when unbound', async function () {
  const calls = [];
  const rig = createRig({
    fetch: async function (call) {
      calls.push(call);
      return { status: 200, body: { ratings: [] } };
    },
  });
  const router = makeRouter(rig);
  await router.handle({ type: 'qs2_getProfileRatings', username: 'TestUser' });
  const lookup = calls.find(function (c) { return c.url.indexOf('/v1/users/') >= 0; });
  assert.ok(lookup);
  assert.equal(lookup.headers['X-QS-Device'], undefined);
});

test('qs2_setDeviceName reports not_bound when unbound and the saved name when bound', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  assert.deepEqual(
    await router.handle({ type: 'qs2_setDeviceName', name: 'Laptop' }),
    { ok: false, error: 'not_bound' },
  );
  await rig.bind('acct', { deviceId: 'd1' });
  assert.deepEqual(
    await router.handle({ type: 'qs2_setDeviceName', name: '  Laptop  ' }),
    { ok: true, name: 'Laptop' },
  );
  assert.equal((await rig.store.getDevice('acct')).name, 'Laptop');
  // An empty name clears the custom name instead of failing.
  assert.deepEqual(
    await router.handle({ type: 'qs2_setDeviceName', name: '' }),
    { ok: true, name: '' },
  );
  assert.equal((await rig.store.getDevice('acct')).name, undefined);
});

test('qs2_disconnect best-effort revokes the server device before clearing locally', async function () {
  const calls = [];
  const rig = createRig({
    fetch: async function (call) {
      calls.push(call);
      return { status: 200, body: { ok: true } };
    },
  });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.seed({ 'bgd_qs_stars_acct_1': 4 });
  await rig.store.setMeta('acct', '1', { updatedAt: 5, deviceId: 'd1', syncedAt: null });
  await rig.store.setLastError('disconnect_revoke_failed');
  const router = makeRouter(rig);
  assert.deepEqual(await router.handle({ type: 'qs2_disconnect' }), { ok: true });
  const revoke = calls.find(function (c) { return c.method === 'DELETE'; });
  assert.ok(revoke);
  assert.ok(revoke.url.indexOf('/v1/devices/d1') >= 0);
  assert.equal(await rig.store.getDevice('acct'), null);
  assert.equal(await rig.store.getActiveAccount(), null);
  assert.equal(await rig.store.getStars('acct', '1'), 4, 'disconnect keeps local ratings');
  assert.equal((await rig.store.getMeta('acct', '1')).updatedAt, 5, 'disconnect keeps local meta');
  assert.equal((await rig.store.getSettings()).lastError, 'disconnect_revoke_failed');
});

test('qs2_disconnect keeps the local binding when the server revoke fails', async function () {
  const rig = createRig({
    fetch: async function () { throw new Error('network_down'); },
  });
  await rig.bind('acct', { deviceId: 'd1' });
  const router = makeRouter(rig);
  // The server is unreachable: the revoke never succeeds, so the binding
  // stays and the failure is surfaced.
  assert.deepEqual(await router.handle({ type: 'qs2_disconnect' }), { ok: false, error: 'disconnect_revoke_failed' });
  assert.notEqual(await rig.store.getDevice('acct'), null, 'binding kept while the revoke fails');
  assert.equal((await rig.store.getSettings()).lastError, 'disconnect_revoke_failed');
  // Once the server answers, the same disconnect revokes and clears locally.
  rig.setFetch(async function () { return { status: 200, body: { ratings: [], accepted: 0, rejected: 0 } }; });
  assert.deepEqual(await router.handle({ type: 'qs2_disconnect' }), { ok: true });
  assert.equal(await rig.store.getDevice('acct'), null);
  assert.equal(await rig.store.getActiveAccount(), null);
});

test('qs2_deleteCloudAccount clears the binding but keeps local ratings', async function () {
  const rig = createRig();
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.seed({ 'bgd_qs_stars_acct_1': 4 });
  await rig.store.setMeta('acct', '1', { updatedAt: 5, deviceId: 'd1', syncedAt: null });
  await rig.store.setLastError('delete_account_failed');
  const router = makeRouter(rig);
  const res = await router.handle({ type: 'qs2_deleteCloudAccount', account: 'acct' });
  assert.equal(res.ok, true);
  assert.equal(await rig.store.getDevice('acct'), null, 'binding dropped');
  assert.equal(await rig.store.getStars('acct', '1'), 4, 'local rating kept');
  assert.equal((await rig.store.getMeta('acct', '1')).updatedAt, 5, 'local meta kept');
  assert.equal((await rig.store.getSettings()).lastError, 'delete_account_failed');
});

test('qs2_deleteCloudAccount keeps binding and ratings when the server is unreachable', async function () {
  const rig = createRig({
    fetch: async function () { throw new Error('network_down'); },
  });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.seed({ 'bgd_qs_stars_acct_1': 4 });
  await rig.store.setMeta('acct', '1', { updatedAt: 5, deviceId: 'd1', syncedAt: null });
  const router = makeRouter(rig);
  assert.deepEqual(await router.handle({ type: 'qs2_deleteCloudAccount', account: 'acct' }),
    { ok: false, error: 'delete_account_failed' });
  assert.notEqual(await rig.store.getDevice('acct'), null, 'binding kept while delete fails');
  assert.equal(await rig.store.getStars('acct', '1'), 4, 'rating kept while delete fails');
  assert.equal((await rig.store.getMeta('acct', '1')).updatedAt, 5, 'meta kept while delete fails');
  assert.equal((await rig.store.getSettings()).lastError, 'delete_account_failed');
});

test('qs2_deleteCloudAccount reports an already revoked device and keeps local data', async function () {
  const rig = createRig({
    fetch: async function () { return { status: 401, body: { error: 'revoked_device' } }; },
  });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.seed({ 'bgd_qs_stars_acct_1': 4 });
  await rig.store.setMeta('acct', '1', { updatedAt: 5, deviceId: 'd1', syncedAt: null });
  const router = makeRouter(rig);
  assert.deepEqual(await router.handle({ type: 'qs2_deleteCloudAccount', account: 'acct' }),
    { ok: false, error: 'device_already_revoked_rebind_to_delete_account' });
  assert.notEqual(await rig.store.getDevice('acct'), null, 'already-dead delete keeps the binding');
  assert.equal(await rig.store.getStars('acct', '1'), 4, 'already-dead delete keeps ratings');
  assert.equal((await rig.store.getMeta('acct', '1')).updatedAt, 5, 'already-dead delete keeps meta');
  assert.equal((await rig.store.getSettings()).lastError, 'device_already_revoked_rebind_to_delete_account');
});

test('qs2_export works without a bound account and skips timestamp-less entries', async function () {
  const rig = createRig();
  await rig.seed({
    'bgd_qs_stars_333': 4,
    'bgd_qs_stars_444': 2.5,
  });
  await rig.store.setMeta('', '333', { updatedAt: 12345, deviceId: null, syncedAt: null });
  // 444 has no meta at all: no provenance stamp.
  const router = makeRouter(rig);
  const res = await router.handle({ type: 'qs2_export' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.ratings, [{ gameId: '333', stars: 4, updatedAt: 12345 }]);
  assert.equal(res.skippedNoTimestamp, 1);
  assert.equal(res.data.exportedBy, null);
});

test('qs2_export keeps per-account groups when no active account is set', async function () {
  const rig = createRig();
  await rig.seed({ 'bgd_qs_stars_acctA_555': 1.5 });
  await rig.store.setMeta('acctA', '555', { updatedAt: 500, deviceId: 'dA', syncedAt: null });
  await rig.seed({ 'bgd_qs_stars_acctB_555': 3 });
  await rig.store.setMeta('acctB', '555', { updatedAt: 900, deviceId: 'dB', syncedAt: null });
  await rig.store.setDevice('acctA', { userId: 1, username: 'A', deviceId: 'dA', serverUrl: 'http://localhost:8787', boundAt: 1 });
  const router = makeRouter(rig);
  const res = await router.handle({ type: 'qs2_export' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.ratings, [{ gameId: '555', stars: 1.5, updatedAt: 500 }, { gameId: '555', stars: 3, updatedAt: 900 }]);
});

test('qs2_export collects every account scope even when one is active', async function () {
  const rig = createRig();
  // acctA is the active (bound) account; acctB is a lingering scope.
  await rig.bind('acctA', { username: 'A', deviceId: 'dA' });
  await rig.seed({ 'bgd_qs_stars_acctA_555': 1.5 });
  await rig.store.setMeta('acctA', '555', { updatedAt: 500, deviceId: 'dA', syncedAt: null });
  await rig.seed({ 'bgd_qs_stars_acctB_666': 3 });
  await rig.store.setMeta('acctB', '666', { updatedAt: 900, deviceId: 'dB', syncedAt: null });
  const router = makeRouter(rig);
  const res = await router.handle({ type: 'qs2_export' });
  assert.equal(res.ok, true);
  const byGame = {};
  res.ratings.forEach(function (r) { byGame[r.gameId] = r; });
  // Both scopes land, not just the active one.
  assert.equal(byGame['555'].stars, 1.5);
  assert.equal(byGame['666'].stars, 3);
  assert.equal(res.data.exportedBy, 'A');
});

test('qs2_import works without a bound account and rejects updatedAt 0', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  const text = JSON.stringify({
    format: 'bgd-qs-ratings',
    version: 1,
    ratings: [
      { gameId: '777', stars: 3.5, updatedAt: 4242 },
      { gameId: '888', stars: 4, updatedAt: 0 },
    ],
  });
  const res = await router.handle({ type: 'qs2_import', text: text });
  assert.equal(res.ok, true); assert.equal(res.imported, 1); assert.equal(res.skipped, 1);
  assert.equal(await rig.store.getStars('', '777'), 3.5);
  assert.equal(await rig.store.getStars('', '888'), undefined);
});

test('profile lookup degrades to anonymous when the bound device is revoked', async function () {
  let signedLookups = 0;
  let anonymousLookups = 0;
  const rig = createRig({
    fetch: async function (call) {
      if (call.url.indexOf('/v1/users/') >= 0) {
        const signed = call.headers['X-QS-Device'] !== undefined;
        if (signed) {
          signedLookups++;
          return { status: 401, body: { error: 'revoked_device' } };
        }
        anonymousLookups++;
        return { status: 200, body: { userId: 9, ratings: [{ gameId: '42', stars: 4.5, updatedAt: 1, deviceId: 'x' }] } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.bind('acct', { deviceId: 'd1' });
  const router = makeRouter(rig);
  const res = await router.handle({ type: 'qs2_getProfileRatings', username: 'TestUser' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.ratings, [{ gameId: '42', stars: 4.5 }]);
  assert.equal(signedLookups, 1, 'exactly one signed attempt, then the fallback');
  assert.equal(anonymousLookups, 1, 'exactly one anonymous retry');
  assert.equal(await rig.store.getDevice('acct'), null, 'stale binding cleared');
  assert.equal(await rig.store.getActiveAccount(), null);
});

test('profile lookup still reads anonymously when the revoked-device cleanup throws', async function () {
  let anonymousLookups = 0;
  const rig = createRig({
    fetch: async function (call) {
      if (call.url.indexOf('/v1/users/') >= 0) {
        if (call.headers['X-QS-Device'] !== undefined) {
          return { status: 401, body: { error: 'revoked_device' } };
        }
        anonymousLookups++;
        return { status: 200, body: { userId: 9, ratings: [{ gameId: '42', stars: 4.5 }] } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.bind('acct', { deviceId: 'd1' });
  // The local cleanup is best-effort: a storage failure must not defeat the
  // anonymous fallback the read promises.
  rig.store.clearBindingLocal = async function () { throw new Error('storage_down'); };
  const router = makeRouter(rig);
  const res = await router.handle({ type: 'qs2_getProfileRatings', username: 'TestUser' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.ratings, [{ gameId: '42', stars: 4.5 }]);
  assert.equal(anonymousLookups, 1, 'the anonymous read still ran');
});

test('profile lookup is disabled without any fetch when show-others is off', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ showOthers: false });
  const router = makeRouter(rig);
  assert.deepEqual(
    await router.handle({ type: 'qs2_getProfileRatings', username: 'TestUser' }),
    { ok: true, ratings: [], disabled: true }
  );
  assert.equal(rig.fetchFn.calls.length, 0);
});

test('profile 404 -> notShared and negative-cached until the TTL expires', async function () {
  let calls = 0;
  const rig = createRig({
    fetch: async function (call) {
      if (call.url.indexOf('/v1/users/') >= 0) {
        calls++;
        return { status: 404, body: { error: 'not_found' } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  const router = makeRouter(rig);
  const first = await router.handle({ type: 'qs2_getProfileRatings', username: 'TestUser' });
  assert.deepEqual(first, { ok: true, ratings: [], cached: false, notShared: true });
  // The same profile again inside the negative TTL is served the 404 entry the
  // first read wrote, so no second round trip.
  const second = await router.handle({ type: 'qs2_getProfileRatings', username: 'TestUser' });
  assert.equal(second.cached, true);
  assert.equal(calls, 1, 'negative entry served from the cache');
  rig.clock.now += 60 * 1000 + 1; // past PROFILE_CACHE_NEGATIVE_MS
  await router.handle({ type: 'qs2_getProfileRatings', username: 'TestUser' });
  assert.equal(calls, 2, 'expired negative entry refetched');
});

test('profile signed 401 invalid_signature falls back anonymously and keeps the binding', async function () {
  const calls = [];
  const rig = createRig({
    fetch: async function (call) {
      calls.push(call);
      if (call.url.indexOf('/v1/users/') >= 0) {
        if (call.headers['X-QS-Device'] !== undefined) {
          return { status: 401, body: { error: 'invalid_signature' } };
        }
        return { status: 200, body: { ratings: [{ gameId: '42', stars: 4.5 }] } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.bind('acct', { deviceId: 'd1' });
  const router = makeRouter(rig);
  const res = await router.handle({ type: 'qs2_getProfileRatings', username: 'TestUser' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.ratings, [{ gameId: '42', stars: 4.5 }]);
  const lookups = calls.filter(function (c) { return c.url.indexOf('/v1/users/') >= 0; });
  assert.equal(lookups.length, 2, 'one signed attempt, one anonymous retry');
  assert.ok(lookups[0].headers['X-QS-Device']);
  assert.equal(lookups[1].headers['X-QS-Device'], undefined);
  assert.ok(await rig.store.getDevice('acct'), 'binding retained');
  assert.equal(await rig.store.getActiveAccount(), 'acct');
});

test('profile signed 429 falls back anonymously and keeps the binding', async function () {
  const calls = [];
  const rig = createRig({
    fetch: async function (call) {
      calls.push(call);
      if (call.url.indexOf('/v1/users/') >= 0) {
        if (call.headers['X-QS-Device'] !== undefined) {
          return { status: 429, body: { error: 'device_rate_limited' } };
        }
        return { status: 200, body: { ratings: [{ gameId: '42', stars: 3.25 }] } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.bind('acct', { deviceId: 'd1' });
  const router = makeRouter(rig);
  const res = await router.handle({ type: 'qs2_getProfileRatings', username: 'TestUser' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.ratings, [{ gameId: '42', stars: 3.25 }]);
  const lookups = calls.filter(function (c) { return c.url.indexOf('/v1/users/') >= 0; });
  assert.equal(lookups.length, 2, 'one signed attempt, one anonymous retry');
  assert.ok(lookups[0].headers['X-QS-Device']);
  assert.equal(lookups[1].headers['X-QS-Device'], undefined);
  assert.ok(await rig.store.getDevice('acct'), 'binding retained');
  assert.equal(await rig.store.getActiveAccount(), 'acct');
});

test('profile signed network failure falls back anonymously and keeps the binding', async function () {
  let anonymous = 0;
  const rig = createRig({
    fetch: async function (call) {
      if (call.url.indexOf('/v1/users/') >= 0) {
        if (call.headers['X-QS-Device'] !== undefined) throw new Error('network_down');
        anonymous++;
        return { status: 200, body: { ratings: [{ gameId: '7', stars: 3 }] } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.bind('acct', { deviceId: 'd1' });
  const router = makeRouter(rig);
  const res = await router.handle({ type: 'qs2_getProfileRatings', username: 'TestUser' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.ratings, [{ gameId: '7', stars: 3 }]);
  assert.equal(anonymous, 1, 'one anonymous retry after the throw');
  assert.ok(await rig.store.getDevice('acct'), 'binding retained');
  assert.equal(await rig.store.getActiveAccount(), 'acct');
});

test('setSettings records a pending share push when the PATCH fails', async function () {
  const rig = createRig({
    fetch: async function (call) {
      if (call.url.indexOf('/v1/me') >= 0 && call.method === 'PATCH') {
        return { status: 503, body: { error: 'retry_later' } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  // The share toggle only pushes to the server in sync mode; seed sync before
  // binding so the toggle takes the signed PATCH path this test exercises.
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  const router = makeRouter(rig);
  const res = await router.handle({ type: 'qs2_setSettings', patch: { shareEnabled: false } });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'retry_later');
  assert.equal(await rig.store.getSharePushPending(), true);
  assert.equal((await rig.store.getSettings()).shareEnabled, false, 'local intent kept');
});

test('setSettings records a pending share push when the PATCH throws', async function () {
  const rig = createRig({
    fetch: async function (call) {
      if (call.url.indexOf('/v1/me') >= 0 && call.method === 'PATCH') throw new Error('network_down');
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  const router = makeRouter(rig);
  const res = await router.handle({ type: 'qs2_setSettings', patch: { shareEnabled: false } });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'fetch_failed');
  // Without the pending flag the next reconcile would adopt the old server value.
  assert.equal(await rig.store.getSharePushPending(), true);
  assert.equal((await rig.store.getSettings()).shareEnabled, false, 'local intent kept');
});

test('profile cache is FIFO-capped at PROFILE_CACHE_MAX entries', async function () {
  let calls = 0;
  const rig = createRig({
    fetch: async function (call) {
      if (call.url.indexOf('/v1/users/') >= 0) {
        calls++;
        const m = /\/v1\/users\/([^/]+)\/ratings/.exec(call.url);
        const name = decodeURIComponent(m[1]);
        return { status: 200, body: { userId: 'id-' + name.toLowerCase(), ratings: [] } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  const router = makeRouter(rig);
  const N = router.PROFILE_CACHE_MAX;
  const name = i => 'User' + i;
  // Fill past the cap: the first entry must be evicted.
  for (let i = 0; i <= N; i++) {
    await router.handle({ type: 'qs2_getProfileRatings', username: name(i) });
  }
  assert.equal(router.profileCacheSize(), N);
  const afterFill = calls;
  // Re-lookup the FIRST username inside the positive TTL: evicted, so the
  // SW must refetch it. A still-cached entry would not.
  await router.handle({ type: 'qs2_getProfileRatings', username: name(0) });
  assert.equal(calls, afterFill + 1);
  // A recently fetched entry is still cached: no extra call.
  await router.handle({ type: 'qs2_getProfileRatings', username: name(N) });
  assert.equal(calls, afterFill + 1);
});

/* ---------------- G3: registry wiring ---------------- */

test('G3 startChallenge reuses a guarded device and records the decision', async function () {
  const rig = createRig({
    fetch: async function (call) {
      if (call.url.indexOf('/v1/challenge') >= 0) {
        return { status: 200, body: { token: 'tok12345', expiresAt: rigClockNow(rig) + 60000 } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  function rigClockNow(r) { return r.clock.now; }
  await rig.bind('acct', { deviceId: 'reuse-device-1' });
  await rig.store.updateSettings({ serverUrl: 'http://localhost:8787' });
  await rig.store.ensureScopeRegistry();
  const res = await makeRouter(rig).handle({ type: 'qs2_startChallenge', username: 'acct' });
  assert.equal(res.ok, true);
  const pending = await rig.store.getPending();
  assert.equal(pending.deviceId, 'reuse-device-1', 'guarded device is reused, not minted');
  assert.equal(pending.deviceSource, 'reuse');
  assert.equal(pending.reuseReason, 'ok');
});

test('removed combine/park message types are unknown_type', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  const tabSender = { tab: { id: 1 }, url: 'https://backloggd.com/u/acct' };
  // Non-extension senders are still refused before the type is examined.
  assert.deepEqual(
    await router.handle({ type: 'qs2_previewCombine', srcSid: 'Src', dstSid: 'Dst' }, tabSender),
    { ok: false, error: 'invalid_sender' });
  assert.deepEqual(
    await router.handle({ type: 'qs2_forgetParked', deviceId: 'whatever1' }, tabSender),
    { ok: false, error: 'invalid_sender' });
  // The combine/park message types are gone: with no sender they are
  // unknown message types.
  assert.deepEqual(
    await router.handle({ type: 'qs2_previewCombine', srcSid: 'Src', dstSid: 'Dst' }),
    { ok: false, error: 'unknown_type' });
  assert.deepEqual(
    await router.handle({ type: 'qs2_forgetParked', deviceId: 'whatever1' }),
    { ok: false, error: 'unknown_type' });
});

test('getStatus is not available to content senders or sender objects without an extension marker', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  assert.deepEqual(
    await router.handle({ type: 'qs2_getStatus' }, {
      id: rig.chrome.runtime.id,
      url: 'https://backloggd.com/u/Someone',
      tab: { id: 1 },
    }),
    { ok: false, error: 'invalid_sender' },
  );
  assert.deepEqual(
    await router.handle({ type: 'qs2_getStatus' }, {}),
    { ok: false, error: 'invalid_sender' },
  );
  // Prototype keys are not content-script message types: the sender gate
  // checks own keys only.
  for (const type of ['__proto__', 'constructor', 'toString']) {
    assert.deepEqual(
      await router.handle({ type: type }, { id: 'not-this-extension', tab: { id: 1 } }),
      { ok: false, error: 'invalid_sender' },
      type + ' must not pass the sender gate',
    );
  }
});

test('G3 getStatus carries scopes and per-device identity', async function () {
  const rig = createRig();
  await rig.bind('acct', { deviceId: 'd1', userId: 7, publicId: 'a'.repeat(32) });
  const res = await makeRouter(rig).handle({ type: 'qs2_getStatus' });
  assert.equal(res.ok, true);
  assert.ok(Array.isArray(res.status.scopes));
  assert.equal(res.status.parks, undefined, 'no parks slot');
  assert.equal(res.status.combineJournals, undefined, 'no combineJournals slot');
  assert.equal(res.status.devices[0].userId, 7);
  assert.equal(res.status.devices[0].publicId, 'a'.repeat(32));
  assert.equal(res.status.devices[0].parkedRevokePending, undefined);
});

test('G3 import target precedence: active_scope wins', async function () {
  const rig = createRig();
  await rig.store.setActiveScope('TargetSid');
  const text = JSON.stringify({
    format: 'bgd-qs-ratings', version: 1,
    ratings: [{ gameId: '111', stars: 4, updatedAt: rig.clock.now }],
  });
  const res = await makeRouter(rig).handle({ type: 'qs2_import', text: text });
  assert.equal(res.ok, true);
  assert.equal(res.imported, 1);
  const dump = await rig.store.get(null);
  assert.equal(dump['bgd_qs_stars_TargetSid_111'], 4);
});
