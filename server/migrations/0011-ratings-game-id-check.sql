-- 0011: canonical game ids only.
-- The API now rejects non-canonical numeric strings ("01" next to "1" stored
-- one game twice), but the old CHECK (game_id GLOB '[0-9]*') only required a
-- leading digit. Rebuild the table with a digits-only CHECK, normalize every
-- numeric id to its canonical decimal form and keep the LWW winner when two
-- rows collapse into one. The two ratings indexes from 0006/0007 are
-- recreated after the swap.
--
-- Retry safety (D1 rejects explicit BEGIN/COMMIT): same pattern as 0004 - the
-- old table becomes ratings_backup, the copy is skipped when ratings_new
-- already holds rows, and CREATE ... IF NOT EXISTS lets every step re-run.

DROP TABLE IF EXISTS ratings_backup;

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
  game_id    TEXT NOT NULL CHECK (game_id GLOB '[0-9]*' AND game_id NOT GLOB '*[^0-9]*'),
  stars      REAL NOT NULL CHECK (stars = 0 OR (stars >= 0.5 AND stars <= 5)),
  updated_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  device_id  TEXT NOT NULL,
  PRIMARY KEY (user_id, game_id)
);

INSERT INTO ratings_new (user_id, game_id, stars, updated_at, received_at, device_id)
  SELECT user_id, game_id, stars, updated_at, received_at, device_id FROM (
    SELECT user_id,
           CASE WHEN game_id NOT GLOB '*[^0-9]*'
                THEN CAST(CAST(game_id AS INTEGER) AS TEXT)
                ELSE game_id END AS game_id,
           stars, updated_at, received_at, device_id,
           ROW_NUMBER() OVER (
             PARTITION BY user_id,
               CASE WHEN game_id NOT GLOB '*[^0-9]*'
                    THEN CAST(CAST(game_id AS INTEGER) AS TEXT)
                    ELSE game_id END
             ORDER BY updated_at DESC, device_id DESC, received_at DESC
           ) AS rn
    FROM ratings
  ) WHERE rn = 1
  -- Evaluated once at statement start: a copy from a previous run yields no
  -- rows instead of re-inserting over the primary key.
  LIMIT (SELECT CASE WHEN EXISTS (SELECT 1 FROM ratings_new) THEN 0 ELSE -1 END);

ALTER TABLE ratings RENAME TO ratings_backup;

ALTER TABLE ratings_new RENAME TO ratings;

DROP TABLE ratings_backup;

CREATE INDEX IF NOT EXISTS ratings_by_user_received ON ratings(user_id, received_at);
CREATE INDEX IF NOT EXISTS ratings_tombstones_received ON ratings(received_at) WHERE stars = 0;
