// Input validation for the HTTP API (ARCHITECTURE.md sections 5.1 and 7).
//
// Pure logic only; shared by node:test units and the worker.

/** Username charset, applied before any URL interpolation (section 5.1). */
export const USERNAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

/** game_id: canonical decimal, 1 to 12 digits, no leading zeros (section 7). */
export const GAME_ID_RE = /^(?:0|[1-9][0-9]{0,11})$/;

/** Client-generated device id: conservative charset, bounded length. */
export const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** X-QS-Nonce: random 128-bit hex (section 5.2). */
export const NONCE_RE = /^[0-9a-fA-F]{32}$/;

export function isValidUsername(username) {
  return typeof username === 'string' && USERNAME_RE.test(username);
}

export function isValidGameId(gameId) {
  return typeof gameId === 'string' && GAME_ID_RE.test(gameId);
}

export function isValidDeviceId(deviceId) {
  return typeof deviceId === 'string' && DEVICE_ID_RE.test(deviceId);
}

/**
 * Optional Backloggd numeric site user id: positive safe integer, matching the
 * extension's validSiteUserId (background/identity.js). Absent/anything else
 * is not a valid id; the verify gate rejects a present-but-invalid value.
 */
export function isValidSiteUserId(siteUserId) {
  return typeof siteUserId === 'number' && Number.isSafeInteger(siteUserId) && siteUserId > 0;
}

export function isValidNonce(nonce) {
  return typeof nonce === 'string' && NONCE_RE.test(nonce);
}

/**
 * Stars validation (section 7): exactly 0 (tombstone) or within
 * 0.5..5. Values must also land on the quarter-star grid the product uses
 * (multiples of 0.25); the D1 CHECK constraint enforces the range itself.
 */
export function isValidStars(stars) {
  if (typeof stars !== 'number' || !Number.isFinite(stars)) return false;
  if (stars === 0) return true;
  return stars >= 0.5 && stars <= 5 && Number.isInteger(stars * 4);
}

/** Epoch-ms integer timestamp sanity check. */
export function isValidTimestamp(ts) {
  return typeof ts === 'number' && Number.isInteger(ts) && ts > 0;
}

/**
 * Validate an EC P-256 public JWK object (x, y base64url, kty EC, crv P-256).
 * Returns the normalized JWK or null when invalid.
 */
export function normalizePublicJwk(jwk) {
  if (jwk == null || typeof jwk !== 'object' || Array.isArray(jwk)) return null;
  const { kty, crv, x, y } = jwk;
  if (kty !== 'EC' || crv !== 'P-256') return null;
  if (typeof x !== 'string' || typeof y !== 'string') return null;
  if (!/^[A-Za-z0-9_-]+$/.test(x) || !/^[A-Za-z0-9_-]+$/.test(y)) return null;
  if (x.length === 0 || y.length === 0 || x.length > 128 || y.length > 128) return null;
  // Public-only projection: reject extra key material (d, priv, k...) so the
  // stored JWK is exactly the public part.
  return { kty: 'EC', crv: 'P-256', x, y, ext: true, key_ops: ['verify'] };
}