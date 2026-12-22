-- 0011: canonical game ids only.
-- The API now rejects non-canonical numeric strings ("01" next to "1" stored
-- one game twice), but the old CHECK (game_id GLOB '[0-9]*') only required a
-- leading digit. Rebuild the table with a digits-only CHECK, normalize every
-- numeric id to its canonical decimal form and keep the LWW winner when two
-- rows collapse into one. The two ratings indexes from 0006/0007 are
-- recreated after the swap.
--
-- The copy normalizes through SQLite's integer cast, which reads the leading
-- digit run: "01" and "12abc" both land on their canonical decimal text. The
-- destination CHECK is therefore satisfied by every copied row, so a restored
-- or hand-edited database holding a legacy id the old CHECK allowed ("12abc"
-- passed GLOB '[0-9]*') cannot abort the migration halfway. An id with no
-- leading digit at all has no canonical form and is skipped rather than
-- folded into game 0 (what the integer cast of a non-numeric string yields);
-- such a row was never writable through the API. Same clamp-don't-abort policy
-- as 0004's legacy 0.25 floor.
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
           CAST(CAST(game_id AS INTEGER) AS TEXT) AS game_id,
           stars, updated_at, received_at, device_id,
           ROW_NUMBER() OVER (
             PARTITION BY user_id,
               CAST(CAST(game_id AS INTEGER) AS TEXT)
             ORDER BY updated_at DESC, device_id DESC, received_at DESC
           ) AS rn
    FROM ratings
    -- Filtered here, not after the ranking: a skipped row must not take its
    -- partition's rn = 1 slot and drop the canonical rows ranked below it.
    WHERE game_id GLOB '[0-9]*'
  ) WHERE rn = 1
  -- Evaluated once at statement start: a copy from a previous run yields no
  -- rows instead of re-inserting over the primary key.
  LIMIT (SELECT CASE WHEN EXISTS (SELECT 1 FROM ratings_new) THEN 0 ELSE -1 END);

ALTER TABLE ratings RENAME TO ratings_backup;

ALTER TABLE ratings_new RENAME TO ratings;

DROP TABLE ratings_backup;

CREATE INDEX IF NOT EXISTS ratings_by_user_received ON ratings(user_id, received_at);
CREATE INDEX IF NOT EXISTS ratings_tombstones_received ON ratings(received_at) WHERE stars = 0;
