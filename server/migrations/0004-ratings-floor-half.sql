-- 2.5.13: the minimum rating is 0.5, not 0.25. 0.25 stopped being a product
-- value in v1.8.0 (the client floors at 0.5), so the server, sync, import and
-- export paths now agree with it and the CHECK constraint matches.
-- SQLite cannot alter a CHECK, so this is the standard recreate: new table,
-- copy every row, drop the old one, rename. The ratings table has no separate
-- index or trigger - the composite primary key is re-declared below and is
-- the whole of its structure. No data migration is needed: no stored row is
-- below 0.5 (the production table's minimum is 0.75).

CREATE TABLE ratings_new (
  user_id    INTEGER NOT NULL REFERENCES users(id),
  game_id    TEXT NOT NULL CHECK (game_id GLOB '[0-9]*'),
  stars      REAL NOT NULL CHECK (stars = 0 OR (stars >= 0.5 AND stars <= 5)),
  updated_at INTEGER NOT NULL,             -- client time, clamped server-side
  received_at INTEGER NOT NULL,            -- server receive time (audit)
  device_id  TEXT NOT NULL,
  PRIMARY KEY (user_id, game_id)
);

INSERT INTO ratings_new (user_id, game_id, stars, updated_at, received_at, device_id)
  SELECT user_id, game_id, stars, updated_at, received_at, device_id FROM ratings;

DROP TABLE ratings;

ALTER TABLE ratings_new RENAME TO ratings;
