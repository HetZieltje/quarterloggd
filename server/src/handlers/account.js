// DELETE /v1/account (ARCHITECTURE.md sections 5.3, 5.4, 7).
//
// Hard-deletes all rows for the user immediately: ratings, devices, the user
// row, plus that user's challenges and nonces (5.3: used challenge rows leave
// with their 15-minute expiry; on account deletion immediately, along with
// all nonces). Shared per-IP rate buckets are left for the normal expiry
// purge.

import { json } from '../http.js';
import { deviceCleanupStatements } from './device-cleanup.js';

// D1's bound-parameter ceiling is 100; a verify_challenges delete keyed on
// pubkey_jwk also binds username_key and username, so chunks stay well under.
const CHALLENGE_KEY_CHUNK = 90;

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
  //
  // Cost note: the ratings_count delete trigger (migration 0013) writes the
  // users row once per deleted rating, so this is two row writes per rating -
  // a corpus at the 100,000-row cap needs 200,000 writes against the D1 Free
  // daily budget. Deleting the user row first would make those trigger updates
  // no-ops, but that ordering depends on D1 not enforcing the ratings -> users
  // foreign key, which is not guaranteed, so the child rows go first.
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
  // it was issued from. Keys are deduplicated and chunked so a user with
  // many devices cannot exceed D1's bound-parameter ceiling.
  if (user && (user.username_key != null || user.username != null)) {
    const deviceKeys = [
      ...new Set(deviceRows.results.map((row) => row.pubkey_jwk).filter(Boolean)),
    ];
    for (let i = 0; i < deviceKeys.length; i += CHALLENGE_KEY_CHUNK) {
      const chunk = deviceKeys.slice(i, i + CHALLENGE_KEY_CHUNK);
      const keyPlaceholders = chunk.map(() => '?').join(', ');
      statements.push(
        db
          .prepare(
            `DELETE FROM verify_challenges WHERE username_key = ? OR username_key = lower(?) OR pubkey_jwk IN (${keyPlaceholders})`,
          )
          .bind(user.username_key, user.username, ...chunk),
      );
    }
    if (deviceKeys.length === 0) {
      statements.push(
        db
          .prepare('DELETE FROM verify_challenges WHERE username_key = ? OR username_key = lower(?)')
          .bind(user.username_key, user.username),
      );
    }
  }
  for (const row of deviceRows.results) {
    statements.push(...deviceCleanupStatements(db, row.device_id));
  }
  await db.batch(statements);

  return json({ ok: true }, request, env, 200);
}
