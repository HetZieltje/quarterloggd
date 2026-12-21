// DELETE /v1/account (ARCHITECTURE.md sections 5.3, 5.4, 7).
//
// Hard-deletes all rows for the user immediately: ratings, devices, the user
// row, plus that user's challenges and nonces (5.3: used challenge rows leave
// with their 15-minute expiry; on account deletion immediately, along with
// all nonces). Shared per-IP rate buckets are left for the normal expiry
// purge.

import { json } from '../http.js';

export async function handleDeleteAccount(request, env, now, auth) {
  const db = env.DB;
  const userId = auth.device.user_id;

  const user = await db
    .prepare('SELECT username, username_key FROM users WHERE id = ?')
    .bind(userId)
    .first();

  const deviceRows = await db
    .prepare('SELECT device_id, pubkey_jwk FROM devices WHERE user_id = ?')
    .bind(userId)
    .all();

  // One atomic batch: a failure midway can no longer leave a half-deleted
  // account (ratings without a user, orphaned devices). Order matters while
  // the child rows still reference the user row.
  const statements = [
    db.prepare('DELETE FROM ratings WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM devices WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM users WHERE id = ?').bind(userId),
  ];
  // Purge this user's challenges under both username_key and the stored
  // display name so an account already unverified by a rename (username_key
  // NULL) does not leave pending challenges behind; challenges expire in
  // 15 minutes regardless. Also match the devices' public keys: a challenge
  // created for a different username still carries the device key and the IP
  // it was issued from.
  if (user && (user.username_key != null || user.username != null)) {
    const deviceKeys = deviceRows.results.map((row) => row.pubkey_jwk).filter(Boolean);
    const keyPlaceholders = deviceKeys.map(() => '?').join(', ');
    const keyClause = deviceKeys.length ? ` OR pubkey_jwk IN (${keyPlaceholders})` : '';
    statements.push(
      db
        .prepare(
          `DELETE FROM verify_challenges WHERE username_key = ? OR username_key = lower(?)${keyClause}`,
        )
        .bind(user.username_key, user.username, ...deviceKeys),
    );
  }
  for (const row of deviceRows.results) {
    // Purge this device's nonces and device-keyed rate buckets: they would
    // otherwise survive deletion and be inherited by a reused device id.
    statements.push(db.prepare('DELETE FROM nonces WHERE device_id = ?').bind(row.device_id));
    for (const prefix of ['d:', 'r:', 'ru:']) {
      statements.push(
        db
          .prepare('DELETE FROM rate_counters WHERE bucket GLOB ?')
          .bind(`${prefix}${row.device_id}:*`),
      );
    }
    statements.push(db.prepare('DELETE FROM rate_reads_seen WHERE ip = ?').bind(row.device_id));
  }
  await db.batch(statements);

  return json({ ok: true }, request, env, 200);
}
