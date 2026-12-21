// Connect state machine (release 2.3.0): pre-poll ladder, the terminal
// error short-circuits, and the relayed PoW retry ladder with its retry cap.
'use strict';

const assert = require('node:assert/strict');
const { test } = require('./harness.js');
const { createFakeTimers } = require('./fakes.js');

const QS2Connect = require('../../background/connect.js');

const TOKEN = 'BQDQS-TEST1234';

/**
 * Drive runListConnect to completion against stub deps, advancing the fake
 * timers whenever the machine sleeps (poll interval, pow retry waits).
 * When no timer is pending the machine is waiting on a stub dep that resolves
 * without timers: yield a macrotask so its microtasks run, and only give up
 * after a long idle streak (a true stall).
 */
async function settle(runPromise, timers) {
  let idle = 0;
  for (let i = 0; i < 5000; i++) {
    const settled = await Promise.race([
      runPromise.then(
        function () { return 'done'; },
        function () { return 'done'; },
      ),
      timers.runNext().then(function (ran) { return ran ? 'timer' : 'idle'; }),
    ]);
    if (settled === 'done') return runPromise;
    if (settled === 'idle') {
      idle += 1;
      if (idle > 100) throw new Error('runListConnect stalled with no pending timers');
      await new Promise(function (resolve) { setImmediate(resolve); });
    } else {
      idle = 0;
    }
  }
  throw new Error('runListConnect did not settle');
}

/** Recorder stubs for the five dep functions. */
function makeDeps(overrides) {
  const o = overrides || {};
  const calls = { pollList: [], verify: [], powBegin: [], powSolve: [], powComplete: [] };
  const deps = {
    pollList: o.pollList || async function (token) {
      calls.pollList.push(token);
      return { ok: true, visible: false };
    },
    verify: o.verify || async function (token, carrier) {
      calls.verify.push({ token: token, carrier: carrier });
      return { ok: false, error: 'token_not_found' };
    },
    powBegin: o.powBegin || async function (token, carrier) {
      calls.powBegin.push({ token: token, carrier: carrier });
      return { ok: true, challenge: { id: 'ch_1', randomData: 'ab'.repeat(64), difficulty: 2 } };
    },
    powSolve: o.powSolve || async function (randomData, difficulty, onProgress) {
      calls.powSolve.push({ randomData: randomData, difficulty: difficulty });
      return { ok: true, nonce: '7', response: '00ff' + 'a'.repeat(60) };
    },
    powComplete: o.powComplete || async function (token, carrier, pow) {
      calls.powComplete.push({ token: token, carrier: carrier, pow: pow });
      return { ok: true, username: 'Someone' };
    },
  };
  return { deps: deps, calls: calls };
}

test('runListConnect rejects a missing token', async function () {
  const timers = createFakeTimers();
  const { deps } = makeDeps();
  const connect = QS2Connect.createConnect(Object.assign({ setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout }, deps));
  const run = await settle(connect.runListConnect({}), timers);
  assert.deepEqual(run, { ok: false, error: 'invalid_token' });
});

test('a visible list verifies through Read A without touching the PoW path', async function () {
  const timers = createFakeTimers();
  let polls = 0;
  const { deps, calls } = makeDeps({
    pollList: async function (token) {
      polls += 1;
      calls.pollList.push(token);
      return { ok: true, visible: polls >= 3 };
    },
    verify: async function (token, carrier) {
      calls.verify.push({ token: token, carrier: carrier });
      return { ok: true, username: 'Someone' };
    },
  });
  const connect = QS2Connect.createConnect(Object.assign({ setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout }, deps));
  const run = await settle(connect.runListConnect({ token: TOKEN, carrier: 'list_title' }), timers);

  assert.deepEqual(run, { ok: true, username: 'Someone', via: 'read_a' });
  assert.equal(calls.pollList.length, 3);
  assert.deepEqual(calls.verify[0], { token: TOKEN, carrier: 'list_title' });
  assert.equal(calls.powBegin.length, 0);
});

test('an invisible list after POLL_MAX polls escalates to the relayed Read B', async function () {
  const timers = createFakeTimers();
  const { deps, calls } = makeDeps();
  const connect = QS2Connect.createConnect(Object.assign({ setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout }, deps));
  const run = await settle(connect.runListConnect({ token: TOKEN }), timers);

  assert.deepEqual(run, { ok: true, username: 'Someone', via: 'read_b' });
  assert.equal(calls.pollList.length, QS2Connect.POLL_MAX);
  assert.deepEqual(calls.powBegin[0], { token: TOKEN, carrier: 'list_title' });
  // The complete call carries the challenge id, the solution and a sane
  // positive elapsedTimeMs.
  const pow = calls.powComplete[0].pow;
  assert.equal(pow.id, 'ch_1');
  assert.equal(pow.nonce, '7');
  assert.equal(pow.response, '00ff' + 'a'.repeat(60));
  assert.ok(pow.elapsedTimeMs >= 1);
});

test('known terminal Read A verdicts do not enter the PoW path', async function () {
  for (const error of ['username_changed', 'rate_limited', 'challenge_superseded', 'pubkey_mismatch', 'invalid_token']) {
    const timers = createFakeTimers();
    const { deps, calls } = makeDeps({
      pollList: async function () { return { ok: true, visible: true }; },
      verify: async function () { return { ok: false, error: error }; },
    });
    const connect = QS2Connect.createConnect(Object.assign({ setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout }, deps));
    const run = await settle(connect.runListConnect({ token: TOKEN }), timers);
    assert.deepEqual(run, { ok: false, error: error });
    assert.equal(calls.powBegin.length, 0);
  }
});

test('retry_later from Read A is treated as transient and the PoW path still runs', async function () {
  const timers = createFakeTimers();
  const { deps, calls } = makeDeps({
    pollList: async function () { return { ok: true, visible: true }; },
    verify: async function () { return { ok: false, error: 'retry_later', retryAfterSeconds: 30 }; },
  });
  const connect = QS2Connect.createConnect(Object.assign({
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
  }, deps));
  const run = await settle(connect.runListConnect({ token: TOKEN }), timers);
  // The 503-class answer must not end the run: the relayed PoW path continues.
  assert.deepEqual(run, { ok: true, username: 'Someone', via: 'read_b' });
  assert.equal(calls.powBegin.length, 1);
});

test('Read A rate-limit wait information is retained for the caller', async function () {
  const timers = createFakeTimers();
  const { deps, calls } = makeDeps({
    pollList: async function () { return { ok: true, visible: true }; },
    verify: async function () {
      calls.verify.push({ token: TOKEN, carrier: 'list_title' });
      return { ok: false, error: 'rate_limited', retryAfterSeconds: 120 };
    },
  });
  const connect = QS2Connect.createConnect(Object.assign({
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
  }, deps));
  assert.deepEqual(await settle(connect.runListConnect({ token: TOKEN }), timers), {
    ok: false, error: 'rate_limited', retryAfterSeconds: 120,
  });
  assert.equal(calls.powBegin.length, 0);
});

test('all poll failures stop before PoW, while a partial poll failure can still progress', async function () {
  const timers = createFakeTimers();
  const failed = makeDeps({
    pollList: async function () { return { ok: false, error: 'http_503' }; },
  });
  const connect = QS2Connect.createConnect(Object.assign({
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
  }, failed.deps));
  assert.deepEqual(await settle(connect.runListConnect({ token: TOKEN }), timers),
    { ok: false, error: 'fetch_unavailable' });
  assert.equal(failed.calls.powBegin.length, 0);

  const timers2 = createFakeTimers();
  let polls = 0;
  const partial = makeDeps({
    pollList: async function () {
      polls += 1;
      return polls === 1 ? { ok: false, error: 'http_503' } : { ok: true, visible: false };
    },
  });
  const connect2 = QS2Connect.createConnect(Object.assign({
    setTimeout: timers2.setTimeout, clearTimeout: timers2.clearTimeout,
  }, partial.deps));
  const run = await settle(connect2.runListConnect({ token: TOKEN }), timers2);
  assert.equal(run.ok, true);
  assert.equal(partial.calls.powBegin.length, 1);
});

test('anubis_blocked re-begins after the retry wait and succeeds on a later attempt', async function () {
  const timers = createFakeTimers();
  let attempts = 0;
  const waits = [];
  const { deps, calls } = makeDeps({
    powBegin: async function (token, carrier) {
      attempts += 1;
      calls.powBegin.push(attempts);
      return { ok: true, challenge: { id: 'ch_' + attempts, randomData: 'ab'.repeat(64), difficulty: 2 } };
    },
    powComplete: async function (token, carrier, pow) {
      calls.powComplete.push({ token: token, carrier: carrier, pow: pow });
      if (attempts < 3) return { ok: false, error: 'anubis_blocked', retryAfterMs: 6000 };
      return { ok: true, username: 'Someone' };
    },
  });
  // Record the sleep durations by wrapping setTimeout.
  const rawSetTimeout = timers.setTimeout;
  const wrapped = Object.assign({}, timers, {
    setTimeout: function (fn, ms) {
      if (ms >= QS2Connect.POW_RETRY_MIN_MS) waits.push(ms);
      return rawSetTimeout(fn, ms);
    },
  });
  const connect = QS2Connect.createConnect(Object.assign({ setTimeout: wrapped.setTimeout, clearTimeout: wrapped.clearTimeout }, deps));
  const run = await settle(connect.runListConnect({ token: TOKEN }), timers);

  assert.deepEqual(run, { ok: true, username: 'Someone', via: 'read_b' });
  assert.equal(calls.powBegin.length, 3);
  assert.equal(calls.powComplete.length, 3);
  // Two retry waits, each at least the server's retry-after floor.
  assert.equal(waits.length, 2);
  assert.ok(waits.every(function (ms) { return ms >= QS2Connect.POW_RETRY_MIN_MS; }));
});

test('anubis_blocked on every attempt exhausts the retry cap and fails loudly', async function () {
  const timers = createFakeTimers();
  const { deps, calls } = makeDeps({
    powComplete: async function () { return { ok: false, error: 'anubis_blocked', retryAfterMs: 5000 }; },
  });
  const connect = QS2Connect.createConnect(Object.assign({ setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout }, deps));
  const run = await settle(connect.runListConnect({ token: TOKEN }), timers);

  assert.deepEqual(run, { ok: false, error: 'anubis_blocked', retryAfterSeconds: 5 });
  assert.equal(calls.powBegin.length, QS2Connect.POW_ATTEMPT_MAX);
});

test('rate_limited retries with server wait floors on begin and complete', async function () {
  const timers = createFakeTimers();
  const waits = [];
  let begins = 0;
  const { deps, calls } = makeDeps({
    powBegin: async function (token, carrier) {
      begins += 1;
      calls.powBegin.push({ token: token, carrier: carrier });
      if (begins === 1) return { ok: false, error: 'rate_limited', retryAfterMs: 12000 };
      return { ok: true, challenge: { id: 'ch_' + begins, randomData: 'ab'.repeat(64), difficulty: 2 } };
    },
    powComplete: async function (token, carrier, pow) {
      calls.powComplete.push({ token: token, carrier: carrier, pow: pow });
      if (calls.powComplete.length === 1) return { ok: false, error: 'rate_limited', retryAfterMs: 9000 };
      return { ok: true, username: 'Someone' };
    },
  });
  const rawSetTimeout = timers.setTimeout;
  const connect = QS2Connect.createConnect(Object.assign({
    setTimeout: function (fn, ms) {
      if (ms >= QS2Connect.POW_RETRY_MIN_MS) waits.push(ms);
      return rawSetTimeout(fn, ms);
    },
    clearTimeout: timers.clearTimeout,
  }, deps));
  const run = await settle(connect.runListConnect({ token: TOKEN }), timers);
  assert.deepEqual(run, { ok: true, username: 'Someone', via: 'read_b' });
  assert.deepEqual(waits, [12000, 9000]);
  assert.equal(calls.powBegin.length, 3);
  assert.equal(calls.powComplete.length, 2);
});

test('anubis_blocked on begin re-begins after the retry wait and succeeds', async function () {
  const timers = createFakeTimers();
  let begins = 0;
  const { deps, calls } = makeDeps({
    powBegin: async function () {
      begins += 1;
      calls.powBegin.push(begins);
      if (begins === 1) return { ok: false, error: 'anubis_blocked', retryAfterMs: 7000 };
      return { ok: true, challenge: { id: 'ch_' + begins, randomData: 'ab'.repeat(64), difficulty: 2 } };
    },
  });
  const waits = [];
  const rawSetTimeout = timers.setTimeout;
  const connect = QS2Connect.createConnect(Object.assign({
    setTimeout: function (fn, ms) {
      if (ms >= QS2Connect.POW_RETRY_MIN_MS) waits.push(ms);
      return rawSetTimeout(fn, ms);
    },
    clearTimeout: timers.clearTimeout,
  }, deps));
  const run = await settle(connect.runListConnect({ token: TOKEN }), timers);
  assert.deepEqual(run, { ok: true, username: 'Someone', via: 'read_b' });
  assert.equal(calls.powBegin.length, 2);
  assert.deepEqual(waits, [7000], 'the server wait is honored above the floor');
});

test('retryable begin failures exhaust the attempt cap and fail loudly', async function () {
  for (const error of ['anubis_blocked', 'retry_later', 'http_503']) {
    const timers = createFakeTimers();
    const { deps, calls } = makeDeps({
      powBegin: async function (token, carrier) {
        calls.powBegin.push({ token: token, carrier: carrier });
        return { ok: false, error: error, retryAfterMs: 5000 };
      },
    });
    const connect = QS2Connect.createConnect(Object.assign({
      setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    }, deps));
    const run = await settle(connect.runListConnect({ token: TOKEN }), timers);
    assert.deepEqual(run, { ok: false, error: error, retryAfterSeconds: 5 }, error);
    assert.equal(calls.powBegin.length, QS2Connect.POW_ATTEMPT_MAX, error);
    assert.equal(calls.powComplete.length, 0, error);
  }
});

test('anubis_not_required on begin falls back to the plain read and takes its verdict', async function () {
  const timers = createFakeTimers();
  const { deps, calls } = makeDeps({
    powBegin: async function (token, carrier) {
      calls.powBegin.push({ token: token, carrier: carrier });
      return { ok: false, error: 'anubis_not_required' };
    },
    verify: async function () { return { ok: true, username: 'Someone' }; },
  });
  const connect = QS2Connect.createConnect(Object.assign({ setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout }, deps));
  const run = await settle(connect.runListConnect({ token: TOKEN }), timers);
  assert.deepEqual(run, { ok: true, username: 'Someone', via: 'read_a' });

  // ...and a failing plain read stays a failure.
  const timers2 = createFakeTimers();
  const d2 = makeDeps({
    powBegin: async function () { return { ok: false, error: 'anubis_not_required' }; },
    verify: async function () { return { ok: false, error: 'token_not_found' }; },
  });
  const connect2 = QS2Connect.createConnect(Object.assign({ setTimeout: timers2.setTimeout, clearTimeout: timers2.clearTimeout }, d2.deps));
  const run2 = await settle(connect2.runListConnect({ token: TOKEN }), timers2);
  assert.deepEqual(run2, { ok: false, error: 'token_not_found' });
  assert.equal(calls.powBegin.length, 1); // no re-begin after the fallback
});

test('token_not_found from begin is terminal', async function () {
  const timers = createFakeTimers();
  const { deps, calls } = makeDeps({
    powBegin: async function () { return { ok: false, error: 'token_not_found' }; },
  });
  const connect = QS2Connect.createConnect(Object.assign({ setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout }, deps));
  const run = await settle(connect.runListConnect({ token: TOKEN }), timers);
  assert.deepEqual(run, { ok: false, error: 'token_not_found' });
  assert.equal(calls.powComplete.length, 0);
});

test('a solver failure surfaces as the solver error', async function () {
  const timers = createFakeTimers();
  const { deps, calls } = makeDeps({
    powSolve: async function () { return { ok: false, error: 'pow_timeout' }; },
  });
  const connect = QS2Connect.createConnect(Object.assign({ setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout }, deps));
  const run = await settle(connect.runListConnect({ token: TOKEN }), timers);
  assert.deepEqual(run, { ok: false, error: 'pow_timeout' });
  assert.equal(calls.powComplete.length, 0);
});

test('turbo parsing helpers', function () {
  const html = [
    '<turbo-stream action="append" target="search-results"><template>',
    '<a href="/u/SomeoneElse/list/bqdqs-test1234/">',
    '<h2 class="list-display-title"><a class="secondary-link" href="/u/SomeoneElse/list/bqdqs-test1234/">BQDQS-TEST1234</a></h2>',
    '</template></turbo-stream>',
  ].join('');
  const matches = QS2Connect.parseTurboListMatches(html);
  assert.equal(matches.length, 2);
  assert.deepEqual(matches[0], { owner: 'SomeoneElse', slug: 'bqdqs-test1234' });
  assert.equal(QS2Connect.listVisible(matches, 'BQDQS-TEST1234'), true);
  assert.equal(QS2Connect.listVisible(matches, 'BQDQS-OTHER999'), false);
  assert.deepEqual(QS2Connect.parseTurboListMatches(null), []);
  assert.deepEqual(QS2Connect.parseTurboListMatches('<html>no cards</html>'), []);
});
