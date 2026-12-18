// Clamped last-writer-wins merge semantics (ARCHITECTURE.md section 7).
//
// Push LWW: per (user, game) keep the greater updatedAt, clamped to server
// receive time (min(updatedAt, now)); ties broken by lexicographically
// greater deviceId. Clamping means a stolen or malicious device cannot stamp
// ratings into the future and permanently override newer honest values.
//
// Pure logic only; shared by node:test units and the worker.

/** Tombstones are retained at least 90 days (section 7). */
export const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/** Clock window for signed requests: 5 minutes (section 5.2). */
export const CLOCK_WINDOW_MS = 5 * 60 * 1000;

/** Nonce purge horizon: 15 minutes, at least twice the clock window (5.2). */
export const NONCE_PURGE_MS = 15 * 60 * 1000;

/** Challenge TTL: 15 minutes (section 5.1). */
export const CHALLENGE_TTL_MS = 15 * 60 * 1000;

/**
 * Clamp a client-supplied updatedAt to server receive time.
 * @param {number} updatedAt client timestamp (integer epoch ms)
 * @param {number} now server receive time
 * @returns {number} min(updatedAt, now)
 */
export function clampUpdatedAt(updatedAt, now) {
  return Math.min(updatedAt, now);
}

/**
 * Decide whether an incoming record wins over the stored one.
 *
 * The same ordering is the WHERE of the conditional upsert in
 * handlers/ratings.js (excluded.updated_at, then excluded.device_id). A
 * change here that is not mirrored there splits the decision from the write.
 *
 * @param {{updatedAt: number, deviceId: string}} incoming updatedAt already clamped
 * @param {{updatedAt: number, deviceId: string}|null} existing stored row, or null
 * @returns {boolean} true when the incoming record should be written
 */
export function lwwWins(incoming, existing) {
  if (existing == null) return true;
  if (incoming.updatedAt > existing.updatedAt) return true;
  if (incoming.updatedAt < existing.updatedAt) return false;
  // Tie: lexicographically greater deviceId wins.
  return incoming.deviceId > existing.deviceId;
}

/**
 * Whether a pull with the given `since` must degrade to a full pull because
 * tombstone retention may have expired (section 7): a device whose lastPullAt
 * is older than tombstone retention ignores since= and does a full pull so it
 * cannot miss deletes.
 *
 * @param {number|null|undefined} since epoch ms of last pull, or absent
 * @param {number} now server time
 * @returns {boolean}
 */
export function shouldFullPull(since, now) {
  if (since == null || !Number.isFinite(since)) return true;
  return now - since > TOMBSTONE_RETENTION_MS;
}