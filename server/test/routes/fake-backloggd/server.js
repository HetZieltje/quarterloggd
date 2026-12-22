// Plain-node fake Backloggd profile server (ARCHITECTURE.md section 11:
// "a fake Backloggd profile page server for the verification fetcher").
//
// Serves fixture profiles under /u/<username>/ plus the alternate surfaces
// (status, reviews), with per-profile knobs:
//   - canonical display case (served via <meta name="username">)
//   - notFound: every surface 404s (username does not resolve)
//   - antiBot: per-surface 403 (the anti-bot case from the failure ladder)
//   - networkError: sockets destroyed (network-level failure)
//   - anubis: Anubis proof-of-work gate. `true` or { difficulty } - a bare
//     fetch gets a challenge page; a valid pass-challenge mints the clearance
//     cookie that unlocks the real content (release 2.3.0 dance).
//   - tokens: challenge tokens placed on a chosen surface (bio/status/review)
//   - commentTokens: tokens placed in a comment authored by another user
//
// Release 2.3.0 adds the two-reader surfaces:
//   - GET /search/results.turbo_stream?query=<q>&type=lists - the Anubis-free
//     turbo search; cards are shaped after the real saved fixture HTML.
//     Any other `type` answers 500 like the real site.
//   - GET /u/<owner>/list/<slug>/ - list pages (h1 title + owner byline),
//     gated by the same Anubis machinery, with per-list knobs: notFound,
//     redirectTo (steers the cleared fetch away - the res.url post-check
//     must catch it), ownerCanonical.
//
// An admin API (POST/GET /__admin/*) lets the workerd-side tests configure
// fixtures and inspect the request log (paths + user agents).
//
// Runs in the node main process (vitest globalSetup); tests reach it over
// real HTTP from workerd.

import http from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

const REQUEST_LOG_CAP = 1000;
const CHALLENGE_CAP = 2000;

const TEST_COOKIE_PREFIX = 'techaro.lol-anubis-cookie-verification';
const AUTH_COOKIE_PREFIX = 'techaro.lol-anubis-auth';
// Deployment-specific suffix: handlers must match the prefix generically.
const COOKIE_SUFFIX = '-fakesuffix';

function sha256hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const pair of header.split(';')) {
    const idx = pair.indexOf('=');
    if (idx > 0) out[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
  return out;
}

function anubisChallengePage(challenge, garbled) {
  // `garbled` simulates format drift: an Anubis page whose embedded JSON the
  // worker cannot parse (the retryable-anubis branch, never parsed as
  // content).
  const payload = garbled
    ? '{"challenge":{"id":"truncated'
    : JSON.stringify({
        challenge: {
          id: challenge.id,
          randomData: challenge.randomData,
          method: 'fast',
          issuedAt: new Date(challenge.issuedAt).toISOString(),
          metadata: { blob: '' },
        },
        rules: { difficulty: challenge.difficulty },
      });
  return [
    '<!doctype html><html><head>',
    '<title>Making sure you&#39;re not a bot!</title>',
    '</head><body>',
    '<div id="anubis-main">Making sure you&#39;re not a bot!</div>',
    `<form id="anubis-fallback"><input type="hidden" name="anubis" value=""/></form>`,
    `<script id="anubis_challenge" type="application/json">${payload}</script>`,
    `<script id="anubis_version">v1.28.2</script>`,
    '</body></html>',
  ].join('');
}

function htmlFor(profile, surface, tokens) {
  const tokenText = tokens.map((t) => t.token).join(' ');
  const commentText = profile.commentTokens.map((t) => t.token).join(' ');
  const parts = [
    '<!doctype html>',
    '<html><head>',
    `<meta name="username" content="${profile.canonical}">`,
    `<title>${profile.canonical} - Backloggd</title>`,
    '</head><body>',
    `<h1>${profile.canonical}</h1>`,
    `<div class="user-bio">${surface === 'profile' ? tokenText : ''}</div>`,
    `<div class="user-status">${surface === 'status' ? tokenText : ''}</div>`,
    // A comment by someone else: never owner-authored, however it looks.
    '<div class="comments">',
    '<div class="comment">',
    '<a class="comment-author" href="/u/otheruser/">otheruser</a>',
    `<div class="comment-body">${commentText}</div>`,
    '</div>',
    '</div>',
  ];
  if (surface === 'reviews') {
    parts.push(
      '<div class="review-card">',
      `<a class="review-author" href="/u/${profile.username}/">${profile.canonical}</a>`,
      `<div class="review-text">${tokenText}</div>`,
      '</div>',
    );
  }
  parts.push('</body></html>');
  return parts.join('\n');
}

// Turbo list cards, shaped after the real saved fixture
// (qs-turbo-zelda.html): cover link, title link in an h2.list-display-title,
// and the "by <owner>" byline. The owner appears in every href.
function htmlForTurboListCard(list) {
  const href = `/u/${list.ownerHref}/list/${list.slug}/`;
  return [
    '<div class="col-12 col-md-6 col-lg-4 mb-2 result">',
    '\t<div class="row list-display">',
    '\t<div class="col-12">',
    `\t\t<a href="${href}">`,
    '\t\t\t<div class="card-stack position-relative">',
    '<div class="card mx-auto game-cover overlay-hide" game_id="" >',
    '</div>',
    '\t\t\t</div>',
    '\t\t</a>',
    '\t</div>',
    '\t\t<div class="col-12">',
    '\t\t\t<div class="row">',
    '\t\t\t\t<div class="col">',
    `\t\t\t\t\t<h2 class="list-display-title"><a class="secondary-link" href="${href}">${list.title}</a></h2>`,
    '\t\t\t\t</div>',
    '\t\t\t</div>',
    '\t\t\t\t<div class="row">',
    '\t\t\t\t\t\t<div class="col-auto pr-1">',
    `\t\t\t\t\t\t\t<p class="mb-0 entries-count">by <a class="subtle-link" href="/u/${list.ownerHref}/">${list.ownerHref}</a> |</p>`,
    '\t\t\t\t\t\t</div>',
    '\t\t\t\t</div>',
    '\t\t</div>',
    '</div>',
    '</div>',
  ].join('\n');
}

function htmlForTurbo(lists, query) {
  const cards = [];
  for (const l of lists) {
    if (l.hidden || !l.title.toLowerCase().includes(query)) continue;
    // Extra cards first: they model other accounts' lists sharing this slug,
    // returned by the search ahead of the owner's own card. The real search
    // order is not the pinned owner's, and the server must prefer the owner.
    for (const extra of l.extraCards) cards.push(htmlForTurboListCard(extra));
    cards.push(htmlForTurboListCard(l));
  }
  return [
    '<turbo-stream action="append" target="search-results"><template>',
    '\t',
    cards.join('\n'),
    '<div data-controller="postload" data-postload-type-value="game-covers-search"></div>',
    '</template></turbo-stream>\t<turbo-stream action="remove" target="pagination"></turbo-stream>',
  ].join('');
}

// List page: h1 title + the owner byline, shaped after the turbo card's
// header block (the live markup gets tuned by the first live run, like the
// profile extractors).
function htmlForList(list) {
  const owner = list.ownerCanonical || list.ownerHref;
  return [
    '<!doctype html>',
    '<html><head>',
    `<title>${list.title} - Backloggd</title>`,
    `<meta property="og:title" content="${list.title} - Backloggd">`,
    '</head><body>',
    `<h1 class="list-display-title">${list.title}</h1>`,
    `<p class="mb-0 entries-count">by <a class="subtle-link" href="/u/${list.ownerHref}/">${owner}</a> |</p>`,
    `<a class="game-link" href="/games/">Backloggd</a>`,
    '</body></html>',
  ].join('\n');
}

export function createFakeBackloggdServer() {
  /** @type {Map<string, object>} username (lowercase) -> profile fixture */
  const profiles = new Map();
  /** @type {Map<string, object>} slug -> list fixture (owner lowercased in owner) */
  const lists = new Map();
  /** @type {Map<string, object>} anubis challenge id -> {randomData, difficulty, issuedAt} */
  const challenges = new Map();
  /** @type {Array<{path: string, ua: string|null}>} */
  const requests = [];

  function reset() {
    profiles.clear();
    lists.clear();
    challenges.clear();
    requests.length = 0;
  }

  function registerProfile(fixture) {
    const username = String(fixture.username || '').toLowerCase();
    if (!username) throw new Error('fixture.username required');
    profiles.set(username, {
      username,
      canonical: fixture.canonical || fixture.username,
      notFound: Boolean(fixture.notFound),
      networkError: Boolean(fixture.networkError),
      anubis:
        fixture.anubis === true
          ? { difficulty: 5 }
          : fixture.anubis && typeof fixture.anubis === 'object'
            ? { difficulty: Number(fixture.anubis.difficulty) || 5 }
            : null,
      antiBot: {
        profile: Boolean(fixture.antiBot && fixture.antiBot.profile),
        status: Boolean(fixture.antiBot && fixture.antiBot.status),
        reviews: Boolean(fixture.antiBot && fixture.antiBot.reviews),
      },
      tokens: Array.isArray(fixture.tokens) ? fixture.tokens : [],
      commentTokens: Array.isArray(fixture.commentTokens) ? fixture.commentTokens : [],
    });
  }

  function registerList(fixture) {
    const slug = String(fixture.slug || fixture.title || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    const owner = String(fixture.owner || '').toLowerCase();
    if (!slug || !owner) throw new Error('list fixture requires owner and title');
    lists.set(slug, {
      slug,
      owner,
      ownerHref: fixture.ownerHref || owner,
      ownerCanonical: fixture.ownerCanonical || null,
      title: String(fixture.title),
      // Other accounts' lists that share this slug (same title, different
      // owner). Rendered into the turbo search only; the list page still
      // resolves by its own owner.
      extraCards: (Array.isArray(fixture.extraCards) ? fixture.extraCards : []).map((card) => ({
        slug,
        owner: String(card.owner || '').toLowerCase(),
        ownerHref: card.ownerHref || String(card.owner || ''),
        title: String(fixture.title),
      })),
      notFound: Boolean(fixture.notFound),
      hidden: Boolean(fixture.hidden),
      redirectTo: fixture.redirectTo || null,
      garbled: Boolean(fixture.garbled),
      anubis:
        fixture.anubis === true
          ? { difficulty: 5 }
          : fixture.anubis && typeof fixture.anubis === 'object'
            ? { difficulty: Number(fixture.anubis.difficulty) || 5 }
            : null,
    });
  }

  function issueChallenge(difficulty) {
    const challenge = {
      id: randomUUID(),
      randomData: randomBytes(64).toString('hex'),
      difficulty,
      issuedAt: Date.now(),
    };
    challenges.set(challenge.id, challenge);
    if (challenges.size > CHALLENGE_CAP) {
      challenges.delete(challenges.keys().next().value);
    }
    return challenge;
  }

  // Anubis gate around a protected page. No clearance -> challenge page +
  // test cookie (presence-checked at pass time, like the real deployment).
  function anubisGate(res, challenge, garbled) {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'set-cookie': `${TEST_COOKIE_PREFIX}${COOKIE_SUFFIX}=${challenge.id}; Path=/; HttpOnly; SameSite=Lax`,
    });
    res.end(anubisChallengePage(challenge, garbled));
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1`);
    const pathname = url.pathname;

    // ---- Admin API ----
    if (pathname === '/__admin/reset' && req.method === 'POST') {
      reset();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (pathname === '/__admin/profile' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try {
          registerProfile(JSON.parse(body));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } catch (err) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(err.message || err) }));
        }
      });
      return;
    }
    if (pathname === '/__admin/list' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try {
          registerList(JSON.parse(body));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } catch (err) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(err.message || err) }));
        }
      });
      return;
    }
    if (pathname === '/__admin/requests' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ requests: requests.slice() }));
      return;
    }
    if (pathname.startsWith('/__admin/')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'unknown_admin_endpoint' }));
      return;
    }

    // ---- Anubis pass-challenge (the dance's step 2) ----
    if (pathname === '/.within.website/x/cmd/anubis/api/pass-challenge') {
      requests.push({
        path: pathname,
        ua: req.headers['user-agent'] || null,
        // The pass parameters, so tests can assert the relayed-read contract
        // (full-hex response, decimal nonce, pinned redir, sane elapsedTime).
        pass: {
          id: url.searchParams.get('id') || '',
          response: url.searchParams.get('response') || '',
          nonce: url.searchParams.get('nonce') || '',
          redir: url.searchParams.get('redir') || '',
          elapsedTime: url.searchParams.get('elapsedTime') || '',
        },
      });
      if (requests.length > REQUEST_LOG_CAP) requests.shift();
      const cookies = parseCookies(req);
      const hasTestCookie = Object.keys(cookies).some((name) =>
        name.toLowerCase().startsWith(TEST_COOKIE_PREFIX),
      );
      const challenge = challenges.get(url.searchParams.get('id') || '');
      const response = url.searchParams.get('response') || '';
      const nonce = url.searchParams.get('nonce') || '';
      const difficulty = challenge ? challenge.difficulty : 0;
      const expected = challenge ? sha256hex(challenge.randomData + nonce) : '';
      if (
        !challenge ||
        !hasTestCookie ||
        response !== expected ||
        !expected.startsWith('0'.repeat(difficulty))
      ) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('access denied');
        return;
      }
      challenges.delete(challenge.id);
      res.writeHead(302, {
        location: url.searchParams.get('redir') || '/',
        'set-cookie': `${AUTH_COOKIE_PREFIX}${COOKIE_SUFFIX}=${challenge.id}; Path=/; HttpOnly; SameSite=Lax`,
      });
      res.end();
      return;
    }

    // ---- Turbo search (Anubis-free on the real site) ----
    if (pathname === '/search/results.turbo_stream') {
      requests.push({ path: pathname, ua: req.headers['user-agent'] || null });
      if (requests.length > REQUEST_LOG_CAP) requests.shift();
      const type = url.searchParams.get('type') || '';
      if (type !== 'lists') {
        res.writeHead(500, { 'content-type': 'text/html; charset=utf-8' });
        res.end('error page');
        return;
      }
      const query = (url.searchParams.get('query') || '').toLowerCase();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(htmlForTurbo([...lists.values()], query));
      return;
    }

    // ---- List pages (/u/<owner>/list/<slug>/) ----
    const listMatch = pathname.match(/^\/u\/([^/]+)\/list\/([^/]+)\/?$/);
    if (listMatch) {
      requests.push({ path: pathname, ua: req.headers['user-agent'] || null });
      if (requests.length > REQUEST_LOG_CAP) requests.shift();
      const owner = decodeURIComponent(listMatch[1]).toLowerCase();
      const slug = decodeURIComponent(listMatch[2]).toLowerCase();
      const list = lists.get(slug) && lists.get(slug).owner === owner ? lists.get(slug) : null;
      const gate = list && list.anubis ? list.anubis : null;
      if (gate) {
        const cookies = parseCookies(req);
        const cleared = Object.keys(cookies).some((name) =>
          name.toLowerCase().startsWith(AUTH_COOKIE_PREFIX),
        );
        if (!cleared) {
          anubisGate(res, issueChallenge(gate.difficulty), list.garbled);
          return;
        }
      }
      if (!list || list.notFound) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      if (list.redirectTo) {
        res.writeHead(302, { location: list.redirectTo });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(htmlForList(list));
      return;
    }

    // ---- Public profile surfaces ----
    const target = surfaceOf(pathname);
    requests.push({ path: pathname, ua: req.headers['user-agent'] || null });
    if (requests.length > REQUEST_LOG_CAP) requests.shift();

    if (!target) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }

    const profile = profiles.get(target.name);
    if (!profile || profile.notFound) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    if (profile.networkError) {
      // Network-level failure: a truncated body. Content-Length promises 200
      // bytes but only 13 arrive before the connection closes (connection:
      // close forces the socket shut instead of keep-alive), so the fetcher
      // sees a body-read failure at the network level.
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': '200',
        connection: 'close',
      });
      res.write('<html>partial');
      res.end();
      return;
    }
    if (profile.anubis) {
      const cookies = parseCookies(req);
      const cleared = Object.keys(cookies).some((name) =>
        name.toLowerCase().startsWith(AUTH_COOKIE_PREFIX),
      );
      if (!cleared) {
        anubisGate(res, issueChallenge(profile.anubis.difficulty));
        return;
      }
    }
    if (profile.antiBot[target.surface]) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('anti-bot challenge');
      return;
    }

    const tokens = profile.tokens.filter((t) => (t.surface || 'profile') === target.surface);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(htmlFor(profile, target.surface, tokens));
  });

  return { server, profiles, lists, challenges, requests, reset, registerProfile, registerList };
}

function surfaceOf(pathname) {
  // /u/<name>/ -> profile; /u/<name>/status/ -> status; /u/<name>/reviews/ -> reviews
  const m = pathname.match(/^\/u\/([^/]+)\/(status|reviews)?\/?$/);
  if (!m) return null;
  const name = decodeURIComponent(m[1]).toLowerCase();
  const surface = m[2] || 'profile';
  return { name, surface };
}
