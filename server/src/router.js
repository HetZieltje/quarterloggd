// Router.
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
import { authenticate, hasSigningHeaders } from './auth.js';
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
      const result = await authenticate(request, env, now);
      if (!result.ok) return result.response;
      auth = result;
    }
    return handleUserRatings(request, env, now, auth, { username: segments[2] }, url.searchParams);
  }

  // ---- Everything else requires a signed request ------------------------
  const auth = await authenticate(request, env, now);
  if (!auth.ok) return auth.response;

  if (segments.length === 2 && segments[1] === 'me') {
    if (method === 'GET') return handleGetMe(request, env, now, auth);
    if (method === 'PATCH') return handlePatchMe(request, env, now, auth);
    return jsonError('method_not_allowed', request, env, 405);
  }

  if (segments.length === 2 && segments[1] === 'ratings') {
    if (method === 'GET') {
      return handleGetRatings(request, env, now, auth, url.searchParams);
    }
    if (method === 'POST') return handlePostRatings(request, env, now, auth);
    return jsonError('method_not_allowed', request, env, 405);
  }

  if (segments.length === 3 && segments[1] === 'ratings' && method === 'DELETE') {
    return handleDeleteRating(request, env, now, auth, { gameId: segments[2] });
  }

  if (segments.length === 3 && segments[1] === 'devices' && method === 'DELETE') {
    return handleDeleteDevice(request, env, now, auth, { deviceId: segments[2] });
  }

  if (segments.length === 2 && segments[1] === 'account' && method === 'DELETE') {
    return handleDeleteAccount(request, env, now, auth);
  }

  return jsonError('not_found', request, env, 404);
}
