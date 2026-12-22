// DELETE /v1/devices/{deviceId} (ARCHITECTURE.md sections 5.1 and 7).
//
// Any bound device can revoke another: revocation takes effect immediately
// (the auth middleware checks revoked_at on every request). Owner-scoped:
// a device of another user is a 404, never a leak of existence.

import { json, jsonError } from '../http.js';
import { isValidDeviceId } from '../validation.js';
import { deviceCleanupStatements } from './device-cleanup.js';

export async function handleDeleteDevice(request, env, now, auth, params) {
  const deviceId = params.deviceId;
  if (!isValidDeviceId(deviceId)) {
    return jsonError('invalid_device_id', request, env, 400);
  }

  const device = await env.DB
    .prepare('SELECT id, user_id, revoked_at FROM devices WHERE device_id = ?')
    .bind(deviceId)
    .first();
  if (!device || device.user_id !== auth.device.user_id) {
    return jsonError('device_not_found', request, env, 404);
  }

  if (device.revoked_at != null) {
    // Already revoked: the per-user cap counts live devices, so a repeat
    // revoke frees the row instead of keeping a dead slot forever. Same
    // owner scope as the revoke itself. The device-keyed rows go with it in
    // one batch so nonces and rate buckets are not inherited by a reused id.
    await env.DB.batch([
      env.DB
        .prepare('DELETE FROM devices WHERE device_id = ? AND user_id = ?')
        .bind(deviceId, auth.device.user_id),
      ...deviceCleanupStatements(env.DB, deviceId),
    ]);
  } else {
    await env.DB
      .prepare('UPDATE devices SET revoked_at = ? WHERE device_id = ? AND user_id = ?')
      .bind(now, deviceId, auth.device.user_id)
      .run();
  }

  return json({ ok: true }, request, env, 200);
}
