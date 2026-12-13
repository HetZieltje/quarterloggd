-- 0005: Immutable public_id anchor on users (immune to SQLite rowid reuse after
-- DELETE /v1/account) and an index on devices(user_id) for pubkey-continuity
-- checks, GET /v1/me, and DELETE /v1/account.
--
-- public_id is added nullable (SQLite cannot ADD COLUMN NOT NULL with a
-- non-constant randomblob expression, and keeping it nullable preserves
-- rollback safety if an older worker inserts without public_id). All existing
-- rows are backfilled immediately, and the unique index prevents duplicates.
ALTER TABLE users ADD COLUMN public_id TEXT;
UPDATE users SET public_id = lower(hex(randomblob(16))) WHERE public_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_public_id ON users(public_id);
CREATE INDEX IF NOT EXISTS devices_by_user ON devices(user_id);
