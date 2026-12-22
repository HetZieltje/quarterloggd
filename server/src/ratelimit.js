// D1-backed rate-limit counters (ARCHITECTURE.md sections 5.2, 7, 9).
//
// Fixed-window counters keyed by bucket in the rate_counters table, plus a
// membership table for "N distinct usernames per hour" limits. The counter
// increment is a single upsert, so parallel requests cannot both read the old
// value and write the same +1.

export const HOUR_MS = 60 * 60 * 1000;

// Documented limits (section 7 and 5.1 examples).
export const CHALLENGE_PER_IP_PER_HOUR = 30;
export const CHALLENGE_PER_USERNAME_PER_HOUR = 20; // retry cycles must not lock a real user out
export const CHALLENGE_OUTSTANDING_CAP = 3; // outstanding unused challenges per username
// The anonymous read tier matches the signed tier's per-device budget: a
// normal browsing minute (a few pages, each showing a dozen distinct
// reviewers) must never hit the cap, or the extension reads itself into a
// 429 throttle. Per-IP bounding is the abuse control, not a tight per-hour
// ceiling.
export const READ_ANON_PER_HOUR = 120;
export const READ_ANON_USERNAMES_PER_HOUR = 30;
// Signed read tier: a device id is client-chosen, so the per-device limits
// alone let one IP mint unlimited device ids. The signed tier therefore gets
// a higher per-device budget (240/60) AND an explicit per-IP ceiling
// (READ_SIGNED_PER_IP_PER_HOUR) charged on every signed read.
export const READ_SIGNED_PER_HOUR = 240;
export const READ_SIGNED_USERNAMES_PER_HOUR = 60;
export const READ_SIGNED_PER_IP_PER_HOUR = 480;
export const DEVICE_REQUESTS_PER_HOUR = 600; // section 5.2 "per-device rate limits"
export const VERIFY_PER_IP_PER_HOUR = 60; // cheap per-IP cap on /v1/verify attempts
// Per-IP cap on signed-route requests, charged BEFORE the device lookup and
// ECDSA verify: a flood of well-formed device ids with random signatures
// otherwise forces both costs on every request.
export const SIGNED_PER_IP_PER_HOUR = 1200;
// Per-IP budget for verifies that reach the profile fetch, charged once per
// verify's outbound batch. Each verify is capped at fetcher.MAX_FETCHES_PER_VERIFY
// (6) fetches, so this bounds outbound Backloggd fetches at 120/hour/IP.
export const VERIFY_FETCH_BUDGET_PER_IP_PER_HOUR = 20;

/** Start of the fixed window containing `now`. */
export function windowStart(now, windowMs = HOUR_MS) {
  return Math.floor(now / windowMs) * windowMs;
}

/** Seconds until the current window ends (for Retry-After). */
export function retryAfterSeconds(now, windowMs = HOUR_MS) {
  return Math.max(1, Math.ceil((windowStart(now, windowMs) + windowMs - now) / 1000));
}

/**
 * Count one request against a bucket. Resets the counter when the window has
 * rolled over. Returns { allowed, count, retryAfter }.
 *
 * The window never moves backwards. A request that computed its window before
 * an hour boundary but runs after one that already opened the next window
 * would otherwise write the old window_start back and reset the new window's
 * count to 1, granting a fresh budget for every straddling request. A late
 * request instead over-counts the window that is already open: the safe
 * direction.
 */
export async function checkAndIncrement(db, bucket, now, limit, windowMs = HOUR_MS) {
  const ws = windowStart(now, windowMs);
  // One statement: the upsert increments the row in place, and the RETURNING
  // value is the count including this request, so two parallel requests are
  // serialized by the row instead of both acting on the same old count.
  const row = await db
    .prepare(
      `INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT(bucket) DO UPDATE SET
         count = CASE WHEN rate_counters.window_start < excluded.window_start
                      THEN 1 ELSE rate_counters.count + 1 END,
         window_start = MAX(rate_counters.window_start, excluded.window_start)
       RETURNING count`,
    )
    .bind(bucket, ws)
    .first();
  const count = row ? row.count : 1;
  return {
    allowed: count <= limit,
    count,
    retryAfter: retryAfterSeconds(now, windowMs),
  };
}

/**
 * Note that `key` read ratings of `usernameKey` during this hour.
 * Returns { allowed, distinct } - allowed is false when the username is new
 * and the distinct-username limit for this hour is already reached.
 */
export async function checkDistinctUsername(db, key, usernameKey, now, limit) {
  const hourStart = windowStart(now);
  const bucket = `ru:${key}:${hourStart}`;

  // Claim the (key, username, hour) marker FIRST: INSERT OR IGNORE lands for
  // exactly one of any concurrent first-asks (the primary key decides), so
  // racing requests cannot double-charge the distinct-username budget. Only
  // the request that lands the marker pays; a denied charge deletes the
  // marker again so "marker exists" keeps meaning "this key already paid".
  // A missing meta is treated as claimed - over-charging is the safe
  // direction.
  const marker = await db
    .prepare('INSERT OR IGNORE INTO rate_reads_seen (ip, username_key, hour_start) VALUES (?, ?, ?)')
    .bind(key, usernameKey, hourStart)
    .run();
  if (marker.meta && marker.meta.changes === 0) {
    return { allowed: true, distinct: null };
  }

  // Charge the counter atomically: the upsert's WHERE admits the increment
  // only while the stored count is still under the limit, so parallel
  // claimants are serialized by the row instead of both acting on the same
  // old count. The bucket embeds the hour, so the row's window_start always
  // equals hourStart once written. A rejected increment returns no row.
  const row = await db
    .prepare(
      `INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT(bucket) DO UPDATE SET count = count + 1
       WHERE rate_counters.count < ?
       RETURNING count`,
    )
    .bind(bucket, hourStart, limit)
    .first();
  if (!row) {
    // Over the limit: release the marker claim so "marker exists" keeps
    // meaning "this key already paid".
    await db
      .prepare('DELETE FROM rate_reads_seen WHERE ip = ? AND username_key = ? AND hour_start = ?')
      .bind(key, usernameKey, hourStart)
      .run();
    return { allowed: false, distinct: limit, retryAfter: retryAfterSeconds(now) };
  }
  return { allowed: true, distinct: row.count, retryAfter: retryAfterSeconds(now) };
}

/**
 * Purge stale windows and membership rows (cron + defensive).
 * The window_start/hour_start indexes (migration 0008) keep both DELETEs
 * off a full table scan.
 *
 * Each delete is bounded to `chunkRows`: one day of abuse can expire more
 * rows than the D1 Free daily rows-written budget, and an over-budget
 * statement fails and rolls back, purging nothing until the next run. The
 * rows left behind are already expired, so they cost storage only.
 */
export const RATE_LIMIT_PURGE_CHUNK = 20_000;

export async function purgeRateLimits(db, now, chunkRows = RATE_LIMIT_PURGE_CHUNK) {
  await db
    .prepare(
      `DELETE FROM rate_counters WHERE rowid IN (
         SELECT rowid FROM rate_counters WHERE window_start < ? LIMIT ?
       )`,
    )
    .bind(now - 2 * HOUR_MS, chunkRows)
    .run();
  await db
    .prepare(
      `DELETE FROM rate_reads_seen WHERE rowid IN (
         SELECT rowid FROM rate_reads_seen WHERE hour_start < ? LIMIT ?
       )`,
    )
    .bind(now - HOUR_MS, chunkRows)
    .run();
}

// Opportunistic cleanup between daily crons: a flood would otherwise keep a
// whole day of rate rows (and their membership rows) alive at once.
const PURGE_SAMPLE_RATE = 100;

/**
 * Purge stale rate rows on roughly one request in PURGE_SAMPLE_RATE.
 * Returns true when a purge ran (tests can inject a deterministic rand).
 */
export async function maybePurgeRateLimits(db, now, rand = Math.random) {
  if (rand() >= 1 / PURGE_SAMPLE_RATE) return false;
  await purgeRateLimits(db, now);
  return true;
}
