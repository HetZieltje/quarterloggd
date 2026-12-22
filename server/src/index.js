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

// Rows each purge delete may remove in one run. D1 Free allows 100,000 rows
// written per day, and a ratings delete also writes the users row through the
// 0013 trigger, so an unbounded purge of a day's abuse backlog could exceed
// the budget, fail and roll the whole batch back - purging nothing and leaving
// the storage growth in place until the next run. Bounding each delete leaves
// the rest for the next run: every one of these rows is already expired, so
// keeping it costs storage only, never correctness (an expired challenge is
// still rejected, a stale rate window is never read again, and a tombstone
// that outlives retention only makes an in-retention peer's pull bigger).
export const CHALLENGE_PURGE_CHUNK = 20_000;
export const NONCE_PURGE_CHUNK = 20_000;
// The ratings delete writes two rows per tombstone (the delete trigger), so
// its chunk is half the others.
export const TOMBSTONE_PURGE_CHUNK = 10_000;

export async function runCron(env, now) {
  const db = env.DB;
  const tombstoneCutoff = now - TOMBSTONE_RETENTION_MS;
  // The deletes run as one batch: a failure rolls the whole purge back
  // instead of aborting the chain halfway through.
  await db.batch([
    // Expired challenges: the TTL delete also removes used rows, which always
    // expire within 15 minutes of issuance. A used_at predicate would only
    // match fabricated rows and scan without an index.
    db.prepare('DELETE FROM verify_challenges WHERE rowid IN (SELECT rowid FROM verify_challenges WHERE expires_at < ? LIMIT ?)')
      .bind(now, CHALLENGE_PURGE_CHUNK),
    // Tombstones past the documented 90-day retention. A device that has not
    // pulled within retention degrades to a full pull (lww.js shouldFullPull),
    // so the delete can never be missed by an in-retention peer. received_at,
    // not updated_at: retention runs from when the server accepted the delete.
    // The partial index ratings_tombstones_received (migration 0007) covers
    // this predicate, so the scan stays on stars = 0 rows. The ratings_count
    // triggers (migration 0013) decrement users.ratings_count for each row
    // deleted here, so no manual count fix-up runs.
    db.prepare('DELETE FROM ratings WHERE rowid IN (SELECT rowid FROM ratings WHERE stars = 0 AND received_at < ? LIMIT ?)')
      .bind(tombstoneCutoff, TOMBSTONE_PURGE_CHUNK),
    // Nonces older than 15 min; the only purge site (auth no longer deletes
    // per request).
    db.prepare('DELETE FROM nonces WHERE rowid IN (SELECT rowid FROM nonces WHERE seen_at < ? LIMIT ?)')
      .bind(now - NONCE_PURGE_MS, NONCE_PURGE_CHUNK),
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