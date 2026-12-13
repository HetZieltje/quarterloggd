// Scope registry: adoption/repair, bind planning, reuse gates, combine
// (F2 cases 1-25, F5 groups A-E dedup, F4 T/E/R/W migration cases).
// Engine-gate F cases belong to a later gate and are not claimed here;
// session identity evidence in the converged design is the per-name proof
// record plus the session sid hint, never session verified fields.
'use strict';

const assert = require('node:assert/strict');
const { test } = require('./harness.js');
const { createRig } = require('./rig.js');
const QS2Store = require('../../background/v2-store.js');

const S = QS2Store;
const DAY = 24 * 60 * 60 * 1000;

function dataDump(rig) {
  const all = rig.chrome.storage.local._dump();
  Object.keys(all).forEach(function (k) {
    if (/^bgd_qs2_(scope_|uid_|pub_|proof_|retired_|merge_)/.test(k) ||
        k === S.ACTIVE_SCOPE_KEY || k === S.SCOPE_BOOT_KEY || k === S.COMBINE_PLAN_KEY) {
      delete all[k];
    }
  });
  return all;
}
function devRec(over) {
  return Object.assign({
    userId: 7, publicId: null, username: 'Alice',
    deviceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    serverUrl: 'http://localhost:8787', boundAt: 1000000,
  }, over || {});
}
function aliasEntry(over) {
  return Object.assign({
    sid: 'Alice', userId: 7, publicId: null, username: 'Alice', at: 1000000,
  }, over || {});
}
function freshStore(rig) {
  return S.createStore({ chrome: rig.chrome, now: function () { return rig.clock.now; } });
}
// Spy on set(): records key lists; opts.failOn (1-based call number) rejects
// that call through runtime.lastError exactly like a storage failure.
function spySets(rig, opts) {
  const local = rig.chrome.storage.local;
  const orig = local.set;
  const calls = [];
  let n = 0;
  local.set = function (items, cb) {
    n++;
    calls.push(Object.keys(items).sort());
    if (opts && opts.failOn === n) {
      rig.chrome.runtime.lastError = { message: 'injected_set_failure' };
      if (cb) cb();
      rig.chrome.runtime.lastError = null;
      return;
    }
    if (opts && opts.failAlways) {
      rig.chrome.runtime.lastError = { message: 'injected_set_failure' };
      if (cb) cb();
      rig.chrome.runtime.lastError = null;
      return;
    }
    return orig(items, cb);
  };
  return {
    calls: calls,
    restore: function () { local.set = orig; },
  };
}
// The SW adoptBinding registry sequence (pending > registry, park first).
async function bindLikeSw(store, verified, device) {
  return store.withPendingLock(async function () {
    let peek = null;
    try {
      peek = await store.planBind({ verified: verified, device: device });
    } catch (e) {
      if (e.message === 'scope_invalid_identity') return { ok: false, error: 'scope_invalid_identity' };
      throw e;
    }
    if (peek.superseded && peek.superseded.deviceId !== device.deviceId) {
      const parked = await store.parkDevice(peek.canonicalSid, 'superseded');
      if (!parked) return { ok: false, error: 'scope_batch_failed' };
    }
    const committed = await store.withRegistryLock(async function () {
      const fresh = await store.planBind({ verified: verified, device: device });
      return store.commitBind(fresh);
    });
    return { ok: true, sid: committed.sid, supersededParked: committed.supersededParked, plan: peek };
  });
}
async function seedPending(rig, deviceId) {
  await rig.seed({
    [S.PENDING_KEY]: {
      token: 'tok', username: 'Alice', deviceId: deviceId,
      serverUrl: 'http://localhost:8787', expiresAt: rig.clock.now + 600000, createdAt: rig.clock.now,
    },
  });
}
// Export-rating simulation mirroring exportRatings' collection rules.
async function exportSim(rig) {
  const all = await rig.store.get(null);
  const accounts = [];
  Object.keys(all).forEach(function (k) {
    const p = S.parseStarsKey(k);
    if (p && accounts.indexOf(p.account) === -1) accounts.push(p.account);
  });
  const best = new Map();
  let skippedNoTimestamp = 0;
  for (const acct of accounts) {
    const stars = await rig.store.listStars(acct);
    for (const gameId of Object.keys(stars)) {
      const value = Number(stars[gameId]);
      if (!Number.isFinite(value) || value <= 0 || value > 5) continue;
      const meta = await rig.store.getMeta(acct, gameId);
      const updatedAt = meta && Number.isFinite(meta.updatedAt) && meta.updatedAt > 0 ? meta.updatedAt : 0;
      if (updatedAt <= 0) { skippedNoTimestamp++; continue; }
      const prev = best.get(gameId);
      if (!prev || updatedAt > prev.updatedAt) best.set(gameId, { gameId: gameId, stars: value, updatedAt: updatedAt });
    }
  }
  return { ratings: Array.from(best.values()).sort(function (a, b) { return Number(a.gameId) - Number(b.gameId); }), skippedNoTimestamp: skippedNoTimestamp };
}

/* ---------------- pure helpers ---------------- */

test('pure helpers: nameKey, ids, sid grammar, fork, identity compatibility', function () {
  assert.equal(S.nameKey('Alice'), 'alice');
  assert.equal(S.nameKey('ALICE'), 'alice');
  assert.equal(S.nameKey(''), null);
  assert.equal(S.nameKey(42), null);
  assert.equal(S.validUserId(7), 7);
  assert.equal(S.validUserId('7'), 7);
  assert.equal(S.validUserId(0), null);
  assert.equal(S.validUserId(-1), null);
  assert.equal(S.validUserId(1.5), null);
  assert.equal(S.validUserId('x'), null);
  assert.equal(S.validUserId(true), null);
  assert.equal(S.validPublicId('abcDEF0123_-'), 'abcDEF0123_-');
  assert.equal(S.validPublicId('has space'), null);
  assert.equal(S.validPublicId(''), null);
  assert.equal(S.validPublicId('x'.repeat(65)), null);
  assert.equal(S.isValidSid('Alice'), true);
  assert.equal(S.isValidSid('u:5'), true);
  assert.equal(S.isValidSid('u:abcDEF0123'), true);
  assert.equal(S.isValidSid(''), false);
  assert.equal(S.isValidSid('a/b'), false);
  assert.equal(S.isValidSid('a:b'), false);
  assert.equal(S.isValidSid('u:'), false);
  assert.equal(S.forkSid(7, null), 'u:7');
  assert.equal(S.forkSid(7, 'P2'), 'u:P2');
  assert.equal(S.forkSid('x', null), null);
  assert.deepEqual(S.identityOf({ userId: '7', publicId: 'P1' }), { userId: 7, publicId: 'P1' });
  assert.equal(S.identityOf({ userId: 'x' }), null);
  assert.equal(S.identityCompatible({ userId: 7, publicId: 'P1' }, { userId: 7, publicId: null }), true);
  assert.equal(S.identityCompatible({ userId: 7, publicId: 'P1' }, { userId: 7, publicId: 'P2' }), false);
  assert.equal(S.identityCompatible({ userId: 7 }, { userId: 8 }), false);
  assert.equal(S.isRegistryKey(S.scopeKey('alice')), true);
  assert.equal(S.isRegistryKey(S.ACTIVE_SCOPE_KEY), true);
  assert.equal(S.isRegistryKey('bgd_qs_stars_Alice_1'), false);
  assert.equal(S.accountGroupKey('Alice'), 'alice');
  assert.equal(S.accountGroupKey('ALICE'), 'alice');
});

test('pure helpers: lwwSrcWins ties keep dst; parsers split fork sids', function () {
  assert.equal(S.lwwSrcWins({ updatedAt: 5, deviceId: 'a' }, { updatedAt: 6, deviceId: 'a' }), false);
  assert.equal(S.lwwSrcWins({ updatedAt: 6, deviceId: 'a' }, { updatedAt: 5, deviceId: 'a' }), true);
  assert.equal(S.lwwSrcWins({ updatedAt: 5, deviceId: 'b' }, { updatedAt: 5, deviceId: 'a' }), true);
  assert.equal(S.lwwSrcWins({ updatedAt: 5, deviceId: 'a' }, { updatedAt: 5, deviceId: 'a' }), false);
  assert.equal(S.lwwSrcWins(null, { updatedAt: 5 }), false);
  assert.equal(S.lwwSrcWins({ updatedAt: 5 }, null), true);
  assert.equal(S.lwwSrcWins({ updatedAt: 0 }, null), false);
  assert.deepEqual(S.parseStarsKey('bgd_qs_stars_u:5_123'), { account: 'u:5', gameId: '123' });
  assert.deepEqual(S.parseLogKey('bgd_qs_log_u:5_123'), { account: 'u:5', gameId: '123' });
  assert.deepEqual(S.parseAccountKey('bgd_qs2_queue_u:5'), { family: 'queue', account: 'u:5' });
  assert.equal(S.parseAccountKey('bgd_qs_stars_123'), null, 'unscoped stays ungrouped');
  assert.equal(S.parseAccountKey(S.scopeKey('alice')), null, 'registry keys excluded');
  assert.equal(S.parseAccountKey('bgd_qs2_settings'), null);
});

/* ---------------- adoption (F2 #1, F4 T1/T2/T3/T9/T10/T11/T14, F5 G1/G2/G5) ---------------- */

test('F2#1/T1: fresh install writes only the boot marker; rerun writes nothing', async function () {
  const rig = createRig();
  const spy = spySets(rig);
  const report = await rig.store.ensureScopeRegistry();
  spy.restore();
  assert.equal(report.ok, true);
  assert.equal(report.adopted, true);
  const dump = rig.chrome.storage.local._dump();
  assert.deepEqual(Object.keys(dump).sort(), [S.SCOPE_BOOT_KEY]);
  const spy2 = spySets(rig);
  await rig.store.ensureScopeRegistry();
  assert.equal(spy2.calls.length, 0, 'steady-state rerun is write-free');
  spy2.restore();
});

test('F2#1/T2/T3/T14/G1: bound install adoption is metadata-only and idempotent', async function () {
  const rig = createRig();
  const seed = {};
  for (let g = 1; g <= 90; g++) {
    seed['bgd_qs_stars_TestUser_' + g] = 4;
    seed['bgd_qs2_meta_TestUser_' + g] = { updatedAt: 1000 + g, deviceId: 'd', syncedAt: null };
  }
  seed[S.devKey('TestUser')] = devRec({ userId: 42, username: 'TestUser', boundAt: 5000 });
  seed[S.ACTIVE_KEY] = 'TestUser';
  seed[S.migratedKey('TestUser')] = true;
  seed[S.lastPullKey('TestUser')] = { serverAt: 9000, wallAt: 8000 };
  seed[S.queueKey('TestUser')] = { '7': { stars: 3, updatedAt: 7000, deviceId: 'd' } };
  await rig.seed(seed);
  const before = dataDump(rig);
  await rig.store.ensureScopeRegistry();
  assert.deepEqual(dataDump(rig), before, 'zero data keys moved (I5)');
  const dump = rig.chrome.storage.local._dump();
  assert.deepEqual(dump[S.scopeKey(S.nameKey('TestUser'))],
    { sid: 'TestUser', userId: 42, publicId: null, username: 'TestUser', at: 5000 });
  assert.equal(dump[S.uidKey(42)].sid, 'TestUser');
  assert.equal(dump[S.ACTIVE_SCOPE_KEY], 'TestUser');
  assert.equal(dump[S.ACTIVE_KEY], 'TestUser', 'legacy pointer untouched');
  assert.equal(dump[S.migratedKey('TestUser')], true, 'flag preserved (T14)');
  assert.ok(!Object.keys(dump).some(function (k) { return k.indexOf('u:') !== -1; }), 'no fork sids invented');
  const once = rig.chrome.storage.local._dump();
  await rig.store.ensureScopeRegistry();
  assert.deepEqual(rig.chrome.storage.local._dump(), once, 'second run byte-identical');
});

test('F4 T9/T10/T11: unscoped family ignored; active pointer derivation rules', async function () {
  const rig = createRig();
  await rig.seed({ 'bgd_qs_stars_123': 4 });
  const r1 = await rig.store.ensureScopeRegistry();
  assert.deepEqual(r1.duplicates, []);
  assert.equal(rig.chrome.storage.local._dump()[S.scopeKey('123')], undefined);
  assert.equal(rig.chrome.storage.local._dump()['bgd_qs_stars_123'], 4);
  assert.equal(rig.chrome.storage.local._dump()[S.ACTIVE_SCOPE_KEY], undefined, 'no active_scope invented');
  const rig2 = createRig();
  await rig2.seed({ [S.ACTIVE_KEY]: 'Bob', 'bgd_qs_stars_Bob_1': 3 });
  await rig2.store.ensureScopeRegistry();
  assert.equal(rig2.chrome.storage.local._dump()[S.ACTIVE_SCOPE_KEY], 'Bob');
});

test('F4 T4/G4: case variants adopt the device scope and flag the duplicate', async function () {
  const rig = createRig();
  await rig.seed({
    'bgd_qs_stars_Alice_1': 4,
    'bgd_qs_stars_alice_1': 2,
    [S.devKey('Alice')]: devRec({ username: 'Alice' }),
    [S.ACTIVE_KEY]: 'Alice',
  });
  const report = await rig.store.ensureScopeRegistry();
  const dump = rig.chrome.storage.local._dump();
  assert.equal(dump[S.scopeKey('alice')].sid, 'Alice');
  assert.equal(dump['bgd_qs_stars_alice_1'], 2, 'variant family untouched');
  assert.ok(report.duplicates.some(function (d) {
    return d.key === 'alice' && d.reason === 'case-variant' && d.accounts.length === 2;
  }));
});

test('F4 T6: two uids under one lower-cased name keep a null alias uid and both indexes', async function () {
  const rig = createRig();
  await rig.seed({
    [S.devKey('Alice')]: devRec({ userId: 7, username: 'Alice', boundAt: 1000 }),
    [S.devKey('alice')]: devRec({ userId: 9, username: 'alice', boundAt: 2000, deviceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }),
    [S.ACTIVE_KEY]: 'Alice',
  });
  const report = await rig.store.ensureScopeRegistry();
  const dump = rig.chrome.storage.local._dump();
  assert.equal(dump[S.scopeKey('alice')].userId, null, 'ambiguous boot asserts no uid (Q-MIG-3)');
  assert.equal(dump[S.uidKey(7)].sid, 'Alice');
  assert.equal(dump[S.uidKey(9)].sid, 'alice');
  assert.ok(dump[S.devKey('Alice')] && dump[S.devKey('alice')], 'both devices intact');
  assert.ok(report.duplicates.some(function (d) { return d.reason === 'two-uids-one-name'; }));
});

test('F4 T5/T6/T12/D4: rename scar and two-uid name flag, never merge at boot', async function () {
  const rig = createRig();
  await rig.seed({
    [S.devKey('Alice')]: devRec({ userId: 7, username: 'Alice', boundAt: 1000 }),
    [S.devKey('bob')]: devRec({ userId: 9, username: 'bob', boundAt: 2000, deviceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }),
    'bgd_qs_stars_Alice_1': 4,
    'bgd_qs2_meta_Alice_1': { updatedAt: 3000, deviceId: 'a', syncedAt: null },
    'bgd_qs_stars_bob_1': 2,
    'bgd_qs2_meta_bob_1': { updatedAt: 4000, deviceId: 'b', syncedAt: null },
  });
  const before = dataDump(rig);
  const report = await rig.store.ensureScopeRegistry();
  assert.deepEqual(dataDump(rig), before, 'bootstrap merges nothing');
  const dump = rig.chrome.storage.local._dump();
  assert.ok(dump[S.devKey('Alice')] && dump[S.devKey('bob')], 'both dev records intact');
  assert.equal(dump[S.uidKey(7)].sid, 'Alice');
  assert.equal(dump[S.uidKey(9)].sid, 'bob');
  assert.equal(Object.keys(dump).filter(function (k) { return k.indexOf(S.MERGE_PREFIX) === 0; }).length, 0, 'no journal written');
  // T12: export still collects both families once per game.
  const exp = await exportSim(rig);
  assert.equal(exp.ratings.length, 1);
  assert.equal(exp.ratings[0].stars, 2, 'newer bob rating wins the single slot');
});

/* ---------------- resolveScope (F2 #2) ---------------- */

test('F2#2: resolveScope fresh bare sid, case convergence, no overwrite, create:false', async function () {
  const rig = createRig();
  const fresh = await rig.store.resolveScope('Alice');
  assert.equal(fresh.sid, 'Alice');
  assert.equal(fresh.userId, null);
  assert.equal(fresh.source, 'fresh');
  const again = await rig.store.resolveScope('alice');
  assert.equal(again.sid, 'Alice', 'one alias for case variants');
  assert.equal(again.source, 'alias');
  const fb = await rig.store.resolveScope('Carol', { create: false });
  assert.equal(fb.sid, 'Carol');
  assert.equal(fb.source, 'fallback');
  assert.equal(rig.chrome.storage.local._dump()[S.scopeKey('carol')], undefined, 'create:false writes nothing');
  await rig.seed({ [S.scopeKey('dave')]: aliasEntry({ sid: 'u:9', username: 'Dave', userId: 9 }) });
  const kept = await rig.store.resolveScope('Dave');
  assert.equal(kept.sid, 'u:9', 'existing alias never overwritten');
});

/* ---------------- bind planning (F2 #3-#6, F5 A1-A3/G2, D1/D2) ---------------- */

test('F2#3/G2: pre-bind family binds onto its bare sid with zero movement', async function () {
  const rig = createRig();
  await rig.seed({
    'bgd_qs_stars_Alice_1': 4,
    [S.queueKey('Alice')]: { '1': { stars: 4, updatedAt: 5, deviceId: 'x' } },
    [S.lastPullKey('Alice')]: { serverAt: 9, wallAt: 9 },
    [S.migratedKey('Alice')]: true,
  });
  await rig.store.resolveScope('Alice');
  await seedPending(rig, 'cccccccccccccccccccccccccccccccc');
  const dataKeys = ['bgd_qs_stars_Alice_1', S.queueKey('Alice'), S.lastPullKey('Alice'), S.migratedKey('Alice')];
  const beforeData = {};
  dataKeys.forEach(function (k) { beforeData[k] = rig.chrome.storage.local._dump()[k]; });
  const res = await bindLikeSw(rig.store,
    { userId: 7, publicId: null, username: 'Alice' },
    { deviceId: 'cccccccccccccccccccccccccccccccc', serverUrl: 'http://localhost:8787' });
  assert.equal(res.ok, true);
  assert.equal(res.sid, 'Alice');
  const afterData = {};
  dataKeys.forEach(function (k) { afterData[k] = rig.chrome.storage.local._dump()[k]; });
  assert.deepEqual(afterData, beforeData, 'stars/queue/lastpull/migrated untouched');
  const dump = rig.chrome.storage.local._dump();
  assert.equal(dump[S.devKey('Alice')].userId, 7);
  assert.equal(dump[S.PENDING_KEY], undefined, 'pending consumed');
  assert.equal((await rig.store.getProof('alice')).source, 'bind');
});

test('F2#4/D1: rename bind keeps the old sid, retains the old alias, flips active', async function () {
  const rig = createRig();
  await rig.seed({
    [S.devKey('Alice')]: devRec({ username: 'Alice' }),
    [S.scopeKey('alice')]: aliasEntry({ username: 'Alice' }),
    [S.uidKey(7)]: aliasEntry({ username: 'Alice' }),
    [S.ACTIVE_KEY]: 'Alice',
    [S.ACTIVE_SCOPE_KEY]: 'Alice',
    [S.queueKey('Alice')]: { '1': { stars: 4, updatedAt: 5, deviceId: 'x' } },
  });
  await seedPending(rig, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  const qBefore = rig.chrome.storage.local._dump()[S.queueKey('Alice')];
  const res = await bindLikeSw(rig.store,
    { userId: 7, publicId: null, username: 'alice2' },
    { deviceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', serverUrl: 'http://localhost:8787' });
  assert.equal(res.ok, true);
  assert.equal(res.sid, 'Alice', 'same uid reuses the indexed sid');
  const dump = rig.chrome.storage.local._dump();
  assert.equal(dump[S.scopeKey('alice2')].sid, 'Alice');
  assert.equal(dump[S.scopeKey('alice')].sid, 'Alice', 'old alias retained');
  assert.equal(dump[S.ACTIVE_KEY], 'alice2');
  assert.deepEqual(dump[S.queueKey('Alice')], qBefore);
});

test('F2#5/D2: squat bind forks to u:<uid> and leaves the victim family identical', async function () {
  const rig = createRig();
  await rig.seed({
    [S.devKey('Alice')]: devRec({ userId: 7, username: 'Alice' }),
    [S.scopeKey('alice')]: aliasEntry({ userId: 7, username: 'Alice' }),
    [S.uidKey(7)]: aliasEntry({ userId: 7, username: 'Alice' }),
    'bgd_qs_stars_Alice_1': 5,
  });
  await seedPending(rig, 'dddddddddddddddddddddddddddddddd');
  const victimStars = rig.chrome.storage.local._dump()['bgd_qs_stars_Alice_1'];
  const res = await bindLikeSw(rig.store,
    { userId: 9, publicId: null, username: 'alice' },
    { deviceId: 'dddddddddddddddddddddddddddddddd', serverUrl: 'http://localhost:8787' });
  assert.equal(res.ok, true);
  assert.equal(res.sid, 'u:9');
  const dump = rig.chrome.storage.local._dump();
  assert.equal(dump['bgd_qs_stars_Alice_1'], victimStars, 'victim family untouched');
  assert.equal(dump[S.devKey('Alice')].userId, 7);
  assert.equal(dump[S.uidKey(7)].sid, 'Alice');
  assert.equal(dump[S.uidKey(9)].sid, 'u:9');
  assert.equal(dump[S.scopeKey('alice')].sid, 'u:9');
});

test('F2#6: rowid reuse forks by publicId and keeps pub_P1 intact', async function () {
  const rig = createRig();
  await rig.seed({
    [S.devKey('Alice')]: devRec({ userId: 7, publicId: 'P1', username: 'Alice' }),
    [S.scopeKey('alice')]: aliasEntry({ userId: 7, publicId: 'P1' }),
    [S.uidKey(7)]: aliasEntry({ userId: 7, publicId: 'P1' }),
    [S.pubKey('P1')]: aliasEntry({ userId: 7, publicId: 'P1' }),
    'bgd_qs_stars_Alice_1': 5,
  });
  await seedPending(rig, 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee');
  const res = await bindLikeSw(rig.store,
    { userId: 7, publicId: 'P2', username: 'Alice' },
    { deviceId: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', serverUrl: 'http://localhost:8787' });
  assert.equal(res.sid, 'u:P2');
  const dump = rig.chrome.storage.local._dump();
  assert.equal(dump[S.pubKey('P1')].sid, 'Alice', 'P1 index untouched');
  assert.equal(dump[S.pubKey('P2')].sid, 'u:P2');
  assert.equal(dump['bgd_qs_stars_Alice_1'], 5);
  assert.equal(dump[S.devKey('Alice')].publicId, 'P1');
});

test('F5 A1/A2/A3 + F2#19: bind batch is one set(); a failed batch writes nothing', async function () {
  const rig = createRig();
  await seedPending(rig, 'ffffffffffffffffffffffffffffffff');
  const spy = spySets(rig);
  const res = await bindLikeSw(rig.store,
    { userId: 11, publicId: 'PX', username: 'Zed' },
    { deviceId: 'ffffffffffffffffffffffffffffffff', serverUrl: 'http://localhost:8787' });
  spy.restore();
  assert.equal(res.ok, true);
  const bindCall = spy.calls.filter(function (ks) { return ks.indexOf(S.devKey('Zed')) !== -1; })[0];
  assert.ok(bindCall, 'batch contains the device key');
  ['bgd_qs2_uid_11', 'bgd_qs2_pub_PX', 'bgd_qs2_scope_zed', 'bgd_qs2_proof_zed',
   S.ACTIVE_SCOPE_KEY, S.ACTIVE_KEY].forEach(function (k) {
    assert.ok(bindCall.indexOf(k) !== -1, 'single set carries ' + k);
  });
  // A1: the batch set itself fails -> no partial bind, pending retained.
  const rig2 = createRig();
  await seedPending(rig2, 'ffffffffffffffffffffffffffffffff');
  const spy2 = spySets(rig2, { failOn: 1 });
  let threw = false;
  try {
    await bindLikeSw(rig2.store,
      { userId: 11, publicId: null, username: 'Zed' },
      { deviceId: 'ffffffffffffffffffffffffffffffff', serverUrl: 'http://localhost:8787' });
  } catch (_) { threw = true; }
  spy2.restore();
  assert.equal(threw, true);
  const dump2 = rig2.chrome.storage.local._dump();
  assert.equal(dump2[S.devKey('Zed')], undefined);
  assert.equal(dump2[S.uidKey(11)], undefined);
  assert.ok(dump2[S.PENDING_KEY], 'pending retained for a fresh challenge');
});

test('bind validation: invalid verified identity rejects with zero writes', async function () {
  const rig = createRig();
  await seedPending(rig, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  const before = rig.chrome.storage.local._dump();
  const res = await bindLikeSw(rig.store,
    { userId: 'nope', publicId: null, username: 'Alice' },
    { deviceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', serverUrl: 'http://localhost:8787' });
  assert.deepEqual(res, { ok: false, error: 'scope_invalid_identity' });
  assert.deepEqual(rig.chrome.storage.local._dump(), before);
  const rig2 = createRig();
  await seedPending(rig2, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  const res2 = await bindLikeSw(rig2.store,
    { userId: 3, publicId: 'bad space', username: 'Alice' },
    { deviceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', serverUrl: 'http://localhost:8787' });
  assert.equal(res2.error, 'scope_invalid_identity');
  assert.deepEqual(Object.keys(rig2.chrome.storage.local._dump()).sort(), [S.PENDING_KEY]);
});

/* ---------------- repair (F2 #7/#8/#13-#16, F5 A5/B1-B6) ---------------- */

test('F2#7/#13/B2/B4: repair rebuilds missing/wrong indexes from the device record', async function () {
  const rig = createRig();
  await rig.seed({
    [S.devKey('Alice')]: devRec({ userId: 7, username: 'Alice' }),
    [S.scopeKey('alice')]: aliasEntry({ username: 'Alice' }),
    [S.uidKey(7)]: aliasEntry({ sid: 'Bob', username: 'Bob' }),
    [S.SCOPE_BOOT_KEY]: { v: 1, at: 1 },
  });
  await rig.store.ensureScopeRegistry();
  let dump = rig.chrome.storage.local._dump();
  assert.equal(dump[S.uidKey(7)].sid, 'Alice', 'device wins over a wrong index (B4)');
  // B2: index deleted entirely.
  const rig2 = createRig();
  await rig2.seed({
    [S.devKey('Alice')]: devRec({ userId: 7, username: 'Alice' }),
    [S.scopeKey('alice')]: aliasEntry({}),
    [S.SCOPE_BOOT_KEY]: { v: 1, at: 1 },
  });
  await rig2.store.ensureScopeRegistry();
  dump = rig2.chrome.storage.local._dump();
  assert.equal(dump[S.uidKey(7)].sid, 'Alice', 'index rebuilt from dev (B2)');
});

test('F2#13: index for a revoked uid is kept; index squatting another sid is removed', async function () {
  const rig = createRig();
  await rig.seed({
    [S.devKey('Alice')]: devRec({ userId: 7, username: 'Alice' }),
    [S.uidKey(99)]: aliasEntry({ sid: 'Ghost', userId: 99, username: 'Ghost' }),
    [S.uidKey(55)]: aliasEntry({ sid: 'Alice', userId: 55, username: 'Alice' }),
    [S.SCOPE_BOOT_KEY]: { v: 1, at: 1 },
  });
  await rig.store.ensureScopeRegistry();
  const dump = rig.chrome.storage.local._dump();
  assert.equal(dump[S.uidKey(99)].sid, 'Ghost', 'revoked-uid memory kept');
  assert.equal(dump[S.uidKey(55)], undefined, 'entry pointing at a foreign device removed');
  assert.equal(dump[S.uidKey(7)].sid, 'Alice');
});

test('F2#14/B1/B3: repair rebuilds a missing alias and repoints a stale one at boundAt', async function () {
  const rig = createRig();
  await rig.seed({
    [S.devKey('Alice')]: devRec({ userId: 7, username: 'Alice', boundAt: 4242 }),
    [S.scopeKey('alice')]: aliasEntry({ sid: 'Other', username: 'Alice', at: 9999 }),
    [S.scopeKey('oldname')]: aliasEntry({ sid: 'Alice', userId: 7, username: 'oldname', at: 1111 }),
    [S.SCOPE_BOOT_KEY]: { v: 1, at: 1 },
  });
  await rig.store.ensureScopeRegistry();
  const dump = rig.chrome.storage.local._dump();
  assert.deepEqual(dump[S.scopeKey('alice')],
    { sid: 'Alice', userId: 7, publicId: null, username: 'Alice', at: 4242 }, 'device wins over alias (B3)');
  assert.deepEqual(dump[S.scopeKey('oldname')],
    aliasEntry({ sid: 'Alice', userId: 7, username: 'oldname', at: 1111 }), 'pre-rename alias untouched');
  const rig2 = createRig();
  await rig2.seed({
    [S.devKey('Bob')]: devRec({ userId: 8, username: 'Bob', boundAt: 7777 }),
    [S.SCOPE_BOOT_KEY]: { v: 1, at: 1 },
  });
  await rig2.store.ensureScopeRegistry();
  assert.deepEqual(rig2.chrome.storage.local._dump()[S.scopeKey('bob')],
    { sid: 'Bob', userId: 8, publicId: null, username: 'Bob', at: 7777 }, 'alias rebuilt from dev (B1)');
});

test('F2#8: crash after the bind batch leaves pending; repair removes it', async function () {
  const rig = createRig();
  await rig.seed({
    [S.devKey('Alice')]: devRec({ deviceId: 'stale-device-id-000000000001', username: 'Alice' }),
    [S.PENDING_KEY]: {
      token: 't', username: 'Alice', deviceId: 'stale-device-id-000000000001',
      serverUrl: 'http://localhost:8787', expiresAt: 1, createdAt: 1,
    },
    [S.SCOPE_BOOT_KEY]: { v: 1, at: 1 },
  });
  await rig.store.ensureScopeRegistry();
  assert.equal(rig.chrome.storage.local._dump()[S.PENDING_KEY], undefined);
});

test('F2#15: invalid device record is kept untouched, reported, and does not block repair', async function () {
  const rig = createRig();
  await rig.seed({
    [S.devKey('Bad')]: { userId: 'x', username: 'Bad', deviceId: 'bad-device-id', serverUrl: 'http://localhost:8787', boundAt: 5 },
    [S.devKey('Alice')]: devRec({ username: 'Alice' }),
    [S.SCOPE_BOOT_KEY]: { v: 1, at: 1 },
  });
  const report = await rig.store.ensureScopeRegistry();
  assert.deepEqual(report.invalidDevices, ['Bad']);
  const dump = rig.chrome.storage.local._dump();
  assert.equal(dump[S.devKey('Bad')].userId, 'x', 'invalid record untouched');
  assert.equal(dump[S.uidKey(7)].sid, 'Alice', 'valid devices still repaired');
  assert.equal((await rig.store.getSettings()).lastError, 'scope_repair_failed');
  assert.deepEqual((await rig.store.listDevices()).map(function (d) { return d.account; }).sort(), ['Alice', 'Bad'],
    'listDevices legacy scan unchanged');
});

test('F2#16: same-identity conflict keeps both devices; index candidate is deterministic', async function () {
  const rig = createRig();
  await rig.seed({
    [S.devKey('bob')]: devRec({ userId: 7, username: 'bob', boundAt: 1000, deviceId: 'd-bob-0000000000000000000001' }),
    [S.devKey('Alice')]: devRec({ userId: 7, username: 'Alice', boundAt: 2000, deviceId: 'd-alice-000000000000000001' }),
    [S.scopeKey('alice')]: aliasEntry({ sid: 'Alice', username: 'Alice' }),
    [S.SCOPE_BOOT_KEY]: { v: 1, at: 1 },
  });
  const report = await rig.store.ensureScopeRegistry();
  assert.ok(report.conflicts.some(function (c) { return c.userId === 7 && c.sids.length === 2; }));
  const dump = rig.chrome.storage.local._dump();
  assert.ok(dump[S.devKey('Alice')] && dump[S.devKey('bob')], 'neither device deleted');
  assert.equal(dump[S.uidKey(7)].sid, 'Alice', 'alias-pointing sid wins the index');
  // Existing valid index beats the alias rule on the next seed.
  const rig2 = createRig();
  await rig2.seed({
    [S.devKey('bob')]: devRec({ userId: 7, username: 'bob', boundAt: 1000, deviceId: 'd-bob-0000000000000000000001' }),
    [S.devKey('Alice')]: devRec({ userId: 7, username: 'Alice', boundAt: 2000, deviceId: 'd-alice-000000000000000001' }),
    [S.uidKey(7)]: aliasEntry({ sid: 'bob', username: 'bob' }),
    [S.SCOPE_BOOT_KEY]: { v: 1, at: 1 },
  });
  await rig2.store.ensureScopeRegistry();
  assert.equal(rig2.chrome.storage.local._dump()[S.uidKey(7)].sid, 'bob', 'existing valid index wins');
});

test('repair: rowid-reuse pair points uid_ at latest boundAt and each pub_ at its own sid', async function () {
  const rig = createRig();
  await rig.seed({
    [S.devKey('Alice')]: devRec({ userId: 7, publicId: 'P1', username: 'Alice', boundAt: 1000 }),
    [S.devKey('bob')]: devRec({ userId: 7, publicId: 'P2', username: 'bob', boundAt: 2000, deviceId: 'd-bob-0000000000000000000002' }),
    [S.SCOPE_BOOT_KEY]: { v: 1, at: 1 },
  });
  await rig.store.ensureScopeRegistry();
  const dump = rig.chrome.storage.local._dump();
  assert.equal(dump[S.uidKey(7)].sid, 'bob', 'uid_ follows the latest boundAt');
  assert.equal(dump[S.pubKey('P1')].sid, 'Alice');
  assert.equal(dump[S.pubKey('P2')].sid, 'bob');
});

test('F5 B5/B6/A5: dev-less alias/index survive as advisory; future alias still yields to dev', async function () {
  const rig = createRig();
  await rig.seed({
    [S.scopeKey('ghost')]: aliasEntry({ sid: 'Ghost', userId: 33, username: 'Ghost' }),
    [S.uidKey(33)]: aliasEntry({ sid: 'Ghost', userId: 33, username: 'Ghost' }),
    [S.SCOPE_BOOT_KEY]: { v: 1, at: 1 },
  });
  await rig.store.ensureScopeRegistry();
  const dump = rig.chrome.storage.local._dump();
  assert.equal(dump[S.scopeKey('ghost')].sid, 'Ghost', 'advisory alias kept');
  assert.equal((await rig.store.listDevices()).length, 0, 'no phantom device: nothing drains');
  const rig2 = createRig();
  rig2.clock.now = 1000000;
  await rig2.seed({
    [S.devKey('Alice')]: devRec({ userId: 7, username: 'Alice', boundAt: 900000 }),
    [S.scopeKey('alice')]: aliasEntry({ sid: 'Alice', username: 'Alice', at: rig2.clock.now + 10 * DAY }),
    [S.uidKey(7)]: aliasEntry({}),
    [S.SCOPE_BOOT_KEY]: { v: 1, at: 1 },
  });
  const decision = await rig2.store.pickReuseDevice('Alice', 'http://localhost:8787');
  assert.equal(decision.reuse, false);
  assert.equal(decision.reason, 'stale_alias', 'future stamp counts stale (B6/E3)');
  await rig2.store.ensureScopeRegistry();
  assert.equal(rig2.chrome.storage.local._dump()[S.scopeKey('alice')].at, 900000, 'device wins over future-dated alias');
});

/* ---------------- parks / supersede (F2 #9-#12, F5 C1-C5) ---------------- */

test('F2#9/C1/C2: supersede parks verbatim before overwrite; park survives a failed revoke', async function () {
  const rig = createRig();
  const old = devRec({ userId: 7, username: 'Alice', deviceId: 'old-device-id-0000000000001' });
  await rig.seed({
    [S.devKey('Alice')]: old,
    [S.scopeKey('alice')]: aliasEntry({}),
    [S.uidKey(7)]: aliasEntry({}),
  });
  await seedPending(rig, 'new-device-id-0000000000002');
  const spy = spySets(rig);
  const res = await bindLikeSw(rig.store,
    { userId: 7, publicId: null, username: 'Alice' },
    { deviceId: 'new-device-id-0000000000002', serverUrl: 'http://localhost:8787' });
  spy.restore();
  assert.equal(res.ok, true);
  assert.equal(res.sid, 'Alice');
  assert.equal(res.supersededParked, true);
  const parkIdx = spy.calls.findIndex(function (ks) { return ks.indexOf(S.retiredKey(old.deviceId)) !== -1; });
  const devIdx = spy.calls.findIndex(function (ks) { return ks.indexOf(S.devKey('Alice')) !== -1; });
  assert.ok(parkIdx !== -1 && devIdx !== -1 && parkIdx < devIdx, 'park commits before the slot is reused');
  let dump = rig.chrome.storage.local._dump();
  assert.deepEqual(dump[S.retiredKey(old.deviceId)].record, old, 'old credential survives verbatim in the park (C2 amended)');
  assert.equal(dump[S.devKey('Alice')].deviceId, 'new-device-id-0000000000002');
  // Revoke failure keeps the park; a later success removes it (C1/C4).
  await rig.store.updateParkAttempt(old.deviceId, { lastError: 'http_500', nextRetryAt: rig.clock.now + 30000 });
  const parked = await rig.store.listParked();
  assert.equal(parked.length, 1);
  assert.equal(parked[0].attempts, 1);
  assert.equal(parked[0].lastError, 'http_500');
  await rig.store.removePark(old.deviceId);
  assert.equal((await rig.store.listParked()).length, 0);
  dump = rig.chrome.storage.local._dump();
  assert.equal(dump[S.devKey('Alice')].deviceId, 'new-device-id-0000000000002', 'bind stayed usable throughout');
});

test('F2#10: park-set failure aborts the bind with zero batch writes', async function () {
  const rig = createRig();
  const old = devRec({ userId: 7, username: 'Alice', deviceId: 'old-device-id-0000000000001' });
  await rig.seed({ [S.devKey('Alice')]: old, [S.scopeKey('alice')]: aliasEntry({}), [S.uidKey(7)]: aliasEntry({}) });
  await seedPending(rig, 'new-device-id-0000000000002');
  await rig.store.setSession({ username: 'Alice', signedIn: true, at: rig.clock.now });
  const spy = spySets(rig, { failOn: 1 });
  let threw = false;
  try {
    await bindLikeSw(rig.store,
      { userId: 7, publicId: null, username: 'Alice' },
      { deviceId: 'new-device-id-0000000000002', serverUrl: 'http://localhost:8787' });
  } catch (_) { threw = true; }
  spy.restore();
  assert.equal(threw, true);
  const dump = rig.chrome.storage.local._dump();
  assert.deepEqual(dump[S.devKey('Alice')], old, 'slot never overwritten');
  assert.ok(dump[S.PENDING_KEY], 'pending retained');
});

test('F2#11/#12: disconnect/revoke storage sequences keep index memory and clear pointing actives', async function () {
  const rig = createRig();
  rig.clock.now = 5000000;
  await rig.seed({
    [S.devKey('Alice')]: devRec({ userId: 7, username: 'Alice', boundAt: 4000000 }),
    [S.scopeKey('alice')]: aliasEntry({ at: 4000000 }),
    [S.uidKey(7)]: aliasEntry({ at: 4000000 }),
    [S.ACTIVE_SCOPE_KEY]: 'Alice',
    [S.ACTIVE_KEY]: 'Alice',
    [S.SESSION_KEY]: { username: 'Alice', signedIn: true, at: 4000001, sid: 'Alice' },
    [S.SCOPE_BOOT_KEY]: { v: 1, at: 1 },
  });
  // Disconnect offline: park first, then clear locally; park retained.
  const park = await rig.store.parkDevice('Alice', 'disconnect');
  assert.ok(park);
  const removed = await rig.store.clearBindingLocal('Alice');
  assert.equal(removed.userId, 7);
  let dump = rig.chrome.storage.local._dump();
  assert.equal(dump[S.devKey('Alice')], undefined);
  assert.equal(dump[S.ACTIVE_SCOPE_KEY], undefined, 'pointing active_scope cleared');
  assert.equal(dump[S.ACTIVE_KEY], undefined, 'matching legacy active cleared');
  assert.equal(dump[S.uidKey(7)].sid, 'Alice', 'index memory kept for rebind');
  assert.equal(dump[S.SESSION_KEY].sid, null, 'session hint cleared with the binding');
  assert.equal((await rig.store.listParked()).length, 1, 'failed revoke leaves the park for boot retry');
  await rig.store.removePark(park.record.deviceId);
  assert.equal((await rig.store.listParked()).length, 0);
  // Redundant park (live device identical) is swept by repair.
  await rig.seed({ [S.devKey('Alice')]: devRec({ userId: 7, username: 'Alice' }) });
  await rig.store.parkDevice('Alice', 'disconnect');
  await rig.store.ensureScopeRegistry();
  assert.equal((await rig.store.listParked()).length, 0, 'redundant park removed by repair');
});

/* ---------------- reuse gates (F2 #17, F5 E1-E6) ---------------- */

async function seedReusable(rig, over) {
  const o = over || {};
  const t = rig.clock.now;
  await rig.seed({
    [S.devKey('Alice')]: devRec({
      userId: 7, publicId: o.devPub === undefined ? 'P1' : o.devPub,
      username: 'Alice', deviceId: 'reuse-device-id-00000000001',
      serverUrl: o.serverUrl || 'http://localhost:8787',
      boundAt: o.boundAt === undefined ? t - 1000 : o.boundAt,
    }),
    [S.scopeKey('alice')]: aliasEntry({
      sid: 'Alice', userId: 7,
      publicId: o.aliasPub === undefined ? 'P1' : o.aliasPub,
      at: o.aliasAt === undefined ? t - 1000 : o.aliasAt,
    }),
    [S.uidKey(7)]: aliasEntry({ sid: o.uidSid || 'Alice', userId: 7, publicId: o.uidPub === undefined ? 'P1' : o.uidPub }),
    [S.pubKey('P1')]: aliasEntry({ sid: 'Alice', userId: 7, publicId: 'P1' }),
  });
}

test('F2#17/E1/E2/E3/E5/E6: reuse agrees -> reuse; every guard failure mints fresh read-only', async function () {
  { // E1 agree + fresh -> reuse, and picking mutates nothing (E6 store half).
    const rig = createRig();
    await seedReusable(rig);
    const before = rig.chrome.storage.local._dump();
    const d = await rig.store.pickReuseDevice('Alice', 'http://localhost:8787');
    assert.equal(d.reuse, true);
    assert.equal(d.deviceId, 'reuse-device-id-00000000001');
    assert.equal(d.reason, 'ok');
    assert.deepEqual(rig.chrome.storage.local._dump(), before, 'decision is read-only');
  }
  { // E2 stale beyond 30d.
    const rig = createRig();
    await seedReusable(rig, { boundAt: rig.clock.now - S.REUSE_MAX_AGE_MS - 1, aliasAt: rig.clock.now - S.REUSE_MAX_AGE_MS - 1 });
    const d = await rig.store.pickReuseDevice('Alice', 'http://localhost:8787');
    assert.deepEqual([d.reuse, d.reason], [false, 'stale_alias']);
  }
  { // E3 future boundAt.
    const rig = createRig();
    await seedReusable(rig, { boundAt: rig.clock.now + 60000, aliasAt: rig.clock.now + 60000 });
    const d = await rig.store.pickReuseDevice('Alice', 'http://localhost:8787');
    assert.deepEqual([d.reuse, d.reason], [false, 'stale_alias']);
  }
  { // Index mismatch (torn batch).
    const rig = createRig();
    await seedReusable(rig, { uidSid: 'Elsewhere' });
    const d = await rig.store.pickReuseDevice('Alice', 'http://localhost:8787');
    assert.deepEqual([d.reuse, d.reason], [false, 'index_mismatch']);
  }
  { // No device behind the alias.
    const rig = createRig();
    await rig.seed({
      [S.scopeKey('alice')]: aliasEntry({ userId: 7, publicId: 'P1', at: rig.clock.now }),
      [S.uidKey(7)]: aliasEntry({ userId: 7, publicId: 'P1' }),
      [S.pubKey('P1')]: aliasEntry({ userId: 7, publicId: 'P1' }),
    });
    const d = await rig.store.pickReuseDevice('Alice', 'http://localhost:8787');
    assert.deepEqual([d.reuse, d.reason], [false, 'no_device']);
  }
  { // E4 device uid disagrees with alias uid.
    const rig = createRig();
    await seedReusable(rig);
    await rig.seed({ [S.devKey('Alice')]: devRec({ userId: 8, publicId: 'P1', username: 'Alice', boundAt: rig.clock.now }) });
    const d = await rig.store.pickReuseDevice('Alice', 'http://localhost:8787');
    assert.deepEqual([d.reuse, d.reason], [false, 'no_device']);
  }
  { // Server mismatch.
    const rig = createRig();
    await seedReusable(rig, { serverUrl: 'https://other.example' });
    const d = await rig.store.pickReuseDevice('Alice', 'http://localhost:8787');
    assert.deepEqual([d.reuse, d.reason], [false, 'server_mismatch']);
  }
  { // Parked superseded candidate.
    const rig = createRig();
    await seedReusable(rig);
    await rig.seed({
      [S.retiredKey('reuse-device-id-00000000001')]: {
        record: devRec({ deviceId: 'reuse-device-id-00000000001' }), sid: 'Alice',
        reason: 'superseded', parkedAt: rig.clock.now, attempts: 0, lastError: null, nextRetryAt: rig.clock.now,
      },
    });
    const d = await rig.store.pickReuseDevice('Alice', 'http://localhost:8787');
    assert.deepEqual([d.reuse, d.reason], [false, 'parked']);
  }
  { // Conflict: second compatible device.
    const rig = createRig();
    await seedReusable(rig);
    await rig.seed({
      [S.devKey('bob')]: devRec({ userId: 7, publicId: null, username: 'bob', boundAt: rig.clock.now, deviceId: 'second-device-id-0000000002' }),
    });
    const d = await rig.store.pickReuseDevice('Alice', 'http://localhost:8787');
    assert.deepEqual([d.reuse, d.reason], [false, 'conflict']);
  }
  { // E5 no alias history.
    const rig = createRig();
    const d = await rig.store.pickReuseDevice('Nobody', 'http://localhost:8787');
    assert.deepEqual([d.reuse, d.reason], [false, 'no_alias']);
  }
});

/* ---------------- session/proof (F2 #18 converged shape) ---------------- */

test('F2#18: session sid hint + per-name proof; reports never freshen or clear proof', async function () {
  const rig = createRig();
  await rig.store.setSession({ username: 'Alice', signedIn: true, at: rig.clock.now, sid: 'Alice' });
  assert.equal((await rig.store.getSession()).sid, 'Alice');
  await rig.store.setSession({ username: 'Alice', signedIn: true, at: rig.clock.now, sid: 'bad/sid' });
  assert.equal((await rig.store.getSession()).sid, null, 'garbage sid nulls');
  await rig.store.setProof({ userId: 7, publicId: 'P1', username: 'Alice', at: rig.clock.now, source: 'bind' });
  const proof = await rig.store.getProof('alice');
  assert.equal(proof.userId, 7);
  assert.equal(proof.source, 'bind');
  // A session report (even a squatter's same-name report) touches neither the
  // proof record nor alias corroboration time.
  await rig.store.setSession({ username: 'alice', signedIn: true, at: rig.clock.now + 5000 });
  assert.equal((await rig.store.getProof('Alice')).userId, 7);
  assert.equal(await rig.store.getScopeByName('alice'), null, 'reports never create aliases');
  await rig.store.clearProof('ALICE');
  assert.equal(await rig.store.getProof('alice'), null);
  // Bind stamps the session hint only on a signed-in name match.
  const rig2 = createRig();
  await rig2.store.setSession({ username: 'Bob', signedIn: true, at: rig2.clock.now });
  await seedPending(rig2, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  await bindLikeSw(rig2.store,
    { userId: 7, publicId: null, username: 'Alice' },
    { deviceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', serverUrl: 'http://localhost:8787' });
  assert.equal((await rig2.store.getSession()).sid, null, 'binding Alice while reporting Bob stamps nothing');
  assert.equal((await rig2.store.getProof('alice')).userId, 7, 'proof write is unconditional per name');
  const rig3 = createRig();
  await rig3.store.setSession({ username: 'alice', signedIn: true, at: rig3.clock.now });
  await seedPending(rig3, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  await bindLikeSw(rig3.store,
    { userId: 7, publicId: null, username: 'Alice' },
    { deviceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', serverUrl: 'http://localhost:8787' });
  assert.equal((await rig3.store.getSession()).sid, 'Alice');
});

/* ---------------- actives / parsers (F2 #19/#20) ---------------- */

test('F2#19: getActiveScope fallback chain legacy -> alias -> sid string', async function () {
  const rig = createRig();
  assert.equal(await rig.store.getActiveScope(), null);
  await rig.seed({ [S.ACTIVE_KEY]: 'Alice' });
  assert.equal(await rig.store.getActiveScope(), 'Alice', 'legacy string is itself the sid');
  await rig.seed({ [S.scopeKey('alice')]: aliasEntry({ sid: 'u:7', username: 'Alice' }) });
  assert.equal(await rig.store.getActiveScope(), 'u:7', 'alias resolves the legacy name');
  await rig.seed({ [S.ACTIVE_SCOPE_KEY]: 'Other' });
  assert.equal(await rig.store.getActiveScope(), 'Other', 'active_scope wins when present');
  await rig.store.setActiveScope(null);
  assert.equal(await rig.store.getActiveScope(), 'u:7');
});

test('F2#20: fork sids parse through stars, lists stay isolated', async function () {
  const rig = createRig();
  await rig.seed({
    'bgd_qs_stars_u:5_111': 4,
    'bgd_qs_stars_u:55_111': 2,
    'bgd_qs2_meta_u:5_111': { updatedAt: 10, deviceId: 'd', syncedAt: null },
    'bgd_qs2_meta_u:55_111': { updatedAt: 20, deviceId: 'd', syncedAt: null },
    'bgd_qs_stars_Alice_Bob_222': 3,
  });
  assert.deepEqual(await rig.store.listStars('u:5'), { '111': 4 });
  assert.deepEqual(Object.keys(await rig.store.listMeta('u:5')), ['111']);
  assert.deepEqual(await rig.store.listStars('Alice_Bob'), { '222': 3 });
});

/* ---------------- combine (F2 #21-#24, F5 C5/D1/D5-D10) ---------------- */

test('F2#21/D5/D6/D10: combine case A copies LWW winners; meta-less source loses to dst', async function () {
  const rig = createRig();
  await rig.seed({
    'bgd_qs_stars_Src_1': 5,
    [S.metaKey('Src', 1)]: { updatedAt: 100, deviceId: 's1', syncedAt: null },
    'bgd_qs_stars_Dst_1': 2,
    [S.metaKey('Dst', 1)]: { updatedAt: 200, deviceId: 'd1', syncedAt: null },
    'bgd_qs_stars_Src_2': 4,
    'bgd_qs_stars_Dst_2': 3,
    [S.metaKey('Dst', 2)]: { updatedAt: 50, deviceId: 'd1', syncedAt: null },
    'bgd_qs_stars_Src_3': 4,
    [S.metaKey('Src', 3)]: { updatedAt: 300, deviceId: 's1', syncedAt: null },
    [S.devKey('Dst')]: devRec({ userId: 7, username: 'Dst', boundAt: 1000 }),
    [S.queueKey('Src')]: { '9': { stars: 1, updatedAt: 10, deviceId: 's1' } },
    [S.queueKey('Dst')]: {},
    [S.migratedKey('Src')]: true,
    [S.lastPullKey('Dst')]: { serverAt: 500, wallAt: 500 },
    [S.lastPullKey('Src')]: { serverAt: 900, wallAt: 800 },
  });
  const plan = await rig.store.previewCombine('Src', 'Dst');
  assert.equal(plan.case, 'A');
  assert.equal(plan.counts.games, 1, 'only game 3 is a src win (game 2 meta-less loses)');
  assert.equal(plan.counts.conflictsNoStamp, 1);
  await rig.store.withRegistryLock(async function () { return rig.store.executeCombine(plan, {}); });
  const dump = rig.chrome.storage.local._dump();
  assert.equal(dump['bgd_qs_stars_Dst_1'], 2, 'newer dst kept');
  assert.equal(dump['bgd_qs_stars_Dst_2'], 3, 'meta-less src never overwrites (D6)');
  assert.equal(dump['bgd_qs_stars_Dst_3'], 4, 'newer src copied');
  assert.equal(dump['bgd_qs_stars_Src_3'], undefined, 'source drained');
  assert.equal(dump[S.migratedKey('Dst')], true, 'migrated OR');
  assert.deepEqual(dump[S.lastPullKey('Dst')], { serverAt: 900, wallAt: 800 }, 'lastpull pair moves whole');
  assert.deepEqual(dump[S.queueKey('Dst')]['9'], { stars: 1, updatedAt: 10, deviceId: 's1' },
    'queue entry survives independently of stars (D10)');
  assert.equal(dump[S.devKey('Dst')].userId, 7, 'dst device stays (case A)');
});

test('F2#21: queue tombstone winner clears dst stars; dead-vs-live keeps the live entry', async function () {
  const rig = createRig();
  await rig.seed({
    'bgd_qs_stars_Dst_5': 4,
    [S.metaKey('Dst', 5)]: { updatedAt: 100, deviceId: 'd1', syncedAt: null },
    'bgd_qs_stars_Src_6': 2,
    [S.metaKey('Src', 6)]: { updatedAt: 10, deviceId: 's1', syncedAt: null },
    'bgd_qs_stars_Dst_6': 3,
    [S.metaKey('Dst', 6)]: { updatedAt: 100, deviceId: 'd1', syncedAt: null },
    [S.devKey('Dst')]: devRec({ userId: 7, username: 'Dst' }),
    [S.queueKey('Src')]: {
      '5': { stars: 0, updatedAt: 500, deviceId: 's1' },
      '6': { stars: 2, updatedAt: 500, deviceId: 's1', dead: true, lastError: 'x', attempts: 9 },
    },
    [S.queueKey('Dst')]: {
      '6': { stars: 3, updatedAt: 400, deviceId: 'd1', attempts: 1 },
    },
  });
  const plan = await rig.store.previewCombine('Src', 'Dst');
  await rig.store.withRegistryLock(async function () { return rig.store.executeCombine(plan, {}); });
  const dump = rig.chrome.storage.local._dump();
  assert.equal(dump['bgd_qs_stars_Dst_5'], undefined, 'winning tombstone cleared the dst stars key');
  const q6 = dump[S.queueKey('Dst')]['6'];
  assert.equal(q6.stars, 2);
  assert.equal(q6.updatedAt, 500, 'newer queue entry wins even though dst stars were newer (D10)');
});

test('F2#21 case C: bound src device moves into the empty dst slot, no park', async function () {
  const rig = createRig();
  const t0 = rig.clock.now;
  await rig.seed({
    [S.devKey('Src')]: devRec({ userId: 7, username: 'Alice', boundAt: t0 - 1000 }),
    [S.scopeKey('alice')]: aliasEntry({ sid: 'Src', username: 'Alice', at: t0 - 1000 }),
    'bgd_qs_stars_Src_1': 4,
    [S.metaKey('Src', 1)]: { updatedAt: 100, deviceId: 's1', syncedAt: null },
    'bgd_qs_stars_Dst_2': 2,
    [S.metaKey('Dst', 2)]: { updatedAt: 90, deviceId: 'd1', syncedAt: null },
    [S.ACTIVE_SCOPE_KEY]: 'Src',
    [S.ACTIVE_KEY]: 'Src',
  });
  const plan = await rig.store.previewCombine('Src', 'Dst');
  assert.equal(plan.case, 'C');
  assert.equal(plan.deviceAction, 'move_device');
  const res = await rig.store.withRegistryLock(async function () { return rig.store.executeCombine(plan, {}); });
  assert.equal(res.case, 'C');
  const dump = rig.chrome.storage.local._dump();
  assert.equal(dump[S.devKey('Dst')].userId, 7, 'device moved into the empty slot');
  assert.equal(dump[S.devKey('Src')], undefined, 'source slot freed after the move');
  assert.equal(dump[S.scopeKey('alice')].sid, 'Dst', 'alias follows the moved device');
  assert.equal(dump[S.ACTIVE_SCOPE_KEY], 'Dst');
  assert.equal((await rig.store.listParked()).length, 0, 'a move needs no park');
});

test('F2#22/D9: combine refusals leave the dump unchanged', async function () {
  const rig = createRig();
  await rig.seed({
    [S.devKey('Src')]: devRec({ userId: 7, publicId: 'P1', username: 'Src' }),
    [S.devKey('Dst')]: devRec({ userId: 7, publicId: 'P2', username: 'Dst', deviceId: 'other-device-id-000000000002' }),
    'bgd_qs_stars_Src_1': 4,
    'bgd_qs_stars_Dst_1': 2,
  });
  const before = rig.chrome.storage.local._dump();
  const cross = await rig.store.previewCombine('Src', 'Dst');
  assert.equal(cross.error, 'combine_cross_account', 'same rowid, different publicId refuses');
  const same = await rig.store.previewCombine('Src', 'Src');
  assert.equal(same.error, 'combine_same_scope');
  const missing = await rig.store.previewCombine('Src', 'Nope');
  assert.equal(missing.error, 'combine_not_found');
  assert.deepEqual(rig.chrome.storage.local._dump(), before, 'refusals write nothing (preview persists no plan on error)');
  const big = {};
  for (let i = 1; i <= 5001; i++) big[String(i)] = { stars: 1, updatedAt: i, deviceId: 'd' };
  await rig.seed({ [S.queueKey('Big')]: big, 'bgd_qs_stars_Big_1': 1, 'bgd_qs_stars_Dst_1': 2 });
  const capped = await rig.store.previewCombine('Big', 'Dst');
  assert.equal(capped.error, 'combine_queue_cap');
});

test('F2#24/C5: case-B combine completes with a failed park revoke; park kept verbatim', async function () {
  const rig = createRig();
  const srcDev = devRec({ userId: 7, username: 'Src', deviceId: 'src-device-id-00000000000001', boundAt: 1000 });
  await rig.seed({
    [S.devKey('Src')]: srcDev,
    [S.devKey('Dst')]: devRec({ userId: 7, username: 'Dst', deviceId: 'dst-device-id-00000000000002', boundAt: 2000 }),
    'bgd_qs_stars_Src_1': 4,
    [S.metaKey('Src', 1)]: { updatedAt: 100, deviceId: 's1', syncedAt: null },
  });
  const plan = await rig.store.previewCombine('Src', 'Dst');
  assert.equal(plan.case, 'B');
  const res = await rig.store.withRegistryLock(async function () {
    return rig.store.executeCombine(plan, {
      revokeParked: async function () { return { ok: false }; },
    });
  });
  assert.equal(res.revokePending, true);
  assert.equal(res.parkedDeviceId, srcDev.deviceId);
  const dump = rig.chrome.storage.local._dump();
  assert.equal(dump[S.devKey('Dst')].deviceId, 'dst-device-id-00000000000002', 'dst device stays');
  assert.equal(dump[S.devKey('Src')], undefined, 'src slot empty after cleanup');
  assert.deepEqual(dump[S.retiredKey(srcDev.deviceId)].record, srcDev, 'source credential survives in the park (C5)');
  assert.equal(dump[S.mergeKey('Src')].phase, 'done');
  // Switched combine parks are not treated as redundant by repair.
  await rig.store.ensureScopeRegistry();
  assert.equal(rig.chrome.storage.local._dump()[S.retiredKey(srcDev.deviceId)].reason, 'combine');
});

test('F2#23/D7/D8: interrupted combine resumes to the uninterrupted dump; late writes re-copy in-window', async function () {
  const seedAll = async function (rig) {
    await rig.seed({
      [S.devKey('Dst')]: devRec({ userId: 7, username: 'Dst', boundAt: 1000 }),
      'bgd_qs_stars_Src_1': 4,
      [S.metaKey('Src', 1)]: { updatedAt: 100, deviceId: 's1', syncedAt: null },
      'bgd_qs_stars_Src_2': 5,
      [S.metaKey('Src', 2)]: { updatedAt: 300, deviceId: 's1', syncedAt: null },
      'bgd_qs_stars_Dst_2': 1,
      [S.metaKey('Dst', 2)]: { updatedAt: 50, deviceId: 'd1', syncedAt: null },
      [S.scopeKey('srcname')]: aliasEntry({ sid: 'Src', userId: null, username: 'srcname', at: 1000 }),
      [S.ACTIVE_SCOPE_KEY]: 'Src',
      [S.ACTIVE_KEY]: 'Src',
    });
  };
  const clean = createRig();
  await seedAll(clean);
  const cleanPlan = await clean.store.previewCombine('Src', 'Dst');
  await clean.store.withRegistryLock(async function () { return clean.store.executeCombine(cleanPlan, {}); });
  // Interrupted: copied one game, journal says copying; resume finishes it.
  const rig = createRig();
  await seedAll(rig);
  await rig.store.apply('Dst', '2', 5, { updatedAt: 300, deviceId: 's1', syncedAt: null });
  await rig.seed({
    [S.mergeKey('Src')]: {
      dstSid: 'Dst', phase: 'copying', switched: false, srcUserId: null, srcPublicId: null,
      dstUserId: 7, dstPublicId: null, parkedDeviceId: null,
      counts: { games: 2, conflictsNoStamp: 0, queueLive: 0 }, at: rig.clock.now, updatedAt: rig.clock.now,
    },
  });
  const resumed = await rig.store.resumeCombine('Src', {});
  assert.equal(resumed.case, 'A');
  const a = clean.chrome.storage.local._dump();
  const b = rig.chrome.storage.local._dump();
  // Journal/plan bookkeeping and the transient echo marker are excluded: the
  // assertion is equality of the resulting data + registry state.
  [S.mergeKey('Src'), S.COMBINE_PLAN_KEY, S.applyKey('Dst')].forEach(function (k) {
    delete a[k];
    delete b[k];
  });
  assert.deepEqual(b, a, 'resumed dump equals the uninterrupted run');
  // Late source write inside the GC window re-copies on resume (D8).
  await rig.seed({
    'bgd_qs_stars_Src_9': 3,
    [S.metaKey('Src', 9)]: { updatedAt: rig.clock.now, deviceId: 'late', syncedAt: null },
  });
  await rig.store.resumeCombine('Src', {});
  assert.equal(rig.chrome.storage.local._dump()['bgd_qs_stars_Dst_9'], 3);
  assert.equal(rig.chrome.storage.local._dump()['bgd_qs_stars_Src_9'], undefined);
});

/* ---------------- read linking (F5 D3 store half) ---------------- */

test('F5 D3: repointAlias links a renamed name to the device sid; unknown identity writes nothing', async function () {
  const rig = createRig();
  await rig.seed({ [S.devKey('Alice')]: devRec({ userId: 7, username: 'Alice' }) });
  const sid = await rig.store.repointAlias('alice2', { userId: 7, publicId: null });
  assert.equal(sid, 'Alice');
  const dump = rig.chrome.storage.local._dump();
  assert.equal(dump[S.scopeKey('alice2')].sid, 'Alice');
  assert.equal(dump[S.devKey('alice2')], undefined, 'repoint never creates a device record');
  let threw = false;
  try { await rig.store.repointAlias('ghost', { userId: 404, publicId: null }); }
  catch (e) { threw = e.message === 'scope_not_found'; }
  assert.equal(threw, true);
  assert.equal(rig.chrome.storage.local._dump()[S.scopeKey('ghost')], undefined);
});

/* ---------------- concurrency (F5 A6) ---------------- */

test('F5 A6: concurrent bind + session report serialize to one consistent alias', async function () {
  const rig = createRig();
  await rig.store.setSession({ username: 'alice', signedIn: true, at: rig.clock.now });
  await seedPending(rig, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  const results = await Promise.all([
    bindLikeSw(rig.store,
      { userId: 7, publicId: null, username: 'Alice' },
      { deviceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', serverUrl: 'http://localhost:8787' }),
    rig.store.setSession({ username: 'alice', signedIn: true, at: rig.clock.now + 1 }),
    rig.store.ensureScopeRegistry(),
  ]);
  assert.equal(results[0].ok, true);
  const dump = rig.chrome.storage.local._dump();
  assert.equal(dump[S.scopeKey('alice')].sid, 'Alice');
  assert.equal(dump[S.uidKey(7)].sid, 'Alice');
  assert.equal(dump[S.devKey('Alice')].userId, 7);
});

/* ---------------- migration crash/determinism (F4 T7/T8/T13, W1) ---------------- */

test('F4 T7: set failure at every batch leaves no boot marker; a clean rerun converges', async function () {
  const seedT3 = async function (rig) {
    await rig.seed({
      'bgd_qs_stars_TestUser_1': 4,
      [S.metaKey('TestUser', 1)]: { updatedAt: 10, deviceId: 'd', syncedAt: null },
      [S.devKey('TestUser')]: devRec({ userId: 42, username: 'TestUser', boundAt: 5000 }),
      [S.ACTIVE_KEY]: 'TestUser',
    });
  };
  const measure = createRig();
  await seedT3(measure);
  const mSpy = spySets(measure);
  await measure.store.ensureScopeRegistry();
  mSpy.restore();
  const batchCount = mSpy.calls.length;
  const reference = measure.chrome.storage.local._dump();
  assert.ok(batchCount >= 2, 'adoption writes batches plus the marker');
  for (let n = 1; n <= batchCount; n++) {
    const rig = createRig();
    await seedT3(rig);
    const spy = spySets(rig, { failOn: n });
    let threw = false;
    try { await rig.store.ensureScopeRegistry(); } catch (_) { threw = true; }
    spy.restore();
    assert.equal(threw, true, 'failure at set ' + n + ' surfaces');
    assert.equal(rig.chrome.storage.local._dump()[S.SCOPE_BOOT_KEY], undefined, 'no marker after failure ' + n);
    await rig.store.ensureScopeRegistry();
    const gotDump = rig.chrome.storage.local._dump();
    const refDump = Object.assign({}, reference);
    // The failed attempt surfaces scope_repair_failed in settings; that error
    // record is correct behavior, not divergence in the registry state.
    delete gotDump[S.SETTINGS_KEY];
    delete refDump[S.SETTINGS_KEY];
    assert.deepEqual(gotDump, refDump, 'rerun converges after failure ' + n);
  }
});

test('F4 T8: fully rejecting storage fails open to legacy reads with no keys changed', async function () {
  const rig = createRig();
  await rig.seed({
    [S.devKey('Alice')]: devRec({ username: 'Alice' }),
    'bgd_qs_stars_Alice_1': 4,
  });
  const before = rig.chrome.storage.local._dump();
  const spy = spySets(rig, { failAlways: true });
  let threw = false;
  try { await rig.store.ensureScopeRegistry(); } catch (_) { threw = true; }
  spy.restore();
  assert.equal(threw, true, 'storage failure rejects (SW boot maps it to scope_registry_failed)');
  assert.deepEqual(rig.chrome.storage.local._dump(), before, 'zero keys changed');
  assert.equal((await rig.store.listDevices()).length, 1, 'legacy reads still correct');
  assert.deepEqual(await rig.store.listStars('Alice'), { '1': 4 });
});

test('F4 T13/W1: shuffled insertion order converges to the identical dump', async function () {
  const build = async function (reverse) {
    const rig = createRig();
    const entries = [
      ['bgd_qs_stars_Alice_1', 4],
      ['bgd_qs_stars_Alice_2', 3],
      [S.devKey('Alice'), devRec({ userId: 7, username: 'Alice', boundAt: 5000 })],
      [S.ACTIVE_KEY, 'Alice'],
      ['bgd_qs_stars_Bob_1', 2],
    ];
    if (reverse) entries.reverse();
    const seed = {};
    entries.forEach(function (e) { seed[e[0]] = e[1]; });
    await rig.seed(seed);
    await rig.store.ensureScopeRegistry();
    return rig.chrome.storage.local._dump();
  };
  assert.deepEqual(await build(true), await build(false));
  // W1: when the mirrored worktree copy carries the registry, both modules
  // must produce the identical dump from the identical seed.
  const fs = require('node:fs');
  const otherPath = 'C:\\Users\\examplename\\.vibe\\worktrees\\backloggd-quarter-stars-0289492f9b3c\\v2-wave3\\background\\v2-store.js';
  if (fs.existsSync(otherPath)) {
    const Other = require(otherPath);
    if (Other && typeof Other.createStore === 'function' && Other.REGISTRY_V === 1) {
      const fakes = require('./fakes.js');
      const runWith = async function (Mod) {
        const chrome = fakes.createFakeChrome();
        const store = Mod.createStore({ chrome: chrome, now: function () { return 1000000; } });
        await new Promise(function (res) {
          chrome.storage.local.set({
            'bgd_qs_stars_Alice_1': 4,
            [Mod.devKey('Alice')]: { userId: 7, username: 'Alice', deviceId: 'd1', serverUrl: 'http://localhost:8787', boundAt: 5000 },
            [Mod.ACTIVE_KEY]: 'Alice',
          }, res);
        });
        await store.ensureScopeRegistry();
        return chrome.storage.local._dump();
      };
      assert.deepEqual(await runWith(Other), await runWith(S), 'both worktrees converge identically');
    }
  }
});

/* ---------------- export/import/rollback pins (F4 E1-E3, R1, R2) ---------------- */

test('F4 E1/E2/R1: export collection and legacy reads are identical pre/post adoption', async function () {
  const rig = createRig();
  await rig.seed({
    'bgd_qs_stars_TestUser_1': 4,
    'bgd_qs_stars_TestUser_2': 3,
    [S.metaKey('TestUser', 1)]: { updatedAt: 100, deviceId: 'd', syncedAt: null },
    [S.devKey('TestUser')]: devRec({ userId: 42, username: 'TestUser' }),
  });
  const beforeList = await rig.store.listDevices();
  const beforeExp = await exportSim(rig);
  assert.equal(beforeExp.skippedNoTimestamp, 1, 'meta-less game counts as skipped (E2 baseline)');
  await rig.store.ensureScopeRegistry();
  const afterExp = await exportSim(rig);
  assert.deepEqual(afterExp, beforeExp, 'E1: ratings + skip count unchanged by adoption');
  assert.deepEqual(await rig.store.listDevices(), beforeList, 'R1: legacy device scan unchanged');
  assert.deepEqual(await rig.store.listStars('TestUser'), { '1': 4, '2': 3 }, 'R1: legacy-name reads unchanged');
});

test('F4 E3/R2: writes land on the adopted scope; R2a recovery re-homes the game set', async function () {
  const rig = createRig();
  await rig.seed({
    [S.devKey('TestUser')]: devRec({ userId: 42, username: 'TestUser', boundAt: 5000 }),
    [S.ACTIVE_KEY]: 'TestUser',
  });
  await rig.store.ensureScopeRegistry();
  const scope = await rig.store.getActiveScope();
  assert.equal(scope, 'TestUser');
  await rig.store.apply(scope, '55', 3.5, { updatedAt: rig.clock.now, deviceId: 'd', syncedAt: null });
  assert.equal(rig.chrome.storage.local._dump()['bgd_qs_stars_TestUser_55'], 3.5,
    'E3: adopted installs import exactly where 2.5.15 wrote');
  // R2 (rename scar recovery): games collected from both families re-home
  // under the new name's scope with the same game/star set.
  const rig2 = createRig();
  await rig2.seed({
    'bgd_qs_stars_OldName_1': 4,
    [S.metaKey('OldName', 1)]: { updatedAt: 100, deviceId: 'd', syncedAt: null },
    'bgd_qs_stars_OldName_2': 2,
    [S.metaKey('OldName', 2)]: { updatedAt: 200, deviceId: 'd', syncedAt: null },
  });
  const exp = await exportSim(rig2);
  for (const rec of exp.ratings) {
    const exists = await rig2.store.getStars('NewName', rec.gameId);
    if (exists === undefined || (await rig2.store.getMeta('NewName', rec.gameId)) == null ||
        rec.updatedAt > 0) {
      if (exists === undefined) {
        await rig2.store.apply('NewName', rec.gameId, rec.stars,
          { updatedAt: rig2.clock.now, deviceId: 'd', syncedAt: null });
      }
    }
  }
  const recovered = await rig2.store.listStars('NewName');
  assert.deepEqual(recovered, { '1': 4, '2': 2 }, 'R2: game set recovered under the new name');
});

test('F4 E4/E5 deferral pin: resolution precedence is active_scope then legacy alias (pointer fix is E3)', async function () {
  // Items 7-8 (import/export pointer reads) are deliberately deferred: 2.5.16
  // keeps 2.5.15 pointer behavior. What ships now is the resolver itself:
  // active_scope first, then the legacy name through its alias.
  const rig = createRig();
  await rig.seed({
    [S.devKey('Alice')]: devRec({ userId: 7, username: 'Alice' }),
    [S.scopeKey('alice')]: aliasEntry({ sid: 'Alice' }),
    [S.ACTIVE_KEY]: 'Alice',
  });
  await rig.store.ensureScopeRegistry();
  assert.equal(await rig.store.getActiveScope(), 'Alice');
  await rig.store.setActiveScope('u:9');
  assert.equal(await rig.store.getActiveScope(), 'u:9', 'fork pointer resolves ahead of the legacy name');
});

/* ---------------- scope listing (F2 #25) ---------------- */

test('F2#25: listScopes counts fork families once with conflict/orphan flags', async function () {
  const rig = createRig();
  await rig.seed({
    [S.devKey('Alice')]: devRec({ userId: 7, username: 'Alice' }),
    [S.devKey('u:9')]: devRec({ userId: 9, username: 'alice', boundAt: 3000, deviceId: 'fork-device-id-000000000000009' }),
    'bgd_qs_stars_Alice_1': 4,
    'bgd_qs_stars_u:9_1': 2,
    'bgd_qs_stars_Orphan_5': 3,
    [S.queueKey('Alice')]: { '1': { stars: 4, updatedAt: 1, deviceId: 'd' }, '2': { stars: 0, updatedAt: 2, deviceId: 'd', dead: true } },
    [S.SCOPE_BOOT_KEY]: { v: 1, at: 1 },
  });
  const scopes = await rig.store.listScopes();
  const bySid = {};
  scopes.forEach(function (s) { bySid[s.sid] = s; });
  assert.equal(bySid['Alice'].stars, 1);
  assert.equal(bySid['Alice'].queuedLive, 1);
  assert.equal(bySid['Alice'].queuedDead, 1);
  assert.equal(bySid['Alice'].deviceId, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.equal(bySid['u:9'].userId, 9);
  assert.equal(bySid['Orphan'].orphan, true);
  assert.equal(bySid['Orphan'].stars, 1);
  const totalStars = scopes.reduce(function (n, s) { return n + s.stars; }, 0);
  assert.equal(totalStars, 3, 'no double counting across sids');
});

/* ---------------- journal GC (F2 #23 tail) ---------------- */

test('journal GC: done journal past the window is swept; reappeared family orphans, never deleted', async function () {
  const rig = createRig();
  rig.clock.now = 200000000;
  await rig.seed({
    [S.mergeKey('Src')]: {
      dstSid: 'Dst', phase: 'done', switched: true, at: rig.clock.now - S.COMBINE_GC_MS - 1,
      updatedAt: rig.clock.now - S.COMBINE_GC_MS - 1,
    },
    [S.SCOPE_BOOT_KEY]: { v: 1, at: 1 },
  });
  await rig.store.ensureScopeRegistry();
  assert.equal(rig.chrome.storage.local._dump()[S.mergeKey('Src')], undefined, 'stale done journal swept');
  await rig.seed({
    [S.mergeKey('Src')]: {
      dstSid: 'Dst', phase: 'done', switched: true, at: rig.clock.now - S.COMBINE_GC_MS - 1,
      updatedAt: rig.clock.now - S.COMBINE_GC_MS - 1,
    },
    'bgd_qs_stars_Src_1': 4,
  });
  await rig.store.ensureScopeRegistry();
  const dump = rig.chrome.storage.local._dump();
  assert.equal(dump['bgd_qs_stars_Src_1'], 4, 'reappeared source data is never deleted by the sweep');
  const scopes = await rig.store.listScopes();
  assert.ok(scopes.some(function (s) { return s.sid === 'Src'; }), 'surfaced as a scope row');
});
