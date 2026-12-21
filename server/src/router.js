// Router (ARCHITECTURE.md sections 7 and 9).
//
//   POST   /v1/challenge                  unauthenticated (rate-limited)
//   POST   /v1/verify                     signed-proved by challenge keypair
//   POST   /v1/verify-pow/begin           relayed Read B: issue the Anubis
//                                          challenge for the extension to solve
//   POST   /v1/verify-pow/complete        relayed Read B: redeem the solution,
//                                          read the target, bind (or retryable
//                                          503 anubis_blocked)
//   GET    /v1/me                         signed, owner-scoped
//   PATCH  /v1/me                         signed, owner-scoped
//   GET    /v1/ratings?cursor=..&since=.. signed, owner-scoped
//   POST   /v1/ratings                    signed, owner-scoped
//   DELETE /v1/ratings/{gameId}           signed, owner-scoped (tombstone)
//   DELETE /v1/devices/{deviceId}         signed, owner-scoped
//   DELETE /v1/account                    signed, owner-scoped
//   GET    /v1/users/{username}/ratings   READ TIER (anonymous or signed)
//
// Every endpoint except /v1/challenge, /v1/verify, the verify-pow pair and
// the anonymous read tier requires a signed request (section 5.2). OPTIONS
// preflight is answered everywhere.

import { jsonError, preflight } from './http.js';
import { authenticate, gateSignedPerIp, hasSigningHeaders } from './auth.js';
import { maybePurgeRateLimits } from './ratelimit.js';
import { handleChallenge } from './handlers/challenge.js';
import { handleVerify } from './handlers/verify.js';
import {
  handleVerifyPowBegin,
  handleVerifyPowComplete,
} from './handlers/verify-pow.js';
import { handleGetMe, handlePatchMe } from './handlers/me.js';
import {
  handleGetRatings,
  handlePostRatings,
  handleDeleteRating,
} from './handlers/ratings.js';
import { handleDeleteDevice } from './handlers/devices.js';
import { handleDeleteAccount } from './handlers/account.js';
import { handleUserRatings } from './handlers/users.js';

function splitPath(pathname) {
  // '/v1/ratings/123' -> ['', 'v1', 'ratings', '123']
  return pathname.split('/').filter((s) => s.length > 0);
}

export async function route(request, env, ctx) {
  const now = Date.now();
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const segments = splitPath(url.pathname);

  // OPTIONS preflight (section 7: answered on the read tier; answering it
  // everywhere is harmless and keeps the extension origins working).
  if (method === 'OPTIONS') {
    return preflight(request, env);
  }

  // Opportunistic purge of stale rate rows (the daily cron is the backstop;
  // this keeps a flood from retaining a day of rows at once). Best effort:
  // a purge failure must never fail the request, so it runs after the
  // response when the runtime offers waitUntil and swallows its errors.
  const purge = maybePurgeRateLimits(env.DB, now).catch(() => {});
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(purge);
  else await purge;

  if (segments[0] !== 'v1') {
    return jsonError('not_found', request, env, 404);
  }

  // ---- Unauthenticated endpoints ---------------------------------------
  if (segments.length === 2 && segments[1] === 'challenge' && method === 'POST') {
    return handleChallenge(request, env, now);
  }
  if (segments.length === 2 && segments[1] === 'verify' && method === 'POST') {
    return handleVerify(request, env, now);
  }
  if (segments.length === 3 && segments[1] === 'verify-pow' && method === 'POST') {
    if (segments[2] === 'begin') return handleVerifyPowBegin(request, env, now);
    if (segments[2] === 'complete') return handleVerifyPowComplete(request, env, now);
    return jsonError('not_found', request, env, 404);
  }

  // ---- Anonymous read tier (signed devices get the higher limit tier) ----
  if (
    segments.length === 4 &&
    segments[1] === 'users' &&
    segments[3] === 'ratings' &&
    method === 'GET'
  ) {
    let auth = null;
    if (hasSigningHeaders(request)) {
      const signedIp = await gateSignedPerIp(request, env, now);
      if (signedIp.error) return signedIp.error;
      const result = await authenticate(request, env, now);
      if (!result.ok) return result.response;
      auth = result;
    }
    return handleUserRatings(request, env, now, auth, { username: segments[2] }, url.searchParams);
  }

  // ---- Everything else requires a signed request ------------------------
  // Shape check BEFORE auth: an unknown path is a 404 even without signing
  // headers (auth-first would answer 401), and no D1/ECDSA work is spent on
  // paths that cannot route.
  const signedShape =
    (segments.length === 2 &&
      (segments[1] === 'me' || segments[1] === 'ratings' || segments[1] === 'account')) ||
    (segments.length === 3 && (segments[1] === 'ratings' || segments[1] === 'devices'));
  if (!signedShape) return jsonError('not_found', request, env, 404);

  // Cheap per-IP counter before the device lookup + ECDSA verify.
  const signedIp = await gateSignedPerIp(request, env, now);
  if (signedIp.error) return signedIp.error;

  const auth = await authenticate(request, env, now);
  if (!auth.ok) return auth.response;

  const methodNotAllowed = (allow) =>
    jsonError('method_not_allowed', request, env, 405, {}, { allow });

  if (segments.length === 2 && segments[1] === 'me') {
    if (method === 'GET') return handleGetMe(request, env, now, auth);
    if (method === 'PATCH') return handlePatchMe(request, env, now, auth);
    return methodNotAllowed('GET, PATCH');
  }

  if (segments.length === 2 && segments[1] === 'ratings') {
    if (method === 'GET') {
      return handleGetRatings(request, env, now, auth, url.searchParams);
    }
    if (method === 'POST') return handlePostRatings(request, env, now, auth);
    return methodNotAllowed('GET, POST');
  }

  if (segments.length === 3 && segments[1] === 'ratings') {
    if (method === 'DELETE') {
      return handleDeleteRating(request, env, now, auth, { gameId: segments[2] });
    }
    return methodNotAllowed('DELETE');
  }

  if (segments.length === 3 && segments[1] === 'devices') {
    if (method === 'DELETE') {
      return handleDeleteDevice(request, env, now, auth, { deviceId: segments[2] });
    }
    return methodNotAllowed('DELETE');
  }

  if (segments.length === 2 && segments[1] === 'account') {
    if (method === 'DELETE') return handleDeleteAccount(request, env, now, auth);
    return methodNotAllowed('DELETE');
  }

  return jsonError('not_found', request, env, 404);
}
