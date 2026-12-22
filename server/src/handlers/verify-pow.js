// POST /v1/verify-pow/begin + /complete (release 2.3.0 "two-reader verify":
// the relayed Read B).
//
// The bio surfaces and the turbo list search sit behind Anubis per-surface
// policy: the Worker cannot solve the proof-of-work itself (10 ms CPU), so
// the EXTENSION solves it and the worker redeems the solution in ONE
// invocation (see anubis.js). Two calls, both gated like /v1/verify:
//
//   begin    { token, deviceId, signature, carrier? }
//         -> { challenge: { id, randomData, difficulty }, anubisVersion }
//            The worker fetches the pinned target page (list:
//            /u/<key>/list/<token-lowercase>/ ; bio: /u/<key>/), receives
//            challenge #1 and stores it on the challenge row. NO cookies in
//            the response.
//
//   complete { token, deviceId, signature, carrier?, claimNewAccount?,
//              pow: { id, nonce, response, elapsedTimeMs } }
//            -> { userId, publicId, username }
//            Garbage is rejected locally BEFORE any Backloggd fetch (the
//            stored random data must hash with the given nonce to a hex
//            string with the stored difficulty of leading zeros), the
//            solution is spent atomically (pow_spent NULL -> 1; zero rows
//            changed -> 409 double-submit), then the worker redeems the
//            solution and reads the target page. Verdict + consumption +
//            binding are exactly the /v1/verify semantics (shared tail in
//            handlers/verify.js).
//
// Any Anubis failure is retryable 503 anubis_blocked (retry-after: 5): the
// extension still holds a solvable position and re-begins. If Anubis is
// dropped between begin and complete (the redemption sees real content
// instead of a challenge), complete runs the normal verdict on that page
// instead of looping on anubis_blocked. The clearance cookie never leaves
// the invocation; nothing Anubis-related is persisted beyond the public
// challenge parameters.

import { json, jsonError, MAX_UNAUTH_BODY_BYTES, readTextCapped } from '../http.js';
import { readJsonBody } from '../auth.js';
import { sha256HexOfString } from '../canonical.js';
import { ANUBIS_PAGE_RE, parseChallengePage, redeemAndFetch } from '../anubis.js';
import {
  baseUrl,
  extractCanonicalUsername,
  extractListInfo,
  extractOwnedText,
  fetchTimeoutMs,
  landedOnPinnedPath,
  userAgent,
} from '../fetcher.js';
import {
  VERIFY_CARRIERS,
  finalizeBinding,
  gateFetchBudget,
  gateVerify,
  gateVerifyPerIp,
  precheckBinding,
} from './verify.js';

const POW_RESPONSE_RE = /^[0-9a-f]{64}$/;
const POW_NONCE_RE = /^\d{1,20}$/;
// Kept equal to the extension solver's cap (background/pow.js MAX_DIFFICULTY):
// a higher challenge would be stored here and then refused by the only client
// that can solve it, so connect would fail with no retry path.
const MAX_POW_DIFFICULTY = 5;

/** The pinned target page for a carrier (always worker-chosen). */
function targetUrlFor(env, carrier, usernameKey, token) {
  const base = baseUrl(env);
  if (carrier === 'list_title') {
    return base + '/u/' + encodeURIComponent(usernameKey) + '/list/' + encodeURIComponent(token.toLowerCase()) + '/';
  }
  return base + '/u/' + encodeURIComponent(usernameKey) + '/';
}

function logRun(fields) {
  // Structured, username-free: challenge ids and Anubis versions only. Never
  // cookies, never page HTML.
  console.log(JSON.stringify({ event: 'anubis_pow', ...fields }));
}

/** Shared body parsing + gate ordering for both relayed routes. */
async function gateRelayed(request, env, now) {
  // Cheap per-IP counter in addition to the signature gate (before any body
  // parsing or D1 challenge lookup).
  const ipGate = await gateVerifyPerIp(request, env, now);
  if (ipGate.error) return { error: ipGate.error };
  const ip = ipGate.ip;

  const read = await readJsonBody(request, MAX_UNAUTH_BODY_BYTES);
  if (!read.ok) {
    return {
      error: read.tooLarge
        ? jsonError('body_too_large', request, env, 413)
        : jsonError('invalid_json', request, env, 400),
    };
  }
  const body = read.value;
  if (body == null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: jsonError('invalid_body', request, env, 400) };
  }

  const carrier = body.carrier === undefined ? 'bio' : body.carrier;
  if (!VERIFY_CARRIERS.includes(carrier)) {
    return { error: jsonError('invalid_carrier', request, env, 400) };
  }

  // Signature gate FIRST: identical canonical string and key as /v1/verify.
  const gated = await gateVerify(request, env, now, body);
  if (gated.error) return { error: gated.error };

  return { ip, carrier, body, ...gated };
}

export async function handleVerifyPowBegin(request, env, now) {
  const db = env.DB;
  const gate = await gateRelayed(request, env, now);
  if (gate.error) return gate.error;
  const { ip, carrier, token, deviceId, challenge, pubkeyJwk, siteUserId } = gate;
  const usernameKey = challenge.username_key;

  // Device conflict pre-check before the outbound fetch (same rules, same
  // order as /v1/verify).
  const pre = await precheckBinding(db, usernameKey, deviceId, pubkeyJwk, siteUserId);
  if (!pre.ok) {
    return jsonError(pre.response.code, request, env, pre.response.status);
  }

  // Outbound-fetch budget: begin spends one fetch on the challenge page.
  const budget = await gateFetchBudget(request, env, now, ip);
  if (budget.error) return budget.error;

  // Fetch the pinned target page to receive challenge #1. Worker-issued
  // exclusively: the pass validates the challenge against the PASSING
  // request's policy hash, and complete re-fetches in the same invocation,
  // so both contexts match.
  const targetUrl = targetUrlFor(env, carrier, usernameKey, token);
  let res;
  let html = null;
  try {
    res = await fetch(targetUrl, {
      method: 'GET',
      headers: {
        'user-agent': userAgent(env),
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
      },
      redirect: 'follow',
      cache: 'no-store', // never persisted, never cached
      signal: AbortSignal.timeout(fetchTimeoutMs(env)),
    });
    // A redirect must never steer the challenge: the landed URL must keep the
    // pinned target's host AND path (the same guard the relayed read applies),
    // or a redirect could store a challenge minted by an arbitrary host or
    // page. Checked BEFORE the body is read (as anubis.js does), so a document
    // that landed off the pin is never buffered at all.
    if (res.status === 200 && !landedOnPinnedPath(res, targetUrl)) {
      return jsonError('retry_later', request, env, 503, {}, { 'retry-after': '30' });
    }
    if (res.status === 200) html = await readTextCapped(res);
  } catch {
    return jsonError('retry_later', request, env, 503, {}, { 'retry-after': '30' });
  }

  if (res.status === 404) {
    // Only a resolving miss counts (see /v1/verify: a bare 404 is not a
    // rename signal). For the list carrier this is "list not visible yet".
    return jsonError('token_not_found', request, env, 404);
  }
  if (res.status !== 200) {
    return jsonError('retry_later', request, env, 503, {}, { 'retry-after': '30' });
  }

  const parsed = parseChallengePage(html);
  if (!parsed) {
    if (ANUBIS_PAGE_RE.test(html)) {
      // An Anubis page whose challenge could not be parsed (format drift):
      // retryable, and NEVER parsed as content.
      logRun({ phase: 'begin', carrier, outcome: 'unparseable_challenge' });
      return jsonError('anubis_blocked', request, env, 503, {}, { 'retry-after': '5' });
    }
    // Real content instead of a challenge: nothing to solve here - the
    // extension should use the plain /v1/verify read path instead.
    return jsonError('anubis_not_required', request, env, 409);
  }
  if (
    !Number.isInteger(parsed.challenge.difficulty) ||
    parsed.challenge.difficulty > MAX_POW_DIFFICULTY
  ) {
    logRun({ phase: 'begin', carrier, outcome: 'unsupported_difficulty', anubisVersion: parsed.anubisVersion });
    return jsonError('anubis_blocked', request, env, 503, {}, { 'retry-after': '5' });
  }

  // Persist the challenge for complete's local sanity + atomic spend.
  // Overwriting (and resetting pow_spent) is safe: only the newest solution
  // is redeemable, and a spent row with an unconsumed token is exactly the
  // failed-complete state a re-begin must recover from.
  const stored = await db
    .prepare(
      `UPDATE verify_challenges
       SET pow_id = ?, pow_random_data = ?, pow_difficulty = ?, pow_spent = NULL
       WHERE token = ? AND used_at IS NULL`,
    )
    .bind(parsed.challenge.id, parsed.challenge.randomData, parsed.challenge.difficulty, token)
    .run();
  if (!stored.meta || stored.meta.changes === 0) {
    return jsonError('token_used', request, env, 409);
  }

  logRun({
    phase: 'begin',
    carrier,
    difficulty: parsed.challenge.difficulty,
    anubisVersion: parsed.anubisVersion,
  });

  return json(
    {
      challenge: {
        id: parsed.challenge.id,
        randomData: parsed.challenge.randomData,
        difficulty: parsed.challenge.difficulty,
      },
      anubisVersion: parsed.anubisVersion,
    },
    request,
    env,
    200,
  );
}

export async function handleVerifyPowComplete(request, env, now) {
  const db = env.DB;
  const gate = await gateRelayed(request, env, now);
  if (gate.error) return gate.error;
  const { ip, carrier, token, deviceId, challenge, pubkeyJwk, body } = gate;
  const usernameKey = challenge.username_key;

  // The solution to redeem.
  const pow = body && typeof body.pow === 'object' && !Array.isArray(body.pow) ? body.pow : null;
  if (
    !pow ||
    typeof pow.id !== 'string' ||
    !pow.id ||
    typeof pow.nonce !== 'string' ||
    !POW_NONCE_RE.test(pow.nonce) ||
    typeof pow.response !== 'string' ||
    !POW_RESPONSE_RE.test(pow.response)
  ) {
    return jsonError('invalid_pow', request, env, 400);
  }

  // The row must carry a begin-issued challenge.
  const row = await db
    .prepare(
      'SELECT pow_id, pow_random_data, pow_difficulty FROM verify_challenges WHERE token = ?',
    )
    .bind(token)
    .first();
  if (!row || !row.pow_id || !row.pow_random_data || row.pow_difficulty == null) {
    return jsonError('pow_not_issued', request, env, 409);
  }

  // Local sanity BEFORE spending any Backloggd fetch: the claimed response
  // must BE sha256(stored random data + nonce), and that digest must carry
  // the stored difficulty of leading zero hex digits, for the stored
  // challenge id. Garbage never reaches Backloggd.
  //
  // The difficulty is worker-issued, but validate it before building the
  // repeat() prefix from a row value: a corrupt/legacy row must not allocate
  // an unbounded string or truncate a non-integer.
  const difficulty = row.pow_difficulty;
  // Keep the worker's ceiling aligned with the extension's local solver cap.
  if (!Number.isInteger(difficulty) || difficulty <= 0 || difficulty > MAX_POW_DIFFICULTY) {
    return jsonError('invalid_pow', request, env, 400);
  }
  const digest = await sha256HexOfString(row.pow_random_data + pow.nonce);
  if (
    pow.id !== row.pow_id ||
    pow.response !== digest ||
    !digest.startsWith('0'.repeat(difficulty))
  ) {
    return jsonError('invalid_pow', request, env, 400);
  }

  // Device conflict pre-check before the outbound fetches. Its siteUserId is
  // the id this verify may use: an id held by another row is dropped, never
  // moved.
  const pre = await precheckBinding(db, usernameKey, deviceId, pubkeyJwk, gate.siteUserId);
  if (!pre.ok) {
    return jsonError(pre.response.code, request, env, pre.response.status);
  }

  // Outbound-fetch budget: complete is 3 fetches (challenge, pass, target).
  const budget = await gateFetchBudget(request, env, now, ip);
  if (budget.error) return budget.error;

  // Atomic single-use spend of the solution: NULL -> 1, zero rows changed
  // means it was already redeemed (double submit). Spent only AFTER the
  // binding pre-check and budget so those rejections never burn the solve.
  const spent = await db
    .prepare('UPDATE verify_challenges SET pow_spent = 1 WHERE token = ? AND used_at IS NULL AND pow_spent IS NULL')
    .bind(token)
    .run();
  if (!spent.meta || spent.meta.changes === 0) {
    return jsonError('pow_already_spent', request, env, 409);
  }

  const targetUrl = targetUrlFor(env, carrier, usernameKey, token);
  let result = await redeemAndFetch({
    env,
    targetUrl,
    pow: {
      id: pow.id,
      nonce: pow.nonce,
      response: pow.response,
      elapsedTimeMs: pow.elapsedTimeMs,
    },
  });

  const failAnubis = () => {
    logRun({ phase: 'complete', carrier, outcome: 'anubis_blocked', reason: result.reason, anubisVersion: result.anubisVersion });
    // The extension holds a solvable position: it re-begins.
    return jsonError('anubis_blocked', request, env, 503, {}, { 'retry-after': '5' });
  };

  if (!result.ok) {
    if (result.reason === 'network') {
      logRun({ phase: 'complete', carrier, outcome: 'network_error', anubisVersion: result.anubisVersion });
      return jsonError('retry_later', request, env, 503, {}, { 'retry-after': '30' });
    }
    if (result.reason === 'target_guard') {
      // A redirect steered the cleared fetch away from the pinned target:
      // retryable, distinct from an Anubis challenge failure.
      logRun({ phase: 'complete', carrier, outcome: 'target_guard', anubisVersion: result.anubisVersion });
      return jsonError('retry_later', request, env, 503, {}, { 'retry-after': '30' });
    }
    if (result.reason === 'no_challenge' && result.status === 404) {
      // The cleared origin answered 404 for the pinned target: the list is
      // not public yet / the profile does not resolve. Not a rename signal.
      logRun({ phase: 'complete', carrier, outcome: 'not_found', anubisVersion: result.anubisVersion });
      return jsonError('token_not_found', request, env, 404);
    }
    if (result.reason === 'no_challenge' && result.status === 200) {
      // Anubis was dropped between begin and complete: the redemption's
      // first GET already saw the real page instead of a challenge, so
      // there is nothing left to redeem. Run the normal verdict on that
      // page instead of 503-looping until the client happens to re-begin
      // into anubis_not_required.
      if (ANUBIS_PAGE_RE.test(result.html || '')) {
        // A garbled Anubis page parses as no_challenge too: still retryable,
        // and never parsed as content.
        return failAnubis();
      }
      // Same pinned-target guard as the cleared fetch: a redirect must
      // never steer the verdict. The no_challenge result carries finalUrl,
      // not the Response's url field.
      if (!landedOnPinnedPath({ url: result.finalUrl }, targetUrl)) {
        logRun({ phase: 'complete', carrier, outcome: 'target_guard', anubisVersion: result.anubisVersion });
        return jsonError('retry_later', request, env, 503, {}, { 'retry-after': '30' });
      }
      result = {
        ok: true,
        html: result.html,
        status: result.status,
        finalUrl: result.finalUrl,
        anubisVersion: result.anubisVersion,
      };
    } else if (result.reason === 'no_challenge') {
      // Any other non-200/404 status on the first GET is a transient origin
      // failure, not an Anubis challenge rejection.
      logRun({ phase: 'complete', carrier, outcome: 'http_' + result.status, anubisVersion: result.anubisVersion });
      return jsonError('retry_later', request, env, 503, {}, { 'retry-after': '30' });
    } else {
      return failAnubis();
    }
  }

  if (result.status !== 200) {
    if (result.status === 404) {
      logRun({ phase: 'complete', carrier, outcome: 'not_found', anubisVersion: result.anubisVersion });
      return jsonError('token_not_found', request, env, 404);
    }
    logRun({ phase: 'complete', carrier, outcome: 'http_' + result.status, anubisVersion: result.anubisVersion });
    return jsonError('retry_later', request, env, 503, {}, { 'retry-after': '30' });
  }

  // Verdict from the fetched page - the same owned-text rules as /v1/verify.
  let canonicalUsername = null;
  if (carrier === 'list_title') {
    const info = extractListInfo(result.html);
    if (info.owner && info.owner.toLowerCase() !== usernameKey) {
      // The byline owner is a heuristic (most frequent /u/ link), not proof
      // of a rename. Report the mismatch for the client to re-check, but
      // never unverify the pinned user from it: a comment-heavy list page
      // could point at a third party and the pinned URL already resolved.
      logRun({ phase: 'complete', carrier, outcome: 'username_changed', anubisVersion: result.anubisVersion });
      return jsonError('username_changed', request, env, 409, {
        canonicalUsername: info.owner,
      });
    }
    if (!info.title || !info.title.toLowerCase().includes(token.toLowerCase())) {
      // The page resolved but carries no title, or its title is not the
      // token: never consume. A missing title is as unproven as a wrong one.
      logRun({ phase: 'complete', carrier, outcome: 'title_mismatch', anubisVersion: result.anubisVersion });
      return jsonError('token_not_found', request, env, 404);
    }
    canonicalUsername = info.owner || null;
  } else {
    if (!extractOwnedText(result.html, usernameKey).includes(token)) {
      logRun({ phase: 'complete', carrier, outcome: 'token_absent', anubisVersion: result.anubisVersion });
      return jsonError('token_not_found', request, env, 404);
    }
    canonicalUsername = extractCanonicalUsername(result.html) || null;
  }

  logRun({ phase: 'complete', carrier, outcome: 'verified', anubisVersion: result.anubisVersion });

  return finalizeBinding({
    request,
    env,
    now,
    db,
    token,
    usernameKey,
    challenge,
    deviceId,
    canonicalUsername,
    existingUser: pre.existingUser,
    existingDevice: pre.existingDevice,
    deviceUser: pre.deviceUser,
    pubkeyJwk,
    claimNewAccount: body && body.claimNewAccount === true,
    siteUserId: pre.siteUserId,
  });
}
