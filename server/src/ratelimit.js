// D1-backed rate-limit counters (ARCHITECTURE.md sections 5.2, 7, 9).
//
// Fixed-window counters keyed by bucket in the rate_counters table, plus a
// membership table for "N distinct usernames per hour" limits. Counters are
// best-effort under concurrency (read-then-write), which is fine for abuse
// resistance at this scale.

export const HOUR_MS = 60 * 60 * 1000;

// Documented limits (section 7 and 5.1 examples).
export const CHALLENGE_PER_IP_PER_HOUR = 30;
export const CHALLENGE_PER_USERNAME_PER_HOUR = 20; // retry cycles must not lock a real user out
export const CHALLENGE_OUTSTANDING_CAP = 3; // outstanding unused challenges per username
// The anonymous read tier matches the signed tier: a normal browsing minute (a
// few pages, each showing a dozen distinct reviewers) must never hit the cap,
// or the extension reads itself into a 429 throttle. Per-IP bounding is the
// abuse control, not a tight per-hour ceiling.
export const READ_ANON_PER_HOUR = 120;
export const READ_ANON_USERNAMES_PER_HOUR = 30;
export const READ_SIGNED_PER_HOUR = 120;
export const READ_SIGNED_USERNAMES_PER_HOUR = 30;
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
 */
export async function checkAndIncrement(db, bucket, now, limit, windowMs = HOUR_MS) {
  const ws = windowStart(now, windowMs);
  const row = await db
    .prepare('SELECT window_start, count FROM rate_counters WHERE bucket = ?')
    .bind(bucket)
    .first();

  if (!row || row.window_start !== ws) {
    await db
      .prepare(
        `INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, 1)
         ON CONFLICT(bucket) DO UPDATE SET window_start = excluded.window_start, count = 1`,
      )
      .bind(bucket, ws)
      .run();
    return { allowed: true, count: 1, retryAfter: retryAfterSeconds(now, windowMs) };
  }

  if (row.count >= limit) {
    return { allowed: false, count: row.count, retryAfter: retryAfterSeconds(now, windowMs) };
  }

  await db
    .prepare('UPDATE rate_counters SET count = count + 1 WHERE bucket = ?')
    .bind(bucket)
    .run();
  return { allowed: true, count: row.count + 1, retryAfter: retryAfterSeconds(now, windowMs) };
}

/**
 * Note that `key` read ratings of `usernameKey` during this hour.
 * Returns { allowed, distinct } - allowed is false when the username is new
 * and the distinct-username limit for this hour is already reached.
 */
export async function checkDistinctUsername(db, key, usernameKey, now, limit) {
  const hourStart = windowStart(now);
  const bucket = `ru:${key}:${hourStart}`;

  const seen = await db
    .prepare(
      'SELECT 1 FROM rate_reads_seen WHERE ip = ? AND username_key = ? AND hour_start = ?',
    )
    .bind(key, usernameKey, hourStart)
    .first();
  if (seen) return { allowed: true, distinct: null };

  const counter = await db
    .prepare('SELECT window_start, count FROM rate_counters WHERE bucket = ?')
    .bind(bucket)
    .first();
  const count = counter && counter.window_start === hourStart ? counter.count : 0;

  if (count >= limit) {
    return { allowed: false, distinct: count, retryAfter: retryAfterSeconds(now) };
  }

  await db
    .prepare('INSERT OR IGNORE INTO rate_reads_seen (ip, username_key, hour_start) VALUES (?, ?, ?)')
    .bind(key, usernameKey, hourStart)
    .run();
  await db
    .prepare(
      `INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT(bucket) DO UPDATE SET count = count + 1`,
    )
    .bind(bucket, hourStart)
    .run();
  return { allowed: true, distinct: count + 1, retryAfter: retryAfterSeconds(now) };
}

/**
 * Purge stale windows and membership rows (cron + defensive).
 * The window_start/hour_start indexes (migration 0008) keep both DELETEs
 * off a full table scan.
 */
export async function purgeRateLimits(db, now) {
  await db
    .prepare('DELETE FROM rate_counters WHERE window_start < ?')
    .bind(now - 2 * HOUR_MS)
    .run();
  await db
    .prepare('DELETE FROM rate_reads_seen WHERE hour_start < ?')
    .bind(now - HOUR_MS)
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
