// Per-device row cleanup shared by DELETE /v1/account (all of a user's
// devices) and DELETE /v1/devices/{id} (one hard-deleted device): nonces and
// the device-keyed rate buckets must not survive the device row, or they
// would be inherited by a reused device id.
//
// Device-keyed buckets (auth.js, users.js): 'd:<deviceId>:<hour>' for signed
// requests and 'r:dev:<deviceId>:<hour>' / 'ru:dev:<deviceId>:<hour>' for the
// read tier (the 'dev:' prefix is part of the read key so a device id can
// never collide with an anonymous 'ip:<ip>' bucket). rate_reads_seen stores
// the read key itself in its ip column. IP-keyed buckets ('sip:', 'rip:',
// 'ip:') are deliberately left for the normal expiry purge.

/** Prepared statements that purge everything keyed on one device id. */
export function deviceCleanupStatements(db, deviceId) {
  return [
    db.prepare('DELETE FROM nonces WHERE device_id = ?').bind(deviceId),
    db.prepare('DELETE FROM rate_reads_seen WHERE ip = ?').bind(`dev:${deviceId}`),
    db
      .prepare('DELETE FROM rate_counters WHERE bucket GLOB ?')
      .bind(`d:${deviceId}:*`),
    db
      .prepare('DELETE FROM rate_counters WHERE bucket GLOB ?')
      .bind(`r:dev:${deviceId}:*`),
    db
      .prepare('DELETE FROM rate_counters WHERE bucket GLOB ?')
      .bind(`ru:dev:${deviceId}:*`),
  ];
}
