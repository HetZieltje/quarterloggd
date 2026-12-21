// Connect state machine for the list-title carrier (release 2.3.0
// "two-reader verify").
//
// After a challenge token is issued, the extension drives BOTH readers the
// server exposes:
//
//   1. Pre-poll (Read A preview): the Anubis-free turbo list search is fetched
//      DIRECTLY from the browser (credentials: omit - no cookies of any kind
//      are attached; the token lives in the URL), every POLL_INTERVAL_MS, at
//      most POLL_MAX times. When a list titled exactly the token shows up,
//      the server's /v1/verify (carrier list_title) does the authoritative
//      Read A.
//   2. Relayed Read B: when the list is still invisible after the poll cap,
//      the extension solves Backloggd's Anubis proof-of-work and redeems it
//      through /v1/verify-pow/begin -> solve -> /v1/verify-pow/complete. An
//      anubis_blocked answer (retry-after 5) means the server holds a solvable
//      position: re-begin, at most POW_ATTEMPT_MAX times, then fail loudly.
//
// On success the user is prompted to delete the list again (it has served its
// purpose); the bio carrier stays available as the manual fallback.
//
// Plain script (no bundler): QS2Connect in the service worker (turbo parsing)
// and in the popup (the state machine), CommonJS under Node for the tests.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.QS2Connect = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var POLL_INTERVAL_MS = 4000;
  var POLL_MAX = 7; // first poll immediate, last one at ~24s
  var POW_ATTEMPT_MAX = 3;
  var POW_RETRY_MIN_MS = 5000;
  var TERMINAL_VERIFY_ERRORS = [
    'invalid_token', 'invalid_username', 'no_pending_challenge',
    'challenge_expired', 'rate_limited', 'username_changed',
    'challenge_superseded', 'unknown_type', 'pubkey_mismatch',
  ];

  function isIndeterminateVerifyError(code) {
    // retry_later is the server's 503 for a transient Backloggd failure: it
    // must fall through like any other 5xx, never end the run as terminal.
    return code === 'token_not_found' || code === 'anubis_blocked' ||
      code === 'retry_later' || /^http_5\d\d$/.test(code);
  }

  function failure(code, retryAfterSeconds) {
    var result = { ok: false, error: code };
    if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
      result.retryAfterSeconds = retryAfterSeconds;
    }
    return result;
  }

  var LIST_HREF_RE = /<a[^>]+href=["']\/u\/([A-Za-z0-9_-]+)\/list\/([A-Za-z0-9_-]+)\//g;

  /**
   * Parse the turbo list search response (same shape as the server's Read A):
   * {owner, slug} pairs from the card hrefs. Returns [] for anything that is
   * not a list-card response.
   */
  function parseTurboListMatches(html) {
    if (typeof html !== 'string') return [];
    var out = [];
    var m;
    var re = new RegExp(LIST_HREF_RE.source, 'g');
    while ((m = re.exec(html)) !== null) {
      out.push({ owner: m[1], slug: m[2] });
    }
    return out;
  }

  function listVisible(matches, token) {
    var slug = String(token).toLowerCase();
    return matches.some(function (m) { return m.slug === slug; });
  }

  function sleep(timers, ms) {
    return new Promise(function (resolve) {
      timers.setTimeout(resolve, ms);
    });
  }

  /**
   * Build the connect runner.
   *
   * deps:
   *   pollList(token)      -> {ok, visible}   one turbo fetch (SW)
   *   verify(token, carrier)   -> {ok, username?, error?, retryAfterSeconds?}
   *   powBegin(token, carrier) -> {ok, challenge?, error?, retryAfterMs?}
   *   powSolve(randomData, difficulty, onProgress) -> {ok, nonce?, response?, error?}
   *   powComplete(token, carrier, pow) -> {ok, username?, error?, retryAfterMs?}
   *   setTimeout/clearTimeout (injectable; real timers by default)
   */
  function createConnect(deps) {
    var d = deps || {};
    var timers = {
      setTimeout: d.setTimeout || function (fn, ms) { return setTimeout(fn, ms); },
      clearTimeout: d.clearTimeout || function (id) { clearTimeout(id); },
    };

    async function runListConnect(opts) {
      var o = opts || {};
      var token = o.token;
      var carrier = o.carrier || 'list_title';
      var onStatus = o.onStatus || function () {};
      if (!token) return { ok: false, error: 'invalid_token' };

      // ---- Phase 1: pre-poll the turbo surface, then the authoritative Read A.
      var visible = false;
      var pollErrors = 0;
      for (var poll = 0; poll < POLL_MAX; poll++) {
        if (poll > 0) await sleep(timers, POLL_INTERVAL_MS);
        onStatus('polling', { poll: poll + 1, max: POLL_MAX });
        var polled;
        try {
          polled = await d.pollList(token);
        } catch (err) {
          polled = { ok: false, error: String(err && err.message || err) };
        }
        if (!polled || !polled.ok) pollErrors += 1;
        if (polled && polled.ok && polled.visible) {
          visible = true;
          break;
        }
      }
      if (!visible && pollErrors === POLL_MAX) {
        return { ok: false, error: 'fetch_unavailable' };
      }
      if (visible) {
        onStatus('verifying', {});
        var ver = await d.verify(token, carrier);
        if (ver && ver.ok) return { ok: true, username: ver.username, via: 'read_a' };
        var vErr = ver && ver.error ? ver.error : 'verify_failed';
        if (TERMINAL_VERIFY_ERRORS.indexOf(vErr) !== -1 || !isIndeterminateVerifyError(vErr)) {
          return failure(vErr, ver && ver.retryAfterSeconds);
        }
      }

      // ---- Phase 2: relayed Read B (solve PoW, redeem server-side).
      for (var attempt = 1; attempt <= POW_ATTEMPT_MAX; attempt++) {
        onStatus('pow', { attempt: attempt, max: POW_ATTEMPT_MAX });
        var begun;
        try {
          begun = await d.powBegin(token, carrier);
        } catch (err) {
          begun = { ok: false, error: String(err && err.message || err) };
        }
        if (!begun || !begun.ok) {
          var bErr = begun && begun.error ? begun.error : 'pow_begin_failed';
          if (bErr === 'token_not_found') return { ok: false, error: bErr };
          if (bErr === 'anubis_not_required') {
            // No Anubis in front right now: the plain read path is the right
            // one - try it once and take its verdict, whatever it is.
            var plain = await d.verify(token, carrier);
            if (plain && plain.ok) return { ok: true, username: plain.username, via: 'read_a' };
            return failure(
              plain && plain.error ? plain.error : 'verify_failed',
              plain && plain.retryAfterSeconds,
            );
          }
          // Same retry policy as the complete half: the worker's transient
          // answers (rate limit, blocked Anubis position, 5xx) get another
          // begin with a fresh challenge until the attempt cap.
          var beginRetryable = bErr === 'rate_limited' || bErr === 'anubis_blocked' ||
            bErr === 'retry_later' || /^http_5\d\d$/.test(bErr);
          if (beginRetryable) {
            if (attempt < POW_ATTEMPT_MAX) {
              var beginWaitMs = begun && begun.retryAfterMs > 0
                ? Math.max(begun.retryAfterMs, POW_RETRY_MIN_MS)
                : POW_RETRY_MIN_MS;
              onStatus('pow_retry', { attempt: attempt, waitMs: beginWaitMs });
              await sleep(timers, beginWaitMs);
              continue;
            }
            return failure(bErr, begun && begun.retryAfterMs > 0 ? begun.retryAfterMs / 1000 : 0);
          }
          return { ok: false, error: bErr };
        }
        var challenge = begun.challenge || {};
        var solveStartedAt = Date.now();
        var solved;
        try {
          solved = await d.powSolve(challenge.randomData, challenge.difficulty, function (p) {
            onStatus('solving', p);
          });
        } catch (err) {
          solved = { ok: false, error: String(err && err.message || err) };
        }
        if (!solved || !solved.ok) {
          return { ok: false, error: (solved && solved.error) || 'pow_failed' };
        }
        var completed;
        try {
          completed = await d.powComplete(token, carrier, {
            id: challenge.id,
            nonce: solved.nonce,
            response: solved.response,
            // Sane positive real solve time (Anubis v1.29.0 sanity-checks it).
            elapsedTimeMs: Math.max(1, Date.now() - solveStartedAt),
          });
        } catch (err) {
          completed = { ok: false, error: String(err && err.message || err) };
        }
        if (completed && completed.ok) {
          return { ok: true, username: completed.username, via: 'read_b' };
        }
        var cErr = completed && completed.error ? completed.error : 'pow_complete_failed';
        if (cErr === 'anubis_blocked' || cErr === 'rate_limited') {
          // Retry transient server limits by beginning a fresh challenge.
          if (attempt < POW_ATTEMPT_MAX) {
            var waitMs = completed && completed.retryAfterMs > 0
              ? Math.max(completed.retryAfterMs, POW_RETRY_MIN_MS)
              : POW_RETRY_MIN_MS;
            onStatus('pow_retry', { attempt: attempt, waitMs: waitMs });
            await sleep(timers, waitMs);
            continue;
          }
          return failure(cErr, completed && completed.retryAfterMs > 0
            ? completed.retryAfterMs / 1000 : 0);
        }
        return { ok: false, error: cErr };
      }
    }

    return {
      runListConnect: runListConnect,
      POLL_MAX: POLL_MAX,
      POLL_INTERVAL_MS: POLL_INTERVAL_MS,
      POW_ATTEMPT_MAX: POW_ATTEMPT_MAX,
    };
  }

  return {
    POLL_INTERVAL_MS: POLL_INTERVAL_MS,
    POLL_MAX: POLL_MAX,
    POW_ATTEMPT_MAX: POW_ATTEMPT_MAX,
    POW_RETRY_MIN_MS: POW_RETRY_MIN_MS,
    parseTurboListMatches: parseTurboListMatches,
    listVisible: listVisible,
    createConnect: createConnect,
  };
});
