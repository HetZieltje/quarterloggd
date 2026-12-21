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

async function preparePow(rig, router, completeResponse) {
  await seedPending(rig, router, function (call) {
    if (call.url.indexOf('/v1/verify-pow/begin') >= 0) {
      return { status: 200, body: { challenge: CHALLENGE, anubisVersion: 'v1.28.2' } };
    }
    if (call.url.indexOf('/v1/verify-pow/complete') >= 0 && completeResponse) return completeResponse;
    if (call.url.indexOf('/v1/challenge') >= 0) {
      return { status: 200, body: { token: TOKEN, expiresAt: rig.clock.now + 900000 } };
    }
    return { status: 200, body: {} };
  });
  const begun = await router.handle({ type: 'qs2_verifyPowBegin', token: TOKEN });
  assert.equal(begun.ok, true);
  const solved = await router.handle({
    type: 'qs2_verifyPowSolve',
    randomData: CHALLENGE.randomData,
    difficulty: CHALLENGE.difficulty,
  });
  assert.equal(solved.ok, true);
  return solved;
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
  assert.deepEqual(res3, { ok: false, error: 'http_500' });
  rig.setFetch(function () { return { status: 404, body: 'missing' }; });
  assert.deepEqual(
    await router.handle({ type: 'qs2_pollList', token: TOKEN }),
    { ok: true, visible: false, httpStatus: 404 },
  );
  rig.setFetch(function () { return { status: 429, body: { error: 'rate_limited' } }; });
  assert.deepEqual(
    await router.handle({ type: 'qs2_pollList', token: TOKEN }),
    { ok: false, error: 'http_429' },
  );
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
  await preparePow(rig, router);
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
  assert.equal(
    (await router.handle({
      type: 'qs2_verifyPowSolve',
      randomData: CHALLENGE.randomData,
      difficulty: CHALLENGE.difficulty,
    })).error,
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
  const solved = await preparePow(rig, router, {
    status: 200, body: { userId: 7, username: 'SomeUser' },
  });
  const res = await router.handle({
    type: 'qs2_verifyPowComplete',
    token: TOKEN,
    carrier: 'list_title',
    pow: { id: CHALLENGE.id, nonce: solved.nonce, response: solved.response, elapsedTimeMs: 1234 },
  });

  assert.equal(res.ok, true);
  assert.equal(res.username, 'SomeUser');
  assert.equal(res.userId, 7);
  const completeCall = rig.fetchFn.calls.filter(function (c) { return c.url.indexOf('/v1/verify-pow/complete') >= 0; })[0];
  const sent = JSON.parse(completeCall.body);
  assert.equal(sent.pow.id, CHALLENGE.id);
  assert.equal(sent.pow.nonce, solved.nonce);
  assert.equal(sent.pow.response, solved.response);
  assert.ok(sent.pow.elapsedTimeMs >= 1);
  assert.notEqual(sent.pow.elapsedTimeMs, 1234);
  assert.equal(sent.carrier, 'list_title');
  // Binding took: device stored, pending consumed.
  const pending = await rig.store.getPending();
  assert.equal(pending, null);
  const account = await rig.store.getActiveAccount();
  assert.ok(account);
});

test('qs2_verifyPowComplete rejects a nonce or response the worker did not measure', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  const solved = await preparePow(rig, router, {
    status: 200, body: { userId: 7, username: 'SomeUser' },
  });
  assert.deepEqual(await router.handle({
    type: 'qs2_verifyPowComplete',
    token: TOKEN,
    pow: {
      id: CHALLENGE.id,
      nonce: String(Number(solved.nonce) + 1),
      response: solved.response,
      elapsedTimeMs: 1,
    },
  }), { ok: false, error: 'invalid_pow_challenge' });
  assert.deepEqual(await router.handle({
    type: 'qs2_verifyPowComplete',
    token: TOKEN,
    pow: { id: CHALLENGE.id, nonce: solved.nonce, response: 'f'.repeat(64), elapsedTimeMs: 1 },
  }), { ok: false, error: 'invalid_pow_challenge' });
  // The rejected attempts never reached the server; the measured solution still binds.
  assert.equal(rig.fetchFn.calls.filter(function (c) {
    return c.url.indexOf('/v1/verify-pow/complete') >= 0;
  }).length, 0);
  const res = await router.handle({
    type: 'qs2_verifyPowComplete',
    token: TOKEN,
    pow: { id: CHALLENGE.id, nonce: solved.nonce, response: solved.response, elapsedTimeMs: 1 },
  });
  assert.equal(res.ok, true);
});

test('qs2_verifyPowComplete forwards server errors with retry-after', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  const solved = await preparePow(rig, router, {
    status: 503, body: { error: 'anubis_blocked' }, headers: { 'retry-after': '5' },
  });
  const res = await router.handle({
    type: 'qs2_verifyPowComplete',
    token: TOKEN,
    pow: { id: CHALLENGE.id, nonce: solved.nonce, response: solved.response, elapsedTimeMs: 1 },
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'anubis_blocked');
});

test('persisted PoW binding survives a router restart and missing state is rejected', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  const solved = await preparePow(rig, router, {
    status: 200, body: { userId: 7, username: 'SomeUser' },
  });
  const afterRestart = makeRouter(rig);
  const completed = await afterRestart.handle({
    type: 'qs2_verifyPowComplete',
    token: TOKEN,
    pow: { id: CHALLENGE.id, nonce: solved.nonce, response: solved.response, elapsedTimeMs: 999999 },
  });
  assert.equal(completed.ok, true);
  const completeCall = rig.fetchFn.calls.filter(function (call) {
    return call.url.indexOf('/v1/verify-pow/complete') >= 0;
  })[0];
  assert.notEqual(JSON.parse(completeCall.body).pow.elapsedTimeMs, 999999);

  const rig2 = createRig();
  const router2 = makeRouter(rig2);
  await preparePow(rig2, router2);
  await rig2.store.remove('bgd_qs2_issued_pow');
  const restartedWithoutState = makeRouter(rig2);
  const rejected = await restartedWithoutState.handle({
    type: 'qs2_verifyPowComplete',
    token: TOKEN,
    pow: { id: CHALLENGE.id, nonce: '1', response: 'f'.repeat(64), elapsedTimeMs: 1 },
  });
  assert.deepEqual(rejected, { ok: false, error: 'invalid_pow_challenge' });
});

test('an issued challenge survives a router restart before it is solved', async function () {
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
  assert.equal((await router.handle({ type: 'qs2_verifyPowBegin', token: TOKEN })).ok, true);
  // A new router stands in for the MV3 worker being killed after begin.
  const restarted = makeRouter(rig);
  const solved = await restarted.handle({
    type: 'qs2_verifyPowSolve',
    randomData: CHALLENGE.randomData,
    difficulty: CHALLENGE.difficulty,
  });
  assert.equal(solved.ok, true);
  assert.match(solved.nonce, /^\d+$/);
});

test('an over-cap PoW difficulty from begin is retryable, not terminal', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  await seedPending(rig, router, function (call) {
    if (call.url.indexOf('/v1/verify-pow/begin') >= 0) {
      return {
        status: 200,
        body: { challenge: Object.assign({}, CHALLENGE, { difficulty: rig.QS2Pow.MAX_DIFFICULTY + 1 }) },
      };
    }
    if (call.url.indexOf('/v1/challenge') >= 0) {
      return { status: 200, body: { token: TOKEN, expiresAt: rig.clock.now + 900000 } };
    }
    return { status: 200, body: {} };
  });
  // The connect flow re-begins on anubis_blocked; invalid_pow_challenge would
  // end the run instead.
  assert.deepEqual(
    await router.handle({ type: 'qs2_verifyPowBegin', token: TOKEN }),
    { ok: false, error: 'anubis_blocked', retryAfterMs: 0 },
  );
  const issued = await rig.store.get('bgd_qs2_issued_pow');
  assert.equal(issued['bgd_qs2_issued_pow'], undefined, 'nothing is persisted for an unusable challenge');
});

test('expired issued PoW challenges cannot be solved or completed', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  const solved = await preparePow(rig, router);
  rig.clock.now += 5 * 60 * 1000 + 1;
  assert.deepEqual(await router.handle({
    type: 'qs2_verifyPowSolve',
    randomData: CHALLENGE.randomData,
    difficulty: CHALLENGE.difficulty,
  }), { ok: false, error: 'invalid_pow_challenge' });
  assert.deepEqual(await router.handle({
    type: 'qs2_verifyPowComplete',
    token: TOKEN,
    pow: { id: CHALLENGE.id, nonce: solved.nonce, response: solved.response, elapsedTimeMs: 1 },
  }), { ok: false, error: 'invalid_pow_challenge' });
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

async function verifyCanonicalSignature(rig, canonical, signature) {
  const kp = await rig.identity.getKeypair();
  const publicKey = await globalThis.crypto.subtle.importKey(
    'jwk', kp.publicJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  return rig.QS2Identity.verifyCanonical(globalThis.crypto, publicKey, canonical, signature);
}

test('the relayed PoW pair resolves siteUserId exactly like /v1/verify', async function () {
  const rig = createRig();
  const router = makeRouter(rig);
  const HOME = 'https://backloggd.com/';
  await seedPending(rig, router, function (call) {
    if (call.url === HOME) {
      return {
        status: 200,
        body: '<button id="quick-access-toggle" user_id="1121379">Account</button>' +
          '<nav><a href="/u/SomeUser">My Profile</a></nav>',
      };
    }
    if (call.url.indexOf('/v1/verify-pow/begin') >= 0) {
      return { status: 200, body: { challenge: CHALLENGE, anubisVersion: 'v1.28.2' } };
    }
    if (call.url.indexOf('/v1/verify-pow/complete') >= 0) {
      return { status: 200, body: { userId: 7, username: 'SomeUser', siteUserId: 1121379 } };
    }
    if (call.url.indexOf('/v1/challenge') >= 0) {
      return { status: 200, body: { token: TOKEN, expiresAt: rig.clock.now + 900000 } };
    }
    return { status: 200, body: {} };
  });
  const begun = await router.handle({ type: 'qs2_verifyPowBegin', token: TOKEN });
  assert.equal(begun.ok, true);
  const pending = await rig.store.getPending();
  const origin = rig.QS2Identity.normalizeOrigin(pending.serverUrl);
  // The begin half signs the same bound canonical as complete: the
  // server must see one site_user_id anchor across the pair.
  const beginCall = rig.fetchFn.calls.filter(function (c) {
    return c.url.indexOf('/v1/verify-pow/begin') >= 0;
  })[0];
  const sentBegin = JSON.parse(beginCall.body);
  assert.equal(sentBegin.siteUserId, 1121379, 'begin carries the resolved anchor');
  assert.equal(await verifyCanonicalSignature(rig,
    'QS-VERIFY\n' + TOKEN + '\n' + pending.deviceId + '\n1121379\nbio\n0\n' + origin,
    sentBegin.signature), true, 'begin signs the bound canonical');
  assert.equal(await verifyCanonicalSignature(rig,
    'QS-VERIFY\n' + TOKEN + '\n' + pending.deviceId + '\n1121379\n' + origin,
    sentBegin.signature), false, 'begin does not sign the legacy five-line form');
  const solved = await router.handle({
    type: 'qs2_verifyPowSolve',
    randomData: CHALLENGE.randomData,
    difficulty: CHALLENGE.difficulty,
  });
  assert.equal(solved.ok, true);
  const completed = await router.handle({
    type: 'qs2_verifyPowComplete',
    token: TOKEN,
    pow: { id: CHALLENGE.id, nonce: solved.nonce, response: solved.response, elapsedTimeMs: 1 },
  });
  assert.equal(completed.ok, true);
  const call = rig.fetchFn.calls.filter(function (c) {
    return c.url.indexOf('/v1/verify-pow/complete') >= 0;
  })[0];
  const sent = JSON.parse(call.body);
  assert.equal(sent.siteUserId, 1121379, 'the PoW pair sends the same anchor as /v1/verify');
  assert.equal(await verifyCanonicalSignature(rig,
    'QS-VERIFY\n' + TOKEN + '\n' + pending.deviceId + '\n1121379\nbio\n0\n' + origin,
    sent.signature), true, 'the bound canonical is signed when the anchor resolves');
  assert.equal(await verifyCanonicalSignature(rig,
    'QS-VERIFY\n' + TOKEN + '\n' + pending.deviceId + '\n1121379\n' + origin,
    sent.signature), false, 'the legacy five-line form does not verify');
  assert.equal(await rig.store.getSiteUserId(pending.username), 1121379);
});
