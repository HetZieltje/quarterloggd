// Small HTTP helpers: JSON responses and the CORS allowlist (section 7).
//
// CORS restricts browsers only - it is not an abuse control; the rate
// counters are. Explicit origin allowlist only (extension origins plus
// https://backloggd.com); no wildcard; no credentials.

const DEFAULT_ALLOWED_ORIGINS = [
  'https://backloggd.com',
  'https://www.backloggd.com',
];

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
      if (trimmed.length === 0) continue;
      // chrome-extension://<id> is a valid origin but new URL() reports an
      // opaque 'null' origin for it, so it must not go through origin
      // normalization (which would collapse it to 'null' and deny every
      // extension caller).
      if (/^chrome-extension:\/\/[A-Za-z0-9]+$/.test(trimmed)) {
        origins.add(trimmed);
        continue;
      }
      origins.add(normalizeOriginForCors(trimmed));
    }
  }
  return origins;
}

/**
 * Reduce a configured origin entry to its bare origin the same way the wire
 * does (new URL().origin), keeping entries that have no URL-parseable origin
 * (e.g. 'null') verbatim so an operator sees the misconfiguration instead of
 * silently widening or narrowing the allowlist.
 */
function normalizeOriginForCors(value) {
  try {
    const parsed = new URL(value);
    if (parsed.origin && parsed.origin !== 'null') return parsed.origin;
  } catch { /* keep the trimmed entry */ }
  return value.replace(/\/+$/, '');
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
      // Origin is part of the response's cache key even when the origin is not
      // allowed (no ACAO then): without Vary a shared cache could serve an
      // allowed-origin answer to a disallowed one.
      vary: 'Origin',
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
  if (cf && cf.trim()) return normalizeIp(cf.trim());
  const xff = request.headers.get('x-forwarded-for');
  if (xff) {
    const hops = xff.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
    if (hops.length > 0) return normalizeIp(hops[hops.length - 1]);
  }
  return 'unknown';
}

/**
 * Collapse an IPv6 address to its /64 prefix for rate-limit keys: a host
 * controls all 2^64 addresses in its prefix, so per-address keys let one
 * machine mint unlimited buckets. IPv4 and unparseable values pass through.
 */
function normalizeIp(ip) {
  if (!ip.includes(':')) return ip;
  try {
    const parts = expandIpv6(ip);
    if (!parts) return ip;
    const mapped = ipv4MappedTail(parts);
    if (mapped) return mapped;
    return `${parts.slice(0, 4).map((h) => h.toString(16)).join(':')}::/64`;
  } catch {
    return ip;
  }
}

/**
 * The embedded IPv4 of an IPv4-mapped address (::ffff:0:0/96), as a dotted
 * quad, or null. Such an address IS an IPv4 caller: collapsing it to its
 * /64 would put every IPv4 client that ever arrives in that form into the
 * single bucket 0:0:0:0::/64, throttling all of them together. Only the
 * ::ffff: form counts - '::1.2.3.4' and '::1' share the same leading zero
 * groups, and the latter is a real IPv6 host.
 */
function ipv4MappedTail(groups) {
  if (groups[5] !== 0xffff) return null;
  for (let i = 0; i < 5; i++) {
    if (groups[i] !== 0) return null;
  }
  return [
    (groups[6] >> 8) & 0xff,
    groups[6] & 0xff,
    (groups[7] >> 8) & 0xff,
    groups[7] & 0xff,
  ].join('.');
}

/**
 * Expand an IPv6 literal (with optional zone id and embedded IPv4 tail) into
 * eight 16-bit groups, or null when it is not IPv6. Handles '::' compression.
 */
function expandIpv6(ip) {
  let s = ip.split('%')[0]; // strip zone id
  // Embedded IPv4 tail (::ffff:1.2.3.4): convert to two hex groups.
  const v4 = s.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const n =
      (Number(v4[1]) << 24) | (Number(v4[2]) << 16) | (Number(v4[3]) << 8) | Number(v4[4]);
    s = s.slice(0, s.length - v4[0].length) +
      ((n >>> 16) & 0xffff).toString(16) + ':' + (n & 0xffff).toString(16);
  }
  if (!s.includes(':')) return null;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups;
  if (halves.length === 1) {
    if (head.length !== 8) return null;
    groups = head;
  } else {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null; // '::' must compress at least one group
    groups = [...head, ...Array(missing).fill('0'), ...tail];
  }
  const out = groups.map((g) => parseInt(g || '0', 16));
  return out.length === 8 && out.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff)
    ? out
    : null;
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
