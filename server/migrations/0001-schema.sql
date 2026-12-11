-- V2 server schema.
-- No cookies, passwords, Backloggd content or log ids are ever stored.
-- Ratings and devices are attached to users.id; a rename never moves or
-- deletes rows.

CREATE TABLE users (
  id            INTEGER PRIMARY KEY,
  username      TEXT,                      -- canonical display case (from profile)
  username_key  TEXT UNIQUE,               -- lower-case; NULL when unverified/renamed
  share_enabled INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL
);

CREATE TABLE devices (
  id           INTEGER PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id),
  device_id    TEXT NOT NULL UNIQUE,       -- globally unique (auth lookup by device)
  pubkey_jwk   TEXT NOT NULL,
  name         TEXT,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at   INTEGER
);

CREATE TABLE ratings (
  user_id    INTEGER NOT NULL REFERENCES users(id),
  game_id    TEXT NOT NULL CHECK (game_id GLOB '[0-9]*'),
  stars      REAL NOT NULL CHECK (stars = 0 OR (stars >= 0.25 AND stars <= 5)),
  updated_at INTEGER NOT NULL,             -- client time, clamped server-side
  received_at INTEGER NOT NULL,            -- server receive time (audit)
  device_id  TEXT NOT NULL,
  PRIMARY KEY (user_id, game_id)
);

CREATE TABLE verify_challenges (
  token        TEXT PRIMARY KEY,
  username_key TEXT NOT NULL,
  pubkey_jwk   TEXT NOT NULL,
  created_ip   TEXT,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  used_at      INTEGER
);
CREATE INDEX challenges_by_user ON verify_challenges(username_key, used_at);

CREATE TABLE nonces (
  device_id TEXT NOT NULL,
  nonce     TEXT NOT NULL,
  seen_at   INTEGER NOT NULL,
  PRIMARY KEY (device_id, nonce)
);
CREATE INDEX nonces_age ON nonces(seen_at);