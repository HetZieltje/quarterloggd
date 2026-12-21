// Route tests: the daily cron purge (ARCHITECTURE.md sections 5.3, 9).
// Expired challenges (used rows included: a used row always expires within
// 15 minutes), nonces older than 15 min, tombstones past retention and stale
// rate-limit windows are purged; fresh rows survive.
import { describe, it, expect, beforeEach } from 'vitest';

import { testEnv, adminReset, resetRateCounters } from './helpers/client.js';
import worker from '../../src/index.js';
import { NONCE_PURGE_MS, CHALLENGE_TTL_MS, TOMBSTONE_RETENTION_MS } from '../../src/lww.js';
import { HOUR_MS } from '../../src/ratelimit.js';

const DAY_MS = 24 * 60 * 60 * 1000;

beforeEach(async () => {
  await adminReset();
  await resetRateCounters();
});

async function seedChallenge(token, { expiresAt, usedAt }) {
  await testEnv.DB.prepare(
    `INSERT INTO verify_challenges (token, username_key, pubkey_jwk, created_ip, created_at, expires_at, used_at)
     VALUES (?, 'cron', '{}', 'test', ?, ?, ?)`,
  )
    .bind(token, Date.now(), expiresAt, usedAt)
    .run();
}

async function has(table, column, value) {
  const row = await testEnv.DB
    .prepare(`SELECT 1 FROM ${table} WHERE ${column} = ?`)
    .bind(value)
    .first();
  return Boolean(row);
}

describe('cron purge', () => {
  it('purges expired challenges, old nonces and stale rate windows', async () => {
    const now = Date.now();
    const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS;

    // Challenges. A used row leaves through the same expiry delete, because
    // its TTL is 15 minutes from issue.
    await seedChallenge('BQDQS-EXPIRED01', { expiresAt: now - 1000, usedAt: null });
    await seedChallenge('BQDQS-FRESH001', { expiresAt: now + CHALLENGE_TTL_MS, usedAt: null });
    await seedChallenge('BQDQS-USEDOLD1', { expiresAt: now - 1000, usedAt: now - DAY_MS - 1000 });
    await seedChallenge('BQDQS-USEDNEW1', { expiresAt: now + CHALLENGE_TTL_MS, usedAt: now - 1000 });

    // Nonces.
    await testEnv.DB.prepare(
      'INSERT INTO nonces (device_id, nonce, seen_at) VALUES (?, ?, ?)',
    )
      .bind('cron-dev', 'c'.repeat(32), now - NONCE_PURGE_MS - 1000)
      .run();
    await testEnv.DB.prepare(
      'INSERT INTO nonces (device_id, nonce, seen_at) VALUES (?, ?, ?)',
    )
      .bind('cron-dev', 'd'.repeat(32), now)
      .run();

    // Rate windows and membership rows.
    await testEnv.DB.prepare(
      'INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, 5)',
    )
      .bind(`cron-old:${hourStart - 3 * HOUR_MS}`, hourStart - 3 * HOUR_MS)
      .run();
    await testEnv.DB.prepare(
      'INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, 5)',
    )
      .bind(`cron-new:${hourStart}`, hourStart)
      .run();
    await testEnv.DB.prepare(
      'INSERT INTO rate_reads_seen (ip, username_key, hour_start) VALUES (?, ?, ?)',
    )
      .bind('cron-ip', 'cron-user', hourStart - 2 * HOUR_MS)
      .run();
    await testEnv.DB.prepare(
      'INSERT INTO rate_reads_seen (ip, username_key, hour_start) VALUES (?, ?, ?)',
    )
      .bind('cron-ip', 'cron-user2', hourStart)
      .run();

    // Run the cron handler directly.
    await worker.scheduled({}, testEnv, {});

    // Expired challenge gone; fresh unused challenge kept.
    expect(await has('verify_challenges', 'token', 'BQDQS-EXPIRED01')).toBe(false);
    expect(await has('verify_challenges', 'token', 'BQDQS-FRESH001')).toBe(true);
    // Used rows follow their expiry: the expired one is gone, the still-valid
    // one stays until its TTL passes.
    expect(await has('verify_challenges', 'token', 'BQDQS-USEDOLD1')).toBe(false);
    expect(await has('verify_challenges', 'token', 'BQDQS-USEDNEW1')).toBe(true);
    // Old nonce gone; fresh nonce kept.
    expect(await has('nonces', 'nonce', 'c'.repeat(32))).toBe(false);
    expect(await has('nonces', 'nonce', 'd'.repeat(32))).toBe(true);
    // Stale rate windows gone; current window kept.
    expect(await has('rate_counters', 'bucket', `cron-old:${hourStart - 3 * HOUR_MS}`)).toBe(false);
    expect(await has('rate_counters', 'bucket', `cron-new:${hourStart}`)).toBe(true);
    expect(await has('rate_reads_seen', 'username_key', 'cron-user')).toBe(false);
    expect(await has('rate_reads_seen', 'username_key', 'cron-user2')).toBe(true);
  });

  it('purges old tombstones and keeps the per-user row count in step', async () => {
    const now = Date.now();
    const user = await testEnv.DB
      .prepare(
        `INSERT INTO users (username, username_key, public_id, share_enabled, created_at, ratings_count)
         VALUES ('croncount', 'croncount', '${'a'.repeat(32)}', 1, ?, 2)`,
      )
      .bind(now)
      .run();
    const userId = user.meta.last_row_id;
    await testEnv.DB.prepare(
      `INSERT INTO ratings (user_id, game_id, stars, updated_at, received_at, device_id)
       VALUES (?, '1', 0, 1000, ?, 'dev'), (?, '2', 4, 1000, ?, 'dev')`,
    )
      .bind(userId, now - TOMBSTONE_RETENTION_MS - 1000, userId, now)
      .run();

    await worker.scheduled({}, testEnv, {});

    const rows = await testEnv.DB
      .prepare('SELECT game_id FROM ratings WHERE user_id = ? ORDER BY game_id')
      .bind(userId)
      .all();
    expect(rows.results.map((r) => r.game_id)).toEqual(['2']);
    const count = await testEnv.DB
      .prepare('SELECT ratings_count FROM users WHERE id = ?')
      .bind(userId)
      .first();
    expect(count.ratings_count).toBe(1);
  });
});
