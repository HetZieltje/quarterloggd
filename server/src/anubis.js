// Anubis proof-of-work relay (ARCHITECTURE.md 5.1; release 2.3.0).
//
// backloggd.com fronts all /u/* pages with Anubis (v1.28.2): a bare fetch gets
// a challenge page, and the clearance is minted by solving a sha256 PoW and
// hitting pass-challenge. The Worker cannot solve PoW itself (10 ms CPU
// budget), so the EXTENSION solves it and the worker redeems the solution in
// ONE invocation:
//
//   (a) GET targetUrl -> fresh challenge page + fresh test cookie
//   (b) GET pass-challenge with the extension's solution + the test cookie
//   (c) capture the clearance (auth) cookie from the 302
//   (d) GET targetUrl with the clearance -> the real page
//
// Hard rules (all proven against the live site by the throwaway probe worker):
//   - Challenges must be WORKER-ISSUED: the pass re-derives the matched
//     policy hash from the PASSING request, so a challenge fetched in another
//     context can 403. Both fetches happen in this one invocation.
//   - The pass REQUIRES a test cookie (techaro.lol-anubis-cookie-verification-*,
//     presence-checked only): the target fetch in (a) self-mints it.
//   - The clearance cookie is invocation-local: never stored, never logged,
//     never returned.
//   - A fetched page that still looks like an Anubis page is NEVER parsed as
//     content (ANUBIS_PAGE_RE guard).

import { baseUrl, fetchTimeoutMs, landedOnPinnedPath, userAgent } from './fetcher.js';
import { readTextCapped } from './http.js';

// An Anubis challenge page carries the challenge script and/or the app shell
// marker; a real profile or list page never has either. The id may be
// preceded by other attributes, so match the id itself, not a fixed prefix.
export const ANUBIS_PAGE_RE =
  /<script[^>]*\bid=["']anubis_challenge["']|\bid=["']anubis-main["']/i;

const CHALLENGE_SCRIPT_RE =
  /<script[^>]*\bid=["']anubis_challenge["'][^>]*>([\s\S]*?)<\/script>/i;
const VERSION_RE = /<(?:script|p|span)[^>]*\bid=["']anubis_version["'][^>]*>([^<]*)</i;
const PASS_CHALLENGE_PATH = '/.within.website/x/cmd/anubis/api/pass-challenge';

// Cookie name prefixes. The auth suffix is deployment-specific (-97f61f47 on
// backloggd.com today), so match generically.
const TEST_COOKIE_PREFIX = 'techaro.lol-anubis-cookie-verification';
const AUTH_COOKIE_PREFIX = 'techaro.lol-anubis-auth';

function getSetCookies(res) {
  try {
    if (typeof res.headers.getSetCookie === 'function') {
      return res.headers.getSetCookie();
    }
  } catch {
    // Older runtimes: fall through to the empty list.
  }
  return [];
}

/** "name=value" pairs of the Set-Cookie headers whose name matches prefix. */
function cookiePairsWithPrefix(res, prefix) {
  return getSetCookies(res)
    .map((c) => c.split(';')[0])
    .filter((pair) => pair.toLowerCase().startsWith(prefix));
}

/**
 * Parse an Anubis challenge page.
 *
 * Returns { challenge: { id, randomData, difficulty }, anubisVersion } or
 * null when the page is not an Anubis challenge (or the embedded JSON is
 * missing/garbled - never parsed as content, never base64-decoded).
 */
export function parseChallengePage(html) {
  if (typeof html !== 'string' || !ANUBIS_PAGE_RE.test(html)) return null;
  const script = html.match(CHALLENGE_SCRIPT_RE);
  if (!script) return null;
  let parsed;
  try {
    parsed = JSON.parse(script[1]);
  } catch {
    return null;
  }
  const challenge = parsed && typeof parsed === 'object' ? parsed.challenge : null;
  const rules = parsed && typeof parsed === 'object' ? parsed.rules : null;
  if (
    !challenge ||
    typeof challenge.id !== 'string' ||
    !challenge.id ||
    // v1.28.x serves 128 hex chars (64 random bytes). Anything else (e.g. a
    // base64 payload from some future format) is format drift: reject, never
    // decode.
    !/^[0-9a-f]{128}$/.test(challenge.randomData)
  ) {
    return null;
  }
  // difficulty rides in rules on v1.28.x; fall back to the challenge body.
  const difficultyRaw = rules && rules.difficulty !== undefined ? rules.difficulty : challenge.difficulty;
  const difficulty = Number(difficultyRaw);
  const version = html.match(VERSION_RE);
  return {
    challenge: {
      id: challenge.id,
      randomData: challenge.randomData,
      difficulty: Number.isFinite(difficulty) && difficulty > 0 ? difficulty : null,
    },
    anubisVersion: version ? version[1].trim() : null,
  };
}

function browserHeaders(env, cookie) {
  const headers = {
    'user-agent': userAgent(env),
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.9',
  };
  if (cookie) headers.cookie = cookie;
  return headers;
}

/**
 * Redeem an extension-solved PoW and fetch the target page - all in ONE
 * invocation so the challenge, the pass and the cleared fetch share the same
 * worker egress context.
 *
 * @param {object} opts
 * @param {object} opts.env            worker env (base URL, UA)
 * @param {string} opts.targetUrl      absolute URL to fetch (worker-chosen)
 * @param {{id: string, nonce: string, response: string, elapsedTimeMs: number}}
 *        opts.pow                     the extension's solution
 * @param {Function} [opts.fetchImpl]  injectable fetch (tests)
 * @returns {Promise<{
 *   ok: boolean,
 *   html?: string,
 *   finalUrl?: string,
 *   status?: number,
 *   reason?: 'network'|'no_challenge'|'no_test_cookie'|'pass_rejected'|
 *            'anubis_page'|'target_guard',
 *   anubisVersion?: string|null,
 * }>}
 */
export async function redeemAndFetch(opts) {
  const { env, targetUrl, pow } = opts;
  const fetchImpl = opts.fetchImpl || fetch;
  const base = baseUrl(env);
  const pinned = new URL(targetUrl);

  // (a) Target first: issues the fresh challenge AND self-mints the test
  // cookie the pass requires (presence-checked only).
  let first;
  let firstBody;
  try {
    first = await fetchImpl(targetUrl, {
      method: 'GET',
      headers: browserHeaders(env),
      redirect: 'follow',
      cache: 'no-store',
      signal: AbortSignal.timeout(fetchTimeoutMs(env)),
    });
    // The worker chose this URL: a redirect must never steer the challenge.
    // Host AND path must stay pinned (same guard as the cleared fetch
    // below); a challenge minted by an arbitrary host or page must never be
    // parsed or stored.
    if (!landedOnPinnedPath(first, targetUrl)) {
      return { ok: false, reason: 'target_guard', status: first.status };
    }
    firstBody = await readTextCapped(first);
  } catch {
    return { ok: false, reason: 'network' };
  }
  const firstParsed = parseChallengePage(firstBody);
  if (!firstParsed) {
    // No challenge was served: the site is not fronting this URL with Anubis
    // right now (or answered something unexpected). The caller falls back to
    // the plain read path instead of passing a challenge that was never
    // issued here. Keep the fetched page and final URL: on a 200 the caller
    // can run the normal verdict without spending another fetch.
    return {
      ok: false,
      reason: 'no_challenge',
      status: first.status,
      html: firstBody,
      finalUrl: first.url || targetUrl,
    };
  }
  const testCookies = cookiePairsWithPrefix(first, TEST_COOKIE_PREFIX);
  if (testCookies.length === 0) {
    return { ok: false, reason: 'no_test_cookie', anubisVersion: firstParsed.anubisVersion };
  }

  // (b) Pass the extension's solution. redirect: 'manual' so the 302's
  // Set-Cookie is ours to read and the clearance fetch is explicit.
  const passUrl =
    base +
    PASS_CHALLENGE_PATH +
    '?' +
    new URLSearchParams({
      id: pow.id,
      response: pow.response,
      nonce: pow.nonce,
      redir: pinned.pathname + pinned.search,
      elapsedTime: String(Math.max(1, Math.floor(Number(pow.elapsedTimeMs) || 1))),
    }).toString();
  let pass;
  try {
    pass = await fetchImpl(passUrl, {
      method: 'GET',
      headers: browserHeaders(env, testCookies.join('; ')),
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(fetchTimeoutMs(env)),
    });
  } catch {
    return { ok: false, reason: 'network', anubisVersion: firstParsed.anubisVersion };
  }
  const authCookies = cookiePairsWithPrefix(pass, AUTH_COOKIE_PREFIX);
  if (!authCookies.length) {
    return {
      ok: false,
      reason: 'pass_rejected',
      status: pass.status,
      anubisVersion: firstParsed.anubisVersion,
    };
  }

  // (c)+(d) Cleared fetch of the pinned target.
  let cleared;
  let html;
  try {
    cleared = await fetchImpl(targetUrl, {
      method: 'GET',
      headers: browserHeaders(env, [...testCookies, ...authCookies].join('; ')),
      redirect: 'follow',
      cache: 'no-store',
      signal: AbortSignal.timeout(fetchTimeoutMs(env)),
    });
    html = await readTextCapped(cleared);
  } catch {
    return { ok: false, reason: 'network', anubisVersion: firstParsed.anubisVersion };
  }

  // (f) An Anubis page here means the clearance did not take: retryable,
  // and NEVER parsed as content.
  if (ANUBIS_PAGE_RE.test(html)) {
    return { ok: false, reason: 'anubis_page', status: cleared.status, anubisVersion: firstParsed.anubisVersion };
  }

  // (e) The worker chose this URL; a redirect must never steer the token
  // search. Host must be the pinned host (backloggd.com in production) and
  // the final path must equal the pinned path (case-insensitive on the
  // /u/<name>/ username segment, which the site canonicalizes).
  if (!landedOnPinnedPath(cleared, targetUrl)) {
    return {
      ok: false,
      reason: 'target_guard',
      status: cleared.status,
      anubisVersion: firstParsed.anubisVersion,
    };
  }

  return {
    ok: true,
    html,
    status: cleared.status,
    finalUrl: cleared.url,
    anubisVersion: firstParsed.anubisVersion,
  };
}
