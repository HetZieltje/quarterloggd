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
//
// Rename recovery (section 5.1): when the challenge name has no current
// holder and the presenting device belongs to an existing unverified user
// (username_key NULL after rename detection), the user is re-attached to the
// new name instead of stranding its ratings under an unreachable account. A
// name already held by another active user is a squat and stays a 409. A
// genuinely new user is created only when the device is not bound to anyone.
//
// A cheap per-IP counter runs in addition to the signature gate: verify is
// unauthenticated until the challenge signature checks out, and even a valid
// signature triggers a profile fetch.

import { json, jsonError, clientIp, MAX_UNAUTH_BODY_BYTES } from '../http.js';
import { readJsonBody } from '../auth.js';
import { isValidToken } from '../token.js';
import { isValidDeviceId } from '../validation.js';
import { buildVerifyCanonical, verifySignature } from '../canonical.js';
import { fetchProfileForToken } from '../fetcher.js';
import {
  checkAndIncrement,
  VERIFY_FETCH_BUDGET_PER_IP_PER_HOUR,
  VERIFY_PER_IP_PER_HOUR,
  windowStart,
} from '../ratelimit.js';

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

/**
 * True when the stored device key equals the key that signed the challenge.
 * Compares the EC P-256 public coordinates, not the raw JSON string (client
 * serialization may differ in key order or whitespace).
 */
export function deviceKeyMatches(storedPubkeyJson, challengePubkeyJwk) {
  let stored;
  try {
    stored = JSON.parse(storedPubkeyJson);
  } catch {
    return false;
  }
  return Boolean(
    stored &&
      challengePubkeyJwk &&
      stored.kty === challengePubkeyJwk.kty &&
      stored.crv === challengePubkeyJwk.crv &&
      stored.x === challengePubkeyJwk.x &&
      stored.y === challengePubkeyJwk.y,
  );
}

export async function handleVerify(request, env, now) {
  const db = env.DB;

  // Cheap per-IP counter in addition to the signature gate (before any body
  // parsing or D1 challenge lookup).
  const ip = clientIp(request);
  const perIp = await checkAndIncrement(
    db,
    `vf:${ip}:${windowStart(now)}`,
    now,
    VERIFY_PER_IP_PER_HOUR,
  );
  if (!perIp.allowed) {
    return jsonError('rate_limited', request, env, 429, {}, {
      'retry-after': String(perIp.retryAfter),
    });
  }

  const read = await readJsonBody(request, MAX_UNAUTH_BODY_BYTES);
  if (!read.ok) {
    return read.tooLarge
      ? jsonError('body_too_large', request, env, 413)
      : jsonError('invalid_json', request, env, 400);
  }
  const body = read.value;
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
  // globally unique, so an existing device can only verify for its own user.
  // The one exception is rename recovery: the device's user is unverified
  // (username_key NULL) and the challenge name is free, so it is re-attached
  // after the token check below.
  const existingDevice = await db
    .prepare('SELECT id, user_id, pubkey_jwk, revoked_at FROM devices WHERE device_id = ?')
    .bind(deviceId)
    .first();
  const existingUser = await db
    .prepare('SELECT id, username, username_key FROM users WHERE username_key = ?')
    .bind(usernameKey)
    .first();
  let deviceUser = null;
  if (existingDevice) {
    // device_id is not a secret (the read tier exposes it as provenance), so
    // possession of the id alone must never grant re-attachment or re-keying:
    // the verify signature only proves the CHALLENGE key. Every legitimate
    // verify presents the device's own keypair, so require the challenge key
    // to equal the stored device key. Without this, anyone could take over an
    // unverified (renamed) user's account by presenting a leaked device id
    // with their own challenge key.
    if (!deviceKeyMatches(existingDevice.pubkey_jwk, pubkeyJwk)) {
      return jsonError('device_key_mismatch', request, env, 403);
    }
    deviceUser = await db
      .prepare('SELECT id, username, username_key FROM users WHERE id = ?')
      .bind(existingDevice.user_id)
      .first();
    if (existingUser) {
      if (existingDevice.user_id !== existingUser.id) {
        // A name held by another active user is a squat for an unverified
        // device; a verified device pointing elsewhere stays a conflict.
        const error =
          deviceUser && deviceUser.username_key == null
            ? 'username_taken'
            : 'device_conflict';
        return jsonError(error, request, env, 409);
      }
    } else if (!deviceUser || deviceUser.username_key != null) {
      return jsonError('device_conflict', request, env, 409);
    }
  }

  // Outbound-fetch budget: the profile fetch is the expensive part of verify
  // (up to fetcher.MAX_FETCHES_PER_VERIFY requests to Backloggd), so charge one
  // unit per verify against a tighter per-IP counter. The cheap counter above
  // bounds verify attempts; this one bounds the fetches they amplify into.
  const fetchBudget = await checkAndIncrement(
    db,
    `vff:${ip}:${windowStart(now)}`,
    now,
    VERIFY_FETCH_BUDGET_PER_IP_PER_HOUR,
  );
  if (!fetchBudget.allowed) {
    return jsonError('rate_limited', request, env, 429, {}, {
      'retry-after': String(fetchBudget.retryAfter),
    });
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

  if (fetchResult.anubis) {
    // Anubis proof-of-work page instead of the profile: the clearance cookie
    // is missing or expired. Retryable once a fresh cookie is uploaded; the
    // challenge stays unconsumed.
    return jsonError('anubis_blocked', request, env, 503, {}, { 'retry-after': '300' });
  }

  if (fetchResult.notFound) {
    // A bare 404 is not a positive rename signal: anti-bot and transient
    // misses also 404, and nulling username_key here would strand the account
    // (and hand the recovery path a victim precondition). Only a profile that
    // RESOLVES under a different name unverifies, below.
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

  // Atomic single-use consumption BEFORE any destructive write: consuming
  // first means a concurrent verify's token_used 409 can never leave the
  // rename-recovery UPDATE applied without a successful verify. The cost of
  // losing the recovery race after consumption is a burnt token (409
  // username_taken) - strictly better than the reverse.
  const consumed = await db
    .prepare('UPDATE verify_challenges SET used_at = ? WHERE token = ? AND used_at IS NULL')
    .bind(now, token)
    .run();
  if (!consumed.meta || consumed.meta.changes === 0) {
    return jsonError('token_used', request, env, 409);
  }

  // Rename recovery (section 5.1): the challenge name has no current holder
  // and the presenting device belongs to an unverified user (username_key
  // NULL after rename detection). Re-attach that user to the new name. The
  // conditional update loses to a concurrent squat: zero rows changed means
  // another active user took the name first -> 409 (token already consumed).
  let recoveredUserId = null;
  if (!existingUser && existingDevice && deviceUser && deviceUser.username_key == null) {
    // A revoked device stays revoked: re-attachment requires a live device
    // (the owner can always bind a fresh one instead).
    if (existingDevice.revoked_at != null) {
      return jsonError('device_revoked', request, env, 403);
    }
    const recovered = await db
      .prepare(
        `UPDATE users SET username_key = ?, username = ?
         WHERE id = ? AND username_key IS NULL
           AND NOT EXISTS (SELECT 1 FROM users WHERE username_key = ? AND id != ?)`,
      )
      .bind(usernameKey, canonicalUsername, deviceUser.id, usernameKey, deviceUser.id)
      .run();
    if (!recovered.meta || recovered.meta.changes === 0) {
      return jsonError('username_taken', request, env, 409);
    }
    recoveredUserId = deviceUser.id;
  }

  // Upsert user (canonical case from the profile). A recovered user was
  // already re-attached above.
  let userId;
  if (existingUser) {
    userId = existingUser.id;
    await db
      .prepare('UPDATE users SET username = ? WHERE id = ?')
      .bind(canonicalUsername, userId)
      .run();
  } else if (recoveredUserId != null) {
    userId = recoveredUserId;
  } else {
    try {
      const inserted = await db
        .prepare(
          'INSERT INTO users (username, username_key, share_enabled, created_at) VALUES (?, ?, 1, ?)',
        )
        .bind(canonicalUsername, usernameKey, now)
        .run();
      userId = inserted.meta.last_row_id;
    } catch (err) {
      // Two concurrent verifies for the same free username: the loser hits
      // the UNIQUE constraint after its token was consumed. Re-read instead
      // of 500ing - the winner's user row is the correct target.
      if (!/UNIQUE/i.test(String(err && err.message))) throw err;
      const winner = await db
        .prepare('SELECT id FROM users WHERE username_key = ?')
        .bind(usernameKey)
        .first();
      if (!winner) return jsonError('verify_failed', request, env, 500);
      userId = winner.id;
    }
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
