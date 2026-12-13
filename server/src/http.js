// Small HTTP helpers: JSON responses and the CORS allowlist (section 7).
//
// CORS restricts browsers only - it is not an abuse control; the rate
// counters are. Explicit origin allowlist only (extension origins plus
// https://backloggd.com); no wildcard; no credentials.

const DEFAULT_ALLOWED_ORIGINS = ['https://backloggd.com'];

// Request-body caps (bytes): JSON payloads are small, so anything larger is
// abuse. Unauthenticated endpoints (challenge, verify) get the tight cap; the
// signed endpoints are already rate-limited per device and get more room.
export const MAX_UNAUTH_BODY_BYTES = 16 * 1024;
export const MAX_SIGNED_BODY_BYTES = 256 * 1024;

const ALLOWED_METHODS = 'GET, POST, PATCH, DELETE, OPTIONS';
const ALLOWED_HEADERS =
  'Content-Type, X-QS-Device, X-QS-Timestamp, X-QS-Nonce, X-QS-Signature';

/**
 * Parse the comma-separated extension-origin allowlist from env.
 * QS_CORS_ORIGINS holds the chrome-extension:// origins of installed copies;
 * backloggd.com is always allowed.
 */
export function allowedOrigins(env) {
  const origins = new Set(DEFAULT_ALLOWED_ORIGINS);
  const extra = env && env.QS_CORS_ORIGINS;
  if (typeof extra === 'string') {
    for (const part of extra.split(',')) {
      const trimmed = part.trim();
      if (trimmed.length > 0) origins.add(trimmed);
    }
  }
  return origins;
}

/** CORS headers for a request, or {} when the origin is not allowed. */
export function corsHeaders(request, env) {
  const origin = request.headers.get('origin');
  if (!origin) return {};
  if (!allowedOrigins(env).has(origin)) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': ALLOWED_METHODS,
    'access-control-allow-headers': ALLOWED_HEADERS,
    // 429 responses carry Retry-After; browser clients can only read it when
    // it is explicitly exposed.
    'access-control-expose-headers': 'Retry-After',
    'access-control-max-age': '86400',
    vary: 'Origin',
  };
}

/** JSON response with CORS headers applied when the origin is allowed. */
export function json(data, request, env, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...corsHeaders(request, env),
      ...extraHeaders,
    },
  });
}

/** JSON error response: { error: <code>, ...extra }. */
export function jsonError(code, request, env, status = 400, extra = {}, extraHeaders = {}) {
  return json({ error: code, ...extra }, request, env, status, extraHeaders);
}

/** OPTIONS preflight answer (section 7: answered on the read tier, and anywhere). */
export function preflight(request, env) {
  const headers = corsHeaders(request, env);
  if (!headers['access-control-allow-origin']) {
    // Still origin-dependent: a shared cache must not serve this answer to
    // an allowed origin (or vice versa).
    return new Response(null, {
      status: 204,
      headers: { vary: 'Origin', 'cache-control': 'no-store' },
    });
  }
  return new Response(null, { status: 204, headers });
}

/**
 * Best-effort client IP for rate limiting (section 7: CF-Connecting-IP counters).
 *
 * Trust model: these headers are trusted only from a proxy that sets or
 * overwrites them. Cloudflare sets CF-Connecting-IP itself. For the plain
 * X-Forwarded-For fallback only the LAST (rightmost) entry is used: it is the
 * hop added by the nearest trusted proxy, while earlier entries are
 * client-controlled and can be spoofed to evade or poison the per-IP limits.
 * A reverse proxy that does not set or overwrite XFF still leaves 'unknown',
 * which shares one bucket - fail closed, not open.
 */
export function clientIp(request) {
  const cf = request.headers.get('cf-connecting-ip');
  if (cf && cf.trim()) return cf.trim();
  const xff = request.headers.get('x-forwarded-for');
  if (xff) {
    const hops = xff.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
    if (hops.length > 0) return hops[hops.length - 1];
  }
  return 'unknown';
}

/**
 * Read a request body under a byte cap.
 *
 * A declared Content-Length over the cap is rejected before reading, but the
 * header is only a hint: when it is absent (chunked/streamed bodies) the
 * stream itself is counted, so an unbounded body can never be buffered.
 * Returns { ok: true, bytes } or { ok: false, tooLarge } - the caller answers
 * 413 body_too_large when tooLarge, 400 invalid_json otherwise.
 */
export async function readBodyCapped(request, maxBytes) {
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) return { ok: false, tooLarge: true };
  }
  if (!request.body) return { ok: true, bytes: new Uint8Array(0) };

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
  } catch {
    // Truncated or failed body read: a malformed request, not a 500.
    return { ok: false, tooLarge: false };
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { ok: true, bytes };
}

// Outbound page bodies get the same treatment as inbound ones: a hostile or
// broken upstream must never buffer unbounded HTML into the worker.
export const MAX_PAGE_BYTES = 512 * 1024;

/**
 * Read a Response body as text under a byte cap.
 *
 * Response doubles without a stream (unit tests) fall back to text(). The
 * returned text may be a truncated prefix when the cap is hit - callers treat
 * pages as untrusted markup anyway.
 */
export async function readTextCapped(response, maxBytes = MAX_PAGE_BYTES) {
  if (!response) return '';
  if (!response.body || typeof response.body.getReader !== 'function') {
    return typeof response.text === 'function' ? response.text() : '';
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  // A body-read failure propagates like Response.text() would: callers decide
  // whether it is retryable. Only hitting the cap stops early.
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const remaining = maxBytes - total;
    if (remaining <= 0) {
      await reader.cancel().catch(() => {});
      break;
    }
    if (value.length > remaining) {
      chunks.push(value.subarray(0, remaining));
      total += remaining;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    total += value.length;
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(bytes);
}
