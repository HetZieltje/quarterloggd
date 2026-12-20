-- 0010: Index for the verify_challenges expiry purge and active-challenge filter.
-- The daily cron deletes verify_challenges WHERE expires_at < ? and challenge
-- issuance filters expires_at > ?. Only challenges_by_user(username_key, used_at)
-- exists, so the cron delete scans the whole table.

CREATE INDEX IF NOT EXISTS challenges_by_expiry
  ON verify_challenges(expires_at);
