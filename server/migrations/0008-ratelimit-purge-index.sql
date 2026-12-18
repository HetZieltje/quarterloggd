-- 0008: Indexes for the rate-limit purges.
-- purgeRateLimits (daily cron plus ~1% of requests) deletes
--   rate_counters   WHERE window_start < ?
--   rate_reads_seen WHERE hour_start   < ?
-- Neither predicate column was indexed: rate_counters keys on bucket and
-- rate_reads_seen keys on (ip, username_key, hour_start), so hour_start is
-- not a key prefix. Every purge therefore scanned the whole table, and D1
-- rows-read grew with the unique IP/device/username rows an attacker
-- generates - exactly when it matters. Plain indexes let each DELETE seek
-- only the expired windows. The purge statements are unchanged.

CREATE INDEX IF NOT EXISTS rate_counters_window_start
  ON rate_counters(window_start);

CREATE INDEX IF NOT EXISTS rate_reads_seen_hour_start
  ON rate_reads_seen(hour_start);
