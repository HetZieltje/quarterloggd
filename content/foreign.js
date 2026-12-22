/* Quarterloggd — foreign surfaces (content script, isolated world)
 *
 * Cross-user profile rendering plus the multi-rater surfaces (home feed,
 * friends activity, game-page friend plays): on those surfaces this module
 * asks the service worker for exact quarter ratings (anonymous read tier;
 * the SW owns the cache, the sharing checks and ALL server I/O — the
 * content script never holds keys and never fetches the API directly) and
 * paints the fetched values into the page's EXISTING widgets through the
 * shared geometry/histogram paths (content/geometry.js,
 * content/histogram.js). No elements are added or removed except the
 * histogram's second bar; the site UI stays untouched.
 *
 * Failure semantics (binding): unregistered target, sharing off, show-others
 * off, or an unreachable server all leave the page looking exactly like the
 * native render; every outcome is logged to the page console (warn on a
 * failed read, info when show-others is off or nothing is shared) so a blank
 * profile is diagnosable. Fetched star values are validated as exact
 * quarters before rendering (defense in depth — the SW already sanitizes).
 * Pages without a profile, feed or friend-plays surface: nothing happens.
 *
 * The own profile renders from local storage on the own-profile surface
 * (content/own-profile.js): when the shared client's surface detection says
 * this page is the signed-in user's own, this module deliberately does not
 * paint server values over those rows, and it never publishes a ratings
 * map for that page.
 *
 * The shared observer/Turbo/settings routing lives in content/client.js
 * (loaded first); this module registers its mutation classifier and its
 * navigation/toggle handlers with it. Render scheduling stays here.
 */
(() => {
  'use strict';
  if (window.__bgdQS2ClientLoaded) return;
  window.__bgdQS2ClientLoaded = true;

  const LOG = '[BQD]';
  // v2.6.8 gap 1: getManifest can throw once the execution context is dead.
  let EXT_VERSION = 'dev';
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest) {
      EXT_VERSION = chrome.runtime.getManifest().version;
    }
  } catch (_) { /* dead context: keep 'dev' */ }
  // The page-user charset check lives in ONE place: client.js's
  // pageUser() (v2.5.1; that file loads first and profileUsername delegates
  // to it). Same shape the read tier validates for game ids (section 7).
  const GAME_ID_RE = /^\d{1,12}$/;
  // Same rater charset the SW validates a username against before any request:
  // an entry whose extracted rater fails this is skipped, never fetched wrong.
  const USERNAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

  // The shared geometry path (content/geometry.js, first file of the
  // isolated-world array). A missing object means nothing to paint with:
  // every render path degrades to "page looks exactly like the native render".
  const geom = window.__bgdQSGeometry;
  // The shared histogram treatment (content/histogram.js, in the
  // isolated-world array before this file). A missing object means the
  // foreign-profile histogram stays native, like the geometry above.
  const hist = window.__bgdQSHistogram;

  // gameId -> clamped stars for the CURRENT profile; null until the SW answers.
  let fetched = null;
  // The username `fetched` belongs to. Guards every paint path against a
  // Turbo document swap racing the SW response: between the body swap and
  // turbo:load, `fetched` still holds the old profile's map and a mutation
  // could paint it into the new document.
  let fetchedFor = '';
  // v2.5.4: the homepage "Latest from friends" feed (and the friends activity
  // page) shows MANY raters at once, so the feed map is rater-keyed:
  // Map<raterUsername, Map<gameId, stars>>. Null until the SW answers; the
  // same invalidation rules as `fetched` apply (reqSeq, turbo:load, toggle).
  // v2.5.5: the game-page friend-plays strip shares the SAME rater-keyed map
  // (one requestRatings per distinct rater across every present surface).
  let feedFetched = null;
  // The document (pathname+search) the feedFetched map belongs to. During a
  // Turbo body swap before turbo:load the observer can otherwise paint the old
  // page's rater map into the new page's rows; the render passes refuse a map
  // whose document key no longer matches the live document.
  let feedFetchedFor = '';
  function feedDocKey() { return location.pathname + location.search; }
  // Monotonic request id: a Turbo navigation invalidates in-flight responses.
  let reqSeq = 0;
  // v2.5.12: raters already requested for the current document (reset with
  // feedFetched). A rater that appears AFTER the first read (infinite scroll, a
  // lazy feed entry) is fetched by the debounced top-up below instead of
  // staying at the site's floored value until the next navigation.
  let requestedRaters = new Set();
  let raterTopUpTimer = null;
  // Cap concurrent SW profile reads: a busy homepage names dozens of raters at
  // once and an unbounded Promise.all stampedes the server's rate limit - every
  // over-limit entry then silently stays unenhanced (the SW does not retry).
  const RATER_CONCURRENCY = 4;

  // v2.5.0: the fetched map is also the exact-value source for own-profile.js's
  // quarter-aware sort on foreign collection views (/u/<name>/games/.../by/
  // user-rating/). Publish it for that consumer; the version participates in the
  // sort cache key so a refreshed map re-orders even when the rows did not
  // change. The refine call lands the order without waiting for the next
  // childList mutation - the paint itself writes style attributes only, which
  // the scan observer does not watch.
  let publishVersion = 0;
  function publishProfileRatings(username, map) {
    // Security review NIT: publish a COPY - the live `fetched` Map stays the
    // paint path's private property, so no consumer of the published object
    // can corrupt it by mutating it.
    window.__bgdQS2Profile = { username, ratings: new Map(map), version: ++publishVersion };
    // Security review MINOR: first-class isolated-world signal, not the debug
    // hook - own-profile.js listens for 'bgd-qs2-profile' and re-runs the
    // sort refinement immediately (the paint writes style attributes only,
    // which the scan observer does not watch). The page's main world cannot
    // see or spoof this event.
    window.dispatchEvent(new CustomEvent('bgd-qs2-profile'));
  }
  function clearProfileRatings() {
    window.__bgdQS2Profile = null;
    // Announce the retirement so own-profile.js re-runs its sort/filter
    // refinement NOW instead of keeping the retired map's order and hidden
    // rows until the next scan. The consumer treats a null map as "no exact
    // values" and leaves the site's order standing, so this is always safe.
    window.dispatchEvent(new CustomEvent('bgd-qs2-profile'));
  }

  // The own-surface gate (the shared client exposes it for live probing via
  // __bgdQSDebug). The own profile is painted from local storage by the
  // own-profile surface; painting server values over it could fight the
  // storage path, so this module stays out. When the
  // gate cannot be evaluated the conservative answer is "own" (never paint).
  //
  // isOwnProfileSurface() is false both for a genuinely foreign page AND while
  // the signed-in identity has not hydrated (selfUsername() null) - treating
  // that second case as "foreign" painted server values over the own profile's
  // rows and published a map that flipped the foreign sort on for our own
  // games page. So a non-true answer from it is not enough: paint only on a
  // POSITIVE foreign signal - a known page user that differs from a known self,
  // or a signed-out page (no self to be). Otherwise stay out like the own case.
  function ownSurface() {
    const dbg = window.__bgdQSDebug;
    if (!dbg || typeof dbg.isOwnProfileSurface !== 'function') return true;
    try {
      if (dbg.isOwnProfileSurface()) return true;
      const self = typeof dbg.selfUsername === 'function' ? dbg.selfUsername() : null;
      const pageUser = typeof dbg.pageUser === 'function' ? dbg.pageUser() : null;
      const norm = v => {
        try { return String(v).normalize('NFC').toLowerCase(); }
        catch (_) { return String(v).toLowerCase(); }
      };
      if (pageUser && self && norm(pageUser) !== norm(self)) return false;
      if (pageUser && !self && document.body &&
          document.body.dataset.authenticated === 'false') return false;
      return true;
    } catch (_) { return true; }
  }

  // Positively the own profile (never "unknown"): only used to skip the fetch
  // entirely - the conservative ownSurface() still guards every paint.
  function confirmedOwnSurface() {
    const dbg = window.__bgdQSDebug;
    if (!dbg || typeof dbg.isOwnProfileSurface !== 'function') return false;
    try { return !!dbg.isOwnProfileSurface(); } catch (_) { return false; }
  }

  // The /u/<username> segment of the current page, charset-validated; null on
  // non-profile pages or invalid names (nothing is requested for those).
  // v2.5.1: the decode + charset check lives in ONE place - client.js's
  // pageUser() (exposed on __bgdQSDebug; that file loads first, and this
  // module already treats a missing debug surface as "stay inert" via
  // ownSurface()). Without it this module stays inert, same as before.
  function profileUsername() {
    const dbg = window.__bgdQSDebug;
    if (!dbg || typeof dbg.pageUser !== 'function') return null;
    try { return dbg.pageUser(); } catch (_) { return null; }
  }

  // Defense in depth: only an exact quarter in [0.5, 5] ever reaches the
  // renderer. Off-grid or out-of-range values are REJECTED (null), never
  // snapped/clamped onto a fabricated rating — a corrupt 4.9 must not paint
  // as 5.0. Strict type gate first — same contract as the own-profile surface's validStoredStars:
  // Number() coercion would admit true, '4.25', ['4.25'] and render them as
  // ratings. The floor is 0.5, not 0.25: the product never stores a 0.25
  // rating (the own-profile surface's validStoredStars rejects it, the histogram treats the 0.25
  // slot as dead), so admitting one here paints a quarter the rest of the
  // page cannot agree with. One shared validity rule at the boundary.
  function clampQuarter(value) {
    const n = typeof value === 'number' ? value : NaN;
    if (!Number.isFinite(n) || n < 0.5 || n > 5) return null;
    const scaled = n * 4;
    if (Math.abs(scaled - Math.round(scaled)) > 1e-9) return null;
    return Math.round(scaled) / 4;
  }

  // One SW round trip. Every failure mode (no worker, lastError, malformed
  // response) resolves to null so the caller can leave the page at the native
  // render. An MV3 worker is killed mid-read or is still cold-starting often
  // enough that a dead port or a slow first answer is the norm, not the
  // exception, so a failure is retried before the page gives up: each retry is
  // a fresh round trip that wakes the worker and lets it answer.
  function requestRatings(username, attempt) {
    attempt = attempt || 0;
    // Generation captured at entry: a navigation or show-others flip bumps
    // reqSeq, so a queued retry or a late answer from a stale generation
    // settles null instead of repainting a page that no longer exists.
    const gen = reqSeq;
    return new Promise(resolve => {
      let settled = false;
      // Once a retry is queued the in-flight callback must not also resolve:
      // a late success would overlap the retry and hand the caller a value
      // from the generation that already gave up.
      let retrying = false;
      let timeout = null;
      const stale = () => gen !== reqSeq;
      const done = v => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        resolve(v);
      };
      const fail = () => {
        if (settled || retrying) return;
        retrying = true;
        if (timeout) clearTimeout(timeout);
        if (attempt >= 2 || stale()) { done(null); return; }
        // Short beat so a worker that was just killed can restart before the
        // next round trip lands.
        timeout = setTimeout(() => {
          if (settled) return;
          if (stale()) { done(null); return; }
          requestRatings(username, attempt + 1).then(done);
        }, 250);
      };
      timeout = setTimeout(fail, 8000);
      try {
        chrome.runtime.sendMessage({ type: 'qs2_getProfileRatings', username }, resp => {
          if (settled || retrying) return;
          if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) { fail(); return; }
          done(resp && typeof resp === 'object' ? resp : null);
        });
      } catch (_) { fail(); }
    });
  }

  // v2.5.1 (race review MINOR): the paint overwrites the clip's percentage
  // width with pixels, and on the site's bare sorted views the percentage
  // width is the ONLY server-value source serverStarsOf can read. Record the
  // server value on the row before the first paint - same data-qs-server-rating
  // contract the own-profile surface uses on cards, 0-10 scale - so the sort's server-value fallback
  // and cache key never depend on a width we destroyed. Idempotent per row:
  // once THE ROW carries the attribute (or the value is unreadable), skip.
  // v2.5.3 (vision review MAJOR): the guard is per-ROW, not per-column - the
  // card now carries the same attribute (patchCards), and in a late-hydration
  // shape the card can be stamped before the row's first preservation. When
  // the column already holds the preserved value, it is authoritative: read
  // it from there instead of the card's data-rating, which the patch may have
  // overwritten with the exact value.
  // Mirror note: serverStarsOf (own-profile.js) reads this same
  // preserved -> data-rating -> width-% chain back at the stars scale
  // (÷2 / ÷20) while this writer stores the site's 0-10 scale (width-% ÷10
  // below) — a precedence change on either side must be mirrored on the other.
  function preserveServerRating(row) {
    if (row.hasAttribute('data-qs-server-rating')) return;
    const col = row.closest('.col-cus-user-games');
    let val = null;
    if (col) {
      const kept = col.querySelector('[data-qs-server-rating]');
      if (kept) {
        const p = parseFloat(kept.getAttribute('data-qs-server-rating'));
        if (Number.isFinite(p)) val = p;
      }
      if (val == null) {
        const rated = col.querySelector('[data-rating]');
        if (rated) {
          const r = parseFloat(rated.getAttribute('data-rating'));
          if (Number.isFinite(r)) val = r; // already the site's 0-10 scale
        }
      }
    }
    // v2.5.4: feed rows sit outside any collection column - the row's own
    // percentage width is the server value there (width% = (0-10 value) * 10).
    if (val == null) {
      const top = row.querySelector('.stars-top');
      const w = top && top.style.width;
      if (w && /%$/.test(w)) {
        const pct = parseFloat(w);
        if (Number.isFinite(pct)) val = pct / 10;
      }
    }
    if (val != null) row.setAttribute('data-qs-server-rating', String(val));
  }

  // v2.5.2: the when-added view (the collection default, /u/<u>/games/ and
  // /by/added/) renders rated cards WITHOUT a .star-ratings-static row - the
  // rating display is the card's data-rating attribute, which the site's tippy
  // onShow turns into the tooltip clip width (content.replace("width:0%",
  // "width:"+(10*e)+"%"), e = data-rating). Patch the attribute to the exact
  // quarter value on the site's 0-10 scale and the site's OWN code paints the
  // quarter precision - zero new UI, zero geometry of our own. Same contract
  // the own-profile upgradeProfileCards uses on own profiles: preserve the server value
  // before patching, mark what we wrote so the tooltip geometry fix and the
  // undo path can recognise our attribute.
  function patchCards() {
    document.querySelectorAll('.col-cus-user-games [game_id][data-rating]').forEach(card => {
      // Security review NIT: a nested duplicate inside a matching ancestor is
      // not the rendered card - the ancestor owns the patch.
      const outer = card.parentElement && card.parentElement.closest('[game_id][data-rating]');
      if (outer) return;
      const gid = card.getAttribute('game_id');
      const stars = fetched.get(gid);
      if (stars == null) return; // not in the shared map: server truth stands
      const exact = String(stars * 2); // our value on the site's 0-10 scale
      const cur = card.getAttribute('data-rating') || '0';
      // v1.9.4/1.9.5 contract: a value we did not write ourselves is the
      // server's - keep it accurate before patching.
      if (card.dataset.qsLocalWritten !== cur) card.setAttribute('data-qs-server-rating', cur);
      if (cur !== exact) card.setAttribute('data-rating', exact);
      // Security review MINOR (own-profile parity): the ownership mark is written
      // UNCONDITIONALLY - a half-star card (exact value === the site floor)
      // never changes data-rating, but the tooltip gate and the undo path
      // still need to recognise the card as ours.
      card.dataset.qsLocalWritten = exact;
      // Race review NIT: an open tooltip cloned from this card keeps its old
      // clip width (the popper observer only sees mutations inside the
      // popper) - re-fix it now that the reference carries the exact value.
      const refix = window.__bgdQS2RefixTips;
      if (typeof refix === 'function') refix(card, false);
    });
  }

  // Paint every static row whose game resolves into the fetched map, and patch
  // every card whose game does. Rows inside tippy poppers / the hidden template
  // resolve to null and stay untouched; the geometry helper is idempotent, so
  // re-painting is free.
  //
  // Observer/event triggers go through scheduleRenderRows: one rAF plus a
  // ~50 ms timer coalesces a mutation batch (or a resize drag) into a single
  // pass, and the caller declares which surfaces the triggering record could
  // possibly affect so unaffected passes (profile, feed, histogram, rater
  // top-up) are skipped entirely. renderRows itself stays the synchronous
  // full pass —
  // load() reads graphQuarters immediately after it, and the debug hook
  // (__bgdQS2Client.renderRows) keeps its call-and-painted contract.
  const RENDER_PROFILE = 1, RENDER_FEED = 2, RENDER_GRAPH = 4, RENDER_TOPUP = 8;
  const RENDER_REVIEWS = 16;
  const RENDER_ALL = RENDER_PROFILE | RENDER_FEED | RENDER_GRAPH | RENDER_TOPUP | RENDER_REVIEWS;
  let pendingRenderScopes = 0;
  let renderRafId = null;
  let renderTimerId = null;
  function cancelScheduledRender() {
    if (renderRafId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(renderRafId);
    renderRafId = null;
    if (renderTimerId !== null) { clearTimeout(renderTimerId); renderTimerId = null; }
    pendingRenderScopes = 0;
  }
  function scheduleRenderRows(scopes) {
    pendingRenderScopes |= scopes || RENDER_ALL;
    if (renderRafId !== null || renderTimerId !== null) return; // coalesce into the pending pass
    const armTimer = () => {
      renderRafId = null;
      renderTimerId = setTimeout(() => {
        renderTimerId = null;
        const s = pendingRenderScopes;
        pendingRenderScopes = 0;
        doRenderRows(s);
      }, 50);
    };
    if (typeof requestAnimationFrame === 'function') renderRafId = requestAnimationFrame(armTimer);
    else armTimer();
  }
  function doRenderRows(scopes) {
    const s = scopes || RENDER_ALL;
    // Review cards repaint and top up on every pass while present, not only
    // when a scope bit names them: the review section can render lazily after
    // the load pass, and a missed scope would leave the row at the site's
    // floored width.
    const hasReviews = !!document.querySelector('.review-card');
    if (s & RENDER_PROFILE) renderProfileRows();
    if (s & RENDER_FEED) { renderFeed(); renderFriendPlays(); }
    if ((s & RENDER_REVIEWS) || hasReviews) renderReviews();
    if (s & RENDER_GRAPH) renderGraph(); // v2.5.6: the histogram pass shares the load path
    // Entries added after the first read (infinite scroll) name raters we have
    // not requested yet: top them up, debounced so a scroll burst is one pass.
    // Only a record that ADDED feed/friend nodes (or the full load pass) can
    // have discovered new raters — a text/style rewrite or resize cannot.
    if ((s & RENDER_TOPUP) || hasReviews) scheduleRaterTopUp();
    // A lazy-added review card's first pass can run before its value exists
    // (the local read or the rater fetch has not settled yet), leaving the row
    // native until some unrelated mutation re-runs a pass. Keep re-painting any
    // unpainted review row on a short retry so it paints the moment its value
    // lands, matching the reload path.
    if (hasReviews) scheduleReviewRetry(true);
  }

  // Bounded retry for review rows that are present but still unpainted. Each
  // tick re-runs the review pass and re-arms while any entry lacks its fill,
  // stopping once every row is painted or the budget is spent. reset clears
  // the budget and timer (used on review mutations and Turbo navigation).
  const REVIEW_RETRY_MAX = 24;
  let reviewRetryTimer = 0;
  let reviewRetryTick = 0;

  // The review scope bits an added node could affect (a review card, its row,
  // or any wrapper carrying either), or 0 when it carries neither.
  function reviewMutationFlags(node) {
    if (!node || node.nodeType !== 1) return 0;
    let hit = false;
    if (typeof node.matches === 'function') {
      if (node.matches('.review-card')) {
        hit = !!node.querySelector('.star-ratings-static');
      } else if (node.matches('.star-ratings-static')) {
        hit = !!node.closest('.review-card');
      }
    }
    if (!hit && typeof node.querySelector === 'function') {
      const card = node.querySelector('.review-card');
      if (card && card.querySelector('.star-ratings-static')) hit = true;
      if (!hit) {
        const row = node.querySelector('.star-ratings-static');
        if (row && row.closest('.review-card')) hit = true;
      }
    }
    return hit ? (RENDER_REVIEWS | RENDER_TOPUP) : 0;
  }

  function scheduleReviewRetry(reset) {
    if (reset) {
      reviewRetryTick = 0;
      if (reviewRetryTimer) {
        clearTimeout(reviewRetryTimer);
        reviewRetryTimer = 0;
      }
    }
    if (reviewRetryTimer || reviewRetryTick >= REVIEW_RETRY_MAX) return;
    reviewRetryTimer = setTimeout(() => {
      reviewRetryTimer = 0;
      reviewRetryTick++;
      renderReviews();
      if (reviewHasUnpaintedRows() && reviewRetryTick < REVIEW_RETRY_MAX) {
        scheduleReviewRetry(false);
      } else {
        reviewRetryTick = 0;
      }
    }, 50);
  }

  // A re-rate writes a new self value to chrome.storage.local while this
  // document is open, but the tri-state self cache would keep serving the old
  // value until a navigation clears it. Watch the stars keys and drop the
  // changed game from the cache so the next review pass re-reads it and the
  // bounded retry repaints the row at once. The own-profile surface already
  // refreshes its own rows from the same event; this closes the review path.
  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        let dropped = false;
        for (const key of Object.keys(changes || {})) {
          if (key.indexOf('bgd_qs_stars_') !== 0) continue;
          const gid = key.split('_').pop();
          if (!GAME_ID_RE.test(gid)) continue;
          reviewSelfCache.delete(gid);
          reviewSelfPending.delete(gid);
          dropped = true;
        }
        if (dropped) scheduleReviewRetry(true);
      });
    }
  } catch (_) { /* dead context: no storage listener this page */ }
  // Identity hydration re-triggers foreign evaluation: load() skips a /u/<name>
  // page while the signed-in identity is unknown, so the client announces the
  // hydrated username and this module re-runs load().
  try {
    window.addEventListener('bgd-qs-self', () => { load().catch(err => console.warn(LOG, 'foreign load failed:', err)); });
  } catch (_) { /* dead context: no window listener this page */ }
  function renderRows() {
    cancelScheduledRender();
    doRenderRows(RENDER_ALL);
  }

  function renderProfileRows() {
    if (!fetched || !fetched.size) return;
    // The map belongs to a previous document (Turbo swapped the body before
    // turbo:load cleared it): never paint it into the current one.
    if (fetchedFor !== profileUsername()) return;
    if (ownSurface()) return; // own-profile storage path owns the own profile
    if (geom) {
      document.querySelectorAll('.star-ratings-static').forEach(row => {
        // Multi-rater widgets (the friends feed / friend-plays strip) show
        // OTHER users' ratings: the page user's map must never paint into
        // them or it would put the profile owner's quarter on a stranger's
        // entry. Those rows belong to the rater-keyed feed path.
        if (row.closest('#friends-activity, #friend_plays')) return;
        const gameId = geom.rowGameId(row);
        if (gameId == null) return;
        const stars = fetched.get(gameId);
        if (stars != null) {
          preserveServerRating(row);
          const ok = geom.fixStaticRow(row, stars);
          // M5: mark the row only when the geometry helper actually painted it;
          // a refused row stays unmarked so undoPaint skips it instead of
          // restoring a row it never painted.
          if (ok) row.__qsV2Painted = true;
        }
      });
    }
    patchCards();
  }

  // v2.5.4: the homepage "Latest from friends" feed (and the friends activity
  // page) renders one column per entry inside #friends-activity; each entry
  // carries the rater's /u/<name>/ link, the game card's game_id and the
  // site's OWN .star-ratings-static row for the rater's rating of that game.
  // The rows are the same widget the profile path paints, so the same geometry
  // path applies - keyed per rater instead of per page user.
  function feedEntries() {
    const host = document.getElementById('friends-activity');
    if (!host) return [];
    const out = [];
    [...host.children].forEach(entry => {
      const userLink = entry.querySelector('a[href^="/u/"]');
      const card = entry.querySelector('[game_id]');
      const row = entry.querySelector('.star-ratings-static');
      if (!userLink || !card || !row) return;
      const m = /^\/u\/([^/]+)\/?$/.exec(userLink.getAttribute('href') || '');
      let rater = null;
      if (m && m[1]) {
        try { rater = decodeURIComponent(m[1]); } catch (_) { rater = m[1]; }
      }
      if (rater && !USERNAME_RE.test(rater)) rater = null;
      const gameId = card.getAttribute('game_id');
      if (!rater || !GAME_ID_RE.test(gameId || '')) return;
      out.push({ rater: rater, gameId: gameId, row: row });
    });
    return out;
  }

  // One rater-keyed lookup shared by the feed and friend-plays painters.
  function feedStars(rater, gameId) {
    const inner = feedFetched ? feedFetched.get(rater) : null;
    return inner ? inner.get(gameId) : null;
  }

  function renderFeed() {
    if (!feedFetched || !feedFetched.size || !geom) return 0;
    // The map belongs to a previous document (Turbo swapped the body before
    // turbo:load cleared it): never paint it into the current one.
    if (feedFetchedFor !== feedDocKey()) return 0;
    let painted = 0;
    feedEntries().forEach(en => {
      const stars = feedStars(en.rater, en.gameId);
      if (stars == null) return; // rater shares nothing for this game
      preserveServerRating(en.row);
      const ok = geom.fixStaticRow(en.row, stars);
      if (ok) {
        en.row.__qsV2Painted = true;
        painted++;
      }
    });
    return painted;
  }

  if (document.fonts && typeof document.fonts.addEventListener === 'function') {
    // Font metrics can change the star box width: re-measure rows when a font
    // batch settles so the pinned boxes match the real glyph. loadingdone AND
    // loadingerror cover every batch (a failed load still re-measures).
    const fontSettled = () => { scheduleRenderRows(RENDER_PROFILE | RENDER_FEED); };
    document.fonts.addEventListener('loadingdone', fontSettled);
    document.fonts.addEventListener('loadingerror', fontSettled);
  }

  // v2.5.5: the game-page "friend plays" strip (#friend_plays, live dump
  // 2026-12-12). One .col.friend-activity column per rater of THE PAGE GAME;
  // the rating is TEXT inside p.subtitle-text (the site floors to half stars
  // and renders "N" or "N½" beside the star icon), not a star widget. The
  // page game id is the FIRST [game_id] attribute value on the document -
  // every [game_id] element carries it (the star-radio inputs too, but those
  // are never friend entries: enumeration walks #friend_plays descendants
  // only). The game page has no page username, so load() reaches this
  // surface through the same per-rater branch as the feed.
  // The dedicated single-game reviews route is the one place a bare
  // [game_id] fallback is safe: the whole page is about one game.
  function isReviewsRoute() {
    return /\/reviews\/?$/.test(location.pathname) || location.pathname.indexOf('/reviews/') >= 0;
  }

  function pageGameId(strict) {
    // The game page's own rating widget names its radio group rating_<gameId>.
    // The header/widget ids below no longer exist on the current game page
    // markup, so without this the strict callers (friend plays, reviews)
    // resolved no game at all and stayed native.
    const radio = document.querySelector('.star-rating-game input.star-radio[name^="rating_"]');
    if (radio) {
      const m = /^rating_(\d{1,12})$/.exec(radio.getAttribute('name') || '');
      if (m && GAME_ID_RE.test(m[1])) return m[1];
    }
    // Prefer the page's own header/rating widget over the first [game_id] in
    // document order: a recommendation rail, activity card or ad slot above the
    // header would otherwise make the strip request/paint another game's map.
    const candidates = [
      document.querySelector('#game_rating_widget [game_id]'),
      document.querySelector('input[name="rating"][game_id]'),
      document.querySelector('#game_header [game_id]'),
    ];
    // The bare first-[game_id] fallback is only trusted on a single-game
    // reviews route; the review / friend-plays passes pass strict so they never
    // resolve an unrelated game off a stray [game_id] attribute.
    if (!strict || isReviewsRoute()) candidates.push(document.querySelector('[game_id]'));
    for (const el of candidates) {
      if (!el) continue;
      const gid = el.getAttribute('game_id');
      if (gid != null && GAME_ID_RE.test(gid)) return gid;
    }
    return null;
  }

  function friendPlaysEntries() {
    const host = document.getElementById('friend_plays');
    if (!host) return [];
    const gameId = pageGameId(true);
    if (gameId == null) return [];
    const out = [];
    [...host.querySelectorAll('.col.friend-activity')].forEach(col => {
      // Rater: the entry link's data-tippy-content attribute; fallback the
      // /u/<name>/ href prefix (the live link points at the log detail page).
      const link = col.querySelector('a.top-tooltip[data-tippy-content]') || col.querySelector('a[href^="/u/"]');
      let rater = null;
      if (link) {
        const tip = (link.getAttribute('data-tippy-content') || '').trim();
        // The tooltip is a rater only when it is the bare username - a richer
        // tooltip ("Rated 4.5 - name") makes the SW reject the read. Fall back
        // to the /u/ href, which is the structural identifier.
        if (USERNAME_RE.test(tip)) rater = tip;
        else {
          const m = /^\/u\/([^/]+)\//.exec(link.getAttribute('href') || '');
          if (m && m[1]) {
            try { rater = decodeURIComponent(m[1]); } catch (_) { rater = m[1]; }
          }
        }
      }
      if (rater && !USERNAME_RE.test(rater)) rater = null;
      const p = col.querySelector('p.subtitle-text');
      if (!rater || !p) return;
      out.push({ rater: rater, gameId: gameId, text: p });
    });
    return out;
  }

  // The site's own glyph vocabulary for the strip's text node: whole stars
  // render "N", quarter fractions "N¼" (U+00BC), "N½" (U+00BD - the site's
  // own glyph) and "N¾" (U+00BE).
  function quarterText(stars) {
    const whole = Math.floor(stars);
    const frac = Math.round((stars - whole) * 100);
    // Below one star the site shows the bare fraction glyph (half star is just
    // "\u00BD"), never a leading zero.
    const lead = whole > 0 ? whole : '';
    if (frac === 25) return lead + '\u00BC';
    if (frac === 50) return lead + '\u00BD';
    if (frac === 75) return lead + '\u00BE';
    return String(whole);
  }

  // v2.5.5 vision rule: only the EXISTING text node inside p.subtitle-text
  // changes value - the sibling <i> star icon is never added, removed or
  // touched. A missing text node (site shape drift) gets one prepended so
  // the value still lands.
  function setFriendPlayText(p, value) {
    for (let i = 0; i < p.childNodes.length; i++) {
      const n = p.childNodes[i];
      if (n.nodeType === 3) { n.nodeValue = value; return; }
    }
    p.insertBefore(document.createTextNode(value), p.firstChild);
  }

  // Paint every friend-plays entry whose rater shares the page game value.
  // Idempotent by text content: an entry already carrying our exact text
  // stays untouched; a site rewrite (the text node back to the site floor)
  // is detected by the text-content check and re-painted. The first write
  // preserves the original text on the element (data-qs-server-text) and
  // marks it (dataset.qsLocalWritten - the card-patch contract) so the
  // toggle-off undo can restore and drop both. Entries never written keep
  // zero attributes.
  function renderFriendPlays() {
    if (!feedFetched || !feedFetched.size) return 0;
    // Same document-ownership guard as renderFeed: a stale map must not paint
    // the new page's friend-plays strip.
    if (feedFetchedFor !== feedDocKey()) return 0;
    let painted = 0;
    friendPlaysEntries().forEach(en => {
      const stars = feedStars(en.rater, en.gameId);
      if (stars == null) return; // rater shares nothing for the page game
      const p = en.text;
      const exact = quarterText(stars);
      // The site's own text carries a trailing space before the star icon
      // ("2½ <i...>"); keep that spacing convention when rewriting the node.
      const trailing = /\s$/.test(p.textContent) ? ' ' : '';
      const value = exact + trailing;
      const node = [...p.childNodes].find(n => n.nodeType === 3);
      const cur = node ? node.nodeValue : '';
      if (p.dataset.qsLocalWritten === value && cur === value) return; // ours, site unchanged
      if (!p.hasAttribute('data-qs-server-text')) p.setAttribute('data-qs-server-text', p.textContent);
      setFriendPlayText(p, value);
      p.dataset.qsLocalWritten = value;
      painted++;
    });
    return painted;
  }

  // Review cards (the game page's Reviews section and the dedicated
  // /games/<slug>/reviews/ page). Each .review-card carries the
  // reviewer's .star-ratings-static row, which the site renders at a
  // floored half-star width; the exact quarter fill replaces it, the
  // same paint contract as the feed / friend-plays rows. The review's
  // game is THE PAGE GAME (pageGameId), and the reviewer is the card's
  // first /u/<name>/ href (a game-status or review link never matches
  // the profile-root shape).
  // The signed-in user's own review paints from LOCAL storage (the
  // same schema own-profile.js writes), even when show-others is off;
  // other raters paint from the rater-keyed server map.

  // The signed-in username (content/client.js selfUsername, exposed on
  // __bgdQSDebug); null while unknown.
  function selfUserName() {
    const dbg = window.__bgdQSDebug;
    if (!dbg || typeof dbg.selfUsername !== 'function') return null;
    try { return dbg.selfUsername(); } catch (_) { return null; }
  }

  // Case-insensitive + NFC-normalized username comparison, the same
  // normalization ownSurface() applies when comparing the page user
  // against the self.
  function userNorm(v) {
    try { return String(v).normalize('NFC').toLowerCase(); }
    catch (_) { return String(v).toLowerCase(); }
  }

  // Is `rater` the signed-in user? The self's own review is painted
  // from local storage, never fetched from the server.
  function isSelfRater(rater) {
    const self = selfUserName();
    if (!self || !rater) return false;
    return userNorm(rater) === userNorm(self);
  }

  // Review entries: every .review-card with a .star-ratings-static row,
  // on a page that resolves THE PAGE GAME. Cards inside the feed /
  // friend-plays hosts and rows that already resolve via rowGameId
  // belong to those paths and are skipped.
  // The reviewer of one review card: the first /u/<name>/ href whose href
  // matches the profile-root shape and decodes to a valid username (a
  // game-status or review link never matches).
  function reviewRaterOf(card) {
    const links = card.querySelectorAll('a[href^="/u/"]');
    for (const a of links) {
      const m = /^\/u\/([^/]+)\/?$/.exec(a.getAttribute('href') || '');
      if (!m || !m[1]) continue;
      let rater = m[1];
      try { rater = decodeURIComponent(rater); } catch (_) {}
      if (typeof USERNAME_RE !== 'undefined' && USERNAME_RE) {
        USERNAME_RE.lastIndex = 0;
        if (!USERNAME_RE.test(rater)) continue;
      }
      return rater;
    }
    return null;
  }

  function reviewEntries() {
    const gameId = pageGameId(true);
    if (gameId == null) return [];
    const out = [];
    document.querySelectorAll('.review-card').forEach(card => {
      const row = card.querySelector('.star-ratings-static');
      if (!row) return;
      // Rows inside the feed / friend-plays hosts belong to those
      // paths, never a review entry.
      if (row.closest('#friends-activity, #friend_plays')) return;
      // A row that resolves via rowGameId to ANOTHER game belongs to the
      // profile/feed path; a review-card row on the page game (or one
      // rowGameId cannot resolve) is painted by the review pass.
      if (geom && typeof geom.rowGameId === 'function') {
        const rowGid = geom.rowGameId(row);
        if (rowGid && rowGid !== gameId) return;
      }
      const rater = reviewRaterOf(card);
      if (!rater) return;
      out.push({ rater: rater, gameId: gameId, row: row });
    });
    return out;
  }

  // The self review value for gameId, from local storage through the
  // own-profile schema (window.__bgdQSDebug.starsKey / validStoredStars).
  // Absent helpers (dead context / harness) or a storage failure leave
  // the row native: no value is cached for that game.
  function selfReviewKeyFor(gameId) {
    const dbg = window.__bgdQSDebug;
    if (!dbg || typeof dbg.starsKey !== 'function') return null;
    try { return dbg.starsKey(gameId); } catch (_) { return null; }
  }

  // Coerce one raw stored value to a quarter number in (0,5], or null.
  function selfReviewStoredValue(raw) {
    if (raw == null) return null;
    const dbg = window.__bgdQSDebug;
    let checked;
    if (dbg && typeof dbg.validStoredStars === 'function') {
      try { checked = dbg.validStoredStars(raw); } catch (_) { checked = undefined; }
    }
    if (typeof checked === 'number') {
      return isFinite(checked) && checked > 0 && checked <= 5 ? checked : null;
    }
    if (checked === false || checked === null) return null;
    if (typeof checked === 'string' && checked !== '') {
      const n = Number(checked);
      if (isFinite(n) && n > 0 && n <= 5) return n;
    }
    let candidate = raw;
    if (raw && typeof raw === 'object') {
      if (Object.prototype.hasOwnProperty.call(raw, 'stars')) candidate = raw.stars;
      else if (Object.prototype.hasOwnProperty.call(raw, 'value')) candidate = raw.value;
    }
    const n = typeof candidate === 'number' ? candidate : Number(candidate);
    return isFinite(n) && n > 0 && n <= 5 ? n : null;
  }

  // Read the raw stored value for gameId once, resolving to { ok, value }.
  function selfReviewReadLocal(gameId) {
    const key = selfReviewKeyFor(gameId);
    if (!key) return Promise.resolve({ ok: false, value: null });
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
      return Promise.resolve({ ok: true, value: null });
    }
    return new Promise(resolve => {
      let settled = false;
      function finish(items, err) {
        if (settled) return;
        settled = true;
        if (err) { resolve({ ok: false, value: null }); return; }
        const raw = items && Object.prototype.hasOwnProperty.call(items, key) ? items[key] : null;
        resolve({ ok: true, value: selfReviewStoredValue(raw) });
      }
      try {
        const ret = chrome.storage.local.get([key], items => {
          const err = chrome.runtime && chrome.runtime.lastError ? chrome.runtime.lastError : null;
          finish(items, err);
        });
        if (ret && typeof ret.then === 'function') {
          ret.then(items => finish(items, null), err => finish(null, err || true));
        }
      } catch (err) {
        finish(null, err || true);
      }
    });
  }

  // Tri-state self cache per game: { loaded, value }. loaded false means the
  // local read has not settled yet; loaded true with value null means local
  // storage holds nothing for the game (fall back to the server map).
  const reviewSelfCache = new Map();
  const reviewSelfPending = new Map();

  function selfReviewPromiseFor(gameId) {
    const gid = String(gameId);
    // N5: return a cached value first so top-up/load passes do not re-read
    // storage for the same game on every pass.
    const rec = reviewSelfCache.get(gid);
    if (rec) return Promise.resolve(rec.value);
    if (reviewSelfPending.has(gid)) return reviewSelfPending.get(gid);
    const p = selfReviewReadLocal(gid).then(res => {
      // A re-rate (or a newer read) replaced the pending entry while this
      // read was in flight: this answer is stale, so leave the newer cache
      // and pending entry alone instead of overwriting them with the old value.
      if (reviewSelfPending.get(gid) !== p) return null;
      reviewSelfPending.delete(gid);
      if (!res || !res.ok) return null;
      reviewSelfCache.set(gid, { loaded: true, value: res.value == null ? null : res.value });
      try { scheduleRenderRows(RENDER_REVIEWS | RENDER_TOPUP); } catch (_) {}
      return res.value == null ? null : res.value;
    }, () => {
      if (reviewSelfPending.get(gid) !== p) return null;
      reviewSelfPending.delete(gid);
      return null;
    });
    reviewSelfPending.set(gid, p);
    return p;
  }

  function selfReviewStateOf(gameId) {
    const gid = String(gameId);
    const rec = reviewSelfCache.get(gid);
    if (rec) return rec;
    if (!selfReviewKeyFor(gid)) return { loaded: true, value: null };
    selfReviewPromiseFor(gid);
    return { loaded: false, value: null };
  }

  function selfReviewValueOf(gameId) {
    const state = selfReviewStateOf(gameId);
    return state.loaded ? state.value : null;
  }

  // The exact stars for one review entry. The signed-in user's own review
  // waits for the local read to settle (tri-state) and then uses the local
  // value, falling back to the server map when local storage holds nothing
  // for the game. Any other rater's value comes from the server map.
  function reviewEntryStars(en) {
    if (isSelfRater(en.rater)) {
      const state = selfReviewStateOf(en.gameId);
      if (!state.loaded) return null;
      if (state.value != null) return state.value;
      return feedStars(en.rater, en.gameId);
    }
    return feedStars(en.rater, en.gameId);
  }

  // Every review row present on the page (the recovery's work list).
  function reviewRows() {
    const out = [];
    document.querySelectorAll('.review-card').forEach(card => {
      const row = card.querySelector('.star-ratings-static');
      if (!row) return;
      if (row.closest('#friends-activity, #friend_plays')) return;
      out.push(row);
    });
    return out;
  }

  function reviewHasUnpaintedRows() {
    const rows = reviewRows();
    for (const row of rows) {
      if (row.__qsV2Painted !== true) return true;
    }
    return false;
  }

  // Paint every review entry (the exact quarter fill for the row's
  // reviewer). Idempotent like the feed pass; the self entry waits for the
  // local read, then uses the local value or the server fallback. A row the
  // painter cannot lay out yet (fixStaticRow false) is left unpainted so the
  // recovery re-tries it instead of marking it done.
  function renderReviews() {
    if (!geom) return 0;
    // A stale rater map must not paint the new page's review cards. The self
    // row paints from local storage and survives a cleared map, so the guard
    // only applies while a feed map is present.
    if (feedFetched && feedFetchedFor !== feedDocKey()) return 0;
    let painted = 0;
    reviewEntries().forEach(en => {
      const stars = reviewEntryStars(en);
      if (stars == null) return; // rater shares nothing for this game
      preserveServerRating(en.row);
      const ok = geom.fixStaticRow(en.row, stars);
      if (ok === false) {
        en.row.__qsV2Painted = false;
        return;
      }
      en.row.__qsV2Painted = true;
      painted++;
    });
    return painted;
  }

  /* ---------------- foreign profile: Personal Ratings histogram (v2.5.6) -- */
  // The site's own "Personal Ratings" bars are half-star columns computed from
  // floored server counts. On a FOREIGN profile the same quarter treatment the
  // own-profile surface applies on the own page (content/own-profile.js refinePersonalRatings)
  // runs here, driven by the FETCHED exact-quarter map instead of local
  // storage: each existing column keeps its native .bar-h (left quarter) and
  // gains a second native .bar-h (right quarter); the counts seed from the
  // columns' data-tippy-content and move to their nearest quarter for every
  // fetched value; the axis legend starts at the real minimum (0.5-star). The
  // ONLY DOM addition is the second bar - every other write touches an
  // existing element, attribute or text node.
  // Quarters painted by the latest renderGraph pass (the load() console line
  // reports this count; observer re-passes keep it current).
  let graphQuarters = 0;

  // The page user's own rating-view columns inside the histogram widget - the
  // own-profile personalColumns rule keyed on the PAGE user instead of the signed-in
  // one (a foreign profile's widget links to THAT user's rating views). The
  // global "Game Ratings" aggregate has no such links and is never touched.
  function graphColumnOwns(col) {
    const user = profileUsername();
    if (!user) return false;
    const a = col.querySelector('a[href]');
    const href = (a && a.getAttribute('href')) || '';
    // Usernames can be percent-encoded in hrefs - compare decoded (own-profile rule).
    let path = href;
    try { path = decodeURIComponent(href); } catch (_) { /* malformed escape: keep the encoded href */ }
    // M3: site usernames are case-insensitive and the canonical href may use a
    // different casing than the raw URL segment; normalize both sides with
    // userNorm (NFC+lowercase) before the prefix test, matching ownSurface().
    return userNorm(path).startsWith('/u/' + userNorm(user) + '/games/') && /rating:\d+/.test(path);
  }

  function graphColumns() {
    return [...document.querySelectorAll('.top-tooltip')].filter(graphColumnOwns);
  }

  // The axis legend row beside the widget host (the site renders the minimum
  // label "1-star"; the treatment rewrites it to the real minimum 0.5-star).
  // Same sibling search the own-profile surface uses: the host's next or previous element sibling
  // carrying a .subtitle-text.
  function graphAxisRow() {
    const host = document.getElementById('ratings-bars-height');
    if (!host) return null;
    for (const sib of [host.nextElementSibling, host.previousElementSibling]) {
      if (sib && sib.querySelector && sib.querySelector('.subtitle-text')) return sib;
    }
    return null;
  }

  function renderGraph() {
    graphQuarters = 0;
    if (!fetched || !fetched.size) return 0;
    // The map belongs to a previous document (Turbo swapped the body before
    // turbo:load cleared it): never paint it into the current one.
    if (fetchedFor !== profileUsername()) return 0;
    if (ownSurface()) return 0; // own-profile storage path owns the own profile
    const cols = graphColumns();
    if (!cols.length) return 0;
    // N3: treat only one host - the first visible one, else the first column's
    // host. hist.treatColumns rebuilds into cols[0].parentElement and would
    // remove the originals from every other host on the page (the own path at
    // own-profile.js:3583-3595 already guards this).
    const firstVisible = cols.find(c => c.offsetParent !== null);
    const host = (firstVisible || cols[0]).parentElement;
    if (!host) return 0;
    const oneHost = cols.filter(c => c.parentElement === host);
    if (!oneHost.length) return 0;
    // Quarter counts (index 2..20 = 0.5-star..5-star; the product floor is
    // 0.5, index 1 is dead). The site's half-star
    // counts are exact even quarter positions; the fetched exact values move
    // one count to their nearest quarter (the fetched source - the own-profile
    // surface reads local storage for the same moves).
    const qc = new Array(21).fill(0);
    let parsed = 0; // columns whose count we could actually read
    // The count source is decided by the shared histogram API (countSource)
    // when it is available: once treated, the live columns are the generated
    // quarter ones - their rating:N hrefs carry the floored half-star bin
    // and their tip texts the per-quarter count, so parsing them as native
    // columns would re-bin every count into the wrong bucket. The saved
    // native originals are the count source (the same set histogram.js
    // rebuilds from). A Turbo restore that lost them leaves only
    // generated columns, which still carry exact per-quarter counts:
    // read those directly and skip the moves.
    let countCols = oneHost, quarterDirect = false;
    if (hist && typeof hist.countSource === 'function') {
      const src = hist.countSource(oneHost);
      countCols = src.originals || cols;
      quarterDirect = src.quarterDirect === true;
    }
    countCols.forEach(col => {
      const a = col.querySelector('a[href]');
      const cm = /^(\d+) \|/.exec(col.getAttribute('data-tippy-content') || '');
      const c = cm ? parseInt(cm[1], 10) : 0;
      if (cm) parsed++;
      if (quarterDirect) {
        const qi = a && a.hasAttribute('data-qs-qi') ? parseInt(a.getAttribute('data-qs-qi'), 10) : 0;
        if (qi >= 1 && qi <= 20) qc[qi] += c;
      } else {
        const m = /rating:(\d+)/.exec((a && a.getAttribute('href')) || '');
        const n = m ? parseInt(m[1], 10) : 0;
        if (n >= 1 && n <= 10) qc[2 * n] += c;
      }
    });
    // A localized/restructured tooltip yields no counts at all: painting then
    // would flatten the site's own chart to 1% bars under an "empty" class.
    // Leave the native widget untouched instead of destroying it silently.
    if (!parsed) return 0;
    if (!quarterDirect) {
      // The site counts a rating at the half star it floors to. Subtract the
      // fetched values per half bin ONCE: draining value by value would let an
      // earlier fetched value empty a bin that a later one then re-adds at its
      // exact quarter, inventing a count the site never had. The remainder is
      // then topped up with every exact quarter.
      const fetchedHalf = new Array(11).fill(0);
      fetched.forEach(stars => {
        const h = Math.floor(stars * 2);
        if (h >= 1 && h <= 10) fetchedHalf[h]++;
      });
      for (let h = 1; h <= 10; h++) qc[2 * h] = Math.max(0, qc[2 * h] - fetchedHalf[h]);
      fetched.forEach(stars => {
        const tq = Math.round(stars * 4);
        if (tq >= 1 && tq <= 20) qc[tq]++;
      });
    }
    if (!hist) return 0; // shared module missing: leave the native widget untouched
    const painted = hist.treatColumns(oneHost, qc);
    // The axis legend must start at the real minimum (0.5-star), not 1-star
    // (own-profile v1.11.9 rule); the undo puts the site's minimum back.
    hist.rewriteAxis(graphAxisRow());
    graphQuarters = painted;
    return painted;
  }

  // Undo the histogram treatment to the native shape (the toggle-off path):
  // the generated quarter columns are dropped and the site's saved native
  // columns go back, and the axis legend returns to the site's own labels.
  // When nothing was ever painted the host carries no saved columns, so the
  // native chart is left untouched.
  function undoGraph() {
    if (hist) hist.undo(graphAxisRow());
  }

  async function load() {
    try { if (globalThis.QS2Debug) globalThis.QS2Debug.log('page.load', { url: location.href, user: profileUsername() }); } catch (_) { /* debug hook is best-effort */ }
    // Invalidate older in-flight loads FIRST: a turbo:load onto a non-profile
    // page returns below, but a stale in-flight response from the previous
    // profile page must still be dropped.
    const req = ++reqSeq;
    const username = profileUsername();
    // A navigation to a DIFFERENT page user retires the previous user's settle
    // marker, so the foreign filter refine cannot read server-rendered values
    // as settled before this page's read answers.
    if (window.__bgdQS2ProfileSettled && window.__bgdQS2ProfileSettled !== (username || '')) {
      window.__bgdQS2ProfileSettled = '';
    }
    if (!username) { loadRaterSurfaces(req); return; } // feed / friend-plays surfaces: per-rater reads
    // Identity not yet hydrated on a /u/<name> page: the own/foreign verdict is
    // unknown, so skip the avoidable server read (which could be our own
    // profile) until the identity-hydration event re-runs load(). A positively
    // signed-out page still fetches.
    if (username) {
      const dbg = window.__bgdQSDebug;
      const selfNow = dbg && typeof dbg.selfUsername === 'function' ? dbg.selfUsername() : null;
      const signedOut = !!(document.body && document.body.dataset.authenticated === 'false');
      if (!selfNow && !signedOut) return;
    }
    // A confirmed own profile is painted from local storage by the own-profile surface: no server
    // read and no published map (renderProfileRows/renderGraph refuse it too).
    if (confirmedOwnSurface()) return;
    const resp = await requestRatings(username);
    if (req !== reqSeq) return; // a newer navigation owns the page now
    // The read has SETTLED for this page user - the answer is in hand and the
    // branches below either publish a map or retire it. own-profile.js's
    // foreign filter refine uses this marker to tell "the map has not landed
    // yet" (leave every row visible) from "the map will never come" (fall back
    // to the server-rendered value at half-star bin level).
    window.__bgdQS2ProfileSettled = username;
    // Failure (unregistered, sharing off, show-others off, server down) or a
    // malformed response: the page keeps the native render untouched, and the sort
    // falls back to server values (the published map, if any, is retired).
    // Drop the in-memory map too so __bgdQS2Client.fetched() never keeps
    // reporting a previous user's values after a failed read.
    const dropFetched = () => { fetched = null; fetchedFor = ''; };
    if (!resp || resp.ok !== true) {
      console.warn(LOG, 'foreign client: profile read failed for /u/' + username + '/', resp && resp.error);
      dropFetched();
      clearProfileRatings();
      return;
    }
    if (resp.disabled) {
      console.info(LOG, 'foreign client: show-others is off');
      dropFetched();
      clearProfileRatings();
      return;
    }
    if (!Array.isArray(resp.ratings)) { dropFetched(); clearProfileRatings(); return; }
    const map = new Map();
    resp.ratings.forEach(rec => {
      if (!rec || typeof rec !== 'object') return;
      const gameId = String(rec.gameId === undefined || rec.gameId === null ? '' : rec.gameId);
      if (!GAME_ID_RE.test(gameId)) return;
      const stars = clampQuarter(rec.stars);
      if (stars != null) map.set(gameId, stars);
    });
    fetched = map;
    fetchedFor = username;
    renderRows();
    // Publish only once the page is positively foreign: the sort/filter consumer
    // must never be handed a map for our own profile.
    if (!ownSurface()) publishProfileRatings(username, map);
    if (map.size) console.log(LOG, 'foreign client: rendered', map.size, 'fetched rating(s) for /u/' + username + '/');
    else console.info(LOG, 'foreign client: no shared ratings for /u/' + username + '/');
    // v2.5.6: the histogram pass ran inside renderRows(); report its outcome -
    // the quarter bars painted for this profile, or the widget staying native
    // because nothing is shared (the existing lines above stay untouched).
    if (map.size) {
      if (graphQuarters) console.log(LOG, 'foreign client: personal ratings rendered', graphQuarters, 'quarter bar(s) for /u/' + username + '/');
    } else if (graphColumns().length) {
      console.info(LOG, 'foreign client: personal ratings: nothing shared for /u/' + username + '/');
    }
  }

  // v2.5.4/2.5.5: the shared multi-rater loader - one SW read per DISTINCT
  // rater across every present multi-rater surface (the feed's entries and
  // the friend-plays strip's entries; the SW's per-username cache makes
  // repeat raters free), then the same paint/undo contract as the profile
  // path. reqSeq invalidates a response that lands after a navigation or a
  // toggle-off, exactly like load(). Returns the rater-keyed map, or null
  // when a newer navigation or toggle owns the page now.
  // Sanitize one SW profile response into a gameId -> quarter map (defense in
  // depth: the SW already validates, the client never trusts the wire).
  function raterInnerMap(resp) {
    const inner = new Map();
    if (resp && resp.ok === true && !resp.disabled && Array.isArray(resp.ratings)) {
      resp.ratings.forEach(rec => {
        if (!rec || typeof rec !== 'object') return;
        const gameId = String(rec.gameId === undefined || rec.gameId === null ? '' : rec.gameId);
        if (!GAME_ID_RE.test(gameId)) return;
        const stars = clampQuarter(rec.stars);
        if (stars != null) inner.set(gameId, stars);
      });
    }
    return inner;
  }

  // Run requestRatings over a list with bounded concurrency, preserving order.
  function fetchRatersLimited(raters) {
    const out = new Array(raters.length);
    let next = 0;
    function worker() {
      if (next >= raters.length) return Promise.resolve();
      const i = next++;
      return requestRatings(raters[i]).then(resp => { out[i] = resp; return worker(); });
    }
    const workers = [];
    for (let w = 0; w < Math.min(RATER_CONCURRENCY, raters.length); w++) workers.push(worker());
    return Promise.all(workers).then(() => out);
  }

  async function loadRaterMaps(entries, req) {
    const raters = [];
    entries.forEach(en => { if (raters.indexOf(en.rater) === -1) raters.push(en.rater); });
    raters.forEach(r => requestedRaters.add(r));
    const respList = await fetchRatersLimited(raters);
    if (req !== reqSeq) return null; // a newer navigation or toggle owns the page now
    const map = new Map();
    // Keep raters a concurrent top-up already fetched for this document: they
    // are in requestedRaters, so a blind replace would lose their entries.
    if (feedFetched) feedFetched.forEach((inner, r) => map.set(r, inner));
    raters.forEach((r, i) => {
      const inner = raterInnerMap(respList[i]);
      if (inner.size) map.set(r, inner);
    });
    feedFetched = map;
    feedFetchedFor = feedDocKey();
    return map;
  }

  // Debounced top-up for raters that appeared after the first read. One pass
  // per scroll burst; a rater is requested at most once per document (a failed
  // read is not retried forever - the SW's cache makes a later navigation cheap).
  function scheduleRaterTopUp() {
    if (raterTopUpTimer) return;
    // Neither multi-rater host nor a review card present: the entry walk
    // in topUpRaters can only return [] (profile/games pages), so skip
    // scheduling entirely instead of rebuilding the entry lists on
    // every render.
    if (!document.getElementById('friends-activity') && !document.getElementById('friend_plays') &&
        !document.querySelector('.review-card')) return;
    raterTopUpTimer = setTimeout(() => { raterTopUpTimer = null; topUpRaters(); }, 300);
  }

  async function topUpRaters() {
    const entries = feedEntries().concat(friendPlaysEntries()).concat(reviewEntries());
    if (!entries.length) return;
    const missing = [];
    entries.forEach(en => {
      if (!requestedRaters.has(en.rater) && missing.indexOf(en.rater) === -1) missing.push(en.rater);
    });
    if (missing.length) {
      missing.forEach(r => requestedRaters.add(r));
      const req = reqSeq; // incremental fill: never bumps the navigation generation
      const respList = await fetchRatersLimited(missing);
      if (req !== reqSeq) return;
      if (!feedFetched) feedFetched = new Map();
      feedFetchedFor = feedDocKey();
      missing.forEach((r, i) => {
        const inner = raterInnerMap(respList[i]);
        if (inner.size) feedFetched.set(r, inner);
      });
    }
    // The self review (if any) paints from local storage: resolve its
    // value before the review pass.
    const selfGames = entries.filter(en => isSelfRater(en.rater)).map(en => en.gameId);
    for (const gid of selfGames) await selfReviewPromiseFor(gid);
    renderFeed();
    renderFriendPlays();
    if (reviewEntries().length) {
      renderReviews();
      scheduleReviewRetry(true);
    }
  }

  // v2.5.5: the multi-rater branch of load() - the surfaces without a page
  // username (the homepage feed, the game-page friend strip, the review
  // cards on a game page). Each PRESENT surface renders and logs its OWN
  // line; an absent surface stays silent and fetches nothing, so the
  // feed's observable behaviour is byte-identical on the feed page and
  // the friend strip never fires off the feed page.
  async function loadRaterSurfaces(req) {
    const feed = feedEntries();
    const plays = friendPlaysEntries();
    const reviews = reviewEntries();
    if (!feed.length && !plays.length && !reviews.length) return; // not a multi-rater surface: nothing happens
    // The signed-in user's own review paints from local storage, but it is
    // also fetched so the server map can back the row when local storage
    // holds nothing for the game.
    const fetchEntries = feed.concat(plays).concat(reviews);
    const map = await loadRaterMaps(fetchEntries, req);
    if (!map) return; // a newer navigation or toggle owns the page now
    // Resolve the self review value (local storage) before the review pass.
    const selfGames = [...new Set(reviews.filter(en => isSelfRater(en.rater)).map(en => en.gameId))];
    for (const gid of selfGames) await selfReviewPromiseFor(gid);
    if (feed.length) {
      const painted = renderFeed();
      if (map.size) console.log(LOG, 'foreign client: feed rendered', painted, 'rating(s) across', map.size, 'rater(s)');
      else console.info(LOG, 'foreign client: feed has no shared ratings');
    }
    if (plays.length) {
      const painted = renderFriendPlays();
      if (map.size) console.log(LOG, 'foreign client: friend plays rendered', painted, 'rating(s) across', map.size, 'rater(s)');
      else console.info(LOG, 'foreign client: friend plays has no shared ratings');
    }
    if (reviews.length) {
      const painted = renderReviews();
      if (painted) console.log(LOG, 'foreign client: review rendered', painted, 'rating(s)');
      else console.info(LOG, 'foreign client: review has no shared ratings');
    }
  }

  // Turbo navigations swap the document under us: the fetched values belong to
  // the OLD profile, so drop them (and the sort's published map) and re-request
  // for the new pathname.
  function onTurboLoad() {
    fetched = null; fetchedFor = ''; feedFetched = null; feedFetchedFor = '';
    reviewSelfCache.clear(); reviewSelfPending.clear();
    requestedRaters = new Set();
    cancelScheduledRender();
    if (raterTopUpTimer) { clearTimeout(raterTopUpTimer); raterTopUpTimer = null; }
    scheduleReviewRetry(true);
    clearProfileRatings(); load().catch(err => console.warn(LOG, 'foreign load failed:', err));
  }
  function onTurboClick() {
    // M2: turbo:click is cancelable and a visit can fail without ever emitting
    // turbo:load, so do NOT destroy the maps here - leave map clearing to
    // onTurboLoad (which already does it). Only retire the generation so
    // in-flight reads settle null, and announce the retirement so own-profile's
    // sort/filter refinement drops the stale order.
    reqSeq++;
    clearProfileRatings();
  }

  function undoPaint() {
    // Every row the client painted carries the preserved server value
    // (data-qs-server-rating, 0-10 scale); restoring the clip width to its
    // server percentage returns the page to the native look exactly. Patched
    // cards restore their data-rating the same way (and drop the local-write
    // mark, so the next patch pass re-preserves rather than re-reading ours).
    document.querySelectorAll('.star-ratings-static').forEach(row => {
      if (!row.__qsV2Painted) return; // own-profile rows share the geometry helper
      delete row.__qsV2Painted;
      const raw = row.getAttribute('data-qs-server-rating');
      const val = parseFloat(raw);
      const top = row.querySelector('.stars-top');
      if (top && raw != null && Number.isFinite(val)) top.style.width = (val * 10) + '%';
      // Drop the geometry helper's glyph pin (the .qs-glyph-pinned marker and
      // --qs-star-w, plus any per-span inline box-sizing/width/flex-shrink and
      // the top's saved inline width/clip-path) so the row is exactly native
      // again and can reflow responsively. Runs for every row (a no-op without
      // a pin) so a paint whose server value was unreadable is undone too. The
      // preserved server mark is dropped LAST - a later site re-render must
      // not keep preferring a stale preserved value.
      if (geom && typeof geom.restoreStaticRow === 'function') geom.restoreStaticRow(row);
      row.removeAttribute('data-qs-server-rating');
    });
    // Security review MINOR: restore only when we still own the current value
    // (the mark equals the live data-rating) and the preserved value is a valid
    // site-scale number - a page-tampered attribute must not become the card's
    // rating. Both our attributes are dropped unconditionally afterwards, so a
    // stale preserved value can never overwrite a newer site value on a later
    // toggle-off, and the tooltip gate stops claiming the card.
    // Own-profile cards carry the same marks (upgradeProfileCards writes
    // data-qs-local-written / data-qs-server-rating too), so the card undo
    // pass must not restore them to the floored server value when the
    // show-others toggle flips off on an own-profile page: the own surface
    // owns those cards and repaints them from local storage.
    if (!ownSurface()) {
      document.querySelectorAll('.col-cus-user-games [game_id][data-qs-local-written], .col-cus-user-games [game_id][data-qs-server-rating]').forEach(card => {
        const mark = card.dataset.qsLocalWritten;
        const cur = card.getAttribute('data-rating');
        if (mark != null && mark === cur) {
          const val = parseFloat(card.getAttribute('data-qs-server-rating'));
          if (Number.isFinite(val) && val >= 0 && val <= 10) card.setAttribute('data-rating', String(val));
        }
        delete card.dataset.qsLocalWritten;
        card.removeAttribute('data-qs-server-rating');
        // Race review NIT: the open tooltip of an undone card must drop back to
        // the site's percentage look, not keep the exact-quarter clip.
        const refix = window.__bgdQS2RefixTips;
        if (typeof refix === 'function') refix(card, true);
      });
    }
    // v2.5.5: friend-plays text writes restore the site's original text and
    // drop the mark + preservation attribute (the entry keeps zero attributes
    // again). Restore only when we still own the current text (the mark
    // equals the live text-node value) - a site rewrite that landed after our
    // paint stands, the same ownership rule the card patch uses.
    document.querySelectorAll('[data-qs-server-text]').forEach(p => {
      const mark = p.dataset.qsLocalWritten;
      const node = [...p.childNodes].find(n => n.nodeType === 3);
      const cur = node ? node.nodeValue : '';
      if (mark != null && mark === cur) setFriendPlayText(p, p.getAttribute('data-qs-server-text'));
      delete p.dataset.qsLocalWritten;
      p.removeAttribute('data-qs-server-text');
    });
    // v2.5.6: the histogram treatment undoes to the native shape as well (the
    // second bar removed, the preserved first-bar shape restored, the axis
    // legend back to the site's 1-star minimum).
    undoGraph();
  }

  // Show-others flip handler, driven by the shared client's settings
  // watcher (content/client.js): flip off undoes the paint and drops every
  // in-flight read; flip on re-reads, re-paints, re-publishes.
  function onShowOthersFlip(isShow) {
    if (!isShow) {
      console.info(LOG, 'foreign client: show-others turned off - paint undone');
      // Race review MINOR: a load() started before the flip captured its req
      // number already; bump reqSeq so its late response is dropped instead
      // of re-applying the paint (and the sort authority) the user just
      // removed. The SW reads showOthers before its network round trip, so a
      // flip mid-flight otherwise returns ratings and re-paints them.
      reqSeq++;
      fetched = null;
      fetchedFor = '';
      feedFetched = null;
      feedFetchedFor = '';
      requestedRaters = new Set();
      cancelScheduledRender();
      if (raterTopUpTimer) { clearTimeout(raterTopUpTimer); raterTopUpTimer = null; }
      clearProfileRatings();
      undoPaint();
      // The signed-in user's own review paints from local storage and is not
      // part of "other players' ratings", so it survives the flip-off: drop the
      // in-flight self reads (a stale answer must not repaint the old value)
      // and re-run the review pass so the self row is repainted from local
      // storage while every other rater's paint stays undone.
      reviewSelfPending.clear();
      scheduleReviewRetry(true);
      // The sort loses its exact-value authority: re-run it so the site's
      // order stands again without waiting for the next mutation.
      window.dispatchEvent(new CustomEvent('bgd-qs2-profile'));
    } else {
      load().catch(err => console.warn(LOG, 'foreign load failed:', err));
    }
  }

  // Mutation classification for the shared client's single observer
  // (content/client.js hands this module every batch): the row, style and
  // card passes run in their former registration order and coalesce through
  // scheduleRenderRows exactly as the three separate observers did.
  function onMutations(records) {
    rowClassify(records);
    styleClassify(records);
    cardClassify(records);
  }
  // Lazy-rendered rows (pagination / infinite scroll) arrive as childList
  // additions; re-paint only when a real static row actually appeared. The
  // site's re-render pass can also replace the clip layer itself — a fresh
  // .stars-top carries the server width set BEFORE insertion, so no style
  // attribute ever fires and the childList observer is the only witness.
  function rowClassify(records) {
    try { if (globalThis.QS2Debug) globalThis.QS2Debug.log('observer.fire', { kind: 'row', count: records.length }); } catch (_) { /* debug hook is best-effort */ }
    // Derive review presence from the BATCH before any document-wide walk:
    // reviewEntries() runs pageGameId plus querySelectorAll('.review-card') and
    // a rowGameId per card, and most batches (our own writes) touch no review
    // node at all.
    let reviewInBatch = false;
    for (const rec of records) {
      // A record without a type is the unit fixtures' childList shape.
      if (rec.type && rec.type !== 'childList') continue;
      for (const node of rec.addedNodes) {
        if (reviewMutationFlags(node)) { reviewInBatch = true; break; }
      }
      if (reviewInBatch) break;
    }
    const hasReviews = reviewInBatch && reviewEntries().length > 0;
    if ((!fetched || !fetched.size) && (!feedFetched || !feedFetched.size) && !hasReviews) return;
    // On a game page ownSurface() answers conservatively "own" (no page user),
    // so the review surface must not be gated by it: a lazy review card is
    // painted from local storage / the rater map even while feedFetched is
    // empty. A real own profile (page user known) keeps the gate.
    if (ownSurface() && profileUsername() && (!feedFetched || !feedFetched.size)) return;
    // Scope bits name the surfaces each relevant record could affect, so the
    // scheduled pass skips renderFeed/renderGraph/the rater top-up when the
    // record cannot touch them. Multiple records union into one pass.
    // Added-node FEED findings also carry RENDER_TOPUP (a new node may name
    // a rater we have not requested yet); the characterData arm below sets
    // FEED alone because a text rewrite cannot discover a rater.
    const scopeFor = node => {
      if (node.closest && node.closest('#friends-activity, #friend_plays')) return RENDER_FEED | RENDER_TOPUP;
      if (node.querySelector && node.querySelector('#friends-activity, #friend_plays')) return RENDER_FEED | RENDER_TOPUP;
      return RENDER_PROFILE;
    };
    let scopes = 0;
    for (const rec of records) {
      if (scopes === RENDER_ALL) break;
      // v2.5.5: a site text rewrite inside the friend-plays strip (the text
      // node value flipping back to the site floor) is a characterData
      // mutation. Our OWN rewrite fires the same record type with the node
      // value already carrying our mark (qsLocalWritten) — that record is
      // settled by definition, so skip it instead of re-walking both entry
      // lists (and the rater top-up) on every own write.
      if (rec.type === 'characterData' && rec.target && rec.target.parentNode &&
          rec.target.parentNode.closest && rec.target.parentNode.closest('#friend_plays')) {
        const p = rec.target.parentNode;
        if (p.dataset && p.dataset.qsLocalWritten != null && p.dataset.qsLocalWritten === rec.target.nodeValue) continue;
        scopes |= RENDER_FEED;
        continue;
      }
      for (const node of rec.addedNodes) {
        if (scopes === RENDER_ALL) break;
        if (node.nodeType !== 1 || !node.querySelectorAll) continue;
        // A review card, its static row, or any wrapper carrying either is a
        // review surface: repaint it, top up its raters, and reset the retry
        // budget so the freshly added card gets the full bounded retry window.
        const reviewFlags = reviewMutationFlags(node);
        if (reviewFlags) { scopes |= reviewFlags; scheduleReviewRetry(true); break; }
        if (node.classList && node.classList.contains('star-ratings-static')) { scopes |= scopeFor(node); break; }
        if (node.classList && node.classList.contains('stars-top')) {
          // v2.5.1: only a clip that sits inside a real static row can be a
          // remounted row clip; a stray clip (tippy popper, modal clone) never
          // carries a row to repaint and must not trigger the O(rows) pass.
          if (node.closest('.star-ratings-static')) { scopes |= scopeFor(node); break; }
          continue;
        }
        if (node.querySelector('.star-ratings-static')) {
          scopes |= scopeFor(node);
          // A bulk region append can carry a fresh histogram widget too.
          if (node.querySelector('#ratings-bars-height')) scopes |= RENDER_GRAPH;
          break;
        }
        const top = node.querySelector('.stars-top');
        if (top && top.closest('.star-ratings-static')) { scopes |= scopeFor(node); break; }
        // v2.5.2: the when-added view has no rows at all - a re-rendered card
        // (carrying the site's floored data-rating) is the relevant addition.
        // patchCards only reads collection-scoped cards, so a card outside
        // both the collection and the feed hosts affects no pass.
        if (node.matches && node.matches('[game_id][data-rating]')) {
          if (node.closest('#friends-activity, #friend_plays')) { scopes |= RENDER_FEED | RENDER_TOPUP; break; }
          if (node.closest('.col-cus-user-games')) { scopes |= RENDER_PROFILE; break; }
        }
        if (node.querySelector('[game_id][data-rating]')) { scopes |= scopeFor(node); break; }
        // v2.5.5: a late-injected friend-plays entry carries NO star widget -
        // the entry itself (or any node inside the strip) is the relevant
        // addition; the render's text-content check keeps it idempotent.
        if (node.closest('#friend_plays')) { scopes |= RENDER_FEED | RENDER_TOPUP; break; }
        // v2.5.6: the Personal Ratings histogram - a re-rendered column (or
        // the whole widget host) carrying the page user's rating view is the
        // relevant addition; the graph pass re-treats the fresh native shape
        // idempotently.
        if (node.id === 'ratings-bars-height') { scopes |= RENDER_GRAPH; break; }
        // Our generated quarter columns still carry the user's rating link, but
        // their insertion is the previous graph pass finishing, not a fresh
        // native chart. Only an untreated column can schedule another rebuild.
        if (node.classList && node.classList.contains('top-tooltip') && graphColumnOwns(node) &&
            !node.querySelector('a[data-qs-native]')) { scopes |= RENDER_GRAPH; break; }
      }
    }
    if (scopes) scheduleRenderRows(scopes);
  }

  // The site also rewrites painted rows IN PLACE: a hydration / late-layout
  // pass can reset a clip layer's inline width back to server truth (a
  // percentage) without adding or removing any node, which the childList
  // observer cannot see — the painted value is silently wiped. Watch style
  // changes on clip layers and re-paint when a width is no longer one of
  // ours: our writes are px, the site's are %/empty, and renderRows() writes
  // px again, so the guard terminates the loop.
  function styleClassify(records) {
    // Same batch-first rule as rowClassify: a review surface only matters when
    // this batch actually carries a style record on one of its rows, so the
    // full-document query runs only then.
    const reviewInBatch = records.some(rec => {
      const t = rec.target;
      if (rec.attributeName !== 'style' || !t || t.nodeType !== 1) return false;
      if (!t.classList || !t.classList.contains('stars-top')) return false;
      const row = t.closest && t.closest('.star-ratings-static');
      return !!(row && row.closest('.review-card') && !row.closest('#friends-activity, #friend_plays'));
    });
    const hasReviewSurface = reviewInBatch && !!document.querySelector('.review-card .star-ratings-static');
    if ((!fetched || !fetched.size) && (!feedFetched || !feedFetched.size) && !hasReviewSurface) return;
    if (ownSurface() && profileUsername() && (!feedFetched || !feedFetched.size)) return;
    let scopes = 0;
    for (const rec of records) {
      const t = rec.target;
      if (rec.attributeName !== 'style' || !t || t.nodeType !== 1) continue;
      // A tippy popper clone carries a percentage .stars-top too: hovering any
      // star card would otherwise trigger a full-document render pass. Only
      // real rows are ours to re-paint.
      if (t.closest && t.closest('.tippy-box, [data-tippy-root], #tippy-ratings-display')) continue;
      // Our geometry writes px widths; the site's hydration writes a
      // percentage (or clears the inline width). Only that exact foreign
      // shape on a real row's clip layer schedules a repaint — histogram
      // bar writes (% heights/widths on .bar-h), stray clip clones with no
      // owning row, and percentage writes elsewhere (theme/responsive
      // inline widths) never reach a pass. The undo path's % restore runs
      // with the fetched maps already cleared, so the guard above absorbs it.
      if (!t.classList || !t.classList.contains('stars-top')) continue;
      const row = t.closest && t.closest('.star-ratings-static');
      if (!row) continue;
      const w = t.style.width || '';
      if (w !== '' && !/%\s*$/.test(w)) continue;
      if (row.closest('.review-card') && !row.closest('#friends-activity, #friend_plays')) {
        scopes |= RENDER_REVIEWS | RENDER_TOPUP;
        continue;
      }
      scopes |= row.closest('#friends-activity, #friend_plays') ? RENDER_FEED : RENDER_PROFILE;
    }
    if (scopes) scheduleRenderRows(scopes);
  }

  // v2.5.2: the site also re-renders cards from its own data and overwrites
  // data-rating back to the floored value (the same wipe shape upgradeProfileCards
  // documents for own profiles). Watch the attribute itself: our patch writes
  // the exact value, the observer re-fires on our own write, and patchCards
  // sees cur === exact and writes nothing - the loop terminates by itself.
  function cardClassify(records) {
    if (!fetched || !fetched.size || ownSurface()) return;
    for (const rec of records) {
      const t = rec.target;
      // Security review NIT: only the collection scope patchCards cares about -
      // a data-rating mutation anywhere else must not run the full pass.
      if (t.nodeType === 1 && t.hasAttribute('game_id') && t.hasAttribute('data-rating') &&
          t.closest('.col-cus-user-games')) {
        // Our own settled patch (live value is the exact quarter and carries
        // our mark): patchCards would no-op, so skip this record instead of
        // bouncing one extra pass per batch. Any foreign rewrite schedules
        // a single profile-scoped pass for the whole batch (the shared
        // mutation dispatch coalesces it with other surface work).
        const stars = fetched.get(t.getAttribute('game_id'));
        const cur = t.getAttribute('data-rating');
        if (stars != null && cur === String(stars * 2) && t.dataset.qsLocalWritten === cur) continue;
        scheduleRenderRows(RENDER_PROFILE);
        return;
      }
    }
  }

  // Pixel clip widths go stale on resize / font swap — re-measure (same rule
  // as the own-profile scan-on-resize). Resize drags fire continuously, so this goes
  // through the scheduler like the observers; the histogram bars are
  // percentage-sized and cannot be affected by either event.
  function onResize() { scheduleRenderRows(RENDER_PROFILE | RENDER_FEED); }
  function onFontsReady() { scheduleRenderRows(RENDER_PROFILE | RENDER_FEED); }
  function onWindowLoad() { scheduleRenderRows(RENDER_ALL); }

  // Debug hook for the foreign CDP section and live probing (isolated world;
  // distinct name from the own-profile __bgdQS / __bgdQSDebug hooks).
  window.__bgdQS2Client = {
    profileUsername: profileUsername,
    clampQuarter: clampQuarter,
    renderRows: renderRows,
    load: load,
    fetched: () => fetched,
    feedEntries: feedEntries,
    feedFetched: () => feedFetched,
    friendPlaysEntries: friendPlaysEntries,
    ownSurface: ownSurface,
  };

  // Register the foreign surface with the shared client router
  // (content/client.js): its single observer / Turbo / settings / resize
  // dispatch reaches the handlers above. Absent when this file is booted
  // alone (unit dead-context harness): the boot load() below still runs.
  if (window.__bgdQSClient && typeof window.__bgdQSClient.registerForeign === 'function') {
    window.__bgdQSClient.registerForeign({
      onMutations: onMutations,
      onTurboClick: onTurboClick,
      onTurboLoad: onTurboLoad,
      onShowOthersFlip: onShowOthersFlip,
      onResize: onResize,
      onFontsReady: onFontsReady,
      onWindowLoad: onWindowLoad,
    });
  }

  console.log(LOG, 'foreign client loaded v' + EXT_VERSION + ' on', location.pathname);
  // v2.6.8 gap 1: the boot load() must not throw/reject uncaught on a dead
  // context; load() degrades to the native render itself, this only contains the auto-call.
  try {
    const bootP = load();
    if (bootP && typeof bootP.catch === 'function') bootP.catch(() => {});
  } catch (_) { /* dead context: page stays native */ }
})();
