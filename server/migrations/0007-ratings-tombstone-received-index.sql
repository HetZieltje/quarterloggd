-- 0007: Partial index for the daily tombstone purge.
-- The cron deletes ratings WHERE stars = 0 AND received_at < ?. The only
-- receive-time index is ratings_by_user_received (user_id, received_at),
-- which cannot serve a predicate that has no user_id, so the purge walked
-- every ratings row, live ones included, and the D1 rows-read cost grew
-- with the whole table. A partial index on received_at over stars = 0
-- holds only tombstones, so the scan never touches a live row. The purge
-- statement is unchanged.

CREATE INDEX IF NOT EXISTS ratings_tombstones_received
  ON ratings(received_at) WHERE stars = 0;
