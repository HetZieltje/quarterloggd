// POST /v1/verify (ARCHITECTURE.md section 5.1 steps 3-5, section 7).
//
//   { token, deviceId, signature, carrier?, claimNewAccount?, siteUserId? }
//     -> { userId, publicId, username }
//
// signature = base64(ECDSA-P256-SHA256(verifyCanonicalBound)) where
//   verifyCanonicalBound = "QS-VERIFY" \n token \n deviceId [\n siteUserId]
//                          \n carrier \n claim \n serverOrigin
// signed by the challenge's keypair. siteUserId is the optional Backloggd
// numeric user id; its canonical line is present only when the field is.
// carrier/claim are always present in the bound form; the legacy forms
// (buildVerifyCanonical and the origin-less join) stay accepted only until
// LEGACY_VERIFY_CANONICAL_CUTOFF_MS and only for a default bio/no-claim
// request, where the unsigned fields cannot change behavior.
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
import { readJsonBody, serverOriginOf } from '../auth.js';
import { isValidToken } from '../token.js';
import { isValidDeviceId, isValidSiteUserId, isValidUsername } from '../validation.js';
import {
  buildVerifyCanonical,
  buildVerifyCanonicalBound,
  bytesToHex,
  verifySignature,
} from '../canonical.js';
import { fetchProfileForToken, fetchTurboListMatches } from '../fetcher.js';
import {
  checkAndIncrement,
  VERIFY_FETCH_BUDGET_PER_IP_PER_HOUR,
  VERIFY_PER_IP_PER_HOUR,
  windowStart,
} from '../ratelimit.js';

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
 * Hard expiry for the legacy verify canonical fallbacks (the origin-bearing
 * four-line form and the origin-less three/four-line form): pre-bound clients
 * keep working until this instant, then only buildVerifyCanonicalBound
 * verifies. Same ~90-day window as the request canonical's cutoff.
 */
export const LEGACY_VERIFY_CANONICAL_CUTOFF_MS = Date.UTC(2027, 2, 22);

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
 *
 * siteUserId is only signature-covered, never proof that it belongs to the
 * presenting username. The id is therefore never moved away from its holder
 * onto a row that merely proved a name:
 *   - a device already bound to the holder may re-attach it under a new name
 *     (rename), or correct its own row's id after the token validates;
 *   - every other presentation binds WITHOUT the id (soft fallback), so the
 *     verify still succeeds and no challenge token is burnt on a 409.
 * A name held by a DIFFERENT active user stays a squat (username_taken) when
 * the holder's own device presents it.
 *
 * Returns siteUserId as the id downstream code may use (null when dropped).
 */
export async function precheckBinding(db, usernameKey, deviceId, pubkeyJwk, siteUserId) {
  let siteId = siteUserId == null ? null : siteUserId;
  const existingDevice = await db
    .prepare('SELECT id, user_id, pubkey_jwk, revoked_at FROM devices WHERE device_id = ?')
    .bind(deviceId)
    .first();
  const existingUser = await db
    .prepare('SELECT id, username, username_key, public_id, site_user_id FROM users WHERE username_key = ?')
    .bind(usernameKey)
    .first();
  let siteUser = siteId == null
    ? null
    : await db
        .prepare('SELECT id, username, username_key, public_id, site_user_id FROM users WHERE site_user_id = ?')
        .bind(siteId)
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
      .prepare('SELECT id, username, username_key, public_id, site_user_id FROM users WHERE id = ?')
      .bind(existingDevice.user_id)
      .first();
  }

  if (siteUser) {
    if (existingUser && existingUser.id !== siteUser.id) {
      // The pinned name and the claimed id belong to different rows. Only the
      // holder's own device can be in a legitimate rename here; a name held
      // by another active user is then a squat. Anyone else binds the name
      // without the id.
      if (existingDevice && existingDevice.user_id === siteUser.id) {
        return { ok: false, response: { code: 'username_taken', status: 409 } };
      }
      siteId = null;
      siteUser = null;
    } else if (!existingUser && siteUser.username_key !== usernameKey) {
      // The holder renamed away and the pinned name is free: only a device
      // already bound to the holder may re-attach it under the new name.
      if (!existingDevice || existingDevice.user_id !== siteUser.id) {
        siteId = null;
        siteUser = null;
      }
    }
  }
  if (siteUser) {
    return {
      ok: true,
      existingUser: siteUser,
      existingDevice,
      deviceUser,
      siteUser,
      siteUserId: siteId,
    };
  }

  if (existingDevice) {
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
      // The row's own device may correct the row's site id after the token
      // validates: finalize swaps the old id for the new one atomically.
    } else if (!deviceUser || deviceUser.username_key != null) {
      return { ok: false, response: { code: 'device_conflict', status: 409 } };
    }
  } else if (
    existingUser &&
    siteId != null &&
    existingUser.site_user_id != null &&
    existingUser.site_user_id !== siteId
  ) {
    // A fresh device proving the row's name never rewrites the row's id.
    siteId = null;
  }
  return {
    ok: true,
    existingUser,
    existingDevice,
    deviceUser,
    siteUser: null,
    siteUserId: siteId,
  };
}

/** Fresh opaque public_id: 128-bit random, 32 lowercase hex (matches 0005 backfill). */
function newPublicId() {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
}

/**
 * Per-user device cap. device_id is client-chosen and challenge issuance is
 * only loosely rate-limited, so without a bound one account could accumulate
 * unlimited devices rows - each with its own signed-request rate bucket and
 * unbounded nonces/rate_reads growth. 32 comfortably covers laptop + desktop
 * + phone + tablet plus reinstalls and spares. Only live rows count: a
 * revoked row is dead for auth, and DELETE /v1/devices frees it, so the cap
 * cannot lock an account out for good.
 */
export const MAX_DEVICES_PER_USER = 32;

/**
 * Total device rows a user may hold, revoked ones included. The cap above
 * counts live rows only, so revoked rows would otherwise accumulate for as
 * long as the account lives: a client that churns device ids (bind, revoke,
 * bind again) grows the row count without bound, and every row is returned by
 * GET /v1/me, scanned by the live-device cap subquery and cleaned up
 * statement-by-statement on account deletion. Binding a device past this total
 * evicts the oldest revoked rows instead (evictOldestRevokedDevices). 64 leaves
 * room for the 32 live slots plus 32 revoked ones.
 */
export const MAX_DEVICE_ROWS_PER_USER = 64;

/**
 * Delete the oldest revoked device rows of `userId` so the user is one row
 * short of `maxRows` (the row about to be inserted fits). A no-op while the
 * user is under the cap or holds no revoked rows. The evicted rows' nonces and
 * device-keyed rate buckets are left to their normal expiry purge: both fail
 * closed for a reused device id (an old nonce cannot be replayed, a spent
 * bucket is not reopened) and the cron removes them within hours.
 */
async function evictOldestRevokedDevices(db, userId, maxRows) {
  await db
    .prepare(
      `DELETE FROM devices
       WHERE id IN (
         SELECT id FROM devices
         WHERE user_id = ? AND revoked_at IS NOT NULL
         ORDER BY created_at ASC, id ASC
         LIMIT (SELECT MAX(0, (SELECT COUNT(*) FROM devices WHERE user_id = ?) - ? + 1))
       )`,
    )
    .bind(userId, userId, maxRows)
    .run();
}

/**
 * Rename recovery write (section 5.1): re-attach an unverified user
 * (username_key NULL) to the challenge's free name. The conditional update
 * loses to a concurrent squat: zero rows changed -> 409 (token already
 * consumed). Shared by the main tail and the batch-conflict path, where a
 * concurrent same-deviceId verify can surface the same recovery state late.
 */
async function recoverDeviceUser(db, request, env, usernameKey, canonicalUsername, existingDevice, deviceUser) {
  // A revoked device stays revoked: re-attachment requires a live device
  // (the owner can always bind a fresh one instead).
  if (existingDevice.revoked_at != null) {
    return { ok: false, response: jsonError('device_revoked', request, env, 403) };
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
    return { ok: false, response: jsonError('username_taken', request, env, 409) };
  }
  return { ok: true, userId: deviceUser.id };
}

/**
 * Re-attach a site-user row to the presenting canonical username (a rename).
 * Guards the username_key UNIQUE constraint: a name currently held by another
 * active row stays a 409 username_taken instead of an unhandled UNIQUE 500.
 */
async function renameUserRow(db, request, env, userId, canonicalUsername, newUsernameKey) {
  const holder = await db
    .prepare('SELECT id FROM users WHERE username_key = ?')
    .bind(newUsernameKey)
    .first();
  if (holder && holder.id !== userId) {
    return jsonError('username_taken', request, env, 409);
  }
  try {
    await db
      .prepare('UPDATE users SET username = ?, username_key = ? WHERE id = ?')
      .bind(canonicalUsername, newUsernameKey, userId)
      .run();
  } catch (err) {
    if (/UNIQUE/i.test(String(err && err.message))) {
      return jsonError('username_taken', request, env, 409);
    }
    throw err;
  }
  return null;
}

/**
 * Claim a site_user_id for an existing unanchored row (legacy row with NULL
 * site_user_id). Returns false when another row already holds the id.
 */
async function adoptSiteUserId(db, userId, siteUserId) {
  try {
    const updated = await db
      .prepare('UPDATE users SET site_user_id = ? WHERE id = ? AND site_user_id IS NULL')
      .bind(siteUserId, userId)
      .run();
    if (updated.meta && updated.meta.changes > 0) return true;
    const row = await db
      .prepare('SELECT site_user_id FROM users WHERE id = ?')
      .bind(userId)
      .first();
    return Boolean(row && row.site_user_id === siteUserId);
  } catch (err) {
    if (/UNIQUE/i.test(String(err && err.message))) return false;
    throw err;
  }
}

/**
 * Verdict tail (shared with verify-pow): takes a POSITIVE verdict
 * (canonicalUsername from the fetched page) and performs the username_changed
 * check, atomic single-use consumption, rename recovery, user upsert and
 * device upsert - exactly the semantics of the original inline verify tail.
 *
 * siteUserId (optional, validated positive integer) is the stable Backloggd
 * account anchor: a matching users.site_user_id re-attaches that row under the
 * presenting canonical username (rename) - from any device while the row still
 * holds the challenge name, and only from a device already bound to the row
 * once the row has been renamed away (the same takeover guard precheckBinding
 * enforces before the fetch, re-checked here against the race). When the
 * presenting username already belongs to a different row, the id moves in one
 * conditional UPDATE (the holder's row swaps old id for new only while it
 * still holds the old one and the new one is unclaimed), so the previous
 * holder can re-claim later. A new one is stored on the newly created (or
 * unanchored legacy) row;
 * when absent the original username-key/device logic applies unchanged.
 */
export async function finalizeBinding(opts) {
  const { request, env, now, db, token, usernameKey, challenge, deviceId, pubkeyJwk } = opts;
  // existingUser/existingDevice/deviceUser are re-read after a UNIQUE
  // conflict: a concurrent verify can change all three between precheck and
  // the binding writes.
  let { existingUser, existingDevice, deviceUser } = opts;
  let { canonicalUsername } = opts;
  const claimNewAccount = opts.claimNewAccount === true;
  // The id this verify may use: precheck already dropped one that belongs to
  // another row, and the re-checks below can drop it on a race. claimedSiteUserId
  // stays the id the client actually signed; siteUserId is the mutable "may
  // use" copy the race re-checks narrow.
  const claimedSiteUserId = opts.siteUserId == null ? null : opts.siteUserId;
  let siteUserId = claimedSiteUserId;

  // A canonical that is not a valid username is extractor chrome (a page
  // title mis-read as the account name), not a real rename signal: treat it
  // as unknown so the binding falls back to the stored case instead of
  // storing the chrome or unverify the account on a mis-read page title.
  if (canonicalUsername && !isValidUsername(canonicalUsername)) {
    canonicalUsername = null;
  }
  // Token found. Canonical display case comes from the fetched page. Only a
  // stored user under the SAME pinned name supplies the fallback case; a
  // siteUserId-matched row with a different current name must not turn a new
  // nickname into a fallback to the old one.
  const sameNameUser =
    existingUser && existingUser.username_key === usernameKey ? existingUser : null;
  canonicalUsername =
    canonicalUsername ||
    (sameNameUser && sameNameUser.username) ||
    usernameKey;

  // Site-id anchor lookup: authoritative when present. The claimed id is
  // only signature-covered, so these re-checks (racing a concurrent verify)
  // never move it off its holder: a mismatch drops the id instead.
  let siteUser = null;
  if (siteUserId != null) {
    siteUser = await db
      .prepare('SELECT id, username, username_key, public_id, site_user_id FROM users WHERE site_user_id = ?')
      .bind(siteUserId)
      .first();
    if (siteUser && existingUser && existingUser.id !== siteUser.id) {
      // Pinned name and id belong to different rows. Only the holder's own
      // device can be a legitimate rename here; a name held by another
      // active user is a squat.
      if (existingDevice && existingDevice.user_id === siteUser.id) {
        return jsonError('username_taken', request, env, 409);
      }
      siteUser = null;
      siteUserId = null;
    }
    if (siteUser && !existingUser && siteUser.username_key !== usernameKey) {
      // Rename-away anchor: the pinned name is free and the anchored row
      // holds a different name. Only a device already bound to the anchored
      // row may re-attach under the new name; otherwise bind the name
      // without the id rather than burning the token on a 409.
      if (!existingDevice || existingDevice.user_id !== siteUser.id) {
        siteUser = null;
        siteUserId = null;
      }
    }
    if (siteUser) existingUser = siteUser;
  }

  // "Resolves to a different profile": the page's canonical username differs
  // from the pinned username_key -> unverify and ask for re-verification.
  // With a matching siteUserId the canonical name is the user's rename and is
  // re-attached below instead of unverifying.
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
  if (nameChanged && !siteUser) {
    await unverifyUsernameKey(db, usernameKey);
    return jsonError('username_changed', request, env, 409, {
      canonicalUsername,
    });
  }

  // Matching siteUserId: re-attach the anchored row under the presenting
  // canonical username, updating username + username_key (rename), from any
  // device. A name held by another active row stays a 409.
  if (siteUser) {
    const newUsernameKey = canonicalUsername.toLowerCase();
    const renameErr = await renameUserRow(
      db,
      request,
      env,
      siteUser.id,
      canonicalUsername,
      newUsernameKey,
    );
    if (renameErr) return renameErr;
    existingUser = { ...siteUser, username: canonicalUsername, username_key: newUsernameKey };
  }

  // An authenticated row correcting its own site id (its device signed this
  // verify). One conditional UPDATE swaps the old id for the presented one:
  // it lands only while the row still holds the old id AND no other row
  // holds the new one, so a concurrent claim or release turns it into a
  // no-op instead of leaving the id dropped between two writes. The swap is
  // reversible: the previous holder can re-claim its id later.
  if (
    siteUserId != null &&
    !siteUser &&
    existingUser &&
    existingUser.site_user_id != null &&
    existingUser.site_user_id !== siteUserId
  ) {
    const oldSiteId = existingUser.site_user_id;
    const swapped = await db
      .prepare(
        `UPDATE users SET site_user_id = ?
         WHERE id = ? AND site_user_id = ?
           AND NOT EXISTS (SELECT 1 FROM users WHERE site_user_id = ? AND id != ?)`,
      )
      .bind(siteUserId, existingUser.id, oldSiteId, siteUserId, existingUser.id)
      .run();
    if (swapped.meta && swapped.meta.changes > 0) {
      existingUser = { ...existingUser, site_user_id: siteUserId };
    }
  }

  // Token proof alone attaches a brand-new device to an active user. The
  // token proven on the pinned profile is the only ownership signal the
  // server has: a second browser/machine presents a fresh keypair and is
  // cryptographically indistinguishable from a squatter holding a
  // renamed-away username, so multi-device sync takes the attach (the
  // device upsert below INSERTs the new row onto existingUser). The user
  // accepted that squat window on 2026-12-14; the upgrade path is a
  // Device-1-signed authorize endpoint once the user_id registry lands.
  // Only an explicit
  // claimNewAccount forks a genuinely fresh account: unverify the old row
  // (its devices and corpus stay) and fall through to the new-user insert.
  // A matching siteUserId always re-attaches to the anchored row instead.
  if (!siteUser && existingUser && !existingDevice && claimNewAccount) {
    await db
      .prepare('UPDATE users SET username_key = NULL WHERE id = ? AND username_key = ?')
      .bind(existingUser.id, usernameKey)
      .run();
    existingUser = null;
  }

  // A new siteUserId on an existing unanchored legacy row anchors that row
  // instead of colliding on username_key. Adopt only: an id held by another
  // row is never taken from it here, the verify simply binds without it.
  if (
    siteUserId != null &&
    !siteUser &&
    existingUser &&
    existingUser.site_user_id == null
  ) {
    if (await adoptSiteUserId(db, existingUser.id, siteUserId)) {
      existingUser = { ...existingUser, site_user_id: siteUserId };
    }
  }

  // Rename recovery (section 5.1): the challenge name has no current holder
  // and the presenting device belongs to an unverified user (username_key
  // NULL after rename detection). Re-attach that user to the new name. The
  // conditional update loses to a concurrent squat: zero rows changed means
  // another active user took the name first -> 409 (token already consumed).
  // Only the absent-siteUserId path uses device-based recovery; a present
  // siteUserId groups by the site id instead.
  let recoveredUserId = null;
  if (
    siteUserId == null &&
    !existingUser &&
    existingDevice &&
    deviceUser &&
    deviceUser.username_key == null
  ) {
    const rec = await recoverDeviceUser(db, request, env, usernameKey, canonicalUsername, existingDevice, deviceUser);
    if (!rec.ok) return rec.response;
    recoveredUserId = rec.userId;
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
    // Never seed a brand-new row with an id another row holds (race with a
    // concurrent verify): insert unanchored instead, the client can re-claim
    // later from its bound device.
    if (siteUserId != null) {
      const holder = await db
        .prepare('SELECT id FROM users WHERE site_user_id = ?')
        .bind(siteUserId)
        .first();
      if (holder) siteUserId = null;
    }
    const insertUserSql =
      siteUserId != null
        ? 'INSERT INTO users (username, username_key, public_id, site_user_id, share_enabled, created_at) VALUES (?, ?, ?, ?, 1, ?)'
        : 'INSERT INTO users (username, username_key, public_id, share_enabled, created_at) VALUES (?, ?, ?, 1, ?)';
    const insertUserParams =
      siteUserId != null
        ? [canonicalUsername, usernameKey, publicId, siteUserId, now]
        : [canonicalUsername, usernameKey, publicId, now];
    try {
      if (!existingDevice) {
        // Batch user + device so a 0-device user row cannot be stranded
        // by a crash between the two inserts. The device row selects the
        // just-inserted user by public_id inside the same batch.
        const results = await db.batch([
          db.prepare(insertUserSql).bind(...insertUserParams),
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
          .prepare(insertUserSql)
          .bind(...insertUserParams)
          .run();
        userId = inserted.meta.last_row_id;
      }
    } catch (err) {
      // UNIQUE here is either the username_key/site_user_id race (the loser
      // attaches to the winner - token proof alone, the same policy as a
      // fresh device on an active user) or a concurrent verify that committed
      // the same device_id first: device_id is globally unique but not
      // secret, so two verifies can present the same fresh id. Re-read the
      // binding state instead of guessing which constraint fired; the batch
      // rolled back, so no user row was stranded.
      if (!/UNIQUE/i.test(String(err && err.message))) throw err;
      const fresh = await precheckBinding(db, usernameKey, deviceId, pubkeyJwk, claimedSiteUserId);
      if (!fresh.ok) {
        return jsonError(fresh.response.code, request, env, fresh.response.status);
      }
      if (fresh.siteUser && !(fresh.existingUser && fresh.existingUser.id !== fresh.siteUser.id)) {
        // A concurrent verify created/claimed the same site_user_id and no
        // different username row is presenting it: the anchored row wins;
        // re-attach it under the presenting canonical name.
        const newUsernameKey = canonicalUsername.toLowerCase();
        if (
          fresh.siteUser.username_key !== newUsernameKey ||
          fresh.siteUser.username !== canonicalUsername
        ) {
          const renameErr = await renameUserRow(
            db,
            request,
            env,
            fresh.siteUser.id,
            canonicalUsername,
            newUsernameKey,
          );
          if (renameErr) return renameErr;
        }
        userId = fresh.siteUser.id;
        publicId = fresh.siteUser.public_id || null;
        existingDevice = fresh.existingDevice;
        deviceUser = fresh.deviceUser;
        deviceInserted = false;
      } else if (fresh.existingDevice && fresh.existingUser) {
        // Same account re-verified concurrently presenting the same
        // device_id: precheckBinding only returns ok here when the device
        // already belongs to that user, so refresh the binding like the
        // UPDATE branch below.
        if (
          fresh.siteUserId != null &&
          fresh.existingUser.site_user_id == null
        ) {
          // Adopt only: an id held by another row stays with its holder.
          if (await adoptSiteUserId(db, fresh.existingUser.id, fresh.siteUserId)) {
            fresh.existingUser = { ...fresh.existingUser, site_user_id: fresh.siteUserId };
          }
        }
        userId = fresh.existingUser.id;
        publicId = fresh.existingUser.public_id || null;
        existingDevice = fresh.existingDevice;
        deviceUser = fresh.deviceUser;
        deviceInserted = false;
      } else if (fresh.existingDevice) {
        if (fresh.siteUserId != null) return jsonError('verify_failed', request, env, 500);
        // The device row won the race and its owner is unverified with the
        // name free - the rename-recovery state, surfaced late.
        const rec = await recoverDeviceUser(db, request, env, usernameKey, canonicalUsername, fresh.existingDevice, fresh.deviceUser);
        if (!rec.ok) return rec.response;
        userId = rec.userId;
        publicId = (fresh.deviceUser && fresh.deviceUser.public_id) || null;
        existingDevice = fresh.existingDevice;
        deviceUser = fresh.deviceUser;
        deviceInserted = false;
      } else {
        const winner =
          fresh.existingUser ||
          (await db
            .prepare('SELECT id, public_id, site_user_id FROM users WHERE username_key = ?')
            .bind(usernameKey)
            .first());
        if (!winner) return jsonError('verify_failed', request, env, 500);
        if (
          fresh.siteUserId != null &&
          winner.site_user_id == null
        ) {
          // The username-key winner does not yet hold this id: adopt it when
          // free. A concurrent holder keeps it (never taken from it).
          if (await adoptSiteUserId(db, winner.id, fresh.siteUserId)) {
            winner.site_user_id = fresh.siteUserId;
          }
        }
        userId = winner.id;
        publicId = winner.public_id || null;
        existingDevice = null;
        deviceUser = null;
        deviceInserted = false;
      }
    }
  }

  // Upsert device (skipped when the batch above already inserted it).
  // Re-binding the same device for the same user refreshes the owner, the
  // key and clears a previous revocation (intentional re-verification).
  // user_id is rewritten too so the latent new-user path can never leave the
  // row pointing at a previous owner.
  if (!deviceInserted) {
    if (existingDevice) {
      await db
        .prepare(
          'UPDATE devices SET user_id = ?, pubkey_jwk = ?, last_seen_at = ?, revoked_at = NULL WHERE device_id = ?',
        )
        .bind(userId, challenge.pubkey_jwk, now, deviceId)
        .run();
    } else {
      // Revoked rows are kept (GET /v1/me lists them) but bounded: a client
      // that churns device ids would otherwise grow the user's rows forever,
      // and every one of them is returned by /v1/me, scanned by the cap
      // subquery above and cleaned up statement-by-statement on account
      // deletion. Evict the oldest revoked rows to make room for this bind.
      await evictOldestRevokedDevices(db, userId, MAX_DEVICE_ROWS_PER_USER);
      // Single-statement cap + conflict guard: the WHERE subquery makes the
      // per-user device count atomic with the insert (no check-then-insert
      // race), and ON CONFLICT DO NOTHING turns a concurrent same-deviceId
      // verify into a 0-row insert instead of an unhandled UNIQUE 500.
      const inserted = await db
        .prepare(
          `INSERT INTO devices (user_id, device_id, pubkey_jwk, name, created_at, last_seen_at, revoked_at)
           SELECT ?, ?, ?, NULL, ?, ?, NULL
           WHERE (SELECT COUNT(*) FROM devices WHERE user_id = ? AND revoked_at IS NULL) < ?
           ON CONFLICT(device_id) DO NOTHING`,
        )
        .bind(userId, deviceId, challenge.pubkey_jwk, now, now, userId, MAX_DEVICES_PER_USER)
        .run();
      if (!inserted.meta || inserted.meta.changes === 0) {
        return resolveDeviceInsertMiss({
          request,
          env,
          now,
          db,
          usernameKey,
          deviceId,
          challenge,
          pubkeyJwk,
          userId,
          publicId,
          canonicalUsername,
          siteUserId,
        });
      }
    }
  }

  return json({ userId, publicId, username: canonicalUsername }, request, env, 200);
}

/**
 * The guarded device INSERT wrote 0 rows: either the user is at
 * MAX_DEVICES_PER_USER or a concurrent verify committed the same device_id
 * first (device ids are not secret, so this race is real). Resolve it the
 * same way precheckBinding would have instead of returning an unhandled
 * error after the token was consumed.
 */
async function resolveDeviceInsertMiss(opts) {
  const { request, env, now, db, usernameKey, deviceId, challenge, pubkeyJwk, userId, publicId, canonicalUsername, siteUserId } = opts;
  const fresh = await precheckBinding(db, usernameKey, deviceId, pubkeyJwk, siteUserId);
  if (!fresh.ok) {
    return jsonError(fresh.response.code, request, env, fresh.response.status);
  }
  if (fresh.existingDevice) {
    if (fresh.existingDevice.user_id !== userId) {
      // The device now belongs to another account: same verdict precheck
      // would have returned had it seen the row. Not a site-id re-anchor:
      // the presenting user is already bound (the id was attached before
      // this insert), so do not release a holder or rewrite the device.
      return jsonError('device_conflict', request, env, 409);
    }
    // Same user re-bound concurrently: refresh like the UPDATE branch.
    await db
      .prepare(
        'UPDATE devices SET user_id = ?, pubkey_jwk = ?, last_seen_at = ?, revoked_at = NULL WHERE device_id = ?',
      )
      .bind(userId, challenge.pubkey_jwk, now, deviceId)
      .run();
    return json({ userId, publicId, username: canonicalUsername }, request, env, 200);
  }
  const count = await db
    .prepare('SELECT COUNT(*) AS n FROM devices WHERE user_id = ? AND revoked_at IS NULL')
    .bind(userId)
    .first();
  if (count && count.n >= MAX_DEVICES_PER_USER) {
    return jsonError('device_limit_reached', request, env, 409);
  }
  // No device row and under the cap: the 0-row insert is unexplained.
  return jsonError('verify_failed', request, env, 500);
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
  // Optional siteUserId: when the field is present it must be a positive safe
  // integer (injection guard), and its canonical line is then part of the
  // signed string. Absent keeps the four-line canonical.
  const hasSiteUserId = body.siteUserId !== undefined;
  if (hasSiteUserId && !isValidSiteUserId(body.siteUserId)) {
    return { error: jsonError('invalid_site_user_id', request, env, 400) };
  }
  const siteUserId = hasSiteUserId ? body.siteUserId : null;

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
  const origin = serverOriginOf(request, env);
  const carrier = body.carrier === undefined ? 'bio' : body.carrier;
  const claimNewAccount = body.claimNewAccount === true;
  // Current contract first: the canonical binds the carrier and the claim
  // flag, so a captured verify cannot be replayed with either changed.
  let signatureOk = await verifySignature(
    pubkeyJwk,
    buildVerifyCanonicalBound(token, deviceId, origin, siteUserId, carrier, claimNewAccount),
    signature,
  );
  // Transition window: the legacy forms are only safe for a default request
  // (bio carrier, no claim), where the unsigned fields cannot change
  // behavior, and only until the cutoff - after it the bound canonical is
  // the only accepted shape.
  if (!signatureOk && now < LEGACY_VERIFY_CANONICAL_CUTOFF_MS && carrier === 'bio' && !claimNewAccount) {
    signatureOk = await verifySignature(
      pubkeyJwk,
      buildVerifyCanonical(token, deviceId, origin, siteUserId),
      signature,
    );
    if (!signatureOk) {
      // Pre-origin clients: three lines, or four with the site id.
      const legacy = ['QS-VERIFY', String(token), String(deviceId)];
      if (isValidSiteUserId(siteUserId)) legacy.push(String(siteUserId));
      signatureOk = await verifySignature(pubkeyJwk, legacy.join('\n'), signature);
    }
  }
  if (!signatureOk) {
    return { error: jsonError('invalid_signature', request, env, 401) };
  }

  return { token, deviceId, challenge, pubkeyJwk, siteUserId };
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
      error: jsonError('rate_limited', request, env, 429, {
        retryAfterSeconds: perIp.retryAfter,
      }, {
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
 * bounded batch (bio ladder <= 6 fetches, Read A <= 2, relayed complete = 3),
 * so this bounds outbound Backloggd fetches at 120/hour/IP.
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
      error: jsonError('rate_limited', request, env, 429, {
        retryAfterSeconds: fetchBudget.retryAfter,
      }, {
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
  // an explicit true forks a genuinely new account instead of attaching
  // the new device to the active user.
  const claimNewAccount = body.claimNewAccount === true;

  const gated = await gateVerify(request, env, now, body);
  if (gated.error) return gated.error;
  const { token, deviceId, challenge, pubkeyJwk, siteUserId: claimedSiteUserId } = gated;
  const usernameKey = challenge.username_key;

  // Device conflict pre-check (before consuming the token or fetching):
  // identical rules for both carriers. Its siteUserId is the id this verify
  // may use: an id held by another row is dropped here, never moved.
  const pre = await precheckBinding(db, usernameKey, deviceId, pubkeyJwk, claimedSiteUserId);
  if (!pre.ok) {
    return jsonError(pre.response.code, request, env, pre.response.status);
  }
  const { existingUser, existingDevice, deviceUser, siteUserId } = pre;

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
      siteUserId,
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

  if (fetchResult.blocked) {
    // Anti-bot/5xx retried to exhaustion, or a redirect off the pinned
    // profile: not a clean miss, so the client should retry instead of
    // treating the token as absent.
    return jsonError('retry_later', request, env, 503, {}, { 'retry-after': '30' });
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
    siteUserId,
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
  const { request, env, now, db, token, deviceId, challenge, usernameKey, existingUser, existingDevice, deviceUser, pubkeyJwk, claimNewAccount, siteUserId } = opts;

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
  // Several accounts can hold a list whose slug equals the token, and the
  // search order is not the pinned owner's. Prefer the card the pinned user
  // actually owns; only report a mismatch when no owner-matching card exists,
  // so a legitimate owner is not told username_changed by a stranger's list.
  const match =
    read.matches.find((m) => m.slug === slug && m.owner.toLowerCase() === usernameKey) ||
    read.matches.find((m) => m.slug === slug);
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
    siteUserId,
  });
}
