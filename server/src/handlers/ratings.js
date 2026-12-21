// GET/POST/DELETE /v1/ratings* (ARCHITECTURE.md section 7).
//
// All three are signed and owner-scoped. Push semantics:
//   - clamped LWW: keep the greater updatedAt clamped to server receive time
//     (min(updatedAt, now)); ties broken by lexicographically greater deviceId
//   - idempotent push; batch cap 500 records; per-user cap 100,000 ratings
//   - game_id validated ^[0-9]{1,12}$; stars validated server-side
//   - DELETE writes a tombstone (stars = 0) and never removes the row
//   - GET supports cursor pagination and since=, filtering on received_at
//     (server receive time) so a clock-skewed peer cannot land outside the
//     since window; serverNow is returned so clients can anchor the next
//     since= on server time, and it degrades to a full pull when tombstone
//     retention may have expired

import { json, jsonError } from '../http.js';
import { parseJsonBody } from '../auth.js';
import { isValidGameId, isValidStars } from '../validation.js';
import {
  clampUpdatedAt,
  shouldFullPull,
} from '../lww.js';

export const BATCH_CAP = 500;
export const PAGE_CAP = 500;
export const USER_RATINGS_CAP = 100_000;

// Overlap applied backwards to a since= watermark so a push that committed
// after the previous pull's SELECT but before its serverNow is re-delivered
// instead of skipped forever (see handleGetRatings).
export const SINCE_OVERLAP_MS = 60_000;

/** Row shape returned to clients. */
function ratingRow(r) {
  return {
    gameId: r.game_id,
    stars: r.stars,
    updatedAt: r.updated_at,
    deviceId: r.device_id,
  };
}

export async function handleGetRatings(request, env, now, auth, query) {
  const userId = auth.device.user_id;
  const url = new URL(request.url);

  // since= parameter: full pull when retention may have expired.
  let since = null;
  const sinceRaw = url.searchParams.get('since');
  if (sinceRaw != null && sinceRaw !== '') {
    const parsed = Number(sinceRaw);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return jsonError('invalid_since', request, env, 400);
    }
    // A future since (skewed client clock) would hide every row until real
    // time catches up, so degrade to a full pull exactly like the retention
    // gap: clamping it to now would silently skip rows received between the
    // real last pull and that window.
    since = parsed > now ? null : parsed;
  }
  if (shouldFullPull(since, now)) since = null;

  // Cursor: the game_id of the last row of the previous page (ordered by
  // game_id ASC for a stable total order).
  const cursor = url.searchParams.get('cursor');
  if (cursor != null && cursor !== '' && !isValidGameId(cursor)) {
    return jsonError('invalid_cursor', request, env, 400);
  }

  const where = ['user_id = ?'];
  const params = [userId];
  if (cursor) {
    where.push('game_id > ?');
    params.push(cursor);
  }
  if (since != null) {
    // Server receive time, not the client-stamped updated_at: a peer with a
    // skewed clock cannot push a row outside the since window. The window is
    // overlapped backwards by SINCE_OVERLAP_MS: a push that started before
    // this pull's SELECT but committed after it lands with received_at below
    // the serverNow the client anchors its next since= on, and without the
    // overlap that row is skipped forever. Re-delivered rows are idempotent
    // under the client's LWW merge.
    where.push('received_at >= ?');
    params.push(Math.max(0, since - SINCE_OVERLAP_MS));
  }

  const rows = await env.DB
    .prepare(
      `SELECT game_id, stars, updated_at, device_id FROM ratings
       WHERE ${where.join(' AND ')}
       ORDER BY game_id ASC
       LIMIT ?`,
    )
    .bind(...params, PAGE_CAP + 1)
    .all();

  const more = rows.results.length > PAGE_CAP;
  const page = rows.results.slice(0, PAGE_CAP);
  return json(
    {
      ratings: page.map(ratingRow),
      cursor: more ? page[page.length - 1].game_id : null,
      more,
      serverNow: now,
    },
    request,
    env,
    200,
  );
}

// The WHERE is lwwWins in SQL: greater updated_at wins, an equal updated_at
// goes to the lexicographically greater device_id, and an equal pair is a
// no-op. It has to live in the statement. A prior SELECT plus an
// unconditional upsert lets two devices both read the old row and both
// write; the later write then lands even when it is the older record.
const APPLY_SQL = `INSERT INTO ratings (user_id, game_id, stars, updated_at, received_at, device_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, game_id) DO UPDATE SET
       stars = excluded.stars,
       updated_at = excluded.updated_at,
       received_at = excluded.received_at,
       device_id = excluded.device_id
     WHERE excluded.updated_at > ratings.updated_at
        OR (excluded.updated_at = ratings.updated_at
            AND excluded.device_id > ratings.device_id)
     RETURNING stars, updated_at, device_id`;

/**
 * Apply one validated record with clamped LWW, atomically, and read the
 * survivor back. Used by the single-record delete path, whose response
 * reports the surviving value. The push path runs the same statement for the
 * whole batch in one env.DB.batch() and counts outcomes from the statements'
 * RETURNING rows instead of reading survivors back per record.
 * Returns { outcome: 'written' } when this record is now the row, or
 * { outcome: 'stale', stars, updatedAt, deviceId } for the row that won.
 * A missing survivor (the row vanished between the guarded write and the
 * read) is reported as 'stale' with no row fields.
 */
async function applyRecord(db, userId, gameId, stars, clampedUpdatedAt, deviceId, now) {
  const written = await db.prepare(APPLY_SQL)
    .bind(userId, gameId, stars, clampedUpdatedAt, now, deviceId)
    .first();
  if (written) return { outcome: 'written' };

  // The upsert condition failed, so another row won. Read it back for the
  // caller; this read cannot change who won.
  const survivor = await db
    .prepare('SELECT stars, updated_at, device_id FROM ratings WHERE user_id = ? AND game_id = ?')
    .bind(userId, gameId)
    .first();
  if (!survivor) return { outcome: 'stale' };
  return {
    outcome: 'stale',
    stars: survivor.stars,
    updatedAt: survivor.updated_at,
    deviceId: survivor.device_id,
  };
}

export async function handlePostRatings(request, env, now, auth) {
  const userId = auth.device.user_id;
  const deviceId = auth.device.device_id;

  // The auth middleware already consumed the raw body for hashing; parse the
  // JSON from the exact signed bytes.
  const parsed = parseJsonBody(auth.rawBody);
  if (!parsed.ok) {
    return jsonError('invalid_json', request, env, 400);
  }
  const body = parsed.value;
  if (body == null || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError('invalid_body', request, env, 400);
  }
  const { ratings } = body;
  if (!Array.isArray(ratings)) {
    return jsonError('invalid_ratings', request, env, 400);
  }
  if (ratings.length > BATCH_CAP) {
    return jsonError('batch_too_large', request, env, 400, {
      cap: BATCH_CAP,
      received: ratings.length,
    });
  }

  // Unverified (renamed) accounts cannot push until they re-verify.
  // ratings_count is the per-user row count, maintained by the writes here
  // and by the cron's tombstone purge, so the cap never counts the corpus.
  const user = await env.DB
    .prepare('SELECT username_key, ratings_count FROM users WHERE id = ?')
    .bind(userId)
    .first();
  if (!user || user.username_key == null) {
    return jsonError('unverified_account', request, env, 403);
  }

  const rejected = [];
  let accepted = 0;
  let stale = 0;
  let newRows = 0;

  // Validate the whole batch first so the existence lookup below can be one
  // chunked query per 100 ids instead of one SELECT per record: a full
  // 500-record push would otherwise issue ~1000 D1 queries in one invocation,
  // against a per-invocation ceiling and a very long round-trip chain.
  const valid = [];
  for (const record of ratings) {
    if (record == null || typeof record !== 'object' || Array.isArray(record)) {
      rejected.push({ gameId: null, reason: 'invalid_record' });
      continue;
    }
    const { gameId, stars, updatedAt } = record;
    if (!isValidGameId(gameId)) {
      // Echo only what the client's String() round-trip can match: a raw
      // object would arrive as "[object Object]", never equal a queued key,
      // and the rejection would be silently treated as accepted. Strings
      // pass through; other primitives stringify (a numeric id still matches
      // its queued key); anything else echoes null.
      rejected.push({
        gameId:
          typeof gameId === 'string'
            ? gameId
            : gameId != null && typeof gameId !== 'object'
              ? String(gameId)
              : null,
        reason: 'invalid_game_id',
      });
      continue;
    }
    if (!isValidStars(stars)) {
      rejected.push({ gameId, reason: 'invalid_stars' });
      continue;
    }
    if (!Number.isInteger(updatedAt) || updatedAt <= 0) {
      rejected.push({ gameId, reason: 'invalid_updated_at' });
      continue;
    }
    valid.push({ gameId, stars, updatedAt });
  }

  // One chunked existence lookup for the batch's game ids (D1's bound-parameter
  // limit is 100), replacing the per-record SELECT.
  const existingIds = new Set();
  // 99 game ids plus the user id keeps each chunk at D1's 100 bound-parameter
  // ceiling exactly.
  for (let i = 0; i < valid.length; i += 99) {
    const chunk = valid.slice(i, i + 99);
    const rows = await env.DB
      .prepare(
        `SELECT game_id FROM ratings WHERE user_id = ? AND game_id IN (${chunk
          .map(() => '?')
          .join(', ')})`,
      )
      .bind(userId, ...chunk.map((r) => r.gameId))
      .all();
    for (const row of rows.results) existingIds.add(row.game_id);
  }

  // Per-user cap accounting: the maintained row count on the user row, read
  // only when this push can insert (a push that only updates existing games
  // can never grow the corpus).
  const needsCapCheck = valid.some((r) => !existingIds.has(r.gameId));
  const existingCount = user.ratings_count || 0;

  const seen = new Set();
  const statements = [];
  for (const { gameId, stars, updatedAt } of valid) {
    // Clamp to server receive time: a stolen device cannot stamp the future.
    const clamped = clampUpdatedAt(updatedAt, now);

    if (!existingIds.has(gameId) && !seen.has(gameId)) {
      if (needsCapCheck && existingCount + newRows >= USER_RATINGS_CAP) {
        rejected.push({ gameId, reason: 'user_cap' });
        continue;
      }
      newRows++;
    }
    seen.add(gameId);

    statements.push(
      env.DB.prepare(APPLY_SQL).bind(userId, gameId, stars, clamped, now, deviceId),
    );
  }

  // One batch for the whole write phase: the guarded upserts run in a single
  // transaction instead of one round-trip (and one transaction) per record,
  // which is what the free-tier ceiling punishes on a full 500-record push.
  // Each statement's RETURNING rows decide its outcome: a row came back means
  // this record is now the row ('written'); an empty result means the LWW
  // guard kept the existing value ('stale'). The push response only counts
  // outcomes, so the per-record survivor read-back the single-record path
  // needs is never made here. Statements run in order inside the batch, so a
  // repeated game_id in one push still sees the earlier record's write.
  // Keep the user row's count in the same transaction as the inserts, so a
  // failed push never leaves the count ahead of the corpus.
  const ratingStatementCount = statements.length;
  if (newRows > 0) {
    statements.push(
      env.DB
        .prepare('UPDATE users SET ratings_count = ratings_count + ? WHERE id = ?')
        .bind(newRows, userId),
    );
  }
  const results = statements.length ? await env.DB.batch(statements) : [];
  for (const result of results.slice(0, ratingStatementCount)) {
    // A statement that wrote reports one changed row (and its RETURNING row);
    // a statement whose LWW guard failed reports zero of both.
    const wrote = Boolean(
      result &&
        ((result.meta && result.meta.changes > 0) ||
          (Array.isArray(result.results) && result.results.length > 0)),
    );
    // accepted stays "valid record processed" (clients rely on it);
    // stale tells them the server kept an existing newer value instead.
    if (!wrote) stale++;
    accepted++;
  }

  // serverNow lets the client anchor its push clock reconciliation on the
  // server's exact receive time instead of falling back to the one-second HTTP
  // Date header (background/sync.js pushServerClock prefers this field).
  return json({ accepted, rejected, stale, serverNow: now }, request, env, 200);
}

export async function handleDeleteRating(request, env, now, auth, params) {
  const userId = auth.device.user_id;
  const deviceId = auth.device.device_id;
  const gameId = params.gameId;

  if (!isValidGameId(gameId)) {
    return jsonError('invalid_game_id', request, env, 400);
  }

  // Same guard as push: a renamed/unverified account must not mutate shared
  // state. A tombstone here is stamped updated_at = now, so it would win LWW
  // against every honest row and propagate to peers on their next pull.
  const user = await env.DB
    .prepare('SELECT username_key, ratings_count FROM users WHERE id = ?')
    .bind(userId)
    .first();
  if (!user || user.username_key == null) {
    return jsonError('unverified_account', request, env, 403);
  }

  // A tombstone for a game this user never had still costs a row: enforce the
  // same per-user cap as pushes so a signed device cannot create unbounded
  // tombstones past it.
  const existing = await env.DB
    .prepare('SELECT 1 FROM ratings WHERE user_id = ? AND game_id = ?')
    .bind(userId, gameId)
    .first();
  if (!existing && (user.ratings_count || 0) >= USER_RATINGS_CAP) {
    return jsonError('user_cap', request, env, 409);
  }

  // Tombstone: stars = 0, never removes the row (peers must see the clear).
  // Server-time updatedAt; the same guarded upsert applies, so a delete that
  // loses the tie (or lands behind a newer row) must not claim the row is 0.
  const clamped = clampUpdatedAt(now, now);
  const applied = await applyRecord(env.DB, userId, gameId, 0, clamped, deviceId, now);
  if (applied.outcome === 'written' && !existing) {
    // The tombstone added a row: keep the cap's row count in step.
    await env.DB
      .prepare('UPDATE users SET ratings_count = ratings_count + 1 WHERE id = ?')
      .bind(userId)
      .run();
  }
  const stars = applied.outcome === 'written' ? 0 : (applied.stars ?? null);

  // tombstoneWon tells the caller whether the delete actually took: a tombstone
  // that loses LWW (or lands behind a newer row) leaves the surviving value in
  // `stars` and reports false here, so the response never claims a clear that
  // did not stick.
  return json(
    { ok: true, gameId, stars, tombstoneWon: applied.outcome === 'written' },
    request,
    env,
    200,
  );
}
