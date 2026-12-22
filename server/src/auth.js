// Signed-request auth middleware (ARCHITECTURE.md section 5.2).
//
// Headers:
//   X-QS-Device: <deviceId>
//   X-QS-Timestamp: <epoch ms>
//   X-QS-Nonce: <random 128-bit hex>
//   X-QS-Signature: base64(ECDSA-P256-SHA256(canonical))
//
//   canonical = METHOD \n pathAndQuery \n bodyHash \n timestamp \n nonce \n deviceId
//             [\n origin]
//   bodyHash  = sha256hex(rawBody); sha256hex("") for bodyless requests
//
// The canonical has two exact arities and the wire carries no marker saying
// which one a client signed: extensions >= 2.5.12 append
// normalizeOrigin(serverUrl) as a seventh line (binding the signature to the
// worker's origin), while older clients sign the six-field form without it.
// Verification below therefore rebuilds BOTH forms from the request's own
// fields and accepts the signature only when it matches one of them exactly -
// never a guessed or partial variant. A seven-field signature still fails on
// any other origin, and a signature over tampered fields fails both forms.
//
// The six-field fallback is a transition window for pre-origin clients and
// hard-expires at LEGACY_REQUEST_CANONICAL_CUTOFF_MS (epoch ms): after it,
// only the seven-field form is accepted.
//
// Server checks, in order: cheap format/clock-window shed pre-checks (no DB
// or ECDSA spend); device exists and is not revoked (device_id is globally
// unique); signature valid; nonce unseen (insert; the daily cron purges
// entries older than 15 min); per-device rate limits.

import {
  buildRequestCanonical,
  verifySignature,
  sha256Hex,
  bodyToBytes,
  normalizeOrigin,
  MAX_SIGNATURE_B64_LENGTH,
} from './canonical.js';
import {
  isValidDeviceId,
  isValidNonce,
} from './validation.js';
import { CLOCK_WINDOW_MS } from './lww.js';
import {
  checkAndIncrement,
  DEVICE_REQUESTS_PER_HOUR,
  HOUR_MS,
  retryAfterSeconds,
  SIGNED_PER_IP_PER_HOUR,
  windowStart,
} from './ratelimit.js';
import { jsonError, readBodyCapped, MAX_SIGNED_BODY_BYTES, clientIp } from './http.js';

export const DEVICE_HEADERS = {
  device: 'x-qs-device',
  timestamp: 'x-qs-timestamp',
  nonce: 'x-qs-nonce',
  signature: 'x-qs-signature',
};

/** True when the request carries any signing header (read-tier auth probe). */
export function hasSigningHeaders(request) {
  return (
    request.headers.get(DEVICE_HEADERS.device) !== null ||
    request.headers.get(DEVICE_HEADERS.timestamp) !== null ||
    request.headers.get(DEVICE_HEADERS.nonce) !== null ||
    request.headers.get(DEVICE_HEADERS.signature) !== null
  );
}

/** The path+query exactly as the client must sign it. */
export function pathAndQueryOf(url) {
  return url.pathname + url.search;
}

/**
 * The origin both canonical builders bind to. One resolver for the signed
 * request and the verify canonical: QS_SERVER_ORIGIN is the public origin
 * when a proxy rewrites the request URL, otherwise the request's own origin.
 * Using it in only one of the two makes a proxy deployment pass one flow and
 * fail the other.
 */
export function serverOriginOf(request, env) {
  const configured = env && typeof env.QS_SERVER_ORIGIN === 'string'
    ? env.QS_SERVER_ORIGIN.trim()
    : '';
  if (configured) return normalizeOrigin(configured);
  return new URL(request.url).origin;
}

// last_seen_at is bookkeeping, not security: refresh it at most every few
// minutes instead of writing on every authenticated request.
const LAST_SEEN_WRITE_MS = 5 * 60 * 1000;

/**
 * Hard expiry for the six-field (origin-less) request canonical: clients
 * older than the origin append keep working until this instant, then only
 * the seven-field form verifies. 2027-03-22 is ~90 days after the 2.5.12
 * origin-binding release, long enough for the extension fleet to update.
 */
export const LEGACY_REQUEST_CANONICAL_CUTOFF_MS = Date.UTC(2027, 2, 22);

/**
 * Cheap per-IP counter charged before the device lookup + ECDSA verify.
 * Returns { ip } or { error } with the ready-to-return 429 response.
 */
export async function gateSignedPerIp(request, env, now) {
  const ip = clientIp(request);
  const limit = await checkAndIncrement(
    env.DB,
    `sip:${ip}:${windowStart(now)}`,
    now,
    SIGNED_PER_IP_PER_HOUR,
  );
  if (!limit.allowed) {
    return {
      error: jsonError('rate_limited', request, env, 429, {
        retryAfterSeconds: limit.retryAfter,
      }, {
        'retry-after': String(limit.retryAfter),
      }),
    };
  }
  return { ip };
}

/**
 * Authenticate a signed request. Returns:
 *   { ok: true, device, bodyBytes, rawBody } on success, or
 *   { ok: false, response } with the ready-to-return error response.
 *
 * `rawBody` is the exact bytes the client hashed; handlers parse JSON from it.
 */
export async function authenticate(request, env, now) {
  const db = env.DB;
  const url = new URL(request.url);

  const deviceId = request.headers.get(DEVICE_HEADERS.device);
  const timestampRaw = request.headers.get(DEVICE_HEADERS.timestamp);
  const nonce = request.headers.get(DEVICE_HEADERS.nonce);
  const signature = request.headers.get(DEVICE_HEADERS.signature);

  if (!deviceId || !timestampRaw || !nonce || !signature) {
    return { ok: false, response: jsonError('missing_signing_headers', request, env, 401) };
  }
  if (!isValidDeviceId(deviceId)) {
    return { ok: false, response: jsonError('invalid_device_id', request, env, 401) };
  }
  if (!isValidNonce(nonce)) {
    return { ok: false, response: jsonError('invalid_nonce', request, env, 401) };
  }

  const timestamp = Number(timestampRaw);
  if (!Number.isInteger(timestamp) || timestamp <= 0) {
    return { ok: false, response: jsonError('invalid_timestamp', request, env, 401) };
  }

  // Cheap load-shedding pre-checks, before the device lookup and any ECDSA
  // verify: a malformed signature encoding or a timestamp outside the clock
  // window can never authenticate, so reject it without spending a DB read
  // or a verify. The authoritative post-signature clock-window check below
  // stays in place (signature -> window -> nonce order is unchanged); this
  // only short-circuits requests that already fail it.
  if (
    signature.length > MAX_SIGNATURE_B64_LENGTH ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(signature)
  ) {
    return { ok: false, response: jsonError('invalid_signature', request, env, 401) };
  }
  if (Math.abs(now - timestamp) > CLOCK_WINDOW_MS) {
    return { ok: false, response: jsonError('timestamp_out_of_window', request, env, 401) };
  }

  // 1. Device exists and is not revoked (device_id is globally unique).
  const device = await db
    .prepare('SELECT id, user_id, device_id, pubkey_jwk, revoked_at, last_seen_at FROM devices WHERE device_id = ?')
    .bind(deviceId)
    .first();
  if (!device) {
    return { ok: false, response: jsonError('unknown_device', request, env, 401) };
  }
  if (device.revoked_at != null) {
    return { ok: false, response: jsonError('revoked_device', request, env, 401) };
  }

  // 2. Signature valid over the canonical request string. The body is read
  // under a byte cap first: nothing downstream may buffer an unbounded body.
  const read = await readBodyCapped(request, MAX_SIGNED_BODY_BYTES);
  if (!read.ok) {
    return {
      ok: false,
      response: read.tooLarge
        ? jsonError('body_too_large', request, env, 413)
        : jsonError('invalid_json', request, env, 400),
    };
  }
  const rawBody = bodyToBytes(read.bytes);
  let pubkeyJwk;
  try {
    pubkeyJwk = JSON.parse(device.pubkey_jwk);
  } catch {
    pubkeyJwk = null;
  }
  if (!pubkeyJwk) {
    return { ok: false, response: jsonError('stored_key_invalid', request, env, 500) };
  }
  // Current contract first: the seven-field canonical binds the signature to
  // this worker's origin, so a signature made for one server is not
  // replayable against another. Only while the transition window is open do
  // we rebuild the legacy six-field canonical (same request fields, no
  // origin line) for clients older than the origin append. Both candidates
  // are fixed shapes derived from the request itself; accepting either
  // cannot validate a signature over different field values. The body hash
  // is computed once and shared by both canonical builds.
  const bodyHash = await sha256Hex(rawBody);
  const canonicalBase = {
    method: request.method,
    pathAndQuery: pathAndQueryOf(url),
    bodyHash,
    timestamp: timestampRaw,
    nonce,
    deviceId,
  };
  let signatureOk = await verifySignature(
    pubkeyJwk,
    await buildRequestCanonical({ ...canonicalBase, origin: serverOriginOf(request, env) }),
    signature,
  );
  if (!signatureOk && now < LEGACY_REQUEST_CANONICAL_CUTOFF_MS) {
    signatureOk = await verifySignature(
      pubkeyJwk,
      await buildRequestCanonical(canonicalBase),
      signature,
    );
  }
  if (!signatureOk) {
    return { ok: false, response: jsonError('invalid_signature', request, env, 401) };
  }

  // 4. Nonce unseen: insert; conflict means replay. The clock window was
  // already enforced by the cheap pre-check (signature -> window -> nonce
  // order is preserved: a bad timestamp never reaches the nonce write), and
  // expired nonces are purged by the daily cron, not per request.
  try {
    await db
      .prepare('INSERT INTO nonces (device_id, nonce, seen_at) VALUES (?, ?, ?)')
      .bind(deviceId, nonce, now)
      .run();
  } catch (err) {
    const message = String((err && err.message) || err);
    if (/UNIQUE|PRIMARY/i.test(message)) {
      return { ok: false, response: jsonError('replayed_nonce', request, env, 401) };
    }
    throw err;
  }

  // 5. Per-device rate limits.
  const hourStart = windowStart(now);
  const limit = await checkAndIncrement(
    db,
    `d:${deviceId}:${hourStart}`,
    now,
    DEVICE_REQUESTS_PER_HOUR,
  );
  if (!limit.allowed) {
    // Keep the nonce row on 429: releasing it would let a captured valid
    // request be replayed within the 5-minute clock window once the device is
    // back under its limit. Clients sign retries with a fresh nonce.
    return {
      ok: false,
      response: jsonError('device_rate_limited', request, env, 429, {
        retryAfterSeconds: limit.retryAfter,
      }, {
        'retry-after': String(limit.retryAfter),
      }),
    };
  }

  // Bookkeeping: last_seen_at, debounced (see LAST_SEEN_WRITE_MS).
  if (device.last_seen_at == null || now - device.last_seen_at >= LAST_SEEN_WRITE_MS) {
    await db
      .prepare('UPDATE devices SET last_seen_at = ? WHERE device_id = ?')
      .bind(now, deviceId)
      .run();
  }

  return { ok: true, device, rawBody };
}

/**
 * Parse a JSON body from the exact bytes the client signed, refusing anything
 * over the signed-endpoint cap (the middleware already enforces it at read
 * time; this keeps every parse path capped too).
 */
export function parseJsonBody(rawBody, maxBytes = MAX_SIGNED_BODY_BYTES) {
  if (rawBody.length > maxBytes) return { ok: false, tooLarge: true };
  if (rawBody.length === 0) return { ok: true, value: null };
  try {
    // fatal: invalid UTF-8 is a malformed request, not silently U+FFFD-mangled
    // data that no longer matches the bytes the client signed.
    const text = new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/**
 * Read and parse a JSON request body under a byte cap (unauthenticated
 * endpoints). Returns { ok: true, value } or { ok: false, tooLarge }.
 */
export async function readJsonBody(request, maxBytes) {
  const read = await readBodyCapped(request, maxBytes);
  if (!read.ok) return read;
  return parseJsonBody(read.bytes, maxBytes);
}

export { retryAfterSeconds, HOUR_MS };