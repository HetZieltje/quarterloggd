// Plain-node fake Backloggd profile server (V2-ARCHITECTURE.md section 11:
// "a fake Backloggd profile page server for the verification fetcher").
//
// Serves fixture profiles under /u/<username>/ plus the alternate surfaces
// (status, reviews), with per-profile knobs:
//   - canonical display case (served via <meta name="username">)
//   - notFound: every surface 404s (username does not resolve)
//   - antiBot: per-surface 403 (the anti-bot case from the failure ladder)
//   - networkError: sockets destroyed (network-level failure)
//   - tokens: challenge tokens placed on a chosen surface (bio/status/review)
//   - commentTokens: tokens placed in a comment authored by another user
//
// An admin API (POST/GET /__admin/*) lets the workerd-side tests configure
// fixtures and inspect the request log (paths + user agents).
//
// Runs in the node main process (vitest globalSetup); tests reach it over
// real HTTP from workerd.

import http from 'node:http';

const REQUEST_LOG_CAP = 1000;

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

export function createFakeBackloggdServer() {
  /** @type {Map<string, object>} username (lowercase) -> profile fixture */
  const profiles = new Map();
  /** @type {Array<{path: string, ua: string|null}>} */
  const requests = [];

  function reset() {
    profiles.clear();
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
      anubis: Boolean(fixture.anubis),
      antiBot: {
        profile: Boolean(fixture.antiBot && fixture.antiBot.profile),
        status: Boolean(fixture.antiBot && fixture.antiBot.status),
        reviews: Boolean(fixture.antiBot && fixture.antiBot.reviews),
      },
      tokens: Array.isArray(fixture.tokens) ? fixture.tokens : [],
      commentTokens: Array.isArray(fixture.commentTokens) ? fixture.commentTokens : [],
    });
  }

  function surfaceOf(pathname) {
    // /u/<name>/ -> profile; /u/<name>/status/ -> status; /u/<name>/reviews/ -> reviews
    const m = pathname.match(/^\/u\/([^/]+)\/(status|reviews)?\/?$/);
    if (!m) return null;
    const name = decodeURIComponent(m[1]).toLowerCase();
    const surface = m[2] || 'profile';
    return { name, surface };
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
      // Anubis proof-of-work challenge page: HTTP 200 with the challenge
      // script, like the real site serves to non-browser clients.
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><head><title>Making sure you&#39;re not a bot!</title></head>'
        + '<body><div id="anubis-main">'
        + '<script id="anubis_challenge" type="application/json">{"challenge":{}}</script>'
        + '</div></body></html>',
      );
      return;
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

  return { server, profiles, requests, reset, registerProfile };
}