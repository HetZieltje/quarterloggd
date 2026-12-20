-- 0009: Backloggd numeric user id as the stable account anchor on users.
-- Nullable and deliberately not backfilled: older clients and signed-out
-- scrapes have no siteUserId and keep the username-key/device path. The
-- partial unique index lets many rows stay NULL while preventing two users
-- from claiming the same Backloggd id.
ALTER TABLE users ADD COLUMN site_user_id INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS users_site_user_id
  ON users(site_user_id) WHERE site_user_id IS NOT NULL;
