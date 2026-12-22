// GET /v1/users/{username}/ratings - the anonymous read tier
// (ARCHITECTURE.md sections 5.4, 7).
//
// The service-worker fetch is covered by host permissions; CORS governs
// direct browser callers. No credentials. Limits: 120 reads/hour and 30
// distinct usernames/hour per IP for anonymous callers; signed devices get
// 240/60 per device plus a shared 480/hour per-IP ceiling, so a normal
// browsing minute never hits the cap while a device-id spray cannot bypass
// it. Returns 404-shaped emptiness when the target is
// unverified or has sharing off - the same shape for every denial reason so
// nothing leaks whether a user exists unregistered or has sharing off. The
// owner's own devices always see the full corpus regardless of share flag.
// No list or search endpoint exists; reads are per-username only, cursor
// paginated with a 500-rating page cap. The rating rows returned are the
// target's live corpus only - tombstones (stars = 0) are pull-protocol state
// and never leave the owner tier.

import { json, jsonError, clientIp } from '../http.js';
import { isValidUsername, isValidGameId } from '../validation.js';
import {
  checkAndIncrement,
  checkDistinctUsername,
  READ_ANON_PER_HOUR,
  READ_ANON_USERNAMES_PER_HOUR,
  READ_SIGNED_PER_HOUR,
  READ_SIGNED_USERNAMES_PER_HOUR,
  READ_SIGNED_PER_IP_PER_HOUR,
  retryAfterSeconds,
  windowStart,
} from '../ratelimit.js';
import { PAGE_CAP } from './ratings.js';

/** 404-shaped emptiness: identical body for missing / unverified / share-off. */
function empty404(request, env) {
  return json({ ratings: [], cursor: null, more: false }, request, env, 404);
}

export async function handleUserRatings(request, env, now, auth, params, query) {
  const username = params.username;
  if (!isValidUsername(username)) {
    return jsonError('invalid_username', request, env, 400);
  }
  const usernameKey = username.toLowerCase();

  // Cursor pagination, same scheme as the owner pull. Validate before any
  // rate-limit charge so a malformed cursor cannot burn the caller's budget,
  // and reuse isValidGameId so the read tier accepts exactly the canonical
  // ids the write tier stores (no "01" next to "1").
  const cursor = query.get('cursor');
  if (cursor != null && cursor !== '' && !isValidGameId(cursor)) {
    return jsonError('invalid_cursor', request, env, 400);
  }

  // Rate limits: signed devices get the higher tier; anonymous uses the IP.
  const signed = auth != null && auth.ok;
  const ipKey = clientIp(request);
  // Keys are prefixed by caller kind: a device_id may legitimately be the
  // literal 'unknown' (or collide with an IP string), and the anonymous
  // 'unknown' IP bucket must never merge with a device's bucket.
  const readKey = signed ? `dev:${auth.device.device_id}` : `ip:${ipKey}`;
  const readLimit = signed ? READ_SIGNED_PER_HOUR : READ_ANON_PER_HOUR;
  const userLimit = signed
    ? READ_SIGNED_USERNAMES_PER_HOUR
    : READ_ANON_USERNAMES_PER_HOUR;

  const hourStart = windowStart(now);
  // Signed reads additionally share a per-IP ceiling: device ids are
  // client-chosen, so without it one IP could mint unlimited device ids and
  // bypass every per-device limit on this tier.
  if (signed) {
    const perIp = await checkAndIncrement(
      env.DB,
      `rip:${ipKey}:${hourStart}`,
      now,
      READ_SIGNED_PER_IP_PER_HOUR,
    );
    if (!perIp.allowed) {
      return jsonError('too_many_reads', request, env, 429, {
        retryAfterSeconds: perIp.retryAfter,
      }, {
        'retry-after': String(perIp.retryAfter),
      });
    }
  }
  const reads = await checkAndIncrement(env.DB, `r:${readKey}:${hourStart}`, now, readLimit);
  if (!reads.allowed) {
    return jsonError('too_many_reads', request, env, 429, {
      retryAfterSeconds: reads.retryAfter,
    }, {
      'retry-after': String(reads.retryAfter),
    });
  }
  const distinct = await checkDistinctUsername(env.DB, readKey, usernameKey, now, userLimit);
  if (!distinct.allowed) {
    const retryAfter = distinct.retryAfter || retryAfterSeconds(now);
    return jsonError('too_many_usernames', request, env, 429, {
      retryAfterSeconds: retryAfter,
    }, {
      'retry-after': String(retryAfter),
    });
  }

  // Target lookup by username_key. Unverified users have username_key NULL
  // and therefore never match here.
  let target = await env.DB
    .prepare('SELECT id, public_id, site_user_id, share_enabled FROM users WHERE username_key = ?')
    .bind(usernameKey)
    .first();

  let isOwner = Boolean(signed && target && auth.device.user_id === target.id);

  // A renamed (unverified) owner has username_key NULL, so the lookup above
  // misses them and even the owner gets the 404 shape. Resolve the signed
  // device's own row when they address themselves by a name they still carry.
  if (!target && signed) {
    const own = await env.DB
      .prepare('SELECT id, public_id, site_user_id, username, username_key, share_enabled FROM users WHERE id = ?')
      .bind(auth.device.user_id)
      .first();
    if (
      own &&
      (own.username_key === usernameKey ||
        String(own.username || '').toLowerCase() === usernameKey)
    ) {
      target = own;
      isOwner = true;
    }
  }

  if (!target || (!isOwner && target.share_enabled !== 1)) {
    return empty404(request, env);
  }

  // Live ratings only (stars != 0 hides tombstones, which are pull-only
  // state): the PK (user_id, game_id) already serves this ordered scan, and
  // device_id is deliberately not selected - it is owner-only provenance.
  const where = ['user_id = ?', 'stars != 0'];
  const queryParams = [target.id];
  if (cursor) {
    where.push('game_id > ?');
    queryParams.push(cursor);
  }

  const rows = await env.DB
    .prepare(
      `SELECT game_id, stars, updated_at FROM ratings
       WHERE ${where.join(' AND ')}
       ORDER BY game_id ASC
       LIMIT ?`,
    )
    .bind(...queryParams, PAGE_CAP + 1)
    .all();

  const more = rows.results.length > PAGE_CAP;
  const page = rows.results.slice(0, PAGE_CAP);
  // userId + publicId let the extension key its profile cache on the
  // resolved identity, so a renamed or reused username (including SQLite
  // rowid reuse after account deletion) cannot inherit another id's
  // cached ratings. siteUserId is included only when set so older clients
  // and unanchored users keep the previous response shape. Deliberately
  // absent from empty404: that shape must not leak whether a hidden/unknown
  // user exists.
  return json(
    {
      userId: target.id,
      publicId: target.public_id || null,
      ...(target.site_user_id != null ? { siteUserId: target.site_user_id } : {}),
      ratings: page.map((r) => ({
        gameId: r.game_id,
        stars: r.stars,
        updatedAt: r.updated_at,
      })),
      cursor: more ? page[page.length - 1].game_id : null,
      more,
    },
    request,
    env,
    200,
  );
}
