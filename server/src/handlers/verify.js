// POST /v1/verify.
//
//   { token, deviceId, signature } -> { userId, username }
//
// signature = base64(ECDSA-P256-SHA256(verifyCanonical)) where
//   verifyCanonical = "QS-VERIFY" \n token \n deviceId \n serverOrigin
// signed by the challenge's keypair.
//
// The server fetches the pinned username's public profile (username from the
// challenge row, never from this request), searches for the token, consumes
// the challenge atomically (UPDATE ... WHERE used_at IS NULL, zero rows ->
// 409) and upserts user + device. The canonical display case of the username
// is taken from the fetched profile, not from client input.

import { json, jsonError } from '../http.js';
import { isValidToken } from '../token.js';
import { isValidDeviceId } from '../validation.js';
import { buildVerifyCanonical, verifySignature } from '../canonical.js';
import { fetchProfileForToken } from '../fetcher.js';

/** The origin the client must sign against (overridable for proxies/tests). */
export function serverOriginOf(request, env) {
  if (env && env.QS_SERVER_ORIGIN) return String(env.QS_SERVER_ORIGIN).replace(/\/+$/, '');
  return new URL(request.url).origin;
}

/** Rename/unverified detection: null the username_key so pushes are blocked. */
async function unverifyUsernameKey(db, usernameKey) {
  await db
    .prepare('UPDATE users SET username_key = NULL WHERE username_key = ?')
    .bind(usernameKey)
    .run();
}

export async function handleVerify(request, env, now) {
  const db = env.DB;

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonError('invalid_json', request, env, 400);
  }
  if (body == null || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError('invalid_body', request, env, 400);
  }

  const { token, deviceId, signature } = body;

  if (!isValidToken(token)) {
    return jsonError('invalid_token', request, env, 400);
  }
  if (!isValidDeviceId(deviceId)) {
    return jsonError('invalid_device_id', request, env, 400);
  }
  if (typeof signature !== 'string' || signature.length === 0) {
    // Missing/empty signature is a malformed body (400); a cryptographically
    // invalid signature is an authentication failure (401) below.
    return jsonError('invalid_signature', request, env, 400);
  }

  // Load the challenge row.
  const challenge = await db
    .prepare('SELECT token, username_key, pubkey_jwk, created_at, expires_at, used_at FROM verify_challenges WHERE token = ?')
    .bind(token)
    .first();
  if (!challenge) {
    return jsonError('unknown_token', request, env, 404);
  }
  if (challenge.used_at != null) {
    return jsonError('token_used', request, env, 409);
  }
  if (challenge.expires_at <= now) {
    return jsonError('expired_token', request, env, 410);
  }

  // Verify the signature over the verify canonical string, using the
  // challenge's keypair.
  let pubkeyJwk;
  try {
    pubkeyJwk = JSON.parse(challenge.pubkey_jwk);
  } catch {
    pubkeyJwk = null;
  }
  if (!pubkeyJwk) {
    return jsonError('stored_key_invalid', request, env, 500);
  }
  const verifyCanonical = buildVerifyCanonical(
    token,
    deviceId,
    serverOriginOf(request, env),
  );
  const signatureOk = await verifySignature(pubkeyJwk, verifyCanonical, signature);
  if (!signatureOk) {
    return jsonError('invalid_signature', request, env, 401);
  }

  const usernameKey = challenge.username_key;

  // Device conflict pre-check (before consuming the token): device_id is
  // globally unique, so an existing device bound to another user - or bound
  // while no user exists for this username_key - cannot be re-bound here.
  const existingDevice = await db
    .prepare('SELECT id, user_id FROM devices WHERE device_id = ?')
    .bind(deviceId)
    .first();
  const existingUser = await db
    .prepare('SELECT id, username, username_key FROM users WHERE username_key = ?')
    .bind(usernameKey)
    .first();
  if (existingDevice) {
    if (!existingUser || existingDevice.user_id !== existingUser.id) {
      return jsonError('device_conflict', request, env, 409);
    }
  }

  // Profile fetch under the pinned username (failure ladder inside).
  const fetchResult = await fetchProfileForToken({
    env,
    username: usernameKey,
    token,
  });

  if (fetchResult.networkError) {
    // Clear error with retry-later; the challenge stays unconsumed.
    return jsonError('retry_later', request, env, 503, {}, { 'retry-after': '30' });
  }

  if (fetchResult.notFound) {
    // The stored username no longer resolves: rename/unverified detection.
    await unverifyUsernameKey(db, usernameKey);
    return jsonError('token_not_found', request, env, 404);
  }

  if (!fetchResult.found) {
    // Profile resolved but the token is not on any surface under the pinned
    // username (e.g. pasted onto someone else's profile).
    return jsonError('token_not_found', request, env, 404);
  }

  // Token found. Canonical display case comes from the fetched profile.
  const canonicalUsername =
    fetchResult.canonicalUsername ||
    (existingUser && existingUser.username) ||
    usernameKey;

  // "Resolves to a different profile": the page's canonical username differs
  // from the pinned username_key -> unverify and ask for re-verification.
  if (
    fetchResult.canonicalUsername &&
    fetchResult.canonicalUsername.toLowerCase() !== usernameKey
  ) {
    await unverifyUsernameKey(db, usernameKey);
    return jsonError('username_changed', request, env, 409, {
      canonicalUsername: fetchResult.canonicalUsername,
    });
  }

  // Atomic single-use consumption: zero rows updated means a concurrent
  // verify won the race.
  const consumed = await db
    .prepare('UPDATE verify_challenges SET used_at = ? WHERE token = ? AND used_at IS NULL')
    .bind(now, token)
    .run();
  if (!consumed.meta || consumed.meta.changes === 0) {
    return jsonError('token_used', request, env, 409);
  }

  // Upsert user (canonical case from the profile).
  let userId;
  if (existingUser) {
    userId = existingUser.id;
    await db
      .prepare('UPDATE users SET username = ? WHERE id = ?')
      .bind(canonicalUsername, userId)
      .run();
  } else {
    const inserted = await db
      .prepare(
        'INSERT INTO users (username, username_key, share_enabled, created_at) VALUES (?, ?, 1, ?)',
      )
      .bind(canonicalUsername, usernameKey, now)
      .run();
    userId = inserted.meta.last_row_id;
  }

  // Upsert device. Re-binding the same device for the same user refreshes
  // the key and clears a previous revocation (intentional re-verification).
  if (existingDevice) {
    await db
      .prepare(
        'UPDATE devices SET pubkey_jwk = ?, last_seen_at = ?, revoked_at = NULL WHERE device_id = ?',
      )
      .bind(challenge.pubkey_jwk, now, deviceId)
      .run();
  } else {
    await db
      .prepare(
        'INSERT INTO devices (user_id, device_id, pubkey_jwk, name, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, NULL, ?, ?, NULL)',
      )
      .bind(userId, deviceId, challenge.pubkey_jwk, now, now)
      .run();
  }

  return json({ userId, username: canonicalUsername }, request, env, 200);
}
