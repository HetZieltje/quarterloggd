// POST /v1/challenge (ARCHITECTURE.md section 5.1 step 2, section 7).
//
// Unauthenticated, rate-limited endpoint:
//   { username, pubkeyJwk } -> { token, expiresAt }
//
// The username must match ^[A-Za-z0-9_-]{1,32}$ before any URL interpolation.
// Responses are uniform in shape and timing whether or not the username
// exists: the server never looks the username up here (existence is only
// probed at verify time via the profile fetch), so there is no registration
// oracle and no timing difference to mask.

import { json, jsonError, clientIp, MAX_UNAUTH_BODY_BYTES } from '../http.js';
import { readJsonBody } from '../auth.js';
import { generateToken, TOKEN_PREFIX } from '../token.js';
import { isValidUsername, normalizePublicJwk } from '../validation.js';
import { importPublicKey } from '../canonical.js';
import { CHALLENGE_TTL_MS } from '../lww.js';
import {
  checkAndIncrement,
  CHALLENGE_OUTSTANDING_CAP,
  CHALLENGE_PER_IP_PER_HOUR,
  CHALLENGE_PER_USERNAME_PER_HOUR,
  windowStart,
} from '../ratelimit.js';

export async function handleChallenge(request, env, now) {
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

  const { username, pubkeyJwk } = body;

  if (!isValidUsername(username)) {
    return jsonError('invalid_username', request, env, 400);
  }
  const jwk = normalizePublicJwk(pubkeyJwk);
  if (!jwk) {
    return jsonError('invalid_pubkey', request, env, 400);
  }
  // The key must actually import as EC P-256 (catches malformed base64url).
  try {
    await importPublicKey(jwk);
  } catch {
    return jsonError('invalid_pubkey', request, env, 400);
  }

  const usernameKey = username.toLowerCase();
  const ip = clientIp(request);

  // Rate limits: per IP and per username (fixed hourly windows in D1).
  const hourStart = windowStart(now);
  const perIp = await checkAndIncrement(
    env.DB,
    `ch:${ip}:${hourStart}`,
    now,
    CHALLENGE_PER_IP_PER_HOUR,
  );
  if (!perIp.allowed) {
    return jsonError('rate_limited', request, env, 429, { retryAfterSeconds: perIp.retryAfter }, {
      'retry-after': String(perIp.retryAfter),
    });
  }
  // The per-username budget is shared by everyone asking for that name, so
  // charge it at most once per requester IP per hour: a third party can then
  // consume one unit per IP instead of a victim's whole budget. The marker
  // lives in rate_reads_seen under a "ch:" ip prefix (purged with the other
  // rate rows) so it never collides with read-tier membership rows.
  //
  // The marker is claimed BEFORE the charge: INSERT OR IGNORE lands for
  // exactly one of any concurrent first-asks (the (ip, username_key,
  // hour_start) primary key decides), so racing requests cannot
  // double-charge the shared budget. Only the request that lands the marker
  // pays; a rejected charge deletes the marker again so "marker exists"
  // keeps meaning "this IP already paid". A missing meta is treated as
  // claimed - over-charging is the safe direction.
  const seenKey = `ch:${ip}`;
  const marker = await env.DB
    .prepare('INSERT OR IGNORE INTO rate_reads_seen (ip, username_key, hour_start) VALUES (?, ?, ?)')
    .bind(seenKey, usernameKey, hourStart)
    .run();
  if (!marker.meta || marker.meta.changes !== 0) {
    const perUser = await checkAndIncrement(
      env.DB,
      `ch-user:${usernameKey}:${hourStart}`,
      now,
      CHALLENGE_PER_USERNAME_PER_HOUR,
    );
    if (!perUser.allowed) {
      await env.DB
        .prepare('DELETE FROM rate_reads_seen WHERE ip = ? AND username_key = ? AND hour_start = ?')
        .bind(seenKey, usernameKey, hourStart)
        .run();
      return jsonError('rate_limited', request, env, 429, { retryAfterSeconds: perUser.retryAfter }, {
        'retry-after': String(perUser.retryAfter),
      });
    }
  }

  // Cap outstanding unused challenges per (username, key) by evicting the
  // oldest of the SAME key. A challenge row carries the requester's public
  // key, so a third party can never evict the victim's in-flight challenge.
  // Keeping the newest rows means the next ask always gets a fresh challenge.
  const outstanding = await env.DB
    .prepare(
      'SELECT token, pubkey_jwk FROM verify_challenges WHERE username_key = ? AND used_at IS NULL AND expires_at > ? ORDER BY created_at ASC, token ASC',
    )
    .bind(usernameKey, now)
    .all();
  const own = outstanding.results.filter((row) => samePublicKey(row.pubkey_jwk, jwk));
  if (own.length >= CHALLENGE_OUTSTANDING_CAP) {
    // One batch for the evictions instead of a DELETE per stale row.
    await env.DB.batch(
      own
        .slice(0, own.length - CHALLENGE_OUTSTANDING_CAP + 1)
        .map((row) =>
          env.DB.prepare('DELETE FROM verify_challenges WHERE token = ?').bind(row.token),
        ),
    );
  }

  // Insert a unique token. INSERT ... ON CONFLICT DO NOTHING closes the
  // check-then-insert race: a concurrent request that takes the candidate
  // first leaves zero rows changed here, and the loop retries.
  const expiresAt = now + CHALLENGE_TTL_MS;
  for (let attempt = 0; attempt < 5; attempt++) {
    const token = generateToken();
    const inserted = await env.DB
      .prepare(
        `INSERT INTO verify_challenges (token, username_key, pubkey_jwk, created_ip, created_at, expires_at, used_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(token) DO NOTHING`,
      )
      .bind(token, usernameKey, JSON.stringify(jwk), ip, now, expiresAt)
      .run();
    if (inserted.meta && inserted.meta.changes > 0) {
      // Uniform shape whether or not the username exists (it was never checked).
      return json({ token, expiresAt }, request, env, 200);
    }
  }
  return jsonError('token_generation_failed', request, env, 500);
}

/** Compare a stored public JWK (JSON text) with a normalized JWK by x/y. */
function samePublicKey(storedJson, jwk) {
  let stored;
  try {
    stored = JSON.parse(storedJson);
  } catch {
    return false;
  }
  return Boolean(
    stored &&
      jwk &&
      stored.kty === jwk.kty &&
      stored.crv === jwk.crv &&
      stored.x === jwk.x &&
      stored.y === jwk.y,
  );
}
