// Worker entry point (ARCHITECTURE.md sections 9 and 10 Phase A).
//
// fetch:    the router (all /v1 endpoints).
// scheduled: the daily cron stub - purges expired challenges, nonces older
//            than 15 min, tombstones past their 90-day retention, and stale
//            rate-limit windows (section 9). A used challenge row always has
//            expires_at <= used_at + 15 min, so the expiry delete already
//            covers it: no separate used-at purge exists.

import { route } from './router.js';
import { purgeRateLimits } from './ratelimit.js';
import { NONCE_PURGE_MS, TOMBSTONE_RETENTION_MS } from './lww.js';

export async function runCron(env, now) {
  const db = env.DB;
  const tombstoneCutoff = now - TOMBSTONE_RETENTION_MS;
  // The deletes run as one batch: a failure rolls the whole purge back
  // instead of aborting the chain halfway through.
  await db.batch([
    // Expired challenges: the TTL delete also removes used rows, which always
    // expire within 15 minutes of issuance. A used_at predicate would only
    // match fabricated rows and scan without an index.
    db.prepare('DELETE FROM verify_challenges WHERE expires_at < ?').bind(now),
    // Keep the per-user row count in step with the tombstone purge below:
    // subtract exactly the rows about to be deleted, for the affected users.
    db
      .prepare(
        `UPDATE users SET ratings_count = MAX(0, ratings_count - (
           SELECT COUNT(*) FROM ratings
           WHERE ratings.user_id = users.id AND stars = 0 AND received_at < ?))
         WHERE id IN (SELECT user_id FROM ratings WHERE stars = 0 AND received_at < ?)`,
      )
      .bind(tombstoneCutoff, tombstoneCutoff),
    // Tombstones past the documented 90-day retention. A device that has not
    // pulled within retention degrades to a full pull (lww.js shouldFullPull),
    // so the delete can never be missed by an in-retention peer. received_at,
    // not updated_at: retention runs from when the server accepted the delete.
    // The partial index ratings_tombstones_received (migration 0007) covers
    // this predicate, so the scan stays on stars = 0 rows.
    db.prepare('DELETE FROM ratings WHERE stars = 0 AND received_at < ?').bind(tombstoneCutoff),
    // Nonces older than 15 min (the auth middleware also purges per request).
    db.prepare('DELETE FROM nonces WHERE seen_at < ?').bind(now - NONCE_PURGE_MS),
  ]);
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