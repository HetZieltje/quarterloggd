// Unit tests: clamped LWW merge and retention rules (sections 7, 11).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  clampUpdatedAt,
  lwwWins,
  shouldFullPull,
  TOMBSTONE_RETENTION_MS,
  CLOCK_WINDOW_MS,
  NONCE_PURGE_MS,
  CHALLENGE_TTL_MS,
} from '../../src/lww.js';

test('clampUpdatedAt takes min(updatedAt, now)', () => {
  assert.equal(clampUpdatedAt(1000, 2000), 1000); // past stamp survives
  assert.equal(clampUpdatedAt(3000, 2000), 2000); // future stamp clamped
  assert.equal(clampUpdatedAt(2000, 2000), 2000); // equal stays
});

test('future-stamped push is clamped and cannot override newer honest values', () => {
  const now = 1_700_000_000_000;
  const malicious = { updatedAt: clampUpdatedAt(now + 10 * 86_400_000, now), deviceId: 'zz-dev' };
  assert.equal(malicious.updatedAt, now); // clamped to receive time

  const honest = { updatedAt: now - 1000, deviceId: 'aa-dev' };
  // Malicious device clamped to now still wins over an older honest write.
  assert.equal(lwwWins(malicious, honest), true);
  // But once the honest device writes at now too, the tie goes to deviceId...
  const honestAtNow = { updatedAt: now, deviceId: 'zz-dev' };
  assert.equal(lwwWins(honestAtNow, malicious), false); // equal ts, equal deviceId -> no win
  // ...and a lexicographically greater deviceId wins the tie.
  assert.equal(lwwWins({ updatedAt: now, deviceId: 'zz-dev' }, { updatedAt: now, deviceId: 'aa-dev' }), true);
  assert.equal(lwwWins({ updatedAt: now, deviceId: 'aa-dev' }, { updatedAt: now, deviceId: 'zz-dev' }), false);
});

test('lwwWins: greater updatedAt wins regardless of deviceId', () => {
  const existing = { updatedAt: 100, deviceId: 'zz-zzz' };
  assert.equal(lwwWins({ updatedAt: 101, deviceId: 'aaa' }, existing), true);
  assert.equal(lwwWins({ updatedAt: 99, deviceId: 'aaa' }, existing), false);
});

test('lwwWins: tie broken by lexicographically greater deviceId', () => {
  const existing = { updatedAt: 100, deviceId: 'dev-b' };
  assert.equal(lwwWins({ updatedAt: 100, deviceId: 'dev-c' }, existing), true);
  assert.equal(lwwWins({ updatedAt: 100, deviceId: 'dev-a' }, existing), false);
  assert.equal(lwwWins({ updatedAt: 100, deviceId: 'dev-b' }, existing), false); // equal -> no-op
});

test('lwwWins: no existing row always wins (insert)', () => {
  assert.equal(lwwWins({ updatedAt: 5, deviceId: 'x' }, null), true);
});

test('shouldFullPull: missing since or retention gap forces a full pull', () => {
  const now = 1_700_000_000_000;
  assert.equal(shouldFullPull(null, now), true);
  assert.equal(shouldFullPull(undefined, now), true);
  assert.equal(shouldFullPull(now - 1000, now), false); // fresh since -> incremental
  assert.equal(shouldFullPull(now - TOMBSTONE_RETENTION_MS, now), false); // exactly at retention
  assert.equal(shouldFullPull(now - TOMBSTONE_RETENTION_MS - 1, now), true); // past retention
  assert.equal(shouldFullPull(now + 5000, now), false); // future since (skewed clock) -> incremental
});

test('documented time constants match the architecture doc', () => {
  assert.equal(CLOCK_WINDOW_MS, 5 * 60 * 1000); // 5 min signature window
  assert.equal(NONCE_PURGE_MS, 15 * 60 * 1000); // nonce purge horizon
  assert.equal(CHALLENGE_TTL_MS, 15 * 60 * 1000); // challenge TTL
  assert.equal(TOMBSTONE_RETENTION_MS, 90 * 24 * 60 * 60 * 1000); // 90 days
  assert.ok(NONCE_PURGE_MS >= 2 * CLOCK_WINDOW_MS); // "at least twice the clock window"
});