// Applies the D1 migrations to the per-test-file isolated local database
// before each route test file runs. Miniflare (used by @cloudflare/vitest-plugin)
// does not apply migrations itself; wrangler does, outside the test pool.
//
// D1 exec() statement splitting is not comment-safe, so strip comments and
// run each statement individually via prepare().run(). Semicolons inside
// trigger bodies (BEGIN ... END, migration 0013) must not split, so the
// splitter tracks BEGIN/END depth; no migration statement contains semicolons
// inside string literals.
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
import ratingsTriggersSql from '../../migrations/0013-ratings-count-triggers.sql?raw';
import ratingsCountRecountSql from '../../migrations/0014-ratings-count-recount.sql?raw';

function splitStatements(sql) {
  const cleaned = sql.replace(/--[^\n]*/g, '');
  const parts = [];
  let depth = 0;
  let last = 0;
  const re = /\b(BEGIN|END)\b|;/gi;
  let m;
  while ((m = re.exec(cleaned))) {
    if (m[0] === ';') {
      if (depth === 0) {
        parts.push(cleaned.slice(last, m.index));
        last = m.index + 1;
      }
      continue;
    }
    if (m[1].toUpperCase() === 'BEGIN') depth += 1;
    else depth = Math.max(0, depth - 1);
  }
  parts.push(cleaned.slice(last));
  return parts.map((s) => s.trim()).filter((s) => s.length > 0);
}

beforeAll(async () => {
  for (const sql of [schemaSql, rateLimitsSql, anubisPowSql, ratingsFloorSql, publicIdSql, ratingsReceivedSql, ratingsTombstoneSql, ratelimitPurgeSql, siteUserIdSql, challengesExpirySql, ratingsGameIdSql, ratingsCountSql, ratingsTriggersSql, ratingsCountRecountSql]) {
    for (const stmt of splitStatements(sql)) {
      await env.DB.prepare(stmt).run();
    }
  }
});