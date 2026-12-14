/* Quarterloggd V2 - connect-flow core (release 2.3.0 "two-reader verify").
 *
 * Pure, dependency-free module shared by the toolbar popup (classic script,
 * exposes `self.BGDQSConnectFlow`) and Node unit tests (`require()`), the
 * same split as options/export-core.js. The popup owns the DOM; this module
 * owns the connect RUN and the user-facing wording for it:
 *
 *  - runList(token): the primary list-title carrier. Delegated to
 *    background/v2-connect.js (QS2Connect) when present: pre-poll the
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
    'rate_limited',
    'username_changed',
    'unknown_type',
  ];

  function isTerminalError(code) {
    return TERMINAL_ERRORS.indexOf(String(code || '')) !== -1;
  }

  /* User-facing text for a raw server/extension error code; null when the
   * caller should fall back to its own wording (with the raw code). opts:
   * { carrier: 'list'|'bio', hasToken: bool, retryAfterSeconds }.
   */
  function friendlyError(error, retryAfterSeconds, opts) {
    var code = String(error || '');
    if (!code) return null;
    var o = opts || {};
    if (code === 'rate_limited') {
      var mins = retryAfterSeconds > 0 ? Math.max(1, Math.round(retryAfterSeconds / 60)) : null;
      return 'The server is limiting new tokens right now'
        + (mins ? ' - try again in about ' + mins + ' minute' + (mins === 1 ? '' : 's') : '')
        + (o.hasToken ? '. Your token is still valid: finish placing it, then verify.' : '.');
    }
    if (code === 'challenges_outstanding') {
      return 'The server still holds an older pending token for this username; it expires within 15 minutes.';
    }
    if (code === 'challenge_expired' || code === 'no_pending_challenge') {
      return 'This token is no longer pending (expired or already used) - start the challenge again.';
    }
    if (code === 'invalid_token') return 'The token is malformed - start the challenge again.';
    if (code === 'invalid_username') {
      return 'Enter a valid Backloggd username (letters, digits, _ or -, up to 32 characters).';
    }
    if (code === 'username_changed') {
      return 'The username changed while verifying - start over with the current username.';
    }
    if (code === 'token_not_found') {
      return o.carrier === 'bio'
        ? 'The server could not see the token in your bio yet. Is it still visible publicly? Try again in a moment.'
        : 'The server could not see a list titled with the token yet. Is the list public and the title exact? Try again in a moment.';
    }
    if (code === 'anubis_blocked') {
      return 'Backloggd\'s bot-wall is blocking verification right now. Wait a few minutes and try again'
        + (o.hasToken ? ' - your token stays valid until it expires.' : '.');
    }
    if (code === 'pow_unavailable' || code === 'pow_failed' || code === 'pow_timeout'
        || code === 'invalid_pow_challenge' || code === 'invalid_pow'
        || code === 'pow_begin_failed' || code === 'pow_complete_failed') {
      return 'The proof-of-work step failed - try again in a moment.';
    }
    if (code === 'challenge_failed') {
      return 'The sync server could not create a challenge - try again in a moment.';
    }
    if (code === 'invalid_challenge_response' || code === 'invalid_verify_response') {
      return 'The sync server sent an unexpected answer - reload the extension and try again.';
    }
    if (code === 'scope_invalid_identity') {
      return 'The sync server sent an invalid account identity - reload the extension and try again.';
    }
    if (code === 'pubkey_mismatch') {
      return 'This browser\'s sync key does not match the key already linked to that username. If this is a new account under that name, claim it as new below; otherwise use the browser that is already linked.';
    }
    if (code.indexOf('combine_') === 0) {
      var combineCopy = {
        combine_same_scope: 'Those are the same local scope - pick two different scopes to combine.',
        combine_not_found: 'One of those local scopes no longer exists - refresh and try again.',
        combine_cross_account: 'Those two scopes belong to different sync accounts and cannot be combined.',
        combine_queue_cap: 'Combining would exceed the pending-sync limit - sync or clear some pending changes first.',
        combine_bind_dst_first: 'Connect the destination scope first (or combine into a connected scope).',
        combine_plan_stale: 'That combine preview is out of date - preview it again before confirming.'
      };
      return combineCopy[code] || 'Those local scopes cannot be combined right now.';
    }
    if (code === 'not_bound') {
      return 'This browser is not connected to a sync account yet - connect first.';
    }
    if (code === 'revoke_failed') {
      return 'The device could not be revoked - check the connection and try again.';
    }
    if (code === 'queue_full') {
      return 'The sync queue is full - changes stay saved on this device and push once it drains.';
    }
    if (code === 'share_push_failed') {
      return 'Your sharing preference could not reach the server - it will retry.';
    }
    if (code === 'connect_unavailable' || code === 'unknown_type') {
      return 'This extension build is out of sync - reload the extension and try again.';
    }
    if (code.indexOf('http_') === 0) {
      return code === 'http_503'
        ? 'The sync server is temporarily unavailable - try again in a moment.'
        : 'The sync server returned an error (' + code.slice(5) + '). Try again in a moment.';
    }
    if (/failed to fetch|network error|load failed/i.test(code)) {
      return 'Could not reach the sync server. Check your connection and try again.';
    }
    return null;
  }

  /* Text for the live status line of the connect run. Unknown stages fall
   * back to a neutral line so a future stage from the state machine can
   * never render as "undefined".
   */
  function statusText(stage, info) {
    var i = info || {};
    switch (stage) {
      case 'checking': return 'Checking Backloggd...';
      case 'polling':
        return 'Looking for your list on Backloggd... (check ' + i.poll + '/' + i.max + ')';
      case 'verifying': return 'List found - verifying...';
      case 'pow':
        return 'The direct read is bot-blocked - relaying through the sync server (attempt '
          + i.attempt + '/' + i.max + ')...';
      case 'solving': return 'Solving the proof-of-work...';
      case 'pow_retry':
        return 'The bot-wall held - retrying in ' + Math.max(1, Math.ceil((i.waitMs || 0) / 1000)) + 's...';
      default: return 'Working...';
    }
  }

  function sleep(timers, ms) {
    return new Promise(function (resolve) { timers.setTimeout(resolve, ms); });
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
   *   connectApi        -> background/v2-connect.js module or null (degraded)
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

    // The relayed read (v2-connect.js Phase 2, carrier-parameterized): begin
    // -> solve -> complete, re-beginning on anubis_blocked (retry-after 5s),
    // at most attemptMax times. Every await is followed by an alive() check:
    // a cancelled run stops before its next message.
    async function relayLoop(my, token, carrier, claimState) {
      claimState = claimState || { claimUsed: false };
      for (var attempt = 1; attempt <= attemptMax; attempt++) {
        if (!alive(my)) return cancelled();
        emit(my, 'pow', { attempt: attempt, max: attemptMax });
        var begun = unwrap(await send({ type: 'qs2_verifyPowBegin', token: token, carrier: carrier }));
        if (!alive(my)) return cancelled();
        if (!begun.ok) {
          var bErr = begun.error || 'pow_begin_failed';
          if (bErr === 'anubis_not_required') {
            // No Anubis in front right now: the plain read is the right one -
            // take its verdict, whatever it is - keeping the list carrier
            // (the bio carrier is the message default, so it stays omitted).
            var plainMsg = { type: 'qs2_verify', token: token };
            if (carrier === 'list_title') plainMsg.carrier = 'list_title';
            var plain = unwrap(await send(plainMsg));
            if (!alive(my)) return cancelled();
            plain = await claimRetry(claimState, plain, function () {
              var retryMsg = { type: 'qs2_verify', token: token, claimNewAccount: true };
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
        if (cErr === 'anubis_blocked' && attempt < attemptMax) {
          var waitMs = completed.retryAfterMs > 0
            ? Math.max(completed.retryAfterMs, retryMinMs)
            : retryMinMs;
          emit(my, 'pow_retry', { attempt: attempt, waitMs: waitMs });
          await sleep(timers, waitMs);
          continue;
        }
        return { ok: false, error: cErr };
      }
      return { ok: false, error: 'anubis_blocked' };
    }

    /* Primary flow: the list-title carrier (see background/v2-connect.js). */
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
            return timers.setTimeout(fn, ms);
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
