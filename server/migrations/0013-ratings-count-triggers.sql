-- 0013: ratings_count maintained by triggers, plus read-path indexes.
--
-- users.ratings_count (0012) was kept in step by app-level increments in the
-- push batch, the delete path and the cron tombstone purge - three places
-- that could drift or be raced. AFTER INSERT/DELETE triggers make the count
-- atomic with the row write itself, so every path (push, tombstone, cron
-- purge, account delete, future writers) stays correct without app code.
-- An UPDATE that moves a row between users adjusts both sides.
--
-- Rollout order: the worker that stopped doing app-level count updates ships
-- in the same release as this migration, and the two cannot be ordered so
-- that neither window is wrong - with the triggers live while the old worker
-- still increments, a new row is counted twice, and with the new worker live
-- while the triggers are missing, nothing counts at all. Migration 0014 is
-- the recount that runs AFTER the worker deploy and repairs whatever the
-- overlap window did to the count. Apply it last, and re-run it whenever the
-- two sides are suspected to have diverged: it is a plain recount and safe to
-- repeat.
--
-- Write cost: every ratings row write now also writes its users row. A
-- full-corpus operation pays for it - deleting a 100,000-row account writes
-- 200,000 rows, and a large tombstone purge writes two per tombstone - which
-- is why the cron purge deletes in bounded chunks (src/index.js) instead of
-- draining the whole table in one run.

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
