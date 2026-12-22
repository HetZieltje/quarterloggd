-- 0013: ratings_count maintained by triggers, plus read-path indexes.
--
-- users.ratings_count (0012) was kept in step by app-level increments in the
-- push batch, the delete path and the cron tombstone purge - three places
-- that could drift or be raced. AFTER INSERT/DELETE triggers make the count
-- atomic with the row write itself, so every path (push, tombstone, cron
-- purge, account delete, future writers) stays correct without app code.
-- An UPDATE that moves a row between users adjusts both sides.

CREATE TRIGGER IF NOT EXISTS ratings_count_insert
AFTER INSERT ON ratings
BEGIN
  UPDATE users SET ratings_count = ratings_count + 1 WHERE id = NEW.user_id;
END;

CREATE TRIGGER IF NOT EXISTS ratings_count_delete
AFTER DELETE ON ratings
BEGIN
  UPDATE users SET ratings_count = MAX(0, ratings_count - 1) WHERE id = OLD.user_id;
END;

CREATE TRIGGER IF NOT EXISTS ratings_count_user_update
AFTER UPDATE OF user_id ON ratings
BEGIN
  UPDATE users SET ratings_count = MAX(0, ratings_count - 1) WHERE id = OLD.user_id;
  UPDATE users SET ratings_count = ratings_count + 1 WHERE id = NEW.user_id;
END;

-- Read tier (GET /v1/users/{name}/ratings) filters stars != 0; the partial
-- index covers exactly the live corpus so tombstones never enter the scan.
CREATE INDEX IF NOT EXISTS ratings_live_by_user ON ratings(user_id, game_id) WHERE stars != 0;

-- Account delete matches verify_challenges by the devices' pubkey_jwk; the
-- column had no index (only username_key did).
CREATE INDEX IF NOT EXISTS verify_challenges_pubkey ON verify_challenges(pubkey_jwk);
