// Worker entry point (ARCHITECTURE.md sections 9 and 10 Phase A).
//
// fetch:    the router (all /v1 endpoints).
// scheduled: the daily cron stub - purges expired challenges, used challenge
//            rows older than 24 h, nonces older than 15 min, tombstones past
//            their 90-day retention, and stale rate-limit windows (section 9).

import { route } from './router.js';
import { purgeRateLimits } from './ratelimit.js';
import { NONCE_PURGE_MS, TOMBSTONE_RETENTION_MS } from './lww.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export async function runCron(env, now) {
  const db = env.DB;
  // Expired challenges (TTL passed, never used).
  await db.prepare('DELETE FROM verify_challenges WHERE expires_at < ?').bind(now).run();
  // Used challenge rows older than 24 h (section 5.3: purged within 24 h).
  await db
    .prepare('DELETE FROM verify_challenges WHERE used_at IS NOT NULL AND used_at < ?')
    .bind(now - DAY_MS)
    .run();
  // Nonces older than 15 min (the auth middleware also purges per request).
  await db
    .prepare('DELETE FROM nonces WHERE seen_at < ?')
    .bind(now - NONCE_PURGE_MS)
    .run();
  // Tombstones past the documented 90-day retention. A device that has not
  // pulled within retention degrades to a full pull (lww.js shouldFullPull),
  // so the delete can never be missed by an in-retention peer. received_at,
  // not updated_at: retention runs from when the server accepted the delete.
  // The partial index ratings_tombstones_received (migration 0007) covers
  // this predicate, so the scan stays on stars = 0 rows.
  await db
    .prepare('DELETE FROM ratings WHERE stars = 0 AND received_at < ?')
    .bind(now - TOMBSTONE_RETENTION_MS)
    .run();
  // Stale rate-limit windows and membership rows.
  await purgeRateLimits(db, now);
}

export default {
  async fetch(request, env, ctx) {
    return route(request, env, ctx);
  },

  async scheduled(controller, env, ctx) {
    const now = Date.now();
    await runCron(env, now);
    // Structured log without usernames where avoidable (section 9).
    console.log(JSON.stringify({ event: 'cron_purge', at: new Date(now).toISOString() }));
  },
};