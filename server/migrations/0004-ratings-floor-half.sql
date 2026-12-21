-- 2.5.13: the minimum rating is 0.5, not 0.25. 0.25 stopped being a product
-- value in v1.8.0 (the client floors at 0.5), so the server, sync, import and
-- export paths now agree with it and the CHECK constraint matches.
-- SQLite cannot alter a CHECK, so this is the standard recreate: new table,
-- copy every row, swap, rename. No data migration is needed: no stored row is
-- below 0.5 (the production table's minimum is 0.75).
--
-- Retry safety (D1 rejects explicit BEGIN/COMMIT): every step detects the
-- state a previous run left. The old table is renamed to ratings_backup and
-- dropped only after the swap, the copy is skipped when ratings_new already
-- holds rows, and a re-created empty ratings table lets a retry finish when a
-- previous run had already dropped it (ratings_new is then the complete copy,
-- because the copy runs before the rename).

DROP TABLE IF EXISTS ratings_backup;

-- No-op in the normal case (the old table keeps its schema). Only recreates a
-- table a previous run dropped, so the statements below always have a source.
CREATE TABLE IF NOT EXISTS ratings (
  user_id    INTEGER NOT NULL REFERENCES users(id),
  game_id    TEXT NOT NULL,
  stars      REAL NOT NULL,
  updated_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  device_id  TEXT NOT NULL,
  PRIMARY KEY (user_id, game_id)
);

CREATE TABLE IF NOT EXISTS ratings_new (
  user_id    INTEGER NOT NULL REFERENCES users(id),
  game_id    TEXT NOT NULL CHECK (game_id GLOB '[0-9]*'),
  stars      REAL NOT NULL CHECK (stars = 0 OR (stars >= 0.5 AND stars <= 5)),
  updated_at INTEGER NOT NULL,             -- client time, clamped server-side
  received_at INTEGER NOT NULL,           -- server receive time (audit)
  device_id  TEXT NOT NULL,
  PRIMARY KEY (user_id, game_id)
);

-- Clamp the legacy 0.25 floor instead of aborting on it: a dev or restored
-- database that ever stored 0.25 would otherwise violate the new CHECK and
-- leave the migration half-applied. 0 stays a tombstone; only the sub-0.5
-- non-zero values are lifted to the new minimum. Copy once: rows already in
-- ratings_new came from a previous run and may be the only copy. The LIMIT is
-- evaluated once at statement start, so an existing copy yields zero rows
-- instead of re-inserting over the primary key.
INSERT INTO ratings_new (user_id, game_id, stars, updated_at, received_at, device_id)
  SELECT user_id, game_id,
    CASE WHEN stars > 0 AND stars < 0.5 THEN 0.5 ELSE stars END,
    updated_at, received_at, device_id
  FROM ratings
  LIMIT (SELECT CASE WHEN EXISTS (SELECT 1 FROM ratings_new) THEN 0 ELSE -1 END);

ALTER TABLE ratings RENAME TO ratings_backup;

ALTER TABLE ratings_new RENAME TO ratings;

DROP TABLE ratings_backup;
