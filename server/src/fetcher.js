// Backloggd profile fetcher.
//
// Failure ladder when the profile fetch is blocked (anti-bot):
//   retries with backoff using a normal browser UA
//   -> try alternate public surfaces (status, latest review), always under
//      the pinned username, never persisted
//   -> clear error with retry-later.
// Hard rule: never fall back to weaker proofs (email, cookies, password).
//
// The base URL comes from env (QS_BACKLOGGD_BASE_URL, default
// https://backloggd.com) so the Phase A experiment can point the fetcher at
// the fake profile server in tests, or at a VPS fallback endpoint later.

export const DEFAULT_BASE_URL = 'https://backloggd.com';

// A normal desktop Chrome UA - the anti-bot ladder retries with this.
export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Public surfaces under the pinned username, tried in order. The first is the
// profile page itself; the others are the alternate surfaces from section
// 5.1. Overridable via QS_SURFACE_TEMPLATES for the live-site experiment.
export const DEFAULT_SURFACE_TEMPLATES = [
  '/u/{username}/',
  '/u/{username}/status/',
  '/u/{username}/reviews/',
];

const DEFAULT_ATTEMPTS_PER_SURFACE = 3;
const DEFAULT_RETRY_BASE_MS = 250;
const DEFAULT_TIMEOUT_MS = 3_000;

// Hard budget on outbound fetches per verify attempt: the ladder may retry
// and try alternate surfaces, but an unauthenticated caller must never be
// able to amplify one verify into a fetch storm.
export const MAX_FETCHES_PER_VERIFY = 3;

function envNumber(env, name, fallback) {
  const raw = env && env[name];
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function baseUrl(env) {
  const raw = (env && env.QS_BACKLOGGD_BASE_URL) || DEFAULT_BASE_URL;
  return String(raw).replace(/\/+$/, '');
}

export function userAgent(env) {
  return (env && env.QS_FETCH_UA) || DEFAULT_USER_AGENT;
}

// Backloggd fronts all /u/* pages with Anubis proof-of-work (a bare fetch
// gets the challenge page, not the profile). A clearance cookie obtained by
// a real browser (the extension solves the PoW and uploads it) short-
// circuits the challenge. Set via `wrangler secret put ANUBIS_COOKIE`; the
// value is the cookie header, e.g.
// "techaro.lol-anubis-auth-<hash>=<jwt>".
export function anubisCookie(env) {
  return (env && env.ANUBIS_COOKIE) || '';
}

// Anubis answers with HTTP 200 and this script; a real profile never has it.
const ANUBIS_PAGE_RE = /<script id="anubis_challenge"|id="anubis-main"/;

export function surfaceTemplates(env) {
  const raw = env && env.QS_SURFACE_TEMPLATES;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  return DEFAULT_SURFACE_TEMPLATES;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Extract the canonical display case of the username from a profile page.
 * Candidate extractors, in order:
 *   1. <meta name="username" content="...">
 *   2. <meta property="og:title" content="..."> minus a trailing " - Backloggd"
 *   3. the first <h1> text
 * Returns null when nothing matches (caller falls back to the stored case).
 * The real-site Phase A experiment may need to tune these patterns.
 */
export function extractCanonicalUsername(html) {
  if (typeof html !== 'string') return null;

  const metaUsername = html.match(
    /<meta[^>]+name=["']username["'][^>]+content=["']([^"']+)["']/i,
  );
  if (metaUsername && metaUsername[1].trim()) return metaUsername[1].trim();

  const metaUsername2 = html.match(
    /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']username["']/i,
  );
  if (metaUsername2 && metaUsername2[1].trim()) return metaUsername2[1].trim();

  const ogTitle = html.match(
    /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i,
  );
  if (ogTitle && ogTitle[1].trim()) {
    return ogTitle[1].trim().replace(/\s*[-|]\s*Backloggd\s*$/i, '');
  }

  const h1 = html.match(/<h1[^>]*>([^<]+)<\/h1>/i);
  if (h1 && h1[1].trim()) return h1[1].trim();

  return null;
}

// Owner-authored regions of a profile page: the bio, the status, and review
// cards. Everything else (comments, other users' reviews, page chrome) is
// authored by other people.
const OWNER_TEXT_RE =
  /<(?:div|p|span)[^>]*class=["'][^"']*\b(?:bio|status)\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|p|span)>/gi;
const REVIEW_CARD_RE =
  /<(?:div|article)[^>]*class=["'][^"']*\breview(?:-card)?\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|article)>/gi;
const REVIEW_AUTHOR_RE =
  /class=["'][^"']*\breview-author\b[^"']*["'][^>]*>([^<]*)</i;

/** Visible text of a markup fragment (tags stripped, whitespace collapsed). */
function visibleText(fragment) {
  return fragment
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extract the profile text the OWNER controls: bio, status and the owner's own
 * public reviews. The challenge token is only ever searched here, so content
 * authored by others (comments on the profile, reviews by other users) can
 * never satisfy a challenge pinned to this username.
 *
 * Regex-based on purpose: the real markup is tuned by the Phase A experiment.
 */
export function extractOwnedText(html, username) {
  if (typeof html !== 'string') return '';
  const owned = [];
  for (const match of html.matchAll(OWNER_TEXT_RE)) owned.push(visibleText(match[1]));

  const usernameKey = String(username || '').toLowerCase();
  for (const match of html.matchAll(REVIEW_CARD_RE)) {
    const block = match[1];
    const author = block.match(REVIEW_AUTHOR_RE);
    if (author && author[1].trim().toLowerCase() === usernameKey) {
      owned.push(visibleText(block));
    }
  }
  return owned.join('\n');
}

/**
 * Fetch the pinned username's public surfaces looking for the challenge token.
 *
 * @param {object} opts
 * @param {object} opts.env        worker env (base URL, UA, knobs)
 * @param {string} opts.username   pinned username (from the challenge row,
 *                                 never from the verify request)
 * @param {string} opts.token      challenge token to search for
 * @param {Function} [opts.fetchImpl] injectable fetch (tests)
 * @returns {Promise<{
 *   found: boolean,
 *   notFound?: boolean,        // profile resolves to nothing (rename/unverified)
 *   networkError?: boolean,    // every attempt failed at the network level
 *   anubis?: boolean,          // Anubis challenge page (clearance missing/expired)
 *   canonicalUsername?: string,// canonical display case when found
 *   lastStatus?: number|string // last non-200 status seen
 * }>}
 */
export async function fetchProfileForToken(opts) {
  const { env, username, token } = opts;
  const fetchImpl = opts.fetchImpl || fetch;
  const base = baseUrl(env);
  const templates = surfaceTemplates(env);
  const attempts = Math.max(1, envNumber(env, 'QS_FETCH_ATTEMPTS', DEFAULT_ATTEMPTS_PER_SURFACE));
  const retryBase = envNumber(env, 'QS_FETCH_RETRY_BASE_MS', DEFAULT_RETRY_BASE_MS);
  const timeoutMs = envNumber(env, 'QS_FETCH_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
  const ua = userAgent(env);
  const clearanceCookie = anubisCookie(env);
  const headers = {
    'user-agent': ua,
    accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.9',
  };
  if (clearanceCookie) headers.cookie = clearanceCookie;

  let lastStatus = null;
  let networkAttempts = 0;
  let fetches = 0;

  // Round-robin over the surfaces, at most MAX_FETCHES_PER_VERIFY requests in
  // total: a blocked profile still gets the alternate surfaces tried, while
  // the hard budget bounds what one unauthenticated verify can amplify into.
  outer: for (let round = 0; round < attempts; round++) {
    for (const [surfaceIndex, template] of templates.entries()) {
      if (fetches >= MAX_FETCHES_PER_VERIFY) break outer;
      fetches++;
      if (round > 0) {
        // Exponential backoff with jitter, per the failure ladder.
        const delay = retryBase * 2 ** (round - 1) + Math.random() * retryBase;
        await sleep(delay);
      }

      const url = base + template.replaceAll('{username}', encodeURIComponent(username));
      let res;
      let html = null;
      try {
        res = await fetchImpl(url, {
          method: 'GET',
          headers,
          redirect: 'follow',
          cache: 'no-store', // never persisted, never cached
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status === 200) html = await res.text();
      } catch {
        // Network-level failure (connect, headers or body read): retry.
        networkAttempts++;
        lastStatus = 'network';
        continue;
      }

      if (res.status === 200 && html && ANUBIS_PAGE_RE.test(html)) {
        // Anubis challenge page: the clearance cookie is missing or expired.
        // Every surface is equally challenged, so stop the ladder here and
        // report the retryable state instead of burning the fetch budget.
        return { found: false, anubis: true, lastStatus: 'anubis' };
      }

      if (res.status === 200) {
        const canonicalUsername = extractCanonicalUsername(html);
        // Only owner-authored text counts: a token in a comment or another
        // user's review on this page must not satisfy the challenge.
        if (extractOwnedText(html, username).includes(token)) {
          return { found: true, canonicalUsername: canonicalUsername || null };
        }
        // Surface answered but the token is not here: move to the next
        // surface without burning more fetches on this one.
        lastStatus = 'token-absent';
        continue;
      }

      if (res.status === 404) {
        // Only the FIRST surface (the profile page itself) proves the
        // username no longer resolves. A 404 on an alternate surface
        // (status/, reviews/) says nothing about the profile: the main page
        // answered fine, so treat it like a token-absent surface and keep
        // the ladder going. Destructive consumers (unverify on rename) must
        // never fire off a subpage 404.
        if (surfaceIndex === 0) {
          return { found: false, notFound: true };
        }
        lastStatus = 'surface-404';
        continue;
      }

      // 403 anti-bot or 5xx: retry this surface on the next round.
      lastStatus = res.status;
    }
  }

  if (fetches > 0 && networkAttempts === fetches) {
    return { found: false, networkError: true, lastStatus };
  }
  return { found: false, notFound: false, lastStatus };
}