-- 0012: per-user rating row count on users.
-- The push cap check used SELECT COUNT(*) over the user's whole corpus on
-- every push (up to 100,000 rows read on D1 Free), even when the push could
-- only update games that already exist, and the delete path did the same for
-- a game with no row. The count is now maintained by the push batch, the
-- delete path and the cron tombstone purge, and read as one row.
ALTER TABLE users ADD COLUMN ratings_count INTEGER NOT NULL DEFAULT 0;

UPDATE users SET ratings_count = (
  SELECT COUNT(*) FROM ratings WHERE ratings.user_id = users.id
);
