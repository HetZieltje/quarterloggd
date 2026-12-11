// DELETE /v1/account.
//
// Hard-deletes all rows for the user immediately: ratings, devices, the user
// row, plus that user's challenges and nonces (5.3: used challenge rows are
// purged within 24 h; on account deletion immediately, along with all
// nonces).

import { json } from '../http.js';

export async function handleDeleteAccount(request, env, now, auth) {
  const db = env.DB;
  const userId = auth.device.user_id;

  const user = await db
    .prepare('SELECT username_key FROM users WHERE id = ?')
    .bind(userId)
    .first();

  const deviceRows = await db
    .prepare('SELECT device_id FROM devices WHERE user_id = ?')
    .bind(userId)
    .all();

  await db
    .prepare('DELETE FROM ratings WHERE user_id = ?')
    .bind(userId)
    .run();
  await db
    .prepare('DELETE FROM devices WHERE user_id = ?')
    .bind(userId)
    .run();
  await db
    .prepare('DELETE FROM users WHERE id = ?')
    .bind(userId)
    .run();

  // Purge this user's challenges (by username_key, when still verified).
  if (user && user.username_key != null) {
    await db
      .prepare('DELETE FROM verify_challenges WHERE username_key = ?')
      .bind(user.username_key)
      .run();
  }

  // Purge this user's nonces (keyed by device_id).
  for (const row of deviceRows.results) {
    await db
      .prepare('DELETE FROM nonces WHERE device_id = ?')
      .bind(row.device_id)
      .run();
  }

  return json({ ok: true }, request, env, 200);
}
