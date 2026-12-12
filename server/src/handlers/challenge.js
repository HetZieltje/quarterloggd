// POST /v1/challenge.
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
  const perUser = await checkAndIncrement(
    env.DB,
    `ch-user:${usernameKey}:${hourStart}`,
    now,
    CHALLENGE_PER_USERNAME_PER_HOUR,
  );
  if (!perUser.allowed) {
    return jsonError('rate_limited', request, env, 429, { retryAfterSeconds: perUser.retryAfter }, {
      'retry-after': String(perUser.retryAfter),
    });
  }

  // Cap outstanding unused challenges per username by evicting the oldest.
  // Rejecting at the cap would let anyone lock a victim out of binding for an
  // hour by filling it with challenges for the victim's name; keeping the
  // newest rows means the next ask always gets a fresh challenge.
  const outstanding = await env.DB
    .prepare(
      'SELECT COUNT(*) AS n FROM verify_challenges WHERE username_key = ? AND used_at IS NULL AND expires_at > ?',
    )
    .bind(usernameKey, now)
    .first();
  if (outstanding && outstanding.n >= CHALLENGE_OUTSTANDING_CAP) {
    await env.DB
      .prepare(
        `DELETE FROM verify_challenges WHERE token IN (
           SELECT token FROM verify_challenges
           WHERE username_key = ? AND used_at IS NULL AND expires_at > ?
           ORDER BY created_at ASC, token ASC
           LIMIT ?
         )`,
      )
      .bind(usernameKey, now, outstanding.n - CHALLENGE_OUTSTANDING_CAP + 1)
      .run();
  }

  // Generate a unique token (collisions are astronomically unlikely; retry anyway).
  let token = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = generateToken();
    const existing = await env.DB
      .prepare('SELECT token FROM verify_challenges WHERE token = ?')
      .bind(candidate)
      .first();
    if (!existing) {
      token = candidate;
      break;
    }
  }
  if (!token) {
    return jsonError('token_generation_failed', request, env, 500);
  }

  const expiresAt = now + CHALLENGE_TTL_MS;
  await env.DB
    .prepare(
      `INSERT INTO verify_challenges (token, username_key, pubkey_jwk, created_ip, created_at, expires_at, used_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`,
    )
    .bind(token, usernameKey, JSON.stringify(jwk), ip, now, expiresAt)
    .run();

  // Uniform shape whether or not the username exists (it was never checked).
  return json({ token, expiresAt }, request, env, 200);
}
