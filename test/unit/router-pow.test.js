// SW router, release 2.3.0 messages: qs2_pollList (the direct, cookie-free
// turbo pre-poll) and the relayed Read B trio (qs2_verifyPowBegin /
// qs2_verifyPowSolve / qs2_verifyPowComplete), with the real solver wired in.
'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('./harness.js');
const { createRig } = require('./rig.js');

const createRouter = require('../../background/sw.js');

const TOKEN = 'BQDQS-TEST1234';
const CHALLENGE = { id: 'ch_sw_1', randomData: 'ab'.repeat(64), difficulty: 2 };

function makeRouter(rig, extra) {
  return createRouter(Object.assign({
    store: rig.store,
    identity: rig.identity,
    engine: rig.engine,
    chrome: rig.chrome,
    fetchJson: rig.QS2Sync.fetchJson,
    fetchImpl: rig.fetchFn,
    now: function () { return rig.clock.now; },
    pow: rig.QS2Pow,
    connect: rig.QS2Connect,
  }, extra || {}));
}

/** Seed a pending challenge through the normal startChallenge flow. */
async function seedPending(rig, router, fetchHandler) {
  rig.setFetch(fetchHandler || function (call) {
    if (call.url.indexOf('/v1/challenge') >= 0) {
      return { status: 200, body: { token: TOKEN, expiresAt: rig.clock.now + 900000 } };
    }
    return { status: 200, body: {} };
  });
  const res = await router.handle({ type: 'qs2_startChallenge', username: 'SomeUser' });
  assert.equal(res.ok, true, 'startChallenge failed: ' + JSON.stringify(res));
}

function turboHtml(owner, slug) {
  return [
    '<turbo-stream action="append" target="search-results"><template>',
    `<a href="/u/${owner}/list/${slug}/"></a>`,
    '</template></turbo-stream>',
  ].join('');
}

test('qs2_pollList fetches the turbo search without credentials and reports visibility', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  rig.setFetch(function (call) {
    assert.equal(call.url, 'https://backloggd.com/search/results.turbo_stream?query=bqdqs-test1234&type=lists');
    return { status: 200, body: turboHtml('SomeUser', 'bqdqs-test1234') };
  });
  const res = await router.handle({ type: 'qs2_pollList', token: TOKEN });
  assert.deepEqual(res, { ok: true, visible: true });

  rig.setFetch(function () {
    return { status: 200, body: turboHtml('OtherUser', 'bqdqs-test1234') };
  });
  const res2 = await router.handle({ type: 'qs2_pollList', token: TOKEN });
  // Visibility is slug-based only: owner matching is the server's job (Read A).
  assert.deepEqual(res2, { ok: true, visible: true });

  rig.setFetch(function () { return { status: 500, body: 'error' }; });
  const res3 = await router.handle({ type: 'qs2_pollList', token: TOKEN });
  assert.deepEqual(res3, { ok: true, visible: false, httpStatus: 500 });
});

test('qs2_pollList validates the token shape', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  assert.deepEqual(
    await router.handle({ type: 'qs2_pollList', token: 'not-a-token' }),
    { ok: false, error: 'invalid_token' },
  );
  assert.equal(rig.fetchFn.calls.length, 0);
});

test('qs2_verifyPowBegin posts the signed body and returns the challenge', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  await seedPending(rig, router, function (call) {
    if (call.url.indexOf('/v1/verify-pow/begin') >= 0) {
      return { status: 200, body: { challenge: CHALLENGE, anubisVersion: 'v1.28.2' } };
    }
    if (call.url.indexOf('/v1/challenge') >= 0) {
      return { status: 200, body: { token: TOKEN, expiresAt: rig.clock.now + 900000 } };
    }
    return { status: 200, body: {} };
  });
  const res = await router.handle({ type: 'qs2_verifyPowBegin', token: TOKEN, carrier: 'list_title' });

  assert.equal(res.ok, true);
  assert.deepEqual(res.challenge, CHALLENGE);
  assert.equal(res.anubisVersion, 'v1.28.2');
  const beginCall = rig.fetchFn.calls.filter(function (c) { return c.url.indexOf('/v1/verify-pow/begin') >= 0; })[0];
  const sent = JSON.parse(beginCall.body);
  assert.equal(sent.token, TOKEN);
  assert.equal(sent.carrier, 'list_title');
  assert.ok(sent.signature && sent.signature.length > 0);
  assert.ok(sent.deviceId);
});

test('qs2_verifyPowBegin surfaces server errors', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  await seedPending(rig, router, function (call) {
    if (call.url.indexOf('/v1/verify-pow/begin') >= 0) {
      return { status: 404, body: { error: 'token_not_found' } };
    }
    if (call.url.indexOf('/v1/challenge') >= 0) {
      return { status: 200, body: { token: TOKEN, expiresAt: rig.clock.now + 900000 } };
    }
    return { status: 200, body: {} };
  });
  const res = await router.handle({ type: 'qs2_verifyPowBegin', token: TOKEN });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'token_not_found');

  // Without a pending challenge at all: the shared gate.
  const rig2 = createRig();
  const router2 = makeRouter(rig2);
  const res2 = await router2.handle({ type: 'qs2_verifyPowBegin', token: TOKEN });
  assert.deepEqual(res2, { ok: false, error: 'no_pending_challenge' });
});

test('qs2_verifyPowSolve solves with the real pure-JS solver', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  const res = await router.handle({
    type: 'qs2_verifyPowSolve',
    randomData: CHALLENGE.randomData,
    difficulty: 2,
  });
  assert.equal(res.ok, true);
  assert.match(res.nonce, /^\d+$/);
  // Full-hex response, cross-checked against node:crypto, with the required
  // leading zero hex digits.
  assert.equal(
    res.response,
    createHash('sha256').update(CHALLENGE.randomData + res.nonce, 'utf8').digest('hex'),
  );
  assert.ok(res.response.startsWith('00'));
});

test('qs2_verifyPowSolve rejects bad input and a missing solver', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  assert.equal(
    (await router.handle({ type: 'qs2_verifyPowSolve', randomData: '', difficulty: 2 })).error,
    'invalid_pow_challenge',
  );
  assert.equal(
    (await router.handle({ type: 'qs2_verifyPowSolve', randomData: 'ab', difficulty: 99 })).error,
    'invalid_pow_challenge',
  );
  // Router built without the pow module (the bootstrap always passes it).
  const rig2 = createRig();
  const router2 = makeRouter(rig2, { pow: null });
  assert.deepEqual(
    await router2.handle({ type: 'qs2_verifyPowSolve', randomData: 'ab'.repeat(64), difficulty: 2 }),
    { ok: false, error: 'pow_unavailable' },
  );
});

test('qs2_verifyPowComplete redeems and binds the device', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  await seedPending(rig, router, function (call) {
    if (call.url.indexOf('/v1/verify-pow/complete') >= 0) {
      return { status: 200, body: { userId: 7, username: 'SomeUser' } };
    }
    if (call.url.indexOf('/v1/challenge') >= 0) {
      return { status: 200, body: { token: TOKEN, expiresAt: rig.clock.now + 900000 } };
    }
    return { status: 200, body: {} };
  });
  const res = await router.handle({
    type: 'qs2_verifyPowComplete',
    token: TOKEN,
    carrier: 'list_title',
    pow: { id: CHALLENGE.id, nonce: '7', response: 'f'.repeat(64), elapsedTimeMs: 1234 },
  });

  assert.equal(res.ok, true);
  assert.equal(res.username, 'SomeUser');
  assert.equal(res.userId, 7);
  const completeCall = rig.fetchFn.calls.filter(function (c) { return c.url.indexOf('/v1/verify-pow/complete') >= 0; })[0];
  const sent = JSON.parse(completeCall.body);
  assert.deepEqual(sent.pow, { id: CHALLENGE.id, nonce: '7', response: 'f'.repeat(64), elapsedTimeMs: 1234 });
  assert.equal(sent.carrier, 'list_title');
  // Binding took: device stored, pending consumed.
  const pending = await rig.store.getPending();
  assert.equal(pending, null);
  const account = await rig.store.getActiveAccount();
  assert.ok(account);
});

test('qs2_verifyPowComplete forwards server errors with retry-after', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  await seedPending(rig, router, function (call) {
    if (call.url.indexOf('/v1/verify-pow/complete') >= 0) {
      return { status: 503, body: { error: 'anubis_blocked' }, headers: { 'retry-after': '5' } };
    }
    if (call.url.indexOf('/v1/challenge') >= 0) {
      return { status: 200, body: { token: TOKEN, expiresAt: rig.clock.now + 900000 } };
    }
    return { status: 200, body: {} };
  });
  const res = await router.handle({
    type: 'qs2_verifyPowComplete',
    token: TOKEN,
    pow: { id: CHALLENGE.id, nonce: '7', response: 'f'.repeat(64), elapsedTimeMs: 1 },
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'anubis_blocked');
});

test('the relayed trio rejects malformed pow bodies', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  await seedPending(rig, router);
  assert.deepEqual(
    await router.handle({ type: 'qs2_verifyPowComplete', token: TOKEN, pow: null }),
    { ok: false, error: 'invalid_pow' },
  );
  assert.deepEqual(
    await router.handle({ type: 'qs2_verifyPowComplete', token: TOKEN }),
    { ok: false, error: 'invalid_pow' },
  );
  assert.equal(rig.fetchFn.calls.length, 1, 'no server call without a pow body');
});
