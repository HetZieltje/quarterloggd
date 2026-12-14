// Export/import picker contract (cases P1-P16).
'use strict';
const assert = require('node:assert/strict');
const { test } = require('./harness.js');
const { createRig } = require('./rig.js');
const createRouter = require('../../background/sw.js');

function makeRouter(rig) {
  return createRouter({ store: rig.store, identity: rig.identity, engine: rig.engine, chrome: rig.chrome,
    fetchJson: rig.QS2Sync.fetchJson, fetchImpl: rig.fetchFn, now: function () { return rig.clock.now; } });
}
function v2(groups) { return JSON.stringify({ format: 'bgd-qs-ratings', version: 2, exportedAt: 1, exportedBy: null, extensionVersion: 'x', accounts: groups }); }
function grp(account, userId, publicId, ratings) { return { account: account, userId: userId, publicId: publicId, ratings: ratings }; }
async function seedStar(rig, acct, game, stars, at, devId) {
  await rig.seed({ ['bgd_qs_stars_' + acct + '_' + game]: stars });
  await rig.store.setMeta(acct, game, { updatedAt: at, deviceId: devId || 'd', syncedAt: null });
}

test('P1 listExportScopes enumerates scopes incl unscoped with counts/devices', async function () {
  const rig = createRig();
  await seedStar(rig, 'Alice', '111', 4, 100);
  await rig.seed({ 'bgd_qs_stars_222': 3 });
  await rig.store.setMeta('', '222', { updatedAt: 100, deviceId: 'd', syncedAt: null });
  await rig.store.setDevice('Alice', { userId: 7, publicId: 'a'.repeat(32), username: 'Alice', deviceId: 'd1', serverUrl: 'http://x', boundAt: 1 });
  const res = await makeRouter(rig).handle({ type: 'qs2_listExportScopes' });
  assert.equal(res.ok, true);
  const by = {}; res.scopes.forEach(function (s) { by[s.account] = s; });
  assert.equal(by.Alice.count, 1); assert.equal(by.Alice.hasDevice, true);
  assert.equal(by.Alice.userId, 7); assert.equal(by.Alice.publicId, 'a'.repeat(32)); assert.equal(by.Alice.usernameHint, 'Alice');
  assert.equal(by[''].count, 1); assert.equal(by[''].hasDevice, false);
  const tab = { tab: { id: 1 }, url: 'https://backloggd.com/' };
  assert.deepEqual(await makeRouter(rig).handle({ type: 'qs2_listExportScopes' }, tab), { ok: false, error: 'invalid_sender' });
});

test('P2 export filter + unknown skipped; P3 cross-account preserved per-group LWW', async function () {
  const rig = createRig();
  await seedStar(rig, 'Aacct', '123', 4.5, 100);
  await seedStar(rig, 'Bacct', '123', 2, 900);
  await seedStar(rig, 'Bacct', '124', 3, 900);
  const router = makeRouter(rig);
  const all = await router.handle({ type: 'qs2_export' });
  assert.equal(all.data.version, 2);
  assert.equal(all.data.accounts.length, 2);
  const g123 = all.data.accounts.map(function (g) { return g.ratings.find(function (r) { return r.gameId === '123'; }); }).filter(Boolean);
  assert.equal(g123.length, 2); // both survive (no cross-account merge)
  const onlyA = await router.handle({ type: 'qs2_export', accounts: ['Aacct', 'Nope'] });
  assert.equal(onlyA.data.accounts.length, 1); assert.equal(onlyA.data.accounts[0].account, 'Aacct');
});

test('P4 exportedBy resolves through fork sid', async function () {
  const rig = createRig();
  const pub = 'b'.repeat(32);
  await rig.store.setDevice('u:' + pub, { userId: 9, publicId: pub, username: 'ForkUser', deviceId: 'd9', serverUrl: 'http://x', boundAt: 1 });
  await rig.store.setActiveAccount('ForkUser');
  await seedStar(rig, 'u:' + pub, '111', 4, 100);
  const res = await makeRouter(rig).handle({ type: 'qs2_export' });
  assert.equal(res.data.exportedBy, 'ForkUser');
  assert.equal(res.data.accounts[0].userId, 9); assert.equal(res.data.accounts[0].publicId, pub);
});

test('P5 linked publicId import lands in pub sid, queues iff sync (sync here)', async function () {
  const rig = createRig();
  const pub = 'c'.repeat(32);
  await rig.store.setDevice('u:' + pub, { userId: 11, publicId: pub, username: 'PubUser', deviceId: 'd11', serverUrl: 'http://x', boundAt: 1 });
  await rig.seed({ ['bgd_qs2_pub_' + pub]: { sid: 'u:' + pub, userId: 11, publicId: pub, username: 'PubUser', at: 1 } });
  await rig.store.updateSettings({ storageMode: 'sync' });
  const text = v2([grp('Whatever', 11, pub, [{ gameId: '555', stars: 4, updatedAt: 1000 }])]);
  const res = await makeRouter(rig).handle({ type: 'qs2_import', text: text, accounts: [0] });
  assert.equal(res.groups[0].target, 'u:' + pub); assert.equal(res.groups[0].reason, 'publicId'); assert.equal(res.groups[0].linked, true);
  assert.equal(await rig.store.getStars('u:' + pub, '555'), 4);
  assert.equal((await rig.store.getQueue('u:' + pub))['555'].stars, 4);
});

test('P6 userId index match when publicIds compatible', async function () {
  const rig = createRig();
  await rig.store.setDevice('UidSid', { userId: 21, publicId: null, username: 'UidUser', deviceId: 'd21', serverUrl: 'http://x', boundAt: 1 });
  await rig.store.ensureScopeRegistry();
  const text = v2([grp('OtherName', 21, 'd'.repeat(32), [{ gameId: '556', stars: 3, updatedAt: 1000 }])]);
  const res = await makeRouter(rig).handle({ type: 'qs2_import', text: text });
  assert.equal(res.groups[0].target, 'UidSid'); assert.equal(res.groups[0].reason, 'userId');
});

test('P7 alias match with compatible hints', async function () {
  const rig = createRig();
  await rig.seed({ 'bgd_qs2_scope_alice': { sid: 'Alice', userId: 31, publicId: null, username: 'Alice', at: 1 } });
  const text = v2([grp('alice', 31, 'e'.repeat(32), [{ gameId: '557', stars: 2.5, updatedAt: 1000 }])]);
  const res = await makeRouter(rig).handle({ type: 'qs2_import', text: text });
  assert.equal(res.groups[0].target, 'Alice'); assert.equal(res.groups[0].reason, 'alias');
});

test('P8 unlinked import: local scope, alias hint, no device, no queue (sync mode)', async function () {
  const rig = createRig();
  await rig.store.updateSettings({ storageMode: 'sync' });
  const pub = 'f'.repeat(32);
  const text = v2([grp('Newbie', 41, pub, [{ gameId: '558', stars: 5, updatedAt: 1000 }])]);
  const res = await makeRouter(rig).handle({ type: 'qs2_import', text: text });
  assert.equal(res.groups[0].target, 'Newbie'); assert.equal(res.groups[0].linked, false);
  assert.equal(await rig.store.getStars('Newbie', '558'), 5);
  assert.equal(await rig.store.getDevice('Newbie'), null);
  assert.equal(await rig.store.queueSize('Newbie'), 0);
  const alias = await rig.store.getScopeByName('Newbie');
  assert.equal(alias.sid, 'Newbie'); assert.equal(alias.userId, 41); assert.equal(alias.publicId, pub);
  assert.equal((await rig.store.listDevices()).some(function (d) { return d.account === 'Newbie'; }), false);
});

test('P9 rowid reuse: uid index publicId conflict -> fork, victim untouched', async function () {
  const rig = createRig();
  await seedStar(rig, 'Victim', '600', 1.5, 100);
  await rig.seed({ 'bgd_qs2_uid_51': { sid: 'Victim', userId: 51, publicId: 'a'.repeat(32), username: 'Victim', at: 1 } });
  const pub = '9'.repeat(32);
  const text = v2([grp('VictimName', 51, pub, [{ gameId: '601', stars: 4, updatedAt: 1000 }])]);
  const res = await makeRouter(rig).handle({ type: 'qs2_import', text: text });
  assert.equal(res.groups[0].target, 'u:' + pub); assert.equal(res.groups[0].reason, 'fork');
  assert.equal(await rig.store.getStars('Victim', '600'), 1.5);
  assert.equal(await rig.store.getStars('Victim', '601'), undefined);
  assert.equal(await rig.store.getStars('u:' + pub, '601'), 4);
});

test('P10 squat conflict: alias hints contradict -> fork, name scope untouched', async function () {
  const rig = createRig();
  await seedStar(rig, 'Squatted', '610', 2, 100);
  await rig.seed({ 'bgd_qs2_scope_squatted': { sid: 'Squatted', userId: 61, publicId: '1'.repeat(32), username: 'Squatted', at: 1 } });
  const pub = '2'.repeat(32);
  const text = v2([grp('Squatted', 62, pub, [{ gameId: '611', stars: 4.5, updatedAt: 1000 }])]);
  const res = await makeRouter(rig).handle({ type: 'qs2_import', text: text });
  assert.equal(res.groups[0].target, 'u:' + pub);
  assert.equal(await rig.store.getStars('Squatted', '610'), 2);
  assert.equal(await rig.store.getStars('Squatted', '611'), undefined);
});

test('P11 v1 compat via legacy chain; P12 selection indexes; P13 LWW per target; P14 queue rules', async function () {
  const rig = createRig();
  await rig.store.setActiveScope('ActiveSid');
  await seedStar(rig, 'ActiveSid', '700', 4, 5000);
  const router = makeRouter(rig);
  // v1: older stamp skipped per-target, newer applied
  const v1 = JSON.stringify({ format: 'bgd-qs-ratings', version: 1, ratings: [
    { gameId: '700', stars: 1, updatedAt: 100 }, { gameId: '701', stars: 3, updatedAt: rig.clock.now + 99999 }] });
  const r1 = await router.handle({ type: 'qs2_import', text: v1, accounts: [0] });
  assert.equal(r1.groups[0].target, 'ActiveSid'); assert.equal(r1.imported, 1); assert.equal(r1.skipped, 1);
  assert.equal(await rig.store.getStars('ActiveSid', '700'), 4);
  // P14 local-mode linked: stored not queued
  await rig.store.setDevice('ActiveSid', { userId: 71, username: 'ActiveSid', deviceId: 'd71', serverUrl: 'http://x', boundAt: 1 });
  const r2 = await router.handle({ type: 'qs2_import', text: v1 });
  assert.equal(await rig.store.queueSize('ActiveSid'), 0);
  // P12 selection: only group 1, out-of-range ignored
  const text = v2([
    grp('SelA', null, null, [{ gameId: '710', stars: 4, updatedAt: 1000 }]),
    grp('SelB', null, null, [{ gameId: '711', stars: 4, updatedAt: 1000 }])]);
  const r3 = await router.handle({ type: 'qs2_import', text: text, accounts: [1, 99] });
  assert.equal(r3.groups.length, 1); assert.equal(r3.groups[0].account, 'SelB');
  assert.equal(await rig.store.getStars('SelA', '710'), undefined);
  assert.equal(await rig.store.getStars('SelB', '711'), 4);
});

test('P15 later bind at import-created sid becomes drain-visible (listDevices)', async function () {
  const rig = createRig();
  const text = v2([grp('LaterBind', 81, '3'.repeat(32), [{ gameId: '720', stars: 3.5, updatedAt: 1000 }])]);
  await makeRouter(rig).handle({ type: 'qs2_import', text: text });
  await rig.store.setDevice('LaterBind', { userId: 81, publicId: '3'.repeat(32), username: 'LaterBind', deviceId: 'd81', serverUrl: 'http://x', boundAt: rig.clock.now });
  assert.ok((await rig.store.listDevices()).some(function (d) { return d.account === 'LaterBind'; }));
  // Re-import converges: no duplicate/star change on equal stamp
  const again = await makeRouter(rig).handle({ type: 'qs2_import', text: text });
  assert.equal(again.imported, 0);
});

test('P16 malformed group mid-file aborts all, zero applies', async function () {
  const rig = createRig();
  const text = v2([
    grp('GoodOne', null, null, [{ gameId: '730', stars: 4, updatedAt: 1000 }]),
    { account: 42, userId: null, publicId: null, ratings: [] }]);
  const res = await makeRouter(rig).handle({ type: 'qs2_import', text: text });
  assert.deepEqual(res, { ok: false, error: 'invalid_format' });
  assert.equal(await rig.store.getStars('GoodOne', '730'), undefined);
});

test('Combine journal resume/discard flags route to store, plain path needs confirm', async function () {
  const rig = createRig();
  // Seed a journal via a real combine would be heavy; stub-free path: use store journal key shape from listCombineJournals.
  // Instead verify discard of unknown journal is ok and resume reports not found.
  const router = makeRouter(rig);
  const disc = await router.handle({ type: 'qs2_combineScopes', srcSid: 'SrcX', dstSid: '', resume: false, discard: true });
  assert.equal(disc.ok, true);
  const res = await router.handle({ type: 'qs2_combineScopes', srcSid: 'SrcX', dstSid: '', resume: true, discard: false });
  assert.equal(res.ok, false); assert.equal(res.error, 'combine_not_found');
  const plain = await router.handle({ type: 'qs2_combineScopes', srcSid: 'SrcX', dstSid: 'DstX' });
  assert.equal(plain.error, 'combine_plan_stale');
});
