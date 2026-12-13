// POST /v1/verify.
//
//   { token, deviceId, signature, carrier?, claimNewAccount? }
//     -> { userId, publicId, username }
//
// signature = base64(ECDSA-P256-SHA256(verifyCanonical)) where
//   verifyCanonical = "QS-VERIFY" \n token \n deviceId \n serverOrigin
// signed by the challenge's keypair.
//
// carrier selects where the token is read from (release 2.3.0, "two-reader
// verify"):
//   - 'bio' (default): the profile surfaces ladder (bio, status, reviews).
//   - 'list_title': Read A - the Anubis-free turbo list search. The user
//     proves ownership by creating a PUBLIC list titled exactly the token.
//     An empty Read A is NOT escalated server-side: the extension drives the
//     relayed Read B explicitly (/v1/verify-pow/begin + /complete).
//
// The server fetches only pages pinned to the challenge row's username (never
// from this request), searches for the token, consumes the challenge
// atomically (UPDATE ... WHERE used_at IS NULL, zero rows -> 409) and upserts
// user + device. The canonical display case of the username is taken from the
// fetched page, not from client input.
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
// signature triggers a Backloggd fetch. The verdict + consumption + binding
// tail is shared with the relayed Read B (handlers/verify-pow.js) so the two
// carriers can never drift apart.

import { json, jsonError, clientIp, MAX_UNAUTH_BODY_BYTES } from '../http.js';
import { readJsonBody } from '../auth.js';
import { isValidToken } from '../token.js';
import { isValidDeviceId } from '../validation.js';
import { buildVerifyCanonical, bytesToHex, verifySignature } from '../canonical.js';
import { fetchProfileForToken, fetchTurboListMatches } from '../fetcher.js';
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
export async function unverifyUsernameKey(db, usernameKey) {
  await db
    .prepare('UPDATE users SET username_key = NULL WHERE username_key = ?')
    .bind(usernameKey)
    .run();
}

/** The verify carriers, mapped to how the token is read. */
export const VERIFY_CARRIERS = ['bio', 'list_title'];

/**
 * Load the pending challenge row and enforce the single-use + TTL rules.
 * Returns { ok: true, challenge } or { ok: false, code, status }.
 */
export async function loadFreshChallenge(db, token, now) {
  const challenge = await db
    .prepare('SELECT token, username_key, pubkey_jwk, created_at, expires_at, used_at FROM verify_challenges WHERE token = ?')
    .bind(token)
    .first();
  if (!challenge) return { ok: false, code: 'unknown_token', status: 404 };
  if (challenge.used_at != null) return { ok: false, code: 'token_used', status: 409 };
  if (challenge.expires_at <= now) return { ok: false, code: 'expired_token', status: 410 };
  return { ok: true, challenge };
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

/**
 * Device conflict pre-check (shared with verify-pow): device_id is globally
 * unique, so an existing device can only verify for its own user. The one
 * exception is rename recovery: the device's user is unverified (username_key
 * NULL) and the challenge name is free, so it is re-attached after the token
 * check in finalizeBinding. Runs BEFORE any outbound fetch.
 */
export async function precheckBinding(db, usernameKey, deviceId, pubkeyJwk) {
  const existingDevice = await db
    .prepare('SELECT id, user_id, pubkey_jwk, revoked_at FROM devices WHERE device_id = ?')
    .bind(deviceId)
    .first();
  const existingUser = await db
    .prepare('SELECT id, username, username_key, public_id FROM users WHERE username_key = ?')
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
      return { ok: false, response: { code: 'device_key_mismatch', status: 403 } };
    }
    deviceUser = await db
      .prepare('SELECT id, username, username_key, public_id FROM users WHERE id = ?')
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
        return { ok: false, response: { code: error, status: 409 } };
      }
    } else if (!deviceUser || deviceUser.username_key != null) {
      return { ok: false, response: { code: 'device_conflict', status: 409 } };
    }
  }
  return { ok: true, existingUser, existingDevice, deviceUser };
}

/** Fresh opaque public_id: 128-bit random, 32 lowercase hex (matches 0005 backfill). */
function newPublicId() {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
}

/**
 * Pubkey continuity for attaching a NEW device to an existing user: does
 * the challenge key match a device already registered for userId?
 * Returns { hasDevices, hasActiveDevices, matched, matchedActive }.
 * Runs only after the token is proven, never in precheckBinding, so it
 * cannot become a registration oracle.
 */
export async function checkUserPubkeyContinuity(db, userId, challengePubkeyJwk) {
  const rows = await db
    .prepare('SELECT pubkey_jwk, revoked_at FROM devices WHERE user_id = ?')
    .bind(userId)
    .all();
  const devices = rows && Array.isArray(rows.results) ? rows.results : [];
  let hasActiveDevices = false;
  let matched = false;
  let matchedActive = false;
  for (const d of devices) {
    const isActive = d.revoked_at == null;
    if (isActive) hasActiveDevices = true;
    if (deviceKeyMatches(d.pubkey_jwk, challengePubkeyJwk)) {
      matched = true;
      if (isActive) matchedActive = true;
    }
  }
  return {
    hasDevices: devices.length > 0,
    hasActiveDevices,
    matched,
    matchedActive,
  };
}

/** Policy P3/R1: an active-device match, or a match against a solely
 *  revoked device set (disconnect-then-reconnect in the same browser). */
function pubkeyContinuityOk(continuity) {
  return Boolean(
    continuity &&
      (continuity.matchedActive || (!continuity.hasActiveDevices && continuity.matched)),
  );
}

/**
 * Verdict tail (shared with verify-pow): takes a POSITIVE verdict
 * (canonicalUsername from the fetched page) and performs the username_changed
 * check, atomic single-use consumption, rename recovery, user upsert and
 * device upsert - exactly the semantics of the original inline verify tail.
 */
export async function finalizeBinding(opts) {
  const { request, env, now, db, token, usernameKey, challenge, deviceId, existingDevice, deviceUser } = opts;
  let { existingUser } = opts;
  let { canonicalUsername } = opts;
  const claimNewAccount = opts.claimNewAccount === true;
  let pubkeyJwk = opts.pubkeyJwk || null;
  if (!pubkeyJwk && challenge && challenge.pubkey_jwk) {
    try {
      pubkeyJwk = JSON.parse(challenge.pubkey_jwk);
    } catch {
      pubkeyJwk = null;
    }
  }

  // Token found. Canonical display case comes from the fetched page.
  canonicalUsername =
    canonicalUsername ||
    (existingUser && existingUser.username) ||
    usernameKey;

  // "Resolves to a different profile": the page's canonical username differs
  // from the pinned username_key -> unverify and ask for re-verification.
  const nameChanged = canonicalUsername.toLowerCase() !== usernameKey;

  // Atomic single-use consumption BEFORE any destructive write: consuming
  // first means a concurrent verify's token_used 409 can never leave the
  // unverify or rename-recovery UPDATE applied without a successful verify.
  // The cost of losing the race after consumption is a burnt token - strictly
  // better than mutating an account on an unproven (replayed) token.
  const consumed = await db
    .prepare('UPDATE verify_challenges SET used_at = ? WHERE token = ? AND used_at IS NULL')
    .bind(now, token)
    .run();
  if (!consumed.meta || consumed.meta.changes === 0) {
    return jsonError('token_used', request, env, 409);
  }

  // Only a token proven on the pinned profile reaches this point, so a
  // canonical mismatch is the authoritative rename signal (the pinned URL
  // resolved to a different profile). Heuristic carriers must never pass a
  // search-hit owner here.
  if (nameChanged) {
    await unverifyUsernameKey(db, usernameKey);
    return jsonError('username_changed', request, env, 409, {
      canonicalUsername,
    });
  }

  // Pubkey continuity (P3): attaching a brand-new deviceId to an active
  // user requires the challenge key to match a device already registered
  // for that user (R1 lets a solely-revoked set reconnect). A mismatch
  // never attaches: 409 pubkey_mismatch by default, or, only with the
  // explicit claimNewAccount flag, unverify the old row (its devices and
  // corpus stay) and continue as a genuinely new user below.
  if (existingUser && !existingDevice) {
    const continuity = await checkUserPubkeyContinuity(db, existingUser.id, pubkeyJwk);
    if (!pubkeyContinuityOk(continuity)) {
      if (!claimNewAccount) {
        return jsonError('pubkey_mismatch', request, env, 409);
      }
      await db
        .prepare('UPDATE users SET username_key = NULL WHERE id = ? AND username_key = ?')
        .bind(existingUser.id, usernameKey)
        .run();
      existingUser = null;
    }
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
  let publicId = null;
  let deviceInserted = false;
  if (existingUser) {
    userId = existingUser.id;
    publicId = existingUser.public_id || null;
    await db
      .prepare('UPDATE users SET username = ? WHERE id = ?')
      .bind(canonicalUsername, userId)
      .run();
  } else if (recoveredUserId != null) {
    userId = recoveredUserId;
    publicId = (deviceUser && deviceUser.public_id) || null;
  } else {
    publicId = newPublicId();
    try {
      if (!existingDevice) {
        // Batch user + device so a 0-device user row cannot be stranded
        // by a crash between the two inserts. The device row selects the
        // just-inserted user by public_id inside the same batch.
        const results = await db.batch([
          db
            .prepare(
              'INSERT INTO users (username, username_key, public_id, share_enabled, created_at) VALUES (?, ?, ?, 1, ?)',
            )
            .bind(canonicalUsername, usernameKey, publicId, now),
          db
            .prepare(
              'INSERT INTO devices (user_id, device_id, pubkey_jwk, name, created_at, last_seen_at, revoked_at) SELECT id, ?, ?, NULL, ?, ?, NULL FROM users WHERE public_id = ?',
            )
            .bind(deviceId, challenge.pubkey_jwk, now, now, publicId),
        ]);
        const first = results && results[0];
        userId = first && first.meta ? first.meta.last_row_id : null;
        if (userId == null) {
          const row = await db
            .prepare('SELECT id FROM users WHERE public_id = ?')
            .bind(publicId)
            .first();
          if (row) userId = row.id;
        }
        if (userId == null) return jsonError('verify_failed', request, env, 500);
        deviceInserted = true;
      } else {
        const inserted = await db
          .prepare(
            'INSERT INTO users (username, username_key, public_id, share_enabled, created_at) VALUES (?, ?, ?, 1, ?)',
          )
          .bind(canonicalUsername, usernameKey, publicId, now)
          .run();
        userId = inserted.meta.last_row_id;
      }
    } catch (err) {
      // Two concurrent verifies for the same free username: the loser hits
      // the UNIQUE constraint after its token was consumed. Re-read instead
      // of 500ing - the winner's user row is the correct target, but only
      // when pubkey continuity holds: never attach a loser's device to the
      // winner without a matching pubkey.
      if (!/UNIQUE/i.test(String(err && err.message))) throw err;
      const winner = await db
        .prepare('SELECT id, public_id FROM users WHERE username_key = ?')
        .bind(usernameKey)
        .first();
      if (!winner) return jsonError('verify_failed', request, env, 500);
      const continuity = await checkUserPubkeyContinuity(db, winner.id, pubkeyJwk);
      if (!pubkeyContinuityOk(continuity)) {
        return jsonError('pubkey_mismatch', request, env, 409);
      }
      userId = winner.id;
      publicId = winner.public_id || null;
      deviceInserted = false;
    }
  }

  // Upsert device (skipped when the batch above already inserted it).
  // Re-binding the same device for the same user refreshes the key and
  // clears a previous revocation (intentional re-verification).
  if (!deviceInserted) {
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
  }

  return json({ userId, publicId, username: canonicalUsername }, request, env, 200);
}

/** Shared plumbing for both verify carriers: signature + device checks.
 *  Exported for the relayed Read B pair (handlers/verify-pow.js). */
export async function gateVerify(request, env, now, body) {
  const db = env.DB;
  const { token, deviceId, signature } = body;

  if (!isValidToken(token)) {
    return { error: jsonError('invalid_token', request, env, 400) };
  }
  if (!isValidDeviceId(deviceId)) {
    return { error: jsonError('invalid_device_id', request, env, 400) };
  }
  if (typeof signature !== 'string' || signature.length === 0) {
    // Missing/empty signature is a malformed body (400); a cryptographically
    // invalid signature is an authentication failure (401) below.
    return { error: jsonError('invalid_signature', request, env, 400) };
  }

  // Load the challenge row.
  const loaded = await loadFreshChallenge(db, token, now);
  if (!loaded.ok) {
    return { error: jsonError(loaded.code, request, env, loaded.status) };
  }
  const challenge = loaded.challenge;

  // Verify the signature over the verify canonical string, using the
  // challenge's keypair.
  let pubkeyJwk;
  try {
    pubkeyJwk = JSON.parse(challenge.pubkey_jwk);
  } catch {
    pubkeyJwk = null;
  }
  if (!pubkeyJwk) {
    return { error: jsonError('stored_key_invalid', request, env, 500) };
  }
  const verifyCanonical = buildVerifyCanonical(
    token,
    deviceId,
    serverOriginOf(request, env),
  );
  const signatureOk = await verifySignature(pubkeyJwk, verifyCanonical, signature);
  if (!signatureOk) {
    return { error: jsonError('invalid_signature', request, env, 401) };
  }

  return { token, deviceId, challenge, pubkeyJwk };
}

/** Per-IP attempt counter, shared by both carriers and the relayed routes. */
export async function gateVerifyPerIp(request, env, now) {
  const ip = clientIp(request);
  const perIp = await checkAndIncrement(
    env.DB,
    `vf:${ip}:${windowStart(now)}`,
    now,
    VERIFY_PER_IP_PER_HOUR,
  );
  if (!perIp.allowed) {
    return {
      error: jsonError('rate_limited', request, env, 429, {}, {
        'retry-after': String(perIp.retryAfter),
      }),
    };
  }
  return { ip };
}

/**
 * Outbound-fetch budget: the Backloggd fetch is the expensive part of verify,
 * so charge one unit per verify-shaped operation against a tighter per-IP
 * counter before any fetch goes out. One unit covers that operation's whole
 * bounded batch (bio ladder <= 3 fetches, Read A <= 2, relayed complete = 3),
 * so this still bounds outbound Backloggd fetches at ~60/hour/IP.
 */
export async function gateFetchBudget(request, env, now, ip) {
  const fetchBudget = await checkAndIncrement(
    env.DB,
    `vff:${ip}:${windowStart(now)}`,
    now,
    VERIFY_FETCH_BUDGET_PER_IP_PER_HOUR,
  );
  if (!fetchBudget.allowed) {
    return {
      error: jsonError('rate_limited', request, env, 429, {}, {
        'retry-after': String(fetchBudget.retryAfter),
      }),
    };
  }
  return {};
}

export async function handleVerify(request, env, now) {
  const db = env.DB;

  // Cheap per-IP counter in addition to the signature gate (before any body
  // parsing or D1 challenge lookup).
  const ipGate = await gateVerifyPerIp(request, env, now);
  if (ipGate.error) return ipGate.error;
  const ip = ipGate.ip;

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

  // carrier selects the reader: 'bio' (default, the original ladder) or
  // 'list_title' (Read A, the turbo list search).
  const carrier = body.carrier === undefined ? 'bio' : body.carrier;
  if (!VERIFY_CARRIERS.includes(carrier)) {
    return jsonError('invalid_carrier', request, env, 400);
  }
  // Unsigned body field outside the verify canonical; default false. Only
  // an explicit true may fork a pubkey-mismatch claim (policy P3).
  const claimNewAccount = body.claimNewAccount === true;

  const gated = await gateVerify(request, env, now, body);
  if (gated.error) return gated.error;
  const { token, deviceId, challenge, pubkeyJwk } = gated;
  const usernameKey = challenge.username_key;

  // Device conflict pre-check (before consuming the token or fetching):
  // identical rules for both carriers.
  const pre = await precheckBinding(db, usernameKey, deviceId, pubkeyJwk);
  if (!pre.ok) {
    return jsonError(pre.response.code, request, env, pre.response.status);
  }
  const { existingUser, existingDevice, deviceUser } = pre;

  // Outbound-fetch budget: the Backloggd fetch is the expensive part of verify
  // (up to fetcher.MAX_FETCHES_PER_VERIFY requests to Backloggd), so charge one
  // unit per verify against a tighter per-IP counter. The cheap counter above
  // bounds verify attempts; this one bounds the fetches they amplify into.
  const budget = await gateFetchBudget(request, env, now, ip);
  if (budget.error) return budget.error;

  if (carrier === 'list_title') {
    return verifyListTitleCarrier({
      request,
      env,
      now,
      db,
      token,
      deviceId,
      challenge,
      usernameKey,
      existingUser,
      existingDevice,
      deviceUser,
      pubkeyJwk,
      claimNewAccount,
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
    // Anubis proof-of-work page instead of the profile. Retryable via the
    // relayed Read B (verify-pow); the challenge stays unconsumed.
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

  return finalizeBinding({
    request,
    env,
    now,
    db,
    token,
    usernameKey,
    challenge,
    deviceId,
    canonicalUsername: fetchResult.canonicalUsername || null,
    existingUser,
    existingDevice,
    deviceUser,
    pubkeyJwk,
    claimNewAccount,
  });
}

/**
 * Read A (list_title carrier): the Anubis-free turbo list search. A matching
 * card under the pinned username proves ownership (the slug is derived from
 * the list title, and a list only ever lives under its owner's /u/ space);
 * a card under a DIFFERENT owner is reported as username_changed but never
 * mutates the pinned user - a search hit is not proof of a rename. An empty
 * Read A is a plain 404 - the extension decides whether to escalate to the
 * relayed Read B.
 */
async function verifyListTitleCarrier(opts) {
  const { request, env, now, db, token, deviceId, challenge, usernameKey, existingUser, existingDevice, deviceUser, pubkeyJwk, claimNewAccount } = opts;

  const read = await fetchTurboListMatches({ env, token });

  if (read.networkError) {
    return jsonError('retry_later', request, env, 503, {}, { 'retry-after': '30' });
  }
  if (read.anubis) {
    // The turbo surface is Anubis-free; a challenge page here is guarded,
    // retryable, and never parsed as content.
    return jsonError('anubis_blocked', request, env, 503, {}, { 'retry-after': '300' });
  }
  if (read.httpError) {
    // A failed search says nothing about the token: retry later, and never
    // spend the challenge on it.
    return jsonError('retry_later', request, env, 503, {}, { 'retry-after': '30' });
  }

  const slug = token.toLowerCase();
  const match = read.matches.find((m) => m.slug === slug);
  if (!match) {
    // Empty Read A: NOT escalated server-side. The extension drives the
    // relayed Read B explicitly (/v1/verify-pow/begin + /complete); the
    // challenge stays unconsumed.
    return jsonError('token_not_found', request, env, 404);
  }

  // The href carries the owner's canonical display case.
  if (match.owner.toLowerCase() !== usernameKey) {
    // A search hit is not proof the pinned username owns the list: the card
    // is just whoever's list matched the title. Report the mismatch so the
    // client re-verifies, but never mutate the pinned user's row from it -
    // an attacker's list would otherwise unverify an arbitrary victim.
    return jsonError('username_changed', request, env, 409, {
      canonicalUsername: match.owner,
    });
  }

  return finalizeBinding({
    request,
    env,
    now,
    db,
    token,
    usernameKey,
    challenge,
    deviceId,
    canonicalUsername: match.owner,
    existingUser,
    existingDevice,
    deviceUser,
    pubkeyJwk,
    claimNewAccount,
  });
}
