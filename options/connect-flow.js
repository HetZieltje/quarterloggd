/* Quarterloggd - connect-flow core (release 2.3.0 "two-reader verify").
 *
 * Pure, dependency-free module shared by the toolbar popup (classic script,
 * exposes `self.BGDQSConnectFlow`) and Node unit tests (`require()`), the
 * same split as options/export-core.js. The popup owns the DOM; this module
 * owns the connect RUN and the user-facing wording for it:
 *
 *  - runList(token): the primary list-title carrier. Delegated to
 *    background/connect.js (QS2Connect) when present: pre-poll the
 *    Anubis-free turbo search (qs2_pollList), verify (Read A,
 *    qs2_verify {carrier:'list_title'}), then the relayed Read B
 *    (qs2_verifyPowBegin -> qs2_verifyPowSolve -> qs2_verifyPowComplete).
 *    When QS2Connect is missing (build mismatch) it degrades to a single
 *    direct verify with the list carrier.
 *  - runBio(token): the documented bio-paste fallback. A plain verify first
 *    (default carrier 'bio'); when the answer is not terminal the same
 *    relayed PoW sequence runs with carrier 'bio'.
 *
 * Every request goes through the injected send(message) -> response promise
 * (the popup's chrome.runtime wrapper; tests inject a fake). Responses are
 * {ok, ...} / {ok:false, error, ...}. Nothing here touches chrome.* or the
 * DOM, and no message is invented: every type is in background/sw.js.
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.BGDQSConnectFlow = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var POW_ATTEMPT_MAX = 3;
  var POW_RETRY_MIN_MS = 5000;

  // Codes where another attempt with the same token cannot help: the user
  // must start a new challenge (or fix the input) instead of retrying.
  var TERMINAL_ERRORS = [
    'invalid_token',
    'invalid_username',
    'no_pending_challenge',
    'challenge_expired',
    'unknown_token',
    'token_used',
    'expired_token',
    'challenge_superseded',
    'rate_limited',
    'username_changed',
    'unknown_type',
  ];

  function isTerminalError(code) {
    return TERMINAL_ERRORS.indexOf(String(code || '')) !== -1;
  }

  /* User-facing text for a raw server/extension error code; null when the
   * caller should use its plain fallback wording. opts:
   * { carrier: 'list'|'bio', hasToken: bool, retryAfterSeconds }.
   */
  function friendlyError(error, retryAfterSeconds, opts) {
    var code = String(error || '');
    if (!code) return null;
    var o = opts || {};
    if (code.indexOf('identity_') === 0 || code.indexOf('indexeddb_') === 0) {
      return 'Quarterloggd could not read this computer\u2019s sync setup. Reload the extension and try again. Your ratings stay saved on this computer.';
    }
    if (code === 'verify_failed') return 'The check could not finish. Check your connection, then try again.';
    if (code === 'rate_limited') {
      var mins = retryAfterSeconds > 0 ? Math.max(1, Math.round(retryAfterSeconds / 60)) : null;
      var stillValid = '';
      if (o.hasToken) {
        stillValid = o.carrier === 'bio'
          ? ' Your code is still valid in your profile text: press Check profile text.'
          : ' Your code is still valid: use it as the list title, then check.';
      }
      return 'The server is limiting new codes right now' + (mins ? '. Try again in about ' + mins + ' minutes.' : '. Try again in a moment.') + stillValid;
    }
    if (code === 'device_rate_limited' || code === 'too_many_reads' || code === 'too_many_usernames' || code === 'batch_too_large') {
      var wait = retryAfterSeconds > 0 ? ' Try again in about ' + (Math.max(1, Math.round(retryAfterSeconds / 60))) + ' minutes.' : ' Try again in a moment.';
      return 'The server is limiting sync requests right now.' + wait;
    }
    if (code === 'unverified_account') return 'This account has not finished checking yet. Finish setting up sync for this account and try again.';
    if (code === 'user_cap') return 'This account has reached the sync server limit. Wait a moment, then try again.';
    if (code === 'invalid_stars') return 'One of the ratings could not be sent. Reload the extension and try again.';
    if (code === 'challenge_expired' || code === 'no_pending_challenge' ||
        code === 'unknown_token' || code === 'token_used' || code === 'expired_token') {
      return 'This code has expired or was already used. Get a new code and try again.';
    }
    if (code === 'challenge_superseded') return 'This code was replaced by a newer one. Get a new code and try again.';
    if (code === 'invalid_token') return 'That code is not valid. Get a new code and try again.';
    if (code === 'invalid_username') return 'Enter a valid Backloggd username (letters, numbers, underscore or hyphen, up to 32 characters).';
    if (code === 'username_changed') return 'The username changed during the check. Enter your current username and get a new code.';
    if (code === 'token_not_found') return 'The server cannot see a public list with this code as its title yet. Check that the list is public and the title matches the code exactly, then try again.';
    if (code === 'anubis_blocked') return 'Backloggd is blocking checks right now. Wait a few minutes and try again.' + (o.hasToken ? ' Your code stays valid until it expires.' : '');
    if (code.indexOf('pow_') === 0 || code === 'invalid_pow' || code === 'invalid_pow_challenge') return 'The check could not finish. Try again in a moment.';
    if (code === 'challenge_failed') return 'The server could not create a code. Try again in a moment.';
    if (code === 'invalid_challenge_response' || code === 'invalid_verify_response') return 'The server sent an unexpected answer. Reload the extension and try again.';
    if (code === 'scope_invalid_identity') return 'The server sent account details Quarterloggd could not read. Reload the extension and try again.';
    if (code === 'pubkey_mismatch') return 'This computer is not the one already set up for that username. If this is a new Backloggd account with that name, set it up as new. Otherwise, use the computer that is already set up for it.';

    if (code === 'not_bound') return 'This computer is not set up for sync yet. Set up sync first.';
    if (code === 'revoke_failed') return 'That computer could not be removed from the sync account. Check your connection and try again.';
    if (code === 'local_cleanup_failed') return 'The saved data could not be cleared after this computer was removed. Some data may still sit on this computer. Reload the extension and try again.';
    if (code === 'device_already_revoked_rebind_to_delete_account') return 'This computer was already removed from the sync account. Set up sync on this computer again, or delete this account, before you can continue.';
    if (code === 'storage_quota_exceeded') return 'This browser is out of storage space, so ratings cannot be saved until space is freed. Remove old data in Quarterloggd, or free up space in your browser, then try again.';
    if (code === 'queue_full') return 'Too many changes are waiting to sync. Your ratings stay saved on this computer and will sync once the server catches up.';
    if (code === 'share_push_failed') return 'Your sharing setting could not be saved on the server. Quarterloggd will try again.';
    if (code === 'connect_unavailable' || code === 'unknown_type') return 'This copy of Quarterloggd is out of date. Reload the extension and try again.';
    if (code.indexOf('http_') === 0) return code === 'http_503' ? 'The server is temporarily unavailable. Try again in a moment.' : 'The server returned an error. Try again in a moment.';
    if (/failed to fetch|network error|load failed/i.test(code)) return 'Could not reach the sync server. Check your connection and try again.';
    return null;
  }

  /* Text for the live status line of the connect run. Unknown stages fall
   * back to a neutral line so a future stage from the state machine can
   * never render as "undefined".
   */
  function statusText(stage, info) {
    switch (stage) {
      case 'checking': return 'Checking Backloggd...';
      case 'polling': return 'Looking for your list on Backloggd...';
      case 'verifying': return 'List found. Checking...';
      case 'pow': return 'Backloggd is blocking the check. Trying through the sync server...';
      case 'solving': return 'Finishing the check with the sync server...';
      case 'pow_retry': return 'Backloggd is still blocking the check. Trying again in 5 seconds...';
      default: return 'Working...';
    }
  }

  // schedule(fn, ms) is a cancel-aware timer: cancel() fires the wrapped fn
  // early so a sleeping run unwinds instead of holding tails[token] for the
  // whole retry/poll wait.
  function sleep(schedule, ms) {
    return new Promise(function (resolve) { schedule(resolve, ms); });
  }

  // Transient PoW answers that a fresh begin can clear after a wait, matching
  // background/connect.js (both are retried on completion; only rate_limited
  // is retried on begin there).
  function retryablePowError(code) {
    return code === 'anubis_blocked' || code === 'rate_limited';
  }

  function retryWaitMs(res, floorMs) {
    return res && res.retryAfterMs > 0 ? Math.max(res.retryAfterMs, floorMs) : floorMs;
  }

  function powFailure(code, retryAfterMs) {
    var out = { ok: false, error: code };
    if (retryAfterMs > 0) out.retryAfterSeconds = retryAfterMs / 1000;
    return out;
  }

  /* Normalize any send() answer into a response object. */
  function unwrap(res) {
    return res && typeof res === 'object' ? res : { ok: false, error: 'no_response' };
  }

  /**
   * Build the connect run controller.
   *
   * deps:
   *   send(message)     -> Promise<response>   (popup's chrome wrapper)
   *   connectApi        -> background/connect.js module or null (degraded)
   *   onStatus(stage, info)                  live status callbacks
   *   setTimeout/clearTimeout/now            injectable for tests
   *   powAttemptMax / powRetryMinMs          override the module defaults
   */
  function createController(deps) {
    var d = deps || {};
    var send = d.send;
    var connectApi = d.connectApi && typeof d.connectApi.createConnect === 'function' ? d.connectApi : null;
    var onStatus = typeof d.onStatus === 'function' ? d.onStatus : function () {};
    // Timers come either bundled ({ setTimeout, clearTimeout }) or flat;
    // anything missing falls back to the real ones.
    var timers = {
      setTimeout: (d.timers && d.timers.setTimeout) || d.setTimeout
        || function (fn, ms) { setTimeout(fn, ms); },
      clearTimeout: (d.timers && d.timers.clearTimeout) || d.clearTimeout
        || function (id) { clearTimeout(id); },
    };
    var now = d.now || function () { return Date.now(); };
    var attemptMax = d.powAttemptMax || (connectApi && connectApi.POW_ATTEMPT_MAX) || POW_ATTEMPT_MAX;
    var retryMinMs = d.powRetryMinMs || (connectApi && connectApi.POW_RETRY_MIN_MS) || POW_RETRY_MIN_MS;

    // Generation counter: cancel() (or a newer run) invalidates the in-flight
    // run so its late onStatus callbacks cannot repaint the wizard and it
    // issues no further messages.
    var seq = 0;
    var active = false;
    // One run per token: a takeover (list -> bio on the same token) waits for
    // the superseded run to settle, so the two never race on a one-time
    // challenge.
    var tails = Object.create(null);
    var confirmClaim = typeof d.confirmClaim === 'function' ? d.confirmClaim : null;

    // Outstanding waits are tracked so cancel() (or a superseding run) can
    // fire them now. The liveness check at schedule time alone leaves the
    // real timer running and keeps tails[token] pending for the whole wait.
    var nextTimerId = 1;
    var pendingTimers = Object.create(null);
    function schedule(fn, ms) {
      var id = nextTimerId++;
      var fired = false;
      var realId = null;
      function fire() {
        if (fired) return;
        fired = true;
        timers.clearTimeout(realId);
        delete pendingTimers[id];
        fn();
      }
      pendingTimers[id] = fire;
      realId = timers.setTimeout(fire, ms);
      return realId;
    }
    function cancelWaits() {
      var waits = pendingTimers;
      pendingTimers = Object.create(null);
      Object.keys(waits).forEach(function (id) { waits[id](); });
    }

    // One explicit claim retry: only a 409 pubkey_mismatch, only after the
    // host page's confirm callback agrees, only once per run.
    function claimRetry(state, res, retry) {
      if (state.claimUsed || !res || res.ok || res.error !== 'pubkey_mismatch' || !confirmClaim) {
        return Promise.resolve(res);
      }
      state.claimUsed = true;
      return Promise.resolve()
        .then(function () { return confirmClaim(); })
        .then(function (yes) { return yes ? retry() : res; })
        .then(function (next) { return unwrap(next); }, function () { return res; });
    }
    function withClaim(msg, claim) {
      if (claim) msg.claimNewAccount = true;
      return msg;
    }

    function alive(my) { return my === seq; }
    function emit(my, stage, info) {
      if (alive(my)) onStatus(stage, info || {});
    }
    function cancelled() {
      return { ok: false, error: 'cancelled' };
    }

    function serialized(token, start) {
      var key = String(token);
      var prev = tails[key] || Promise.resolve();
      var next = prev.then(start, start);
      var tail = next.then(function () {}, function () {});
      tails[key] = tail;
      tail.then(function () { if (tails[key] === tail) delete tails[key]; });
      return next;
    }

    // Wrap a runner dependency so a superseded run sends nothing more; the
    // runner still unwinds on the answer instead of hanging.
    function guarded(my, fn) {
      return function () {
        if (!alive(my)) return Promise.resolve({ ok: false, error: 'cancelled' });
        return fn.apply(null, arguments);
      };
    }

    // The relayed read (connect.js Phase 2, carrier-parameterized): begin
    // -> solve -> complete, re-beginning on anubis_blocked / rate_limited
    // (retry-after floor), at most attemptMax times. Every await is followed
    // by an alive() check: a cancelled run stops before its next message.
    async function relayLoop(my, token, carrier, claimState) {
      claimState = claimState || { claimUsed: false };
      for (var attempt = 1; attempt <= attemptMax; attempt++) {
        if (!alive(my)) return cancelled();
        emit(my, 'pow', { attempt: attempt, max: attemptMax });
        var begun = unwrap(await send({ type: 'qs2_verifyPowBegin', token: token, carrier: carrier }));
        if (!alive(my)) return cancelled();
        if (!begun.ok) {
          var bErr = begun.error || 'pow_begin_failed';
          if (bErr === 'rate_limited' && attempt < attemptMax) {
            var beginWaitMs = retryWaitMs(begun, retryMinMs);
            emit(my, 'pow_retry', { attempt: attempt, waitMs: beginWaitMs });
            await sleep(schedule, beginWaitMs);
            if (!alive(my)) return cancelled();
            continue;
          }
          if (bErr === 'rate_limited') return powFailure(bErr, begun.retryAfterMs);
          if (bErr === 'anubis_not_required') {
            // No Anubis in front right now: the plain read is the right one -
            // take its verdict, whatever it is - keeping the list carrier
            // (the bio carrier is the message default, so it stays omitted).
            var plainMsg = withClaim({ type: 'qs2_verify', token: token }, claimState.claimAgain);
            if (carrier === 'list_title') plainMsg.carrier = 'list_title';
            var plain = unwrap(await send(plainMsg));
            if (!alive(my)) return cancelled();
            plain = await claimRetry(claimState, plain, function () {
              var retryMsg = withClaim({ type: 'qs2_verify', token: token, claimNewAccount: true }, claimState.claimAgain);
              if (carrier === 'list_title') retryMsg.carrier = 'list_title';
              return send(retryMsg);
            });
            if (!alive(my)) return cancelled();
            return plain.ok
              ? { ok: true, username: plain.username, via: carrier === 'list_title' ? 'read_a' : 'bio' }
              : { ok: false, error: plain.error || 'verify_failed' };
          }
          return { ok: false, error: bErr };
        }
        var challenge = begun.challenge || {};
        var solveStartedAt = now();
        emit(my, 'solving', {});
        var solved = unwrap(await send({
          type: 'qs2_verifyPowSolve',
          randomData: challenge.randomData,
          difficulty: challenge.difficulty,
        }));
        if (!alive(my)) return cancelled();
        if (!solved.ok) return { ok: false, error: solved.error || 'pow_failed' };
        var completed = unwrap(await send(withClaim({
          type: 'qs2_verifyPowComplete',
          token: token,
          carrier: carrier,
          pow: {
            id: challenge.id,
            nonce: solved.nonce,
            response: solved.response,
            // Sane positive real solve time (Anubis sanity-checks it).
            elapsedTimeMs: Math.max(1, now() - solveStartedAt),
          },
        }, claimState.claimAgain)));
        if (!alive(my)) return cancelled();
        if (completed.ok) {
          return {
            ok: true,
            username: completed.username,
            via: carrier === 'list_title' ? 'read_b' : 'bio_relayed',
          };
        }
        var cErr = completed.error || 'pow_complete_failed';
        if (cErr === 'pubkey_mismatch' && !claimState.claimUsed && confirmClaim) {
          claimState.claimUsed = true;
          var agreed = false;
          try { agreed = await confirmClaim(); } catch (_) { agreed = false; }
          if (!alive(my)) return cancelled();
          if (agreed && attempt < attemptMax) { claimState.claimAgain = true; continue; }
        }
        if (retryablePowError(cErr) && attempt < attemptMax) {
          var waitMs = retryWaitMs(completed, retryMinMs);
          emit(my, 'pow_retry', { attempt: attempt, waitMs: waitMs });
          await sleep(schedule, waitMs);
          if (!alive(my)) return cancelled();
          continue;
        }
        if (retryablePowError(cErr)) return powFailure(cErr, completed.retryAfterMs);
        return { ok: false, error: cErr };
      }
      return { ok: false, error: 'anubis_blocked' };
    }

    /* Primary flow: the list-title carrier (see background/connect.js). */
    async function runListOnce(my, token, opts) {
      if (!send) return { ok: false, error: 'connect_unavailable' };
      active = true;
      var claimState = { claimUsed: !!(opts && opts.claimNewAccount), claimAgain: !!(opts && opts.claimNewAccount) };
      try {
        if (!connectApi) {
          // Degraded: the state-machine module is missing from this build.
          // One direct Read A attempt - no polling, no relay.
          emit(my, 'checking', {});
          var res = unwrap(await send(withClaim({ type: 'qs2_verify', token: token, carrier: 'list_title' }, claimState.claimAgain)));
          if (!alive(my)) return cancelled();
          res = await claimRetry(claimState, res, function () {
            return send({ type: 'qs2_verify', token: token, carrier: 'list_title', claimNewAccount: true });
          });
          if (!alive(my)) return cancelled();
          return res.ok
            ? { ok: true, username: res.username, via: 'read_a' }
            : { ok: false, error: res.error || 'verify_failed' };
        }
        var runner = connectApi.createConnect({
          pollList: guarded(my, function (t) { return send({ type: 'qs2_pollList', token: t }); }),
          verify: guarded(my, async function (t, carrier) {
            var first = unwrap(await send(withClaim({ type: 'qs2_verify', token: t, carrier: carrier }, claimState.claimAgain)));
            if (!alive(my)) return { ok: false, error: 'cancelled' };
            return claimRetry(claimState, first, function () {
              return send({ type: 'qs2_verify', token: t, carrier: carrier, claimNewAccount: true });
            });
          }),
          powBegin: guarded(my, function (t, carrier) { return send({ type: 'qs2_verifyPowBegin', token: t, carrier: carrier }); }),
          powSolve: guarded(my, function (randomData, difficulty) {
            // The machine emits 'solving' through the onProgress callback,
            // which cannot travel through a single message response - the
            // solve actually happens in the service worker - so announce it
            // here, right before the solve request goes out.
            emit(my, 'solving', {});
            return send({ type: 'qs2_verifyPowSolve', randomData: randomData, difficulty: difficulty });
          }),
          powComplete: guarded(my, async function (t, carrier, pow) {
            var first = unwrap(await send(withClaim(
              { type: 'qs2_verifyPowComplete', token: t, carrier: carrier, pow: pow }, claimState.claimAgain)));
            if (!alive(my)) return { ok: false, error: 'cancelled' };
            return claimRetry(claimState, first, function () {
              return send({ type: 'qs2_verifyPowComplete', token: t, carrier: carrier, pow: pow, claimNewAccount: true });
            });
          }),
          // A cancelled run must not keep the shared runner sleeping out its
          // poll/retry window: resolve its waits immediately so it unwinds
          // (its sends are guarded above) and a takeover can start.
          setTimeout: function (fn, ms) {
            if (!alive(my)) { fn(); return 0; }
            return schedule(fn, ms);
          },
          clearTimeout: timers.clearTimeout,
        });
        var out = await runner.runListConnect({
          token: token,
          carrier: 'list_title',
          onStatus: function (stage, info) { emit(my, stage, info); },
        });
        if (!alive(my)) return cancelled();
        return out && out.ok ? out : { ok: false, error: (out && out.error) || 'verify_failed' };
      } catch (err) {
        return { ok: false, error: String(err && err.message || err) };
      } finally {
        if (alive(my)) active = false;
      }
    }

    /* Fallback flow: the bio carrier (plain verify, relayed when blocked). */
    async function runBioOnce(my, token, opts) {
      if (!send) return { ok: false, error: 'connect_unavailable' };
      active = true;
      var claimState = { claimUsed: !!(opts && opts.claimNewAccount), claimAgain: !!(opts && opts.claimNewAccount) };
      try {
        emit(my, 'checking', {});
        var res = unwrap(await send(withClaim({ type: 'qs2_verify', token: token }, claimState.claimAgain)));
        if (!alive(my)) return cancelled();
        res = await claimRetry(claimState, res, function () {
          return send({ type: 'qs2_verify', token: token, claimNewAccount: true });
        });
        if (!alive(my)) return cancelled();
        if (res.ok) return { ok: true, username: res.username, via: 'bio' };
        var code = res.error || 'verify_failed';
        if (isTerminalError(code) || code === 'pubkey_mismatch') return { ok: false, error: code };
        // Not terminal: the profile read may be bot-blocked - relay it.
        return await relayLoop(my, token, 'bio', claimState);
      } catch (err) {
        return { ok: false, error: String(err && err.message || err) };
      } finally {
        if (alive(my)) active = false;
      }
    }

    // A run captures its generation when requested, not when it finally
    // starts: a run cancelled while queued behind another must not come back
    // to life. The queue is per token so a takeover never overlaps.
    function startRun(token, runner, opts) {
      var my = ++seq;
      cancelWaits(); // a superseded run must release its pending waits now
      return serialized(token, function () {
        if (!alive(my)) return cancelled();
        return runner(my, token, opts || {});
      });
    }

    function runList(token, opts) {
      return startRun(token, runListOnce, opts);
    }

    function runBio(token, opts) {
      return startRun(token, runBioOnce, opts);
    }

    function cancel() {
      seq++;
      active = false;
      cancelWaits();
    }

    return {
      runList: runList,
      runBio: runBio,
      cancel: cancel,
      isActive: function () { return active; },
      degraded: function () { return !connectApi; },
      attemptMax: attemptMax,
    };
  }

  return {
    TERMINAL_ERRORS: TERMINAL_ERRORS,
    isTerminalError: isTerminalError,
    friendlyError: friendlyError,
    statusText: statusText,
    createController: createController,
    POW_ATTEMPT_MAX: POW_ATTEMPT_MAX,
    POW_RETRY_MIN_MS: POW_RETRY_MIN_MS,
  };
});
