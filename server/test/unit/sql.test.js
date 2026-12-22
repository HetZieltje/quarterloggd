// SQL behaviour the route suites cannot reach: the migration statements
// themselves (0011's legacy-id copy, 0014's recount) and the rate-limit
// statements as shipped, run against real SQLite through a D1-shaped adapter.
//
// node:sqlite needs Node >= 22.5; the suite skips itself below that.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null;
}
const skip = DatabaseSync ? false : 'node:sqlite needs Node 22.5+';

const readMigration = (name) =>
  readFileSync(new URL(`../../migrations/${name}`, import.meta.url), 'utf8');

/** Run a migration file's statements (none of these carry trigger bodies). */
function runMigration(db, name) {
  const sql = readMigration(name).replace(/--[^\n]*/g, '');
  for (const statement of sql.split(';')) {
    const trimmed = statement.trim();
    if (trimmed) db.prepare(trimmed).run();
  }
}

/** The D1 surface checkAndIncrement / purgeRateLimits use, over SQLite. */
function d1(db) {
  return {
    prepare(sql) {
      const statement = db.prepare(sql);
      return {
        bind(...params) {
          return {
            first: async () => statement.get(...params) ?? null,
            all: async () => ({ results: statement.all(...params) }),
            run: async () => ({ meta: { changes: Number(statement.run(...params).changes) } }),
          };
        },
      };
    },
  };
}

const LEGACY_RATINGS = `
  CREATE TABLE ratings (
    user_id     INTEGER NOT NULL REFERENCES users(id),
    game_id     TEXT NOT NULL CHECK (game_id GLOB '[0-9]*'),
    stars       REAL NOT NULL,
    updated_at  INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    device_id   TEXT NOT NULL,
    PRIMARY KEY (user_id, game_id)
  )`;

const USERS = `
  CREATE TABLE users (
    id           INTEGER PRIMARY KEY,
    username     TEXT,
    username_key TEXT UNIQUE,
    share_enabled INTEGER NOT NULL DEFAULT 1,
    created_at   INTEGER NOT NULL
  )`;

test('0011 copies a legacy game id that starts with a digit but is not all digits', { skip }, () => {
  const db = new DatabaseSync(':memory:');
  db.exec(USERS);
  db.exec(LEGACY_RATINGS);
  db.prepare('INSERT INTO users (id, username, username_key, share_enabled, created_at) VALUES (1, ?, ?, 1, 1)')
    .run('owner', 'owner');
  const seed = db.prepare(
    'INSERT INTO ratings (user_id, game_id, stars, updated_at, received_at, device_id) VALUES (1, ?, ?, ?, 1, ?)',
  );
  // "12abc" passed the old GLOB '[0-9]*' CHECK and is copied as-is by a
  // migration that keeps non-digit ids verbatim: the new CHECK then rejects it
  // and the migration stops half-applied.
  seed.run('1', 4, 100, 'a');
  seed.run('01', 5, 200, 'a');
  seed.run('12abc', 3, 50, 'b');

  // An id with no leading digit could never have passed that CHECK either, so
  // it only exists in a hand-edited database: seed it through an
  // unconstrained copy. It has no canonical form and must be skipped.
  db.exec('CREATE TABLE ratings_loose AS SELECT * FROM ratings');
  db.prepare(
    'INSERT INTO ratings_loose (user_id, game_id, stars, updated_at, received_at, device_id) VALUES (1, ?, 2, 60, 1, ?)',
  ).run('abc', 'c');
  db.exec('DROP TABLE ratings');
  db.exec('ALTER TABLE ratings_loose RENAME TO ratings');

  assert.doesNotThrow(() => runMigration(db, '0011-ratings-game-id-check.sql'));

  const rows = db
    .prepare('SELECT game_id, stars FROM ratings ORDER BY game_id')
    .all()
    .map((r) => [r.game_id, r.stars]);
  // "01" collapses onto "1" and the LWW winner (updated_at 200) survives;
  // "12abc" lands on its leading digit run; an id with no leading digit has no
  // canonical form and is skipped instead of becoming game 0.
  assert.deepEqual(rows, [
    ['1', 5],
    ['12', 3],
  ]);

  // The tightened CHECK is in place.
  assert.throws(() =>
    db.prepare('INSERT INTO ratings (user_id, game_id, stars, updated_at, received_at, device_id) VALUES (1, ?, 4, 1, 1, ?)')
      .run('13x', 'a'),
  );
});

test('0014 recounts users.ratings_count and is safe to repeat', { skip }, () => {
  const db = new DatabaseSync(':memory:');
  db.exec(USERS);
  db.exec('ALTER TABLE users ADD COLUMN ratings_count INTEGER NOT NULL DEFAULT 0');
  db.exec(LEGACY_RATINGS);
  db.prepare('INSERT INTO users (id, username, username_key, share_enabled, created_at, ratings_count) VALUES (1, ?, ?, 1, 1, 7)').run('a', 'a');
  const seed = db.prepare(
    'INSERT INTO ratings (user_id, game_id, stars, updated_at, received_at, device_id) VALUES (1, ?, 4, 1, 1, ?)',
  );
  seed.run('1', 'a');
  seed.run('2', 'a');
  seed.run('3', 'a');

  // The count drifted (7 against three rows): the 0012/0013 rollout window
  // double-counts or under-counts, and nothing else ever recomputes it.
  runMigration(db, '0014-ratings-count-recount.sql');
  assert.equal(db.prepare('SELECT ratings_count FROM users WHERE id = 1').get().ratings_count, 3);
  runMigration(db, '0014-ratings-count-recount.sql');
  assert.equal(db.prepare('SELECT ratings_count FROM users WHERE id = 1').get().ratings_count, 3);
});

test('the rate counter never moves its window backwards', { skip }, async () => {
  const { checkAndIncrement, HOUR_MS } = await import('../../src/ratelimit.js');
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE rate_counters (
      bucket       TEXT NOT NULL,
      window_start INTEGER NOT NULL,
      count        INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (bucket)
    )`);
  const d1db = d1(db);
  const bucket = 'unit:test';
  const w1 = 1_000 * HOUR_MS;
  const w2 = w1 + HOUR_MS;

  // The window rolls over: the new window starts at 1.
  assert.equal((await checkAndIncrement(d1db, bucket, w1, 600)).count, 1);
  assert.equal((await checkAndIncrement(d1db, bucket, w1 + 1000, 600)).count, 2);
  assert.equal((await checkAndIncrement(d1db, bucket, w2, 600)).count, 1);
  assert.equal(db.prepare('SELECT window_start FROM rate_counters').get().window_start, w2);

  // A request that computed w1 before the boundary but runs after the w2
  // request must not reset w2's counter or write w1 back as the window.
  const late = await checkAndIncrement(d1db, bucket, w1, 600);
  assert.equal(late.count, 2);
  const row = db.prepare('SELECT window_start, count FROM rate_counters').get();
  assert.equal(row.window_start, w2);
  assert.equal(row.count, 2);

  // The next real window still starts fresh.
  assert.equal((await checkAndIncrement(d1db, bucket, w2 + HOUR_MS, 600)).count, 1);
});

test('the rate-limit purge deletes in bounded chunks', { skip }, async () => {
  const { purgeRateLimits, HOUR_MS } = await import('../../src/ratelimit.js');
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE rate_counters (
      bucket       TEXT NOT NULL,
      window_start INTEGER NOT NULL,
      count        INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (bucket)
    );
    CREATE TABLE rate_reads_seen (
      ip           TEXT NOT NULL,
      username_key TEXT NOT NULL,
      hour_start   INTEGER NOT NULL,
      PRIMARY KEY (ip, username_key, hour_start)
    )`);
  const now = 100 * HOUR_MS;
  const seedCounter = db.prepare(
    'INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, 1)',
  );
  for (let i = 0; i < 5; i++) seedCounter.run(`old:${i}`, now - 3 * HOUR_MS);
  seedCounter.run('fresh', now);
  const seedSeen = db.prepare(
    'INSERT INTO rate_reads_seen (ip, username_key, hour_start) VALUES (?, ?, ?)',
  );
  for (let i = 0; i < 5; i++) seedSeen.run(`ip-${i}`, 'user', now - 2 * HOUR_MS);

  // One day of abuse can expire more rows than the free daily write budget;
  // an unbounded DELETE then fails and rolls back, purging nothing.
  await purgeRateLimits(d1(db), now, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rate_counters WHERE window_start < ?').get(now - 2 * HOUR_MS).n, 3);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM rate_counters WHERE bucket = 'fresh'").get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rate_reads_seen').get().n, 3);

  // Repeated runs drain the rest.
  await purgeRateLimits(d1(db), now, 2);
  await purgeRateLimits(d1(db), now, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rate_counters').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rate_reads_seen').get().n, 0);
});