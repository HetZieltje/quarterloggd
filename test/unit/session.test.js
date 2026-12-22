// v2.4.0 session-follow: the reported browser session decides which device
// binding drives sync. No session ever reported keeps the legacy behavior
// (every bound device pushes/pulls) - the pre-existing suites cover that path
// too; the legacy tests here pin it explicitly against the gating regressions.
'use strict';

const assert = require('node:assert/strict');
const { test } = require('./harness.js');
const { createRig } = require('./rig.js');
const fakes = require('./fakes.js');
const createRouter = require('../../background/sw.js');
const QS2Sync = require('../../background/sync.js');

const STARS = 'bgd_qs_stars_acct_111';
const OTHER_STARS = 'bgd_qs_stars_other_222';

function postCalls(rig) {
  return rig.fetchFn.calls.filter(function (c) { return c.method === 'POST'; });
}
function ratingGets(rig) {
  return rig.fetchFn.calls.filter(function (c) {
    return c.method === 'GET' && c.url.indexOf('/v1/ratings') >= 0;
  });
}
async function setSession(rig, signedIn, username) {
  await rig.store.setSession({ username: username, signedIn: signedIn, at: rig.clock.now });
}
function secondDevice(rig) {
  return rig.store.setDevice('other', {
    userId: 2, username: 'other', deviceId: 'd2', serverUrl: 'http://localhost:8787', boundAt: rig.clock.now,
  });
}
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

/* ---------------- store: the session record ---------------- */

test('getSession returns null until a session is reported; record lives under bgd_qs2_session', async function () {
  const rig = createRig();
  assert.equal(await rig.store.getSession(), null);
  await rig.store.setSession({ username: 'TestUser', signedIn: true, at: 12345 });
  const dump = await rig.store.get(null);
  assert.ok(dump['bgd_qs2_session'], 'expected the bgd_qs2_session key');
  assert.deepEqual(await rig.store.getSession(), { username: 'TestUser', signedIn: true, at: 12345, sid: null });
});

test('setSession normalizes; getSession hides malformed records (legacy fallback)', async function () {
  const rig = createRig();
  await rig.store.setSession({ username: '', signedIn: 'yes', at: 0 });
  assert.deepEqual(
    await rig.store.getSession(),
    { username: null, signedIn: false, at: rig.clock.now, sid: null }
  );
  await rig.seed({ 'bgd_qs2_session': 'garbage' });
  assert.equal(await rig.store.getSession(), null);
});

/* ---------------- pure helpers ---------------- */

test('session device matching handles the URI-encoded account scope', async function () {
  const devices = [{ account: 'my%20name', username: 'my name', deviceId: 'd1' }];
  assert.equal(QS2Sync.isSessionDevice(devices[0], 'my name'), true);
  assert.equal(QS2Sync.isSessionDevice(devices[0], 'my%20name'), false);
  assert.equal(QS2Sync.isSessionDevice(null, 'my name'), false);
  assert.equal(QS2Sync.syncStateFor(devices, { username: 'my name', signedIn: true, at: 1 }), 'idle');
  assert.equal(QS2Sync.syncStateFor(devices, { username: 'ghost', signedIn: true, at: 1 }), 'unbound');
  assert.equal(QS2Sync.syncStateFor(devices, { username: 'my name', signedIn: false, at: 1 }), 'signed_out');
  assert.equal(QS2Sync.syncStateFor(devices, null), 'idle'); // legacy rule
  assert.equal(QS2Sync.syncStateFor([], null), 'unbound');
});

/* ---------------- engine gating ---------------- */

test('no session ever reported: legacy drain pushes every device and pull touches all', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await secondDevice(rig);
  await rig.engine.refreshMode();
  assert.equal(rig.engine.getState(), 'idle');
  await rig.engine.handleStorageChanged({ [STARS]: { newValue: 4 } });
  await rig.engine.handleStorageChanged({ [OTHER_STARS]: { newValue: 3 } });
  await rig.timers.runAll();
  assert.equal(postCalls(rig).length, 2);
  await rig.engine.pull();
  assert.equal(ratingGets(rig).length, 2);
});

test('signed out: state signed_out, no push and no pull', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await setSession(rig, false, null);
  await rig.engine.refreshMode();
  assert.equal(rig.engine.getState(), 'signed_out');
  await rig.engine.handleStorageChanged({ [STARS]: { newValue: 4 } });
  await rig.timers.runAll();
  assert.equal(rig.fetchFn.calls.length, 0);
  // the edit is kept queued (block-never-drop), it just never pushes
  assert.equal(Object.keys(await rig.store.getQueue('acct')).length, 1);
  await rig.engine.pull();
  await rig.engine.drain();
  assert.equal(rig.engine.getState(), 'signed_out');
  assert.equal(rig.fetchFn.calls.length, 0);
});

test('signed in with device: only that device pushes; the other stays idle', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await secondDevice(rig);
  await setSession(rig, true, 'acct');
  await rig.engine.refreshMode();
  assert.equal(rig.engine.getState(), 'idle');
  await rig.engine.handleStorageChanged({ [STARS]: { newValue: 4 } });
  await rig.engine.handleStorageChanged({ [OTHER_STARS]: { newValue: 3 } });
  await rig.timers.runAll();
  const posts = postCalls(rig);
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(posts[0].body), {
    ratings: [{ gameId: '111', stars: 4, updatedAt: rig.clock.now, deviceId: 'd1' }],
  });
  assert.equal(Object.keys(await rig.store.getQueue('other')).length, 1, 'other queue untouched');
  const gets = ratingGets(rig).length;
  await rig.engine.pull();
  assert.equal(ratingGets(rig).length, gets + 1, 'pull touches only the session device');
});

test('signed in with an encoded username: the scope-matched device pushes', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  // adoptBinding stores the device under the URI-encoded account scope with
  // the plain username on the record - simulate exactly that.
  await rig.bind('my%20name', { username: 'my name', deviceId: 'd1' });
  await setSession(rig, true, 'my name');
  await rig.engine.refreshMode();
  await rig.engine.handleStorageChanged({ 'bgd_qs_stars_my%20name_333': { newValue: 2.5 } });
  await rig.timers.runAll();
  const posts = postCalls(rig);
  assert.equal(posts.length, 1);
  assert.equal(JSON.parse(posts[0].body).ratings[0].deviceId, 'd1');
});

test('signed in without a binding for that username: nothing pushes, state unbound', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await setSession(rig, true, 'ghost');
  await rig.engine.refreshMode();
  assert.equal(rig.engine.getState(), 'unbound');
  await rig.engine.handleStorageChanged({ [STARS]: { newValue: 4 } });
  await rig.timers.runAll();
  assert.equal(rig.fetchFn.calls.length, 0);
  await rig.engine.pull();
  await rig.engine.drain();
  assert.equal(rig.engine.getState(), 'unbound');
  assert.equal(Object.keys(await rig.store.getQueue('acct')).length, 1, 'kept, not dropped');
});

test('an in-flight drain stops pushing when the session flips to signed out', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await setSession(rig, true, 'acct');
  await rig.engine.refreshMode();
  let posts = 0;
  rig.setFetch(async function (call) {
    if (call.method === 'POST') {
      posts++;
      await setSession(rig, false, null); // the user signs out while this push is in flight
      return { status: 200, body: { accepted: 1, rejected: [] } };
    }
    return { status: 200, body: { ratings: [], accepted: 0, rejected: 0 } };
  });
  await rig.engine.handleStorageChanged({ [STARS]: { newValue: 4 } });
  await rig.timers.runAll();
  assert.equal(posts, 1);
  assert.equal(rig.engine.getState(), 'signed_out');
  await rig.engine.drain();
  await rig.engine.pull();
  assert.equal(posts, 1);
  assert.equal(rig.fetchFn.calls.length, 1, 'no further server I/O after the flip');
});

test('an account switch mid-drain stops pushing the old account', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await setSession(rig, true, 'acct');
  await rig.engine.refreshMode();
  let posts = 0;
  rig.setFetch(async function (call) {
    if (call.method === 'POST') {
      posts++;
      await setSession(rig, true, 'ghost'); // switches to an account with no binding
      return { status: 200, body: { accepted: 1, rejected: [] } };
    }
    return { status: 200, body: { ratings: [], accepted: 0, rejected: 0 } };
  });
  await rig.engine.handleStorageChanged({ [STARS]: { newValue: 4 } });
  await rig.timers.runAll();
  assert.equal(posts, 1);
  assert.equal(rig.engine.getState(), 'unbound');
});

test('onSessionChanged re-arms: an activation pulls, the queued edit drains', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode(); // no session yet -> idle (legacy)
  assert.equal(rig.engine.getState(), 'idle');
  await rig.engine.handleStorageChanged({ [STARS]: { newValue: 4 } });
  await setSession(rig, true, 'acct');
  await rig.engine.onSessionChanged(true);
  assert.equal(ratingGets(rig).length, 1, 'activation pulls immediately');
  assert.equal(rig.engine.getState(), 'idle');
  await rig.timers.runAll();
  assert.equal(postCalls(rig).length, 1);
});

test('onSessionChanged without an activation re-arms but does not pull', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await setSession(rig, true, 'acct');
  await rig.engine.refreshMode();
  await rig.engine.onSessionChanged(false); // e.g. a Turbo re-report of the same pair
  assert.equal(ratingGets(rig).length, 0);
  await rig.timers.runAll();
  assert.equal(rig.fetchFn.calls.length, 0, 'nothing queued -> no server I/O');
});

test('start() arms nothing when the stored session is signed out', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await setSession(rig, false, null);
  await rig.engine.start();
  assert.equal(rig.engine.getState(), 'signed_out');
  await rig.timers.runAll();
  assert.equal(rig.fetchFn.calls.length, 0);
});

test('enableSync with a signed-in session and no matching binding stays unbound', async function () {
  const rig = createRig();
  await rig.bind('acct', { deviceId: 'd1' });
  await setSession(rig, true, 'ghost');
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.engine.enableSync();
  assert.equal(rig.engine.getState(), 'unbound');
  assert.equal(rig.fetchFn.calls.length, 0);
});

test('enableSync migrates the session account, not the active account', async function () {
  const rig = createRig();
  await rig.bind('acct', { deviceId: 'd1' });
  await secondDevice(rig);
  await rig.store.setActiveAccount('other'); // active points elsewhere
  await setSession(rig, true, 'acct');
  await rig.seed({ 'bgd_qs_stars_acct_777': 4.5 });
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.engine.enableSync();
  const q = await rig.store.getQueue('acct');
  assert.equal(q['777'].stars, 4.5);
  assert.ok(q['777'].updatedAt > 0, 'migration stamps a real timestamp');
  assert.equal((await rig.store.getQueue('other'))['777'], undefined);
});

/* ---------------- router: the bgd_qs2_session message ---------------- */

test('bgd_qs2_session: only content-script senders are accepted', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  const msg = { type: 'bgd_qs2_session', signedIn: true, username: 'acct' };
  assert.deepEqual(await router.handle(msg), { ok: false, error: 'invalid_sender' });
  assert.deepEqual(await router.handle(msg, {}), { ok: false, error: 'invalid_sender' });
  assert.equal(await rig.store.getSession(), null, 'rejected reports store nothing');
  assert.deepEqual(await router.handle(msg, { tab: { id: 3 } }), { ok: true });
  assert.deepEqual(
    await rig.store.getSession(),
    { username: 'acct', signedIn: true, at: rig.clock.now, sid: null }
  );
});

test('bgd_qs2_session: username normalization and signed-out reports', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  const tab = { tab: { id: 1 } };
  await router.handle({ type: 'bgd_qs2_session', signedIn: true, username: 'bad name!' }, tab);
  assert.equal((await rig.store.getSession()).username, null);
  await router.handle({ type: 'bgd_qs2_session', signedIn: false, username: 'acct' }, tab);
  assert.deepEqual(await rig.store.getSession(), { username: null, signedIn: false, at: rig.clock.now, sid: null });
  const ok32 = 'a'.repeat(32);
  await router.handle({ type: 'bgd_qs2_session', signedIn: true, username: ok32 }, tab);
  assert.equal((await rig.store.getSession()).username, ok32);
  await router.handle({ type: 'bgd_qs2_session', signedIn: true, username: 'a'.repeat(33) }, tab);
  assert.equal((await rig.store.getSession()).username, null);
});

test('bgd_qs2_session re-arms the engine: the report drives state and pushes', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.engine.refreshMode();
  await rig.engine.handleStorageChanged({ [STARS]: { newValue: 4 } });
  const router = makeRouter(rig);
  const tab = { tab: { id: 1 } };
  await router.handle({ type: 'bgd_qs2_session', signedIn: true, username: 'acct' }, tab);
  assert.equal(rig.engine.getState(), 'idle');
  await rig.timers.runAll();
  assert.equal(postCalls(rig).length, 1);
  await router.handle({ type: 'bgd_qs2_session', signedIn: false, username: null }, tab);
  assert.equal(rig.engine.getState(), 'signed_out');
  await rig.timers.runAll();
  assert.equal(postCalls(rig).length, 1, 'signed out: no further pushes');
});

/* ---------------- status fields ---------------- */

test('qs2_getStatus exposes session and activeAccount for every session rule', async function () {
  // never reported, sole device -> legacy: that device's account
  {
    const rig = createRig();
    await rig.bind('acct', { deviceId: 'd1' });
    await rig.engine.refreshMode();
    const res = await makeRouter(rig).handle({ type: 'qs2_getStatus' });
    assert.equal(res.ok, true);
    assert.equal(res.status.session, null);
    assert.equal(res.status.activeAccount, 'acct');
  }
  // never reported, two devices -> legacy: null
  {
    const rig = createRig();
    await rig.bind('acct', { deviceId: 'd1' });
    await secondDevice(rig);
    const res = await makeRouter(rig).handle({ type: 'qs2_getStatus' });
    assert.equal(res.status.session, null);
    assert.equal(res.status.activeAccount, null);
  }
  // signed out -> session reported, activeAccount null
  {
    const rig = createRig();
    await rig.bind('acct', { deviceId: 'd1' });
    await setSession(rig, false, null);
    const res = await makeRouter(rig).handle({ type: 'qs2_getStatus' });
    assert.deepEqual(res.status.session, { username: null, signedIn: false, at: rig.clock.now, sid: null });
    assert.equal(res.status.activeAccount, null);
  }
  // signed in with binding -> that username; without -> null
  {
    const rig = createRig();
    await rig.bind('acct', { deviceId: 'd1' });
    await setSession(rig, true, 'acct');
    const res = await makeRouter(rig).handle({ type: 'qs2_getStatus' });
    assert.equal(res.status.activeAccount, 'acct');
    await setSession(rig, true, 'ghost');
    const res2 = await makeRouter(rig).handle({ type: 'qs2_getStatus' });
    assert.equal(res2.status.activeAccount, null);
  }
  // encoded scope: the display username is reported
  {
    const rig = createRig();
    await rig.bind('my name', { deviceId: 'd1' });
    await setSession(rig, true, 'my name');
    const res = await makeRouter(rig).handle({ type: 'qs2_getStatus' });
    assert.equal(res.status.activeAccount, 'my name');
  }
});

test('qs2_getStatus exposes each device scope and marks the session account current', async function () {
  const rig = createRig();
  await rig.bind('acct', { deviceId: 'd1' });
  await secondDevice(rig);
  await setSession(rig, true, 'other');
  const res = await makeRouter(rig).handle({ type: 'qs2_getStatus' });
  const byId = {};
  res.status.devices.forEach(function (d) { byId[d.deviceId] = d; });
  assert.equal(byId.d1.account, 'acct', 'remembered list needs the scope');
  assert.equal(byId.d2.account, 'other');
  assert.equal(byId.d2.current, true, 'the session binding drives sync, not the stale active one');
  assert.equal(byId.d1.current, false);
  assert.equal(res.status.activeAccount, 'other');
  assert.equal(res.status.device.deviceId, 'd2');
});

test('qs2_disconnect targets the session account, not the stale active account', async function () {
  const calls = [];
  const rig = createRig({
    fetch: async function (call) {
      calls.push(call);
      return { status: 200, body: { ok: true } };
    },
  });
  await rig.bind('acct', { deviceId: 'd1' });
  await secondDevice(rig);
  await setSession(rig, true, 'other');
  // Proof-gated target: the session name alone cannot select a device.
  await rig.store.setProof({ userId: 2, publicId: null, username: 'other', at: rig.clock.now, source: 'bind' });
  assert.deepEqual(await makeRouter(rig).handle({ type: 'qs2_disconnect' }), { ok: true });
  assert.equal(await rig.store.getDevice('other'), null);
  assert.ok(await rig.store.getDevice('acct'), 'the other remembered binding is untouched');
  assert.equal(await rig.store.getActiveAccount(), 'acct', 'the active pointer is left alone');
  const del = calls.find(function (c) { return c.method === 'DELETE'; });
  assert.ok(del && del.url.indexOf('/v1/devices/d2') >= 0, 'revokes the session device');
});

test('qs2_revokeDevice clears the binding of the account it is given', async function () {
  const calls = [];
  const rig = createRig({
    fetch: async function (call) {
      calls.push(call);
      return { status: 200, body: { ok: true } };
    },
  });
  const otherId = 'abcdef0123456789abcdef0123456789';
  await rig.bind('acct', { deviceId: 'd1' });
  await rig.store.setDevice('other', {
    userId: 2, username: 'other', deviceId: otherId, serverUrl: 'http://localhost:8787', boundAt: rig.clock.now,
  });
  const res = await makeRouter(rig).handle({
    type: 'qs2_revokeDevice', deviceId: otherId, account: 'other',
  });
  assert.deepEqual(res, { ok: true });
  assert.equal(await rig.store.getDevice('other'), null);
  assert.ok(await rig.store.getDevice('acct'));
  const del = calls.find(function (c) { return c.method === 'DELETE'; });
  assert.ok(del && del.url.indexOf('/v1/devices/' + otherId) >= 0);
  assert.equal(del.headers['X-QS-Device'], otherId, 'signed by the target device');
});

/* ---------------- G4: proof gate ---------------- */

test('G4 gate: same userId with a different known publicId selects no device', function () {
  const session = { username: 'acct', signedIn: true, at: 1000 };
  const proof = { userId: 7, publicId: 'b'.repeat(32), username: 'acct', at: 900, source: 'bind' };
  const dev = { account: 'acct', username: 'acct', userId: 7, publicId: 'a'.repeat(32), deviceId: 'd1' };
  assert.equal(QS2Sync.isSessionDevice(dev, session, proof, 1000), false);
  const okDev = { account: 'acct', username: 'acct', userId: 7, publicId: 'b'.repeat(32), deviceId: 'd1' };
  assert.equal(QS2Sync.isSessionDevice(okDev, session, proof, 1000), true);
  assert.equal(QS2Sync.isSessionDevice(okDev, session, null, 1000), false, 'no proof = gated out');
});

test('G4 gate: read proofs expire at the TTL, bind proofs do not', function () {
  const session = { username: 'acct', signedIn: true, at: 0 };
  const read = { userId: 7, publicId: null, username: 'acct', at: 1000, source: 'read' };
  assert.ok(QS2Sync.sessionIdentity(session, read, 1000 + QS2Sync.PROOF_READ_TTL_MS - 1));
  assert.equal(QS2Sync.sessionIdentity(session, read, 1000 + QS2Sync.PROOF_READ_TTL_MS), null);
  const bind = { userId: 7, publicId: null, username: 'acct', at: 1000, source: 'bind' };
  assert.ok(QS2Sync.sessionIdentity(session, bind, 1000 + 10 * QS2Sync.PROOF_READ_TTL_MS));
  const dev = { account: 'acct', username: 'acct', userId: 7, publicId: null, deviceId: 'd1' };
  assert.equal(QS2Sync.isSessionDevice(dev, session, dev, 1000), false, 'forged proof without source fails closed');
});

test('G4 engine: a mismatched proof leaves sync unbound (no push)', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  await rig.bind('acct', { deviceId: 'd1' });
  await setSession(rig, true, 'acct');
  await rig.store.setProof({ userId: 99, publicId: null, username: 'acct', at: rig.clock.now, source: 'bind' });
  await rig.engine.refreshMode();
  assert.equal(rig.engine.getState(), 'unbound');
  const res = await makeRouter(rig).handle({ type: 'qs2_getStatus' });
  assert.equal(res.status.activeAccount, null);
});

/* ---------------- proof refresh: never downgrade a bind proof ---------------- */

async function waitForProofRead(rig, readProof) {
  for (let i = 0; i < 50 && !rig.fetchFn.calls.some(function (c) {
    return c.url.indexOf('/v1/users/') >= 0;
  }); i++) await fakes.flush();
  for (let i = 0; i < 20; i++) await fakes.flush();
  return readProof();
}

test('a read proof refresh keeps an existing bind proof with the same identity', async function () {
  const rig = createRig({
    fetch: async function (call) {
      if (call.url.indexOf('/v1/users/acct/ratings') >= 0) {
        return { status: 200, body: { userId: 7, publicId: null, ratings: [] } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  const boundAt = rig.clock.now - 60 * 60 * 1000;
  await rig.store.setProof({ userId: 7, publicId: null, username: 'acct', at: boundAt, source: 'bind' });
  const router = makeRouter(rig);
  const res = await router.handle(
    { type: 'bgd_qs2_session', signedIn: true, username: 'acct' }, { tab: { id: 1 } });
  assert.deepEqual(res, { ok: true });
  const proof = await waitForProofRead(rig, function () { return rig.store.getProof('acct'); });
  // A read proof would expire after the read TTL; the bind proof must survive.
  assert.equal(proof.source, 'bind');
  assert.equal(proof.at, boundAt);
});

test('a read proof refresh still replaces a bind proof when the identity changed', async function () {
  const rig = createRig({
    fetch: async function (call) {
      if (call.url.indexOf('/v1/users/acct/ratings') >= 0) {
        return { status: 200, body: { userId: 8, publicId: null, ratings: [] } };
      }
      return { status: 200, body: { ratings: [] } };
    },
  });
  await rig.store.setProof({
    userId: 7, publicId: null, username: 'acct', at: rig.clock.now - 60 * 60 * 1000, source: 'bind',
  });
  const router = makeRouter(rig);
  await router.handle(
    { type: 'bgd_qs2_session', signedIn: true, username: 'acct' }, { tab: { id: 1 } });
  const proof = await waitForProofRead(rig, function () { return rig.store.getProof('acct'); });
  assert.equal(proof.source, 'read');
  assert.equal(proof.userId, 8);
});
