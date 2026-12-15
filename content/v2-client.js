/* Quarterloggd — V2 thin client (content script, isolated world)
 *
 * Wave 2A: cross-user profile rendering.
 * On /u/<username>/ pages this client asks the service worker for that
 * username's exact quarter ratings (anonymous read tier; the SW owns the
 * cache, the sharing checks and ALL server I/O — the content script never
 * holds keys and never fetches the API directly) and paints the fetched
 * values into the page's EXISTING star widgets through the shared geometry
 * path (content/v2-geometry.js). No elements are added or removed; the site
 * UI stays untouched.
 *
 * Failure semantics (binding): unregistered target, sharing off, show-others
 * off, or an unreachable server all leave the page looking exactly like V1;
 * every outcome is logged to the page console (warn on a failed read, info
 * when show-others is off or nothing is shared) so a blank profile is
 * diagnosable. Fetched star values are validated as exact quarters before
 * rendering (defense in depth — the SW already sanitizes). Pages without a
 * profile, feed or friend-plays surface: nothing happens.
 *
 * The own profile stays V1's territory: when quarter-stars.js's
 * isOwnProfileSurface() gate is true, the V1 storage path owns the rows and
 * this client deliberately does not paint server values over them.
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
  // The page-user charset check lives in ONE place: quarter-stars.js's
  // pageUser() (v2.5.1; that script loads first and profileUsername delegates
  // to it). Same shape the read tier validates for game ids (section 7).
  const GAME_ID_RE = /^\d{1,12}$/;
  // Same rater charset the SW validates a username against before any request:
  // an entry whose extracted rater fails this is skipped, never fetched wrong.
  const USERNAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

  // The shared geometry path (content/v2-geometry.js, first file of the
  // isolated-world array). A missing object means nothing to paint with:
  // every render path degrades to "page looks exactly like V1".
  const geom = window.__bgdQSGeometry;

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

  // v2.5.0: the fetched map is also the exact-value source for quarter-stars.js's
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
    // hook - quarter-stars.js listens for 'bgd-qs2-profile' and re-runs the
    // sort refinement immediately (the paint writes style attributes only,
    // which the scan observer does not watch). The page's main world cannot
    // see or spoof this event.
    window.dispatchEvent(new CustomEvent('bgd-qs2-profile'));
  }
  function clearProfileRatings() {
    window.__bgdQS2Profile = null;
    // Announce the retirement so quarter-stars.js re-runs its sort/filter
    // refinement NOW instead of keeping the retired map's order and hidden
    // rows until the next scan. The consumer treats a null map as "no exact
    // values" and leaves the site's order standing, so this is always safe.
    window.dispatchEvent(new CustomEvent('bgd-qs2-profile'));
  }

  // V1's own-surface gate (quarter-stars.js exposes it for live probing). The
  // own profile is painted from local storage by V1; painting server values
  // over it could fight the storage path, so the client stays out. When the
  // gate cannot be evaluated the conservative answer is "own" (never paint).
  //
  // isOwnProfileSurface() is false both for a genuinely foreign page AND while
  // the signed-in identity has not hydrated (selfUsername() null) - treating
  // that second case as "foreign" painted server values over the own profile's
  // V1 rows and published a map that flipped the foreign sort on for our own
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
      if (pageUser && self && pageUser !== self) return false;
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
  // v2.5.1: the decode + charset check lives in ONE place - quarter-stars.js's
  // pageUser() (exposed on __bgdQSDebug; that script loads first, and the
  // client already treats a missing debug surface as "stay inert" via
  // ownSurface()). Without it the client stays inert, same as before.
  function profileUsername() {
    const dbg = window.__bgdQSDebug;
    if (!dbg || typeof dbg.pageUser !== 'function') return null;
    try { return dbg.pageUser(); } catch (_) { return null; }
  }

  // Defense in depth: only an exact quarter in [0.5, 5] ever reaches the
  // renderer. Off-grid or out-of-range values are REJECTED (null), never
  // snapped/clamped onto a fabricated rating — a corrupt 4.9 must not paint
  // as 5.0. Strict type gate first — same contract as V1's validStoredStars:
  // Number() coercion would admit true, '4.25', ['4.25'] and render them as
  // ratings. The floor is 0.5, not 0.25: the product never stores a 0.25
  // rating (V1's validStoredStars rejects it, the histogram treats the 0.25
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
  // response) resolves to null so the caller can leave the page at V1.
  function requestRatings(username) {
    return new Promise(resolve => {
      let settled = false;
      const done = v => { if (!settled) { settled = true; resolve(v); } };
      try {
        chrome.runtime.sendMessage({ type: 'qs2_getProfileRatings', username }, resp => {
          if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) { done(null); return; }
          done(resp && typeof resp === 'object' ? resp : null);
        });
      } catch (_) { done(null); }
    });
  }

  // v2.5.1 (race review MINOR): the paint overwrites the clip's percentage
  // width with pixels, and on the site's bare sorted views the percentage
  // width is the ONLY server-value source serverStarsOf can read. Record the
  // server value on the row before the first paint - same data-qs-server-rating
  // contract V1 uses on cards, 0-10 scale - so the sort's server-value fallback
  // and cache key never depend on a width we destroyed. Idempotent per row:
  // once THE ROW carries the attribute (or the value is unreadable), skip.
  // v2.5.3 (vision review MAJOR): the guard is per-ROW, not per-column - the
  // card now carries the same attribute (patchCards), and in a late-hydration
  // shape the card can be stamped before the row's first preservation. When
  // the column already holds the preserved value, it is authoritative: read
  // it from there instead of the card's data-rating, which the patch may have
  // overwritten with the exact value.
  // Mirror note: serverStarsOf (quarter-stars.js) reads this same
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
  // V1's upgradeProfileCards uses on own profiles: preserve the server value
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
      // Security review MINOR (V1 parity): the ownership mark is written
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
  // possibly affect so unaffected passes (feed, histogram, rater top-up) are
  // skipped entirely. renderRows itself stays the synchronous full pass —
  // load() reads graphQuarters immediately after it, and the debug hook
  // (__bgdQS2Client.renderRows) keeps its call-and-painted contract.
  const RENDER_PROFILE = 1, RENDER_FEED = 2, RENDER_GRAPH = 4, RENDER_TOPUP = 8;
  const RENDER_ALL = RENDER_PROFILE | RENDER_FEED | RENDER_GRAPH | RENDER_TOPUP;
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
    if (s & RENDER_PROFILE) renderProfileRows();
    if (s & RENDER_FEED) { renderFeed(); renderFriendPlays(); }
    if (s & RENDER_GRAPH) renderGraph(); // v2.5.6: the histogram pass shares the load path
    // Entries added after the first read (infinite scroll) name raters we have
    // not requested yet: top them up, debounced so a scroll burst is one pass.
    // Only a record that ADDED feed/friend nodes (or the full load pass) can
    // have discovered new raters — a text/style rewrite or resize cannot.
    if (s & RENDER_TOPUP) scheduleRaterTopUp();
  }
  function renderRows() {
    cancelScheduledRender();
    doRenderRows(RENDER_ALL);
  }

  function renderProfileRows() {
    if (!fetched || !fetched.size) return;
    // The map belongs to a previous document (Turbo swapped the body before
    // turbo:load cleared it): never paint it into the current one.
    if (fetchedFor !== profileUsername()) return;
    if (ownSurface()) return; // V1 storage path owns the own profile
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
          geom.fixStaticRow(row, stars);
          // Ownership mark for undoPaint: V1 paints its own rows through the
          // SAME geometry helper, so an unscoped undo would strip V1's styles.
          row.__qsV2Painted = true;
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
      let rater = m && m[1] ? decodeURIComponent(m[1]) : null;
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
    let painted = 0;
    feedEntries().forEach(en => {
      const stars = feedStars(en.rater, en.gameId);
      if (stars == null) return; // rater shares nothing for this game
      preserveServerRating(en.row);
      geom.fixStaticRow(en.row, stars);
      en.row.__qsV2Painted = true;
      painted++;
    });
    return painted;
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
  function pageGameId() {
    // Prefer the page's own header/rating widget over the first [game_id] in
    // document order: a recommendation rail, activity card or ad slot above the
    // header would otherwise make the strip request/paint another game's map.
    const candidates = [
      document.querySelector('#game_rating_widget [game_id]'),
      document.querySelector('input[name="rating"][game_id]'),
      document.querySelector('#game_header [game_id]'),
      document.querySelector('[game_id]'),
    ];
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
    const gameId = pageGameId();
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
    if (frac === 25) return whole + '\u00BC';
    if (frac === 50) return whole + '\u00BD';
    if (frac === 75) return whole + '\u00BE';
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

  /* ---------------- foreign profile: Personal Ratings histogram (v2.5.6) -- */
  // The site's own "Personal Ratings" bars are half-star columns computed from
  // floored server counts. On a FOREIGN profile the same quarter treatment V1
  // applies on the own page (content/quarter-stars.js refinePersonalRatings)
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
  // Hover fallback cache: the visible tippy content node found by the last
  // full-document scan, reused for 250 ms so a drag across the chart costs
  // one scan per tooltip settle instead of one per mousemove (see the
  // findContent fallback in renderGraph). Only a found, still-connected
  // node is cached; a miss always rescans.
  let tipContentCache = null;
  let tipContentCacheAt = 0;
  // Compare-before-write for histogram bar styles: an unchanged value
  // performs no CSSOM write, so the style observer settles instead of
  // seeing our own repaint as a fresh mutation batch.
  function setBarStyle(el, prop, value) {
    if (el.style[prop] !== value) el.style[prop] = value;
  }

  // The page user's own rating-view columns inside the histogram widget - the
  // V1 personalColumns rule keyed on the PAGE user instead of the signed-in
  // one (a foreign profile's widget links to THAT user's rating views). The
  // global "Game Ratings" aggregate has no such links and is never touched.
  function graphColumnOwns(col) {
    const user = profileUsername();
    if (!user) return false;
    const a = col.querySelector('a[href]');
    const href = (a && a.getAttribute('href')) || '';
    // Usernames can be percent-encoded in hrefs - compare decoded (V1 rule).
    let path = href;
    try { path = decodeURIComponent(href); } catch (_) { /* malformed escape: keep the encoded href */ }
    return path.startsWith('/u/' + user + '/games/') && /rating:\d+/.test(path);
  }

  function graphColumns() {
    return [...document.querySelectorAll('.top-tooltip')].filter(graphColumnOwns);
  }

  // The axis legend row beside the widget host (the site renders the minimum
  // label "1-star"; the treatment rewrites it to the real minimum 0.5-star).
  // Same sibling search V1 uses: the host's next or previous element sibling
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
    if (ownSurface()) return 0; // V1 storage path owns the own profile
    const cols = graphColumns();
    if (!cols.length) return 0;
    // Quarter counts (index 1..20 = 0.25-star..5-star). The site's half-star
    // counts are exact even quarter positions; the fetched exact values move
    // one count to their nearest quarter (the V2 source - V1 reads local
    // storage for the same moves).
    const qc = new Array(21).fill(0);
    let parsed = 0; // columns whose count we could actually read
    cols.forEach(col => {
      const a = col.querySelector('a[href]');
      const m = /rating:(\d+)/.exec((a && a.getAttribute('href')) || '');
      const n = m ? parseInt(m[1], 10) : 0;
      const cm = /^(\d+) \|/.exec(col.getAttribute('data-tippy-content') || '');
      const c = cm ? parseInt(cm[1], 10) : 0;
      if (cm) parsed++;
      if (n >= 1 && n <= 10) qc[2 * n] += c;
    });
    // A localized/restructured tooltip yields no counts at all: painting then
    // would flatten the site's own chart to 1% bars under an "empty" class.
    // Leave the native widget untouched instead of destroying it silently.
    if (!parsed) return 0;
    fetched.forEach(stars => {
      const sq = 2 * Math.floor(stars * 2); // where the server counted it
      const tq = Math.round(stars * 4); // nearest quarter
      if (sq >= 1 && sq <= 20 && tq >= 1 && tq <= 20 && tq !== sq && qc[sq] > 0) {
        qc[sq]--; qc[tq]++;
      }
    });
    // Scale by the largest DISPLAYED quarter count, i.e. after the moves
    // above (the V1 v1.13.37 rule: the peak quarter bar fills the widget
    // exactly like the native single-bar histogram; no bar can overflow).
    const max = Math.max(1, ...qc.slice(1));
    let painted = 0;
    cols.forEach(col => {
      const a = col.querySelector('a[href]');
      const m = /rating:(\d+)/.exec(a.getAttribute('href') || '');
      const n = m ? parseInt(m[1], 10) : 0;
      if (n < 1 || n > 10) return;
      a.__qsQc = qc; // current snapshot for the hover handler
      a.setAttribute('data-qs-quarters', '1'); // layout hook on the EXISTING anchor
      let bars = [...a.querySelectorAll('.bar-h')];
      // Undo contract (same rule as data-qs-server-rating on rows): preserve
      // the native first-bar shape before the first treatment write. Node
      // properties - the nodes live and die with the document and Turbo
      // restores neither properties nor listeners.
      if (!a.__qsGraphSeed && bars[0]) {
        a.__qsGraphSeed = {
          height: bars[0].style.height || '',
          empty: bars[0].classList.contains('empty'),
          width: bars[0].style.width || '',
          left: bars[0].style.left || '',
        };
      }
      if (bars.length < 2) {
        // second bar in the SAME native style (same class, same look)
        const b2 = document.createElement('div');
        b2.className = 'bar-h empty';
        a.appendChild(b2);
        bars = [...a.querySelectorAll('.bar-h')];
      }
      if (!bars[0] || !bars[1]) {
        // Malformed column (no native bars to treat): leave it untouched
        // instead of throwing out of the whole render pass.
        a.removeAttribute('data-qs-quarters');
        delete a.__qsQc;
        delete a.__qsGraphSeed;
        return;
      }
      // The lowest column holds only ONE real quarter (0.5): its lower slot
      // (0.25) is never a rating. Put the 0.5 bar on the LEFT half so it sits
      // flush at the column's left edge like stock's first bar, and leave the
      // dead 0.25 slot on the right - the user caught the empty space to the
      // LEFT of the 0.5 bar while it sat on the right half.
      const qis = n === 1 ? [2, 1] : [2 * n - 1, 2 * n];
      qis.forEach((qi, idx) => {
        const bar = bars[idx];
        if (!bar) return;
        const c = qc[qi] || 0;
        if (c > 0) painted++;
        setBarStyle(bar, 'height', (c === 0 ? 1 : Math.max(1, c / max * 100)).toFixed(1) + '%');
        bar.classList.toggle('empty', c === 0);
      });
      // Side-by-side geometry: the site's .bar-h is absolutely positioned at
      // the full column width, so two bars left at the native shape stack on
      // top of each other and the column reads as ONE bar (the user caught
      // this by eye on the live page: a "10 bar histogram" of 20 nodes).
      // Split the column in half - left quarter on the left half, right
      // quarter on the right half - matching the hover hitbox's half split.
      setBarStyle(bars[0], 'display', '');
      // Pixel-exact quarter bars (v2.7.11): every bar is exactly 8 px wide and
      // centred in its half-slot, so adjacent bars rasterise identically no
      // matter how the widget width divides across the columns; the seam
      // inside a column and between columns is the same 0.5*share - 8 px.
      // The clamp keeps the bars apart when a very narrow widget leaves a
      // half-slot under 10 px. Equal column shares come from qs-eq-col.
      setBarStyle(bars[0], 'width', 'min(8px, calc(50% - 2px))');
      setBarStyle(bars[0], 'left', 'calc(25% - 4px)');
      setBarStyle(bars[1], 'width', 'min(8px, calc(50% - 2px))');
      setBarStyle(bars[1], 'left', 'calc(75% - 4px)');
      // v2.5.11: the lowest column holds ONE real quarter (0.5 - the 0.25
      // slot is never a rating). Its dead half used to reserve a whole
      // half-column of empty space beside the 0.5 bar, so the 0.5-1.0 span
      // showed three bars with a hole between them (the user caught the open
      // space on the axis for no reason). The lowest column now shrinks to
      // HALF a column (qs-half-col, flex-grow 0.5): its single 0.5 bar is the
      // same 8 px centred in the half column, and the dead slot stops
      // reserving space - 0.5, 0.75 and 1.0 read as three contiguous bars
      // with the normal seams between them.
      col.classList.add('qs-eq-col');
      if (n === 1) {
        col.classList.add('qs-half-col');
        // The half column's single 0.5 bar is the same 8 px centred in the
        // half column, so 0.5 / 0.75 / 1.0 read as contiguous equal bars.
        setBarStyle(bars[0], 'width', 'min(8px, calc(100% - 2px))');
        setBarStyle(bars[0], 'left', 'calc(50% - 4px)');
        setBarStyle(bars[1], 'width', '0');
      } else {
        col.classList.remove('qs-half-col');
      }
      // The hitbox is the FULL-HEIGHT anchor, like the native bars: the
      // pointer's x position picks the quarter (left half = lower, right half
      // = upper), so hovering anywhere in the column always matches a bar and
      // stale text cannot stick (V1 v1.7.5 rule).
      if (!a.__qsTipWired) {
        // A node PROPERTY, not a data attribute: Turbo's page cache restores
        // attributes but not listeners, so an attribute guard would leave
        // restored anchors permanently unwired (V1 v1.9.3 rule).
        a.__qsTipWired = true;
        const onMove = ev => {
          const rect = a.getBoundingClientRect();
          if (rect.width <= 0) return;
          const qiRaw = (ev.clientX - rect.left) >= rect.width / 2 ? 2 * n : 2 * n - 1;
          // 0.25 is no longer a rating - the lowest slot reads 0.5 (V1 rule).
          const qi = Math.max(2, qiRaw);
          // The hover colour follows the pointer's x (which half of the column) at
          // ANY y - stock lights the bar from the column hover, not just over the
          // painted rectangle. This full-height mousemove already picks the quarter
          // from x; drive the colour from the same spot so a short bar lights up
          // anywhere in its half-column.
          // The lowest column's single 0.5 bar lives on the LEFT half, so any
          // pointer x in that column lights bars[0].
          const hoverIdx = n === 1 ? 0 : Math.min(1, Math.max(0, qi - (2 * n - 1)));
          bars[0].classList.toggle('qs-hover', hoverIdx === 0);
          bars[1].classList.toggle('qs-hover', hoverIdx === 1);
          // Read the CURRENT snapshot from the anchor - the closure's qc is
          // stale after a re-render pass (V1 v1.8.2 rule).
          const qcNow = a.__qsQc || qc;
          // Resolve the popper robustly: the reference's own aria-describedby
          // link first (per tippy's wiring), then any actually-visible tippy
          // box (computed style, not an inline regex) - the V1 findContent.
          const findContent = () => {
            for (const ref of [a, col]) {
              const pid = ref.getAttribute('aria-describedby');
              const popper = pid && document.getElementById(pid);
              const c = popper && popper.querySelector('.tippy-content');
              if (c) return c;
            }
            // Bounded fallback scan: reuse the last visible content node for
            // 250 ms (still-connected check) instead of walking every
            // .tippy-box with two getComputedStyle calls per mousemove.
            const now = Date.now();
            if (tipContentCache && tipContentCache.isConnected && now - tipContentCacheAt <= 250) {
              return tipContentCache;
            }
            const box = [...document.querySelectorAll('.tippy-box')].find(b => {
              const cs = getComputedStyle(b);
              const root = b.parentElement;
              const rcs = root ? getComputedStyle(root) : null;
              return cs.visibility !== 'hidden' && cs.display !== 'none' &&
                (!rcs || (rcs.visibility !== 'hidden' && rcs.display !== 'none'));
            });
            const found = box ? box.querySelector('.tippy-content') : null;
            if (found) { tipContentCache = found; tipContentCacheAt = now; }
            return found;
          };
          const content = findContent();
          if (!content) return;
          const cnt = qcNow[qi] || 0;
          const total = qcNow.reduce((x, y) => x + y, 0) || 1;
          const stars = qi / 4;
          const shown = qi % 2 === 0 ? stars.toFixed(1) : stars.toFixed(2);
          content.textContent = cnt + ' | ' + shown + ' \u2605 Ratings (' + (cnt / total * 100).toFixed(1) + '%)';
        };
        // A click on a quarter bar is the quarter-capable filter request: the
        // anchor still navigates to the native rating view; the intended exact
        // value is recorded synchronously in the URL (the clicked quarter's
        // own server bin + ?qs=), so the view survives reload/share (the V1
        // v1.13.0 rule).
        const onClick = ev => {
          // Keyboard activation (detail 0, clientX 0) has no pointer position
          // - never guess a quarter from it. Only a plain primary click
          // navigates this tab; modified clicks must not poison it.
          if (ev.detail === 0) return;
          if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
          const rect = a.getBoundingClientRect();
          if (rect.width <= 0) return;
          const qiClick = (ev.clientX - rect.left) >= rect.width / 2 ? 2 * n : 2 * n - 1;
          const v = Math.max(2, qiClick) / 4;
          // The left quarter of column n has bin n-1, but the anchor targets
          // rating:n. Point the (existing) link at the clicked quarter's own
          // server bin so the intent can actually match on arrival.
          const bin = Math.max(1, Math.min(10, Math.floor(v * 2)));
          const href = a.getAttribute('href') || '';
          if (/rating:\d+/.test(href)) {
            const u = new URL(href.replace(/rating:\d+/, 'rating:' + bin), location.origin);
            u.searchParams.set('qs', String(v));
            const rewritten = u.pathname + u.search + u.hash; // keep the fragment
            a.setAttribute('href', rewritten);
            // The navigation owns the new URL; restore the native one when no
            // navigation happened (the click was intercepted or cancelled).
            setTimeout(() => {
              if (a.isConnected && a.getAttribute('href') === rewritten) a.setAttribute('href', href);
            }, 0);
          }
        };
        // Clear the hover colour when the pointer leaves the column so a bar never
        // stays lit after the mouse moves off it.
        const onLeave = () => {
          bars[0].classList.remove('qs-hover');
          bars[1].classList.remove('qs-hover');
        };
        // Keep the handler references on the anchor: undoGraph removes exactly
        // these listeners, so a show-others off/on cycle cannot stack a fresh
        // handler set per histogram column (the old ones closed over the bars
        // undoGraph already removed).
        a.addEventListener('mousemove', onMove);
        a.addEventListener('click', onClick);
        a.addEventListener('mouseleave', onLeave);
        a.__qsTipHandlers = { move: onMove, click: onClick, leave: onLeave };
      }
    });
    // The axis legend must start at the real minimum (0.5-star), not 1-star
    // (V1 v1.11.9 rule); the undo puts the site's minimum back.
    const axisRow = graphAxisRow();
    if (axisRow) {
      [...axisRow.querySelectorAll('.subtitle-text')].forEach(el => {
        if (/^\s*1\s*\u2605\s*$/.test(el.textContent || '')) el.textContent = '0.5\u2605';
      });
    }
    graphQuarters = painted;
    return painted;
  }

  // Undo the histogram treatment to the native shape (the toggle-off path):
  // the second bar removed, the first bar's preserved height/empty class
  // restored, the column-1 display restored, the quarters mark and the node
  // guards dropped, and the axis legend back to the site's 1-star minimum.
  function undoGraph() {
    document.querySelectorAll('[data-qs-quarters="1"]').forEach(a => {
      const seed = a.__qsGraphSeed;
      const bars = [...a.querySelectorAll('.bar-h')];
      bars.slice(1).forEach(b => b.remove());
      const bar = bars[0];
      if (bar) {
        bar.style.height = seed && seed.height ? seed.height : '1%';
        bar.classList.toggle('empty', seed ? seed.empty : true);
        bar.style.display = '';
        bar.style.width = seed && seed.width ? seed.width : '';
        bar.style.left = seed && seed.left ? seed.left : '';
      }
      // v2.5.11: the half-width lowest column goes back to a full column;
      // v2.7.11: the equal-share mark goes with it.
      const col = a.closest('.top-tooltip');
      if (col) {
        col.classList.remove('qs-half-col');
        col.classList.remove('qs-eq-col');
      }
      // Drop the listeners with the guard: re-wiring on the next treatment pass
      // must not leave the previous closures attached (each closed over bars
      // this undo just removed).
      const handlers = a.__qsTipHandlers;
      if (handlers) {
        a.removeEventListener('mousemove', handlers.move);
        a.removeEventListener('click', handlers.click);
        a.removeEventListener('mouseleave', handlers.leave);
      }
      delete a.__qsTipHandlers;
      a.removeAttribute('data-qs-quarters');
      delete a.__qsQc;
      delete a.__qsTipWired;
      delete a.__qsGraphSeed;
    });
    const axisRow = graphAxisRow();
    if (axisRow) {
      [...axisRow.querySelectorAll('.subtitle-text')].forEach(el => {
        if (/^\s*0\.5\s*\u2605\s*$/.test(el.textContent || '')) el.textContent = '1\u2605';
      });
    }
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
    // A confirmed own profile is painted from local storage by V1: no server
    // read and no published map (renderProfileRows/renderGraph refuse it too).
    if (confirmedOwnSurface()) return;
    const resp = await requestRatings(username);
    if (req !== reqSeq) return; // a newer navigation owns the page now
    // The read has SETTLED for this page user - the answer is in hand and the
    // branches below either publish a map or retire it. quarter-stars.js's
    // foreign filter refine uses this marker to tell "the map has not landed
    // yet" (leave every row visible) from "the map will never come" (fall back
    // to the server-rendered value at half-star bin level).
    window.__bgdQS2ProfileSettled = username;
    // Failure (unregistered, sharing off, show-others off, server down) or a
    // malformed response: the page keeps the V1 render untouched, and the sort
    // falls back to server values (the published map, if any, is retired).
    // Drop the in-memory map too so __bgdQS2Client.fetched() never keeps
    // reporting a previous user's values after a failed read.
    const dropFetched = () => { fetched = null; fetchedFor = ''; };
    if (!resp || resp.ok !== true) {
      console.warn(LOG, 'v2-client: profile read failed for /u/' + username + '/', resp && resp.error);
      dropFetched();
      clearProfileRatings();
      return;
    }
    if (resp.disabled) {
      console.info(LOG, 'v2-client: show-others is off');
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
    if (map.size) console.log(LOG, 'v2-client: rendered', map.size, 'fetched rating(s) for /u/' + username + '/');
    else console.info(LOG, 'v2-client: no shared ratings for /u/' + username + '/');
    // v2.5.6: the histogram pass ran inside renderRows(); report its outcome -
    // the quarter bars painted for this profile, or the widget staying native
    // because nothing is shared (the existing lines above stay untouched).
    if (map.size) {
      if (graphQuarters) console.log(LOG, 'v2-client: personal ratings rendered', graphQuarters, 'quarter bar(s) for /u/' + username + '/');
    } else if (graphColumns().length) {
      console.info(LOG, 'v2-client: personal ratings: nothing shared for /u/' + username + '/');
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
    return map;
  }

  // Debounced top-up for raters that appeared after the first read. One pass
  // per scroll burst; a rater is requested at most once per document (a failed
  // read is not retried forever - the SW's cache makes a later navigation cheap).
  function scheduleRaterTopUp() {
    if (raterTopUpTimer) return;
    // Neither multi-rater host present: the entry walk in topUpRaters can
    // only return [] (profile/games pages), so skip scheduling entirely
    // instead of rebuilding both entry lists on every render.
    if (!document.getElementById('friends-activity') && !document.getElementById('friend_plays')) return;
    raterTopUpTimer = setTimeout(() => { raterTopUpTimer = null; topUpRaters(); }, 300);
  }

  async function topUpRaters() {
    const entries = feedEntries().concat(friendPlaysEntries());
    const missing = [];
    entries.forEach(en => {
      if (!requestedRaters.has(en.rater) && missing.indexOf(en.rater) === -1) missing.push(en.rater);
    });
    if (!missing.length) return;
    missing.forEach(r => requestedRaters.add(r));
    const req = reqSeq; // incremental fill: never bumps the navigation generation
    const respList = await fetchRatersLimited(missing);
    if (req !== reqSeq) return;
    if (!feedFetched) feedFetched = new Map();
    missing.forEach((r, i) => {
      const inner = raterInnerMap(respList[i]);
      if (inner.size) feedFetched.set(r, inner);
    });
    renderFeed();
    renderFriendPlays();
  }

  // v2.5.5: the multi-rater branch of load() - the surfaces without a page
  // username (the homepage feed, the game-page friend strip). Each PRESENT
  // surface renders and logs its OWN line; an absent surface stays silent
  // and fetches nothing, so the feed's observable behaviour is byte-identical
  // on the feed page and the friend strip never fires off the feed page.
  async function loadRaterSurfaces(req) {
    const feed = feedEntries();
    const plays = friendPlaysEntries();
    if (!feed.length && !plays.length) return; // not a multi-rater surface: nothing happens
    const map = await loadRaterMaps(feed.concat(plays), req);
    if (!map) return; // a newer navigation or toggle owns the page now
    if (feed.length) {
      const painted = renderFeed();
      if (map.size) console.log(LOG, 'v2-client: feed rendered', painted, 'rating(s) across', map.size, 'rater(s)');
      else console.info(LOG, 'v2-client: feed has no shared ratings');
    }
    if (plays.length) {
      const painted = renderFriendPlays();
      if (map.size) console.log(LOG, 'v2-client: friend plays rendered', painted, 'rating(s) across', map.size, 'rater(s)');
      else console.info(LOG, 'v2-client: friend plays has no shared ratings');
    }
  }

  // Turbo navigations swap the document under us: the fetched values belong to
  // the OLD profile, so drop them (and the sort's published map) and re-request
  // for the new pathname.
  document.addEventListener('turbo:load', () => {
    fetched = null; fetchedFor = ''; feedFetched = null;
    requestedRaters = new Set();
    cancelScheduledRender();
    if (raterTopUpTimer) { clearTimeout(raterTopUpTimer); raterTopUpTimer = null; }
    clearProfileRatings(); load();
  });
  // Security review NIT: the show-others toggle must take effect on an open
  // foreign page immediately, not at the next navigation. The SW owns the
  // settings store; watch it and undo the paint when the toggle flips off (the
  // page returns to the exact V1 look) and re-read when it flips back on.
  const SETTINGS_KEY = 'bgd_qs2_settings'; // v2-store.js PREFIX + 'settings'
  function undoPaint() {
    // Every row the client painted carries the preserved server value
    // (data-qs-server-rating, 0-10 scale); restoring the clip width to its
    // server percentage returns the page to the V1 look exactly. Patched
    // cards restore their data-rating the same way (and drop the local-write
    // mark, so the next patch pass re-preserves rather than re-reading ours).
    document.querySelectorAll('.star-ratings-static').forEach(row => {
      if (!row.__qsV2Painted) return; // V1's own rows share the geometry helper
      delete row.__qsV2Painted;
      const raw = row.getAttribute('data-qs-server-rating');
      const val = parseFloat(raw);
      const top = row.querySelector('.stars-top');
      if (top && raw != null && Number.isFinite(val)) top.style.width = (val * 10) + '%';
      // Put back the inline span styles the geometry helper pinned (widths in
      // px, box-sizing, flex-shrink) so the row is exactly V1's again and can
      // reflow responsively. Runs for every row (a no-op without saved styles)
      // so a paint whose server value was unreadable is undone too. The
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
  // v2.6.8 gap 1: guard the registration so a dead context (chrome undefined
  // or addListener throwing) does not kill the script at execution.
  try {
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[SETTINGS_KEY]) return;
    const prev = changes[SETTINGS_KEY].oldValue;
    const next = changes[SETTINGS_KEY].newValue;
    const wasShow = !prev || prev.showOthers !== false;
    const isShow = !next || next.showOthers !== false;
    if (wasShow === isShow) return; // showOthers did not flip
    if (!isShow) {
      console.info(LOG, 'v2-client: show-others turned off - paint undone');
      // Race review MINOR: a load() started before the flip captured its req
      // number already; bump reqSeq so its late response is dropped instead
      // of re-applying the paint (and the sort authority) the user just
      // removed. The SW reads showOthers before its network round trip, so a
      // flip mid-flight otherwise returns ratings and re-paints them.
      reqSeq++;
      fetched = null;
      fetchedFor = '';
      feedFetched = null;
      requestedRaters = new Set();
      cancelScheduledRender();
      if (raterTopUpTimer) { clearTimeout(raterTopUpTimer); raterTopUpTimer = null; }
      clearProfileRatings();
      undoPaint();
      // The sort loses its exact-value authority: re-run it so the site's
      // order stands again without waiting for the next mutation.
      window.dispatchEvent(new CustomEvent('bgd-qs2-profile'));
    } else {
      load(); // toggled back on: re-read, re-paint, re-publish
    }
  });
  }
  } catch (_) { /* dead context: no storage listener this page */ }
  // Lazy-rendered rows (pagination / infinite scroll) arrive as childList
  // additions; re-paint only when a real static row actually appeared. The
  // site's re-render pass can also replace the clip layer itself — a fresh
  // .stars-top carries the server width set BEFORE insertion, so no style
  // attribute ever fires and the childList observer is the only witness.
  const rowMo = new MutationObserver(records => {
    try { if (globalThis.QS2Debug) globalThis.QS2Debug.log('observer.fire', { kind: 'row', count: records.length }); } catch (_) { /* debug hook is best-effort */ }
    if ((!fetched || !fetched.size) && (!feedFetched || !feedFetched.size)) return;
    if (ownSurface() && (!feedFetched || !feedFetched.size)) return;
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
        if (node.classList && node.classList.contains('top-tooltip') && graphColumnOwns(node)) { scopes |= RENDER_GRAPH; break; }
      }
    }
    if (scopes) scheduleRenderRows(scopes);
  });
  rowMo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  // The site also rewrites painted rows IN PLACE: a hydration / late-layout
  // pass can reset a clip layer's inline width back to server truth (a
  // percentage) without adding or removing any node, which the childList
  // observer cannot see — the painted value is silently wiped. Watch style
  // changes on clip layers and re-paint when a width is no longer one of
  // ours: our writes are px, the site's are %/empty, and renderRows() writes
  // px again, so the guard terminates the loop.
  const styleMo = new MutationObserver(records => {
    if ((!fetched || !fetched.size) && (!feedFetched || !feedFetched.size)) return;
    if (ownSurface() && (!feedFetched || !feedFetched.size)) return;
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
      scopes |= row.closest('#friends-activity, #friend_plays') ? RENDER_FEED : RENDER_PROFILE;
    }
    if (scopes) scheduleRenderRows(scopes);
  });
  styleMo.observe(document.documentElement, { attributes: true, attributeFilter: ['style'], subtree: true });
  // v2.5.2: the site also re-renders cards from its own data and overwrites
  // data-rating back to the floored value (the same wipe shape upgradeProfileCards
  // documents for own profiles). Watch the attribute itself: our patch writes
  // the exact value, the observer re-fires on our own write, and patchCards
  // sees cur === exact and writes nothing - the loop terminates by itself.
  const cardMo = new MutationObserver(records => {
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
        // a single profile-scoped pass for the whole batch (the scheduler
        // coalesces; cardMo can only ever affect the profile surface).
        const stars = fetched.get(t.getAttribute('game_id'));
        const cur = t.getAttribute('data-rating');
        if (stars != null && cur === String(stars * 2) && t.dataset.qsLocalWritten === cur) continue;
        scheduleRenderRows(RENDER_PROFILE);
        return;
      }
    }
  });
  cardMo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-rating'], subtree: true });
  // Pixel clip widths go stale on resize / font swap — re-measure (same rule
  // as V1's scan-on-resize). Resize drags fire continuously, so this goes
  // through the scheduler like the observers; the histogram bars are
  // percentage-sized and cannot be affected by either event.
  window.addEventListener('resize', () => scheduleRenderRows(RENDER_PROFILE | RENDER_FEED));
  // A row hidden or zero-width at paint time, or an in-place rewrite landing
  // around these events, both get a final idempotent pass here.
  if (document.readyState === 'complete') scheduleRenderRows(RENDER_ALL);
  else window.addEventListener('load', () => scheduleRenderRows(RENDER_ALL));
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => scheduleRenderRows(RENDER_PROFILE | RENDER_FEED)).catch(() => { /* font readiness is a repaint hint only */ });
  }

  // Debug hook for the V2 CDP section and live probing (isolated world;
  // distinct name from the V1 __bgdQS / __bgdQSDebug hooks).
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

  console.log(LOG, 'v2-client loaded v' + EXT_VERSION + ' on', location.pathname);
  // v2.6.8 gap 1: the boot load() must not throw/reject uncaught on a dead
  // context; load() degrades to V1 itself, this only contains the auto-call.
  try {
    const bootP = load();
    if (bootP && typeof bootP.catch === 'function') bootP.catch(() => {});
  } catch (_) { /* dead context: page stays at V1 */ }
})();
