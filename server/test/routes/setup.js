// Applies the D1 migrations to the per-test-file isolated local database
// before each route test file runs. Miniflare (used by @cloudflare/vitest-plugin)
// does not apply migrations itself; wrangler does, outside the test pool.
//
// D1 exec() statement splitting is not comment-safe, so strip comments and
// run each statement individually via prepare().run(). None of the migration
// statements contain semicolons inside string literals, so splitting on ';'
// is safe here.
import { beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';

import schemaSql from '../../migrations/0001-schema.sql?raw';
import rateLimitsSql from '../../migrations/0002-rate-limits.sql?raw';
import anubisPowSql from '../../migrations/0003-anubis-pow.sql?raw';
import ratingsFloorSql from '../../migrations/0004-ratings-floor-half.sql?raw';
import publicIdSql from '../../migrations/0005-public-id-and-squat-guard.sql?raw';
import ratingsReceivedSql from '../../migrations/0006-ratings-received-at-index.sql?raw';
import ratingsTombstoneSql from '../../migrations/0007-ratings-tombstone-received-index.sql?raw';
import ratelimitPurgeSql from '../../migrations/0008-ratelimit-purge-index.sql?raw';
import siteUserIdSql from '../../migrations/0009-site-user-id.sql?raw';
import challengesExpirySql from '../../migrations/0010-challenges-by-expiry.sql?raw';
import ratingsGameIdSql from '../../migrations/0011-ratings-game-id-check.sql?raw';
import ratingsCountSql from '../../migrations/0012-user-ratings-count.sql?raw';

function splitStatements(sql) {
  return sql
    .replace(/--[^\n]*/g, '')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

beforeAll(async () => {
  for (const sql of [schemaSql, rateLimitsSql, anubisPowSql, ratingsFloorSql, publicIdSql, ratingsReceivedSql, ratingsTombstoneSql, ratelimitPurgeSql, siteUserIdSql, challengesExpirySql, ratingsGameIdSql, ratingsCountSql]) {
    for (const stmt of splitStatements(sql)) {
      await env.DB.prepare(stmt).run();
    }
  }
});