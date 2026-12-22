// Backloggd profile fetcher (ARCHITECTURE.md sections 5.1 and 9).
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

import { ANUBIS_PAGE_RE } from './anubis.js';
import { readTextCapped } from './http.js';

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
// able to amplify one verify into a fetch storm. Six leaves room for one
// backoff retry round (round 1) after the three surfaces are tried once, so
// the retry ladder is live in the default configuration instead of dead.
export const MAX_FETCHES_PER_VERIFY = 6;

// Read A (list_title carrier) hits the Anubis-free turbo search endpoint:
// one request, retried once on a network-level failure. Never more.
export const MAX_READ_A_FETCHES = 2;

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

/** Outbound fetch deadline (ms), shared by every Backloggd reader. */
export function fetchTimeoutMs(env) {
  return envNumber(env, 'QS_FETCH_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
}

// Anubis challenge pages are detected by anubis.js's ANUBIS_PAGE_RE (shared
// with the relayed-read dance, so the two can never drift apart).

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
 * True when a followed redirect stayed where the worker pinned it: the final
 * URL keeps the pinned URL's host and, when given, sits under pathPrefix.
 * A fetch that follows redirects parses whatever document came back, so
 * without this an off-host redirect could hand attacker HTML to the token
 * search (and satisfy the challenge under any username).
 */
function landedOnPinned(res, url, pathPrefix) {
  let pinned;
  let landed;
  try {
    pinned = new URL(url);
    landed = new URL((res && res.url) || url);
  } catch {
    return false;
  }
  if (landed.host !== pinned.host) return false;
  // Path compare is case-insensitive: the site canonicalizes the /u/<name>/
  // username segment's case, so a redirect that only re-cases it is still the
  // pinned page.
  if (pathPrefix && !landed.pathname.toLowerCase().startsWith(pathPrefix.toLowerCase())) {
    return false;
  }
  return true;
}

/**
 * Exact-path variant of the pinned-landing guard for fetches whose target is
 * a single document (the relayed Anubis dance): the landed URL must keep the
 * pinned host AND the pinned pathname (case-insensitive, same /u/<name>/
 * canonicalization rule), so a same-host redirect to a different page can
 * never supply the challenge or the verdict content.
 */
export function landedOnPinnedPath(res, url) {
  let pinned;
  let landed;
  try {
    pinned = new URL(url);
    landed = new URL((res && res.url) || url);
  } catch {
    return false;
  }
  return (
    landed.host === pinned.host &&
    landed.pathname.toLowerCase() === pinned.pathname.toLowerCase()
  );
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
  ) || html.match(
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i,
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
// authored by other people. The class match is an exact whitespace-separated
// token allowlist, not a substring: a wrapper whose class merely contains
// "bio"/"status" inside a longer token (status-comment, comment-status,
// bio-reply) is not the owner's container and must not satisfy the challenge.
const OWNER_OPEN_RE = /<(div|p|span)\b[^>]*class=["']([^"']*)["'][^>]*>/gi;
const OWNER_CLASS_TOKENS = new Set([
  'bio',
  'status',
  'user-bio',
  'user-status',
  'profile-bio',
  'profile-status',
]);
const REVIEW_OPEN_RE = /<(div|article)\b[^>]*class=["']([^"']*)["'][^>]*>/gi;
const REVIEW_CLASS_TOKENS = new Set(['review', 'review-card']);
const REVIEW_AUTHOR_RE =
  /class=["'][^"']*\breview-author\b[^"']*["'][^>]*>([^<]*)</i;

/** True when any whitespace-separated class token is in the allowlist. */
function classHasToken(classValue, allowlist) {
  return classValue.split(/\s+/).some((t) => allowlist.has(t));
}

/**
 * Inner markup of the container opened before `openEnd`, scanning to the
 * matching closing tag of `tagName` with depth counting so a nested
 * same-name element does not truncate the capture at its first close. Falls
 * back to the lazy first-close slice when the page is truncated mid-container
 * (no matching close exists), so a malformed page still yields its leading
 * owned text instead of nothing.
 */
function balancedInner(html, openEnd, tagName) {
  const tagRe = new RegExp(`<(/)?${tagName}(?=[\\s>])[^>]*>`, 'gi');
  tagRe.lastIndex = openEnd;
  let depth = 1;
  let m;
  while ((m = tagRe.exec(html))) {
    if (m[1]) depth--;
    else depth++;
    if (depth === 0) return html.slice(openEnd, m.index);
  }
  const rest = html.slice(openEnd);
  const lazy = rest.match(new RegExp(`[\\s\\S]*?</${tagName}>`, 'i'));
  if (!lazy) return rest;
  return lazy[0].slice(0, lazy[0].lastIndexOf('</'));
}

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

  let m;
  OWNER_OPEN_RE.lastIndex = 0;
  while ((m = OWNER_OPEN_RE.exec(html))) {
    if (classHasToken(m[2], OWNER_CLASS_TOKENS)) {
      owned.push(visibleText(balancedInner(html, m.index + m[0].length, m[1])));
    }
  }

  const usernameKey = String(username || '').toLowerCase();
  REVIEW_OPEN_RE.lastIndex = 0;
  while ((m = REVIEW_OPEN_RE.exec(html))) {
    if (!classHasToken(m[2], REVIEW_CLASS_TOKENS)) continue;
    const block = balancedInner(html, m.index + m[0].length, m[1]);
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
 *   blocked?: boolean,         // anti-bot/5xx exhausted or an off-host redirect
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
  const timeoutMs = fetchTimeoutMs(env);
  const ua = userAgent(env);
  const headers = {
    'user-agent': ua,
    accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.9',
  };

  let lastStatus = null;
  let networkAttempts = 0;
  let fetches = 0;
  // A redirect off the pinned profile, or a 403/429/5xx retried to exhaustion,
  // is a blocked read, not a clean miss: the handler answers retryable 503.
  let blocked = false;
  const profilePathPrefix = new URL(
    base + '/u/' + encodeURIComponent(username) + '/',
  ).pathname;
  // Surfaces that already answered cleanly (200 token-absent, or a 404 on an
  // alternate surface): retry rounds skip them so the backoff ladder only
  // spends fetches on surfaces that failed or were blocked, and a clean miss
  // costs nothing extra.
  const settled = new Set();

  // Round-robin over the surfaces, at most MAX_FETCHES_PER_VERIFY requests in
  // total: a blocked profile still gets the alternate surfaces tried, while
  // the hard budget bounds what one unauthenticated verify can amplify into.
  outer: for (let round = 0; round < attempts; round++) {
    for (const [surfaceIndex, template] of templates.entries()) {
      if (round > 0 && settled.has(surfaceIndex)) continue;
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
        if (!landedOnPinned(res, url, profilePathPrefix)) {
          // Redirected off the pinned profile: never parse the document.
          blocked = true;
          lastStatus = res.status;
          continue;
        }
        if (res.status === 200) html = await readTextCapped(res);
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
        // Only owner-authored text counts: a token in a comment or another
        // user's review on this page must not satisfy the challenge.
        if (extractOwnedText(html, username).includes(token)) {
          // The canonical display case is only trusted from the profile page
          // itself (surface 0). The status/reviews subpages carry page chrome
          // in their og:title/h1, so their extract is not the account name;
          // returning null lets finalizeBinding fall back to the stored case
          // instead of falsely reporting a rename.
          const canonicalUsername = surfaceIndex === 0
            ? extractCanonicalUsername(html)
            : null;
          return { found: true, canonicalUsername: canonicalUsername || null };
        }
        // Surface answered but the token is not here: move to the next
        // surface without burning more fetches on this one, and settle it so
        // retry rounds do not re-fetch a surface that answered cleanly.
        lastStatus = 'token-absent';
        settled.add(surfaceIndex);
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
        settled.add(surfaceIndex);
        continue;
      }

      // 403 anti-bot or 5xx: retry this surface on the next round.
      lastStatus = res.status;
      if (res.status === 403 || res.status === 429 || res.status >= 500) blocked = true;
    }
  }

  if (fetches > 0 && networkAttempts === fetches) {
    return { found: false, networkError: true, lastStatus };
  }
  if (blocked) {
    return { found: false, blocked: true, lastStatus };
  }
  return { found: false, notFound: false, lastStatus };
}

/* ---------------- Read A: the Anubis-free turbo search surface ------------- */

// Card links in the turbo search response. Owner and slug come straight from
// the href, so the owner's canonical display case is taken from the site, not
// from client input.
const LIST_HREF_RE = /<a[^>]+href=["']\/u\/([A-Za-z0-9_-]+)\/list\/([A-Za-z0-9_-]+)\//g;

const TURBO_LIST_PATH = '/search/results.turbo_stream';

/**
 * Read A: search Backloggd's list cards for the challenge token (the user
 * proves ownership by creating a PUBLIC list titled exactly the token).
 *
 * The turbo endpoint is verified Anubis-free and needs no cookies, but the
 * response is guarded anyway: an Anubis page here is retryable, never content.
 *
 * @param {object} opts
 * @param {object} opts.env
 * @param {string} opts.token       challenge token (searched lowercased)
 * @param {Function} [opts.fetchImpl] injectable fetch (tests)
 * @returns {Promise<{
 *   networkError?: boolean,
 *   httpError?: boolean,
 *   anubis?: boolean,
 *   matches: Array<{ owner: string, slug: string }>,
 *   fetches: number,
 * }>}
 */
export async function fetchTurboListMatches(opts) {
  const { env, token } = opts;
  const fetchImpl = opts.fetchImpl || fetch;
  const base = baseUrl(env);
  const query = String(token).toLowerCase();
  const url =
    base + TURBO_LIST_PATH + '?' + new URLSearchParams({ query, type: 'lists' }).toString();
  const timeoutMs = fetchTimeoutMs(env);
  const headers = {
    'user-agent': userAgent(env),
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.9',
  };

  let lastNetwork = false;
  let fetches = 0;
  // One attempt, one network-level retry: bounded by MAX_READ_A_FETCHES.
  for (let attempt = 0; attempt < MAX_READ_A_FETCHES; attempt++) {
    if (attempt > 0) await sleep(DEFAULT_RETRY_BASE_MS);
    fetches++;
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
      if (!landedOnPinned(res, url)) {
        // Redirected off the pinned host: never parse the document.
        lastNetwork = false;
        return { matches: [], fetches, anubis: false, httpError: true };
      }
      if (res.status === 200) html = await readTextCapped(res);
    } catch {
      lastNetwork = true;
      continue;
    }
    if (res.status !== 200) {
      lastNetwork = false;
      return { matches: [], fetches, anubis: false, httpError: true };
    }
    if (ANUBIS_PAGE_RE.test(html)) {
      // Never parsed as content (see fetchProfileForToken).
      return { matches: [], fetches, anubis: true };
    }
    const matches = [];
    for (const m of html.matchAll(LIST_HREF_RE)) {
      matches.push({ owner: m[1], slug: m[2] });
    }
    return { matches, fetches, anubis: false };
  }
  return { matches: [], fetches, anubis: false, networkError: lastNetwork };
}

/* ---------------- list page extraction (relayed Read B) -------------------- */

// The list page's title: h1 first, then the og:title meta.
const LIST_TITLE_RES = [
  /<h1[^>]*>([^<]+)<\/h1>/i,
  /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i,
  /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i,
];
// Root profile links only (/u/<name>/): the byline's owner link. Deeper
// surfaces (/u/<name>/games/...) are someone else's navigation, not authorship.
const OWNER_LINK_RE = /<a[^>]+href=["']\/u\/([A-Za-z0-9_-]+)\/["']/g;

/**
 * Extract the owner and the title from a Backloggd list page (relayed Read B
 * carrier). The list URL already pins the owner (/u/<key>/list/<slug>/ is
 * served from the owner's own space only); the byline link corroborates it
 * and supplies the canonical display case.
 *
 * Returns { owner, title } with owner/title null when absent - the live
 * markup may need tuning, exactly like the profile extractors above, so the
 * caller treats a missing owner as "cannot contradict the pinned URL".
 */
export function extractListInfo(html) {
  if (typeof html !== 'string') return { owner: null, title: null };
  let title = null;
  for (const re of LIST_TITLE_RES) {
    const m = html.match(re);
    if (m && m[1].trim()) {
      title = m[1].trim().replace(/\s*[-|]\s*Backloggd\s*$/i, '');
      break;
    }
  }
  // The owner byline repeats; the most frequent root /u/ link is the author.
  const tally = new Map();
  for (const m of html.matchAll(OWNER_LINK_RE)) {
    const key = m[1].toLowerCase();
    const entry = tally.get(key) || { count: 0, owner: m[1] };
    entry.count++;
    tally.set(key, entry);
  }
  let owner = null;
  let best = 0;
  for (const entry of tally.values()) {
    if (entry.count > best) {
      best = entry.count;
      owner = entry.owner;
    }
  }
  return { owner, title };
}