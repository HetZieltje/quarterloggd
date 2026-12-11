// Small HTTP helpers: JSON responses and the CORS allowlist (section 7).
//
// CORS restricts browsers only - it is not an abuse control; the rate
// counters are. Explicit origin allowlist only (extension origins plus
// https://backloggd.com); no wildcard; no credentials.

const DEFAULT_ALLOWED_ORIGINS = ['https://backloggd.com'];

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
    return new Response(null, { status: 204 });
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