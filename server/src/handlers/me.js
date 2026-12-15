// GET /v1/me and PATCH /v1/me (ARCHITECTURE.md section 7).
// Both are signed and owner-scoped: there is no way to address another user
// through them.

import { json, jsonError } from '../http.js';
import { parseJsonBody } from '../auth.js';

export async function handleGetMe(request, env, now, auth) {
  const user = await env.DB
    .prepare('SELECT id, public_id, username, share_enabled FROM users WHERE id = ?')
    .bind(auth.device.user_id)
    .first();
  if (!user) {
    // Device outlived its user row only if something deleted it underneath;
    // treat as unverified account.
    return jsonError('unverified_account', request, env, 403);
  }

  const devices = await env.DB
    .prepare(
      'SELECT device_id, name, created_at, last_seen_at, revoked_at FROM devices WHERE user_id = ? ORDER BY created_at ASC',
    )
    .bind(auth.device.user_id)
    .all();

  return json(
    {
      userId: user.id,
      publicId: user.public_id || null,
      username: user.username,
      shareEnabled: user.share_enabled === 1,
      devices: devices.results.map((d) => ({
        deviceId: d.device_id,
        name: d.name,
        createdAt: d.created_at,
        lastSeenAt: d.last_seen_at,
        revokedAt: d.revoked_at,
      })),
    },
    request,
    env,
    200,
  );
}

export async function handlePatchMe(request, env, now, auth) {
  // The auth middleware already consumed the raw body for hashing; parse the
  // JSON from the exact signed bytes.
  const parsed = parseJsonBody(auth.rawBody);
  if (!parsed.ok) {
    return jsonError('invalid_json', request, env, 400);
  }
  const body = parsed.value;
  if (body == null || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError('invalid_body', request, env, 400);
  }
  const { shareEnabled } = body;
  if (typeof shareEnabled !== 'boolean') {
    return jsonError('invalid_share_enabled', request, env, 400);
  }

  const result = await env.DB
    .prepare('UPDATE users SET share_enabled = ? WHERE id = ?')
    .bind(shareEnabled ? 1 : 0, auth.device.user_id)
    .run();
  if (!result.meta || result.meta.changes === 0) {
    return jsonError('unverified_account', request, env, 403);
  }

  return json({ shareEnabled }, request, env, 200);
}
