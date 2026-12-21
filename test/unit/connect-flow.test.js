// Popup connect-flow controller (release 2.3.0 "two-reader verify").
//
// Exercises options/connect-flow.js - the popup's run logic - against the
// sw.js message contract (qs2_pollList / qs2_verify / qs2_verifyPow*) and
// the real background/connect.js state machine, with fake timers so the
// 4s poll interval and 5s PoW retry wait are instant. Runs standalone
// (node test/unit/connect-flow.test.js) and as part of run.js.
'use strict';

const assert = require('node:assert/strict');
const harness = require('./harness.js');
const test = harness.test;
const fakes = require('./fakes.js');
const QS2Connect = require('../../background/connect.js');
const Flow = require('../../options/connect-flow.js');

const TOKEN = 'BQDQS-AAAAABCD';

// A send() fake: records every message and answers via script(msg, n).
function fakeSend(script) {
  const calls = [];
  const fn = function (msg) {
    calls.push(msg);
    return Promise.resolve(script(msg, calls.length));
  };
  fn.calls = calls;
  return fn;
}

function typesOf(calls) {
  return calls.map(function (c) { return c.type; });
}

// Pump fake timers until the run settles: every fake setTimeout resolution
// continues the async flow, which may schedule the next timer.
async function settle(timers, donePromise) {
  for (var i = 0; i < 200; i++) {
    await fakes.flush();
    const ran = await timers.runNext();
    if (!ran) break;
  }
  await fakes.flush();
  return await donePromise;
}

test('statusText maps every stage and falls back for unknown ones', function () {
  assert.equal(Flow.statusText('checking'), 'Checking Backloggd...');
  // No attempt counters in the new copy: info is ignored entirely.
  assert.equal(Flow.statusText('polling', { poll: 2, max: 7 }), 'Looking for your list on Backloggd...');
  assert.equal(Flow.statusText('verifying'), 'List found. Checking...');
  assert.equal(Flow.statusText('pow', { attempt: 1, max: 3 }), 'Backloggd is blocking the check. Trying through the sync server...');
  assert.equal(Flow.statusText('solving'), 'Finishing the check with the sync server...');
  assert.equal(Flow.statusText('pow_retry', { waitMs: 5000 }), 'Backloggd is still blocking the check. Trying again in 5 seconds...');
  assert.equal(Flow.statusText('mystery_stage'), 'Working...');
});

test('friendlyError translates actionable codes and passes unknown ones through', function () {
  assert.match(Flow.friendlyError('rate_limited', 90), /about 2 minutes/);
  assert.match(Flow.friendlyError('rate_limited', undefined, { hasToken: true }), /still valid/);
  assert.equal(Flow.friendlyError('challenge_expired'), 'This code has expired or was already used. Get a new code and try again.');
  assert.equal(Flow.friendlyError('no_pending_challenge'), 'This code has expired or was already used. Get a new code and try again.');
  assert.match(Flow.friendlyError('anubis_blocked', 0, { hasToken: true }), /blocking checks/);
  assert.match(Flow.friendlyError('anubis_blocked', 0, { hasToken: true }), /code stays valid/);
  // The new copy does not branch on the carrier for token_not_found.
  const notFound = 'The server cannot see a public list with this code as its title yet. Check that the list is public and the title matches the code exactly, then try again.';
  assert.equal(Flow.friendlyError('token_not_found', 0, { carrier: 'list' }), notFound);
  assert.equal(Flow.friendlyError('token_not_found', 0, { carrier: 'bio' }), notFound);
  assert.equal(Flow.friendlyError('http_502'), 'The server returned an error. Try again in a moment.');
  assert.doesNotMatch(Flow.friendlyError('http_502'), /502/);
  assert.equal(Flow.friendlyError('http_503'), 'The server is temporarily unavailable. Try again in a moment.');
  assert.match(Flow.friendlyError('Failed to fetch'), /Could not reach the sync server/);
  assert.match(Flow.friendlyError('unknown_type'), /out of date\. Reload the extension/);
  assert.equal(Flow.friendlyError('totally_unknown_code'), null);
  assert.equal(Flow.friendlyError(''), null);
});

test('D-group: friendlyError covers scope_invalid_identity, pubkey_mismatch', function () {
  assert.equal(Flow.friendlyError('scope_invalid_identity'), 'The server sent account details Quarterloggd could not read. Reload the extension and try again.');
  assert.match(Flow.friendlyError('pubkey_mismatch'), /not the one already set up for that username/);
  assert.match(Flow.friendlyError('pubkey_mismatch'), /set it up as new/);
  assert.match(Flow.friendlyError('pubkey_mismatch'), /use the computer that is already set up/);
});

test('D-group: pubkey_mismatch - declined claim sends no retry', async function () {
  const timers = fakes.createFakeTimers();
  let confirms = 0;
  const send = fakeSend(function () { return { ok: false, error: 'pubkey_mismatch' }; });
  const ctl = Flow.createController({
    send: send, connectApi: null, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    confirmClaim: async function () { confirms++; return false; }
  });
  const out = await settle(timers, ctl.runBio(TOKEN));
  assert.equal(out.ok, false);
  assert.equal(out.error, 'pubkey_mismatch');
  assert.equal(confirms, 1);
  assert.equal(send.calls.filter(c => c.claimNewAccount).length, 0);
  assert.equal(send.calls.length, 1);
});

test('D-group: pubkey_mismatch - accepted claim retries verify once with claimNewAccount', async function () {
  const timers = fakes.createFakeTimers();
  const send = fakeSend(function (msg) {
    return msg.claimNewAccount ? { ok: true, username: 'Alice' } : { ok: false, error: 'pubkey_mismatch' };
  });
  const ctl = Flow.createController({
    send: send, connectApi: null, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    confirmClaim: async function () { return true; }
  });
  const out = await settle(timers, ctl.runBio(TOKEN));
  assert.equal(out.ok, true);
  assert.equal(out.username, 'Alice');
  const claims = send.calls.filter(c => c.claimNewAccount);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].type, 'qs2_verify');
});

test('D-group: pubkey_mismatch without a confirm callback never retries', async function () {
  const timers = fakes.createFakeTimers();
  const send = fakeSend(function () { return { ok: false, error: 'pubkey_mismatch' }; });
  const ctl = Flow.createController({
    send: send, connectApi: null, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout
  });
  const out = await settle(timers, ctl.runList(TOKEN));
  assert.equal(out.ok, false);
  assert.equal(out.error, 'pubkey_mismatch');
  assert.equal(send.calls.filter(c => c.claimNewAccount).length, 0);
});

test('isTerminalError gates the retry affordance', function () {
  assert.equal(Flow.isTerminalError('rate_limited'), true);
  assert.equal(Flow.isTerminalError('no_pending_challenge'), true);
  assert.equal(Flow.isTerminalError('anubis_blocked'), false);
  assert.equal(Flow.isTerminalError('token_not_found'), false);
});

test('runList: pre-poll finds the list, Read A verifies (via read_a)', async function () {
  const timers = fakes.createFakeTimers();
  const statuses = [];
  const send = fakeSend(function (msg, n) {
    if (msg.type === 'qs2_pollList') {
      assert.equal(msg.token, TOKEN);
      return { ok: true, visible: n >= 2 };
    }
    if (msg.type === 'qs2_verify') {
      assert.equal(msg.carrier, 'list_title');
      return { ok: true, username: 'alice' };
    }
    throw new Error('unexpected ' + msg.type);
  });
  const controller = Flow.createController({
    send: send,
    connectApi: QS2Connect,
    timers: timers,
    onStatus: function (stage, info) { statuses.push([stage, info]); },
  });
  assert.equal(controller.degraded(), false);
  const done = controller.runList(TOKEN).then(function (r) { return r; });
  const res = await settle(timers, done);
  assert.deepEqual(res, { ok: true, username: 'alice', via: 'read_a' });
  assert.equal(send.calls.filter(function (c) { return c.type === 'qs2_pollList'; }).length, 2);
  const stages = statuses.map(function (s) { return s[0]; });
  assert.deepEqual(stages, ['polling', 'polling', 'verifying']);
  assert.deepEqual(statuses[1][1], { poll: 2, max: 7 });
  assert.equal(controller.isActive(), false);
});

test('runList: invisible after the poll cap -> relayed Read B (via read_b)', async function () {
  const timers = fakes.createFakeTimers();
  const statuses = [];
  const send = fakeSend(function (msg) {
    if (msg.type === 'qs2_pollList') return { ok: true, visible: false };
    if (msg.type === 'qs2_verify') return { ok: false, error: 'verify_failed' };
    if (msg.type === 'qs2_verifyPowBegin') {
      assert.equal(msg.carrier, 'list_title');
      return { ok: true, challenge: { id: 'c1', randomData: 'ab'.repeat(64), difficulty: 5 } };
    }
    if (msg.type === 'qs2_verifyPowSolve') {
      assert.equal(msg.difficulty, 5);
      return { ok: true, nonce: '7', response: '0f'.repeat(32) };
    }
    if (msg.type === 'qs2_verifyPowComplete') {
      assert.equal(msg.carrier, 'list_title');
      assert.equal(msg.pow.id, 'c1');
      assert.equal(msg.pow.nonce, '7');
      assert.ok(msg.pow.elapsedTimeMs >= 1);
      return { ok: true, username: 'alice' };
    }
    throw new Error('unexpected ' + msg.type);
  });
  const controller = Flow.createController({
    send: send,
    connectApi: QS2Connect,
    timers: timers,
    onStatus: function (stage, info) { statuses.push([stage, info]); },
  });
  const done = controller.runList(TOKEN);
  const res = await settle(timers, done);
  assert.equal(res.ok, true);
  assert.equal(res.via, 'read_b');
  assert.equal(send.calls.filter(function (c) { return c.type === 'qs2_pollList'; }).length, QS2Connect.POLL_MAX);
  const stages = statuses.map(function (s) { return s[0]; });
  assert.equal(stages[stages.length - 2], 'pow');
  assert.equal(stages[stages.length - 1], 'solving');
});

test('runList: anubis_blocked answer re-begins (bounded, honoring retry-after)', async function () {
  const timers = fakes.createFakeTimers();
  const statuses = [];
  let completes = 0;
  const send = fakeSend(function (msg) {
    if (msg.type === 'qs2_pollList') return { ok: true, visible: false };
    if (msg.type === 'qs2_verifyPowBegin') {
      return { ok: true, challenge: { id: 'c' + send.calls.length, randomData: 'ab'.repeat(64), difficulty: 5 } };
    }
    if (msg.type === 'qs2_verifyPowSolve') return { ok: true, nonce: '1', response: '0e'.repeat(32) };
    if (msg.type === 'qs2_verifyPowComplete') {
      completes++;
      if (completes === 1) return { ok: false, error: 'anubis_blocked', retryAfterMs: 0 };
      return { ok: true, username: 'alice' };
    }
    throw new Error('unexpected ' + msg.type);
  });
  const controller = Flow.createController({
    send: send,
    connectApi: QS2Connect,
    timers: timers,
    onStatus: function (stage, info) { statuses.push([stage, info]); },
  });
  const done = controller.runList(TOKEN);
  const res = await settle(timers, done);
  assert.deepEqual(res, { ok: true, username: 'alice', via: 'read_b' });
  const begins = send.calls.filter(function (c) { return c.type === 'qs2_verifyPowBegin'; });
  assert.equal(begins.length, 2);
  const retry = statuses.find(function (s) { return s[0] === 'pow_retry'; });
  assert.ok(retry, 'expected a pow_retry status');
  assert.equal(retry[1].waitMs, Flow.POW_RETRY_MIN_MS);
  const pendingRetry = timers.pending().filter(function (t) { return t.ms >= Flow.POW_RETRY_MIN_MS; });
  assert.equal(pendingRetry.length, 0, 'retry timer resolved');
});

test('runList: anubis_blocked on every attempt fails with anubis_blocked', async function () {
  const timers = fakes.createFakeTimers();
  const send = fakeSend(function (msg) {
    if (msg.type === 'qs2_pollList') return { ok: true, visible: false };
    if (msg.type === 'qs2_verifyPowBegin') {
      return { ok: true, challenge: { id: 'c', randomData: 'ab'.repeat(64), difficulty: 5 } };
    }
    if (msg.type === 'qs2_verifyPowSolve') return { ok: true, nonce: '1', response: '0e'.repeat(32) };
    if (msg.type === 'qs2_verifyPowComplete') return { ok: false, error: 'anubis_blocked', retryAfterMs: 5 };
    throw new Error('unexpected ' + msg.type);
  });
  const controller = Flow.createController({ send: send, connectApi: QS2Connect, timers: timers });
  const done = controller.runList(TOKEN);
  const res = await settle(timers, done);
  assert.deepEqual(res, { ok: false, error: 'anubis_blocked' });
  const begins = send.calls.filter(function (c) { return c.type === 'qs2_verifyPowBegin'; });
  assert.equal(begins.length, Flow.POW_ATTEMPT_MAX);
});

test('runList: terminal verify answer (rate_limited) never reaches the relay', async function () {
  const timers = fakes.createFakeTimers();
  const send = fakeSend(function (msg) {
    if (msg.type === 'qs2_pollList') return { ok: true, visible: true };
    if (msg.type === 'qs2_verify') return { ok: false, error: 'rate_limited', retryAfterSeconds: 60 };
    throw new Error('unexpected ' + msg.type);
  });
  const controller = Flow.createController({ send: send, connectApi: QS2Connect, timers: timers });
  const done = controller.runList(TOKEN);
  const res = await settle(timers, done);
  assert.deepEqual(res, { ok: false, error: 'rate_limited' });
  assert.equal(send.calls.some(function (c) { return c.type === 'qs2_verifyPowBegin'; }), false);
});

test('runList: missing token fails fast without any message', async function () {
  const send = fakeSend(function () { throw new Error('unexpected'); });
  const controller = Flow.createController({ send: send, connectApi: QS2Connect });
  assert.deepEqual(await controller.runList(''), { ok: false, error: 'invalid_token' });
  assert.equal(send.calls.length, 0);
});

test('runList degraded (no QS2Connect): one direct list-title verify', async function () {
  const send = fakeSend(function (msg) {
    assert.equal(msg.type, 'qs2_verify');
    assert.equal(msg.carrier, 'list_title');
    return { ok: true, username: 'alice' };
  });
  const controller = Flow.createController({ send: send, connectApi: null });
  assert.equal(controller.degraded(), true);
  const res = await controller.runList(TOKEN);
  assert.deepEqual(res, { ok: true, username: 'alice', via: 'read_a' });
  assert.equal(send.calls.length, 1);
});

test('cancel(): a running run stops emitting status and reports inactive', async function () {
  const timers = fakes.createFakeTimers();
  let emitted = 0;
  const send = fakeSend(function (msg) {
    if (msg.type === 'qs2_pollList') return { ok: true, visible: false };
    throw new Error('unexpected ' + msg.type);
  });
  const controller = Flow.createController({
    send: send,
    connectApi: QS2Connect,
    timers: timers,
    onStatus: function () { emitted++; },
  });
  const done = controller.runList(TOKEN);
  await fakes.flush();
  assert.ok(await timers.runNext(), 'first poll sleep pending'); // 4s poll gap
  controller.cancel();
  const before = emitted;
  await settle(timers, done.catch(function () { return null; }));
  assert.equal(emitted, before, 'no onStatus after cancel');
  assert.equal(controller.isActive(), false);
});

test('runBio: plain bio verify succeeds (no relay, no poll)', async function () {
  const send = fakeSend(function (msg) {
    assert.equal(msg.type, 'qs2_verify');
    assert.equal(msg.carrier, undefined, 'bio carrier is the default');
    return { ok: true, username: 'alice' };
  });
  const controller = Flow.createController({ send: send, connectApi: QS2Connect });
  const res = await controller.runBio(TOKEN);
  assert.deepEqual(res, { ok: true, username: 'alice', via: 'bio' });
  assert.equal(send.calls.length, 1);
});

test('runBio: blocked plain read -> relayed PoW with carrier bio', async function () {
  const timers = fakes.createFakeTimers();
  const send = fakeSend(function (msg) {
    if (msg.type === 'qs2_verify' && msg.carrier === undefined) {
      return { ok: false, error: 'anubis_blocked' };
    }
    if (msg.type === 'qs2_verifyPowBegin') {
      assert.equal(msg.carrier, 'bio');
      return { ok: true, challenge: { id: 'b1', randomData: 'cd'.repeat(64), difficulty: 5 } };
    }
    if (msg.type === 'qs2_verifyPowSolve') return { ok: true, nonce: '3', response: '0d'.repeat(32) };
    if (msg.type === 'qs2_verifyPowComplete') {
      assert.equal(msg.carrier, 'bio');
      return { ok: true, username: 'alice' };
    }
    throw new Error('unexpected ' + msg.type);
  });
  const controller = Flow.createController({ send: send, connectApi: QS2Connect, timers: timers });
  const res = await settle(timers, controller.runBio(TOKEN));
  assert.deepEqual(res, { ok: true, username: 'alice', via: 'bio_relayed' });
  assert.equal(send.calls.some(function (c) { return c.type === 'qs2_pollList'; }), false,
    'bio flow never pre-polls the list search');
});

test('runBio: anubis_not_required from begin -> plain read decides', async function () {
  const timers = fakes.createFakeTimers();
  let plainReads = 0;
  const send = fakeSend(function (msg) {
    if (msg.type === 'qs2_verify' && msg.carrier === undefined) {
      plainReads++;
      // First read fails (the reason we relay), the fallback read decides.
      return plainReads === 1 ? { ok: false, error: 'verify_failed' } : { ok: true, username: 'alice' };
    }
    if (msg.type === 'qs2_verifyPowBegin') return { ok: false, error: 'anubis_not_required' };
    throw new Error('unexpected ' + msg.type);
  });
  const controller = Flow.createController({ send: send, connectApi: QS2Connect, timers: timers });
  const res = await settle(timers, controller.runBio(TOKEN));
  assert.deepEqual(res, { ok: true, username: 'alice', via: 'bio' });
  assert.equal(plainReads, 2);
});

test('runBio: terminal answer (rate_limited) is reported, not relayed', async function () {
  const send = fakeSend(function (msg) {
    if (msg.type === 'qs2_verify') return { ok: false, error: 'rate_limited' };
    throw new Error('unexpected ' + msg.type);
  });
  const controller = Flow.createController({ send: send, connectApi: QS2Connect });
  const res = await controller.runBio(TOKEN);
  assert.deepEqual(res, { ok: false, error: 'rate_limited' });
  assert.equal(send.calls.length, 1);
});

test('runBio: pow begin says token_not_found -> that verdict surfaces', async function () {
  const timers = fakes.createFakeTimers();
  const send = fakeSend(function (msg) {
    if (msg.type === 'qs2_verify' && msg.carrier === undefined) return { ok: false, error: 'http_503' };
    if (msg.type === 'qs2_verifyPowBegin') return { ok: false, error: 'token_not_found' };
    throw new Error('unexpected ' + msg.type);
  });
  const controller = Flow.createController({ send: send, connectApi: QS2Connect, timers: timers });
  const res = await settle(timers, controller.runBio(TOKEN));
  assert.deepEqual(res, { ok: false, error: 'token_not_found' });
});

test('friendlyError sends bio users to the profile text when rate limited', function () {
  const bio = Flow.friendlyError('rate_limited', 60, { carrier: 'bio', hasToken: true });
  assert.match(bio, /profile text/);
  assert.match(bio, /Check profile text/);
  assert.doesNotMatch(bio, /list title/);
  const list = Flow.friendlyError('rate_limited', 60, { carrier: 'list', hasToken: true });
  assert.match(list, /list title/);
  assert.doesNotMatch(list, /profile text/);
});

// Wire the suite into the shared runner (run.js) too.
if (require.main === module) {
  harness.run();
}

module.exports = { fakeSend: fakeSend, settle: settle };
