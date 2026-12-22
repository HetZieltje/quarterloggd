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

// The per-user row cap is enforced inside the write statements themselves
// (the cap subquery on users.ratings_count), so it cannot be raced by a
// concurrent push between a pre-check read and the batch commit. The count
// is maintained atomically by the ratings_count triggers (migration 0013),
// never by app-level increments.
const CAP_GUARD = `(SELECT ratings_count FROM users WHERE id = ?) < ${USER_RATINGS_CAP}`;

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

  // since= parameter: full pull when retention may have expired.
  let since = null;
  const sinceRaw = query.get('since');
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
  const cursor = query.get('cursor');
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
// INSERT ... ON CONFLICT DO UPDATE ... WHERE guards only the conflict-update
// path; a fresh insert is unconditional, so the per-user cap cannot live in
// that clause alone. One statement shape covers both paths atomically: the
// SELECT's WHERE admits the row when the corpus is under the cap OR the
// (user_id, game_id) row already exists (an update never grows the corpus,
// and ROW_EXISTS also lets a row a concurrent push just inserted reach the
// LWW update). The guard is evaluated per statement inside the batch, after
// earlier inserts' triggers have already bumped ratings_count.
// users.ratings_count is maintained by the ratings_count triggers, so the
// guarded count is always current inside the same transaction.
const ROW_EXISTS = `EXISTS (SELECT 1 FROM ratings WHERE user_id = ? AND game_id = ?)`;

const APPLY_SQL = `INSERT INTO ratings (user_id, game_id, stars, updated_at, received_at, device_id)
     SELECT ?, ?, ?, ?, ?, ?
     WHERE ${CAP_GUARD} OR ${ROW_EXISTS}
     ON CONFLICT(user_id, game_id) DO UPDATE SET
       stars = excluded.stars,
       updated_at = excluded.updated_at,
       received_at = excluded.received_at,
       device_id = excluded.device_id
     WHERE excluded.updated_at > ratings.updated_at
        OR (excluded.updated_at = ratings.updated_at
            AND excluded.device_id > ratings.device_id)
     RETURNING stars, updated_at, device_id`;

// Tombstone variant for DELETE /v1/ratings/{gameId}: same LWW guard plus the
// cap check for the fresh-tombstone case, folded into one statement so the
// cap cannot be raced between a pre-check read and the write. RETURNING
// emits the written row's stars so the caller can tell "wrote the tombstone"
// (stars 0) from "guard rejected" (no row).
const DELETE_APPLY_SQL = `INSERT INTO ratings (user_id, game_id, stars, updated_at, received_at, device_id)
     SELECT ?, ?, 0, ?, ?, ?
     WHERE ${CAP_GUARD} OR ${ROW_EXISTS}
     ON CONFLICT(user_id, game_id) DO UPDATE SET
       stars = 0,
       updated_at = excluded.updated_at,
       received_at = excluded.received_at,
       device_id = excluded.device_id
     WHERE excluded.updated_at > ratings.updated_at
        OR (excluded.updated_at = ratings.updated_at
            AND excluded.device_id > ratings.device_id)
     RETURNING stars`;

/**
 * Apply one validated record with clamped LWW, atomically, and read the
 * survivor back. Used by the single-record delete path, whose response
 * reports the surviving value. The push path runs the same statement for the
 * whole batch in one env.DB.batch() and counts outcomes from the statements'
 * RETURNING rows instead of reading survivors back per record.
 * Returns { outcome: 'written' } when this record is now the row,
 * { outcome: 'user_cap' } when the per-user cap guard rejected a fresh
 * tombstone, or { outcome: 'stale', stars, updatedAt, deviceId } for the row
 * that won. A missing survivor (the row vanished between the guarded write
 * and the read) is reported as 'stale' with no row fields.
 */
async function applyRecord(db, userId, gameId, clampedUpdatedAt, deviceId, now) {
  const written = await db.prepare(DELETE_APPLY_SQL)
    .bind(userId, gameId, clampedUpdatedAt, now, deviceId, userId, userId, gameId)
    .first();
  if (written) return { outcome: 'written' };

  // The write was rejected: either the LWW guard kept an existing row or the
  // cap guard blocked a fresh tombstone. Read the survivor back; this read
  // cannot change who won. No survivor + a full corpus is the user_cap case;
  // a missing survivor with room left is the vanished-row stale.
  const survivor = await db
    .prepare('SELECT stars, updated_at, device_id FROM ratings WHERE user_id = ? AND game_id = ?')
    .bind(userId, gameId)
    .first();
  if (!survivor) {
    const user = await db
      .prepare('SELECT ratings_count FROM users WHERE id = ?')
      .bind(userId)
      .first();
    if (user && (user.ratings_count || 0) >= USER_RATINGS_CAP) {
      return { outcome: 'user_cap' };
    }
    return { outcome: 'stale' };
  }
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
  // ratings_count is the per-user row count, maintained atomically by the
  // ratings_count triggers on every ratings write, so the cap never counts
  // the corpus and can never drift from it.
  const user = await env.DB
    .prepare('SELECT username_key FROM users WHERE id = ?')
    .bind(userId)
    .first();
  if (!user || user.username_key == null) {
    return jsonError('unverified_account', request, env, 403);
  }

  const rejected = [];
  let accepted = 0;
  let stale = 0;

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
  // limit is 100), replacing the per-record SELECT. It only selects the
  // statement SHAPE per record (insert-guarded vs update); the cap itself is
  // enforced inside the write statements, so this read can never be raced.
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

  const statements = [];
  // Per-statement bookkeeping, aligned with `statements`: whether the game
  // had no row at read time (a 0-row result then means user_cap rather than
  // LWW-stale, resolved by the survivor read below) and the gameId for
  // staleIds. Every record uses the same cap-guarded statement, so a
  // duplicated game_id in one push cannot slip an unconditional insert past
  // the cap.
  const statementMeta = [];
  for (const { gameId, stars, updatedAt } of valid) {
    // Clamp to server receive time: a stolen device cannot stamp the future.
    const clamped = clampUpdatedAt(updatedAt, now);

    statements.push(
      env.DB
        .prepare(APPLY_SQL)
        // Cap-guard user id, then the exists-check's (user_id, game_id).
        .bind(userId, gameId, stars, clamped, now, deviceId, userId, userId, gameId),
    );
    statementMeta.push({ gameId, isNew: !existingIds.has(gameId) });
  }

  // One batch for the whole write phase: the guarded upserts run in a single
  // transaction instead of one round-trip (and one transaction) per record,
  // which is what the free-tier ceiling punishes on a full 500-record push.
  // Each statement's RETURNING rows decide its outcome: a row came back means
  // this record is now the row ('written'); an empty result means a guard
  // rejected it - LWW-stale for an update-shaped statement, user_cap for a
  // fresh insert at the cap. The push response only counts outcomes (plus
  // staleIds for the exact games the LWW guard kept), so the per-record
  // survivor read-back the single-record path needs is never made here.
  // Statements run in order inside the batch, so a repeated game_id in one
  // push still sees the earlier record's write, and each insert's cap guard
  // observes the count left by the inserts before it.
  const results = statements.length ? await env.DB.batch(statements) : [];
  const staleIds = [];
  // Fresh inserts the batch refused: each is either at the cap or lost to a
  // concurrent insert of the same game. Resolved with one chunked existence
  // read after the loop, not one query per record: a full 500-record push at
  // the cap is exactly the state this guard exists for, and 500 follow-up
  // SELECTs would blow the per-invocation D1 query ceiling before the
  // rejections were ever reported.
  const capCandidates = [];
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    const meta = statementMeta[i];
    // A statement that wrote reports one changed row (and its RETURNING row);
    // a statement whose guard failed reports zero of both.
    const wrote = Boolean(
      result &&
        ((result.meta && result.meta.changes > 0) ||
          (Array.isArray(result.results) && result.results.length > 0)),
    );
    if (wrote) {
      accepted++;
      continue;
    }
    if (!meta.isNew) {
      // An update-shaped statement that wrote nothing is the LWW guard: the
      // server kept an existing newer value. accepted stays "valid record
      // processed" (clients rely on it), so a stale record counts there too;
      // stale/staleIds tell them the server kept the other value instead.
      stale++;
      staleIds.push(meta.gameId);
      accepted++;
      continue;
    }
    capCandidates.push(meta.gameId);
  }
  for (let i = 0; i < capCandidates.length; i += 99) {
    const chunk = capCandidates.slice(i, i + 99);
    const rows = await env.DB
      .prepare(
        `SELECT game_id FROM ratings WHERE user_id = ? AND game_id IN (${chunk
          .map(() => '?')
          .join(', ')})`,
      )
      .bind(userId, ...chunk)
      .all();
    const nowExisting = new Set(rows.results.map((row) => row.game_id));
    for (const gameId of chunk) {
      if (nowExisting.has(gameId)) {
        // A concurrent push inserted the same game between the existence read
        // above and this batch, so the conflict-update's LWW guard rejected
        // this record: the server kept the row that won.
        stale++;
        staleIds.push(gameId);
        accepted++;
        continue;
      }
      rejected.push({ gameId, reason: 'user_cap' });
    }
  }

  // serverNow lets the client anchor its push clock reconciliation on the
  // server's exact receive time instead of falling back to the one-second HTTP
  // Date header (background/sync.js pushServerClock prefers this field).
  // staleIds names the exact games the LWW guard kept, so a client can drop
  // just those local values instead of diffing the whole corpus.
  return json({ accepted, rejected, stale, staleIds, serverNow: now }, request, env, 200);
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
    .prepare('SELECT username_key FROM users WHERE id = ?')
    .bind(userId)
    .first();
  if (!user || user.username_key == null) {
    return jsonError('unverified_account', request, env, 403);
  }

  // Tombstone: stars = 0, never removes the row (peers must see the clear).
  // Server-time updatedAt; the same guarded upsert applies, so a delete that
  // loses the tie (or lands behind a newer row) must not claim the row is 0.
  // A tombstone for a game this user never had still costs a row: the same
  // per-user cap as pushes is enforced inside DELETE_APPLY_SQL itself, so a
  // concurrent push cannot race the count between a pre-check and the write.
  const clamped = clampUpdatedAt(now, now);
  const applied = await applyRecord(env.DB, userId, gameId, clamped, deviceId, now);
  if (applied.outcome === 'user_cap') {
    return jsonError('user_cap', request, env, 409);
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
