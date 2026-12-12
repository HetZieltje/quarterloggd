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
 * diagnosable. Fetched star values are clamped to valid quarters before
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
  const EXT_VERSION = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest)
    ? chrome.runtime.getManifest().version
    : 'dev';
  // The page-user charset check lives in ONE place: quarter-stars.js's
  // pageUser() (v2.5.1; that script loads first and profileUsername delegates
  // to it). Same shape the read tier validates for game ids (section 7).
  const GAME_ID_RE = /^\d{1,12}$/;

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
    // No refine call here. The navigation clears are followed by quarter-stars.js's
    // turbo:load re-scan; the failed-read path leaves the last applied order
    // standing until the next scan, which clears it (the retired map no longer
    // matches the page, and the foreign sort branch never re-ranks without one).
  }

  // V1's own-surface gate (quarter-stars.js exposes it for live probing). The
  // own profile is painted from local storage by V1; painting server values
  // over it could fight the storage path, so the client stays out. When the
  // gate cannot be evaluated the conservative answer is "own" (never paint).
  function ownSurface() {
    const dbg = window.__bgdQSDebug;
    if (!dbg || typeof dbg.isOwnProfileSurface !== 'function') return true;
    try { return !!dbg.isOwnProfileSurface(); } catch (_) { return true; }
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

  // Defense in depth: clamp a fetched value to a valid quarter before it ever
  // reaches the renderer. Any positive finite number snaps onto the 0.25 grid
  // and into [0.25, 5]; anything else cannot represent a rating (null).
  // Strict type gate first — same contract as V1's validStoredStars: Number()
  // coercion would admit true, '4.25', ['4.25'] and render them as ratings.
  function clampQuarter(value) {
    const n = typeof value === 'number' ? value : NaN;
    if (!Number.isFinite(n) || n <= 0) return null;
    const q = Math.round(n * 4) / 4;
    return Math.min(5, Math.max(0.25, q));
  }

  // One SW round trip. Every failure mode (no worker, lastError, malformed
  // response) resolves to null so the caller can leave the page at V1.
  function requestRatings(username) {
    return new Promise(resolve => {
      let settled = false;
      const done = v => { if (!settled) { settled = true; resolve(v); } };
      try {
        chrome.runtime.sendMessage({ type: 'qs2_getProfileRatings', username }, resp => {
          if (chrome.runtime.lastError) { done(null); return; }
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
  function renderRows() {
    renderProfileRows();
    renderFeed();
    renderFriendPlays();
  }

  function renderProfileRows() {
    if (!fetched || !fetched.size) return;
    // The map belongs to a previous document (Turbo swapped the body before
    // turbo:load cleared it): never paint it into the current one.
    if (fetchedFor !== profileUsername()) return;
    if (ownSurface()) return; // V1 storage path owns the own profile
    if (geom) {
      document.querySelectorAll('.star-ratings-static').forEach(row => {
        const gameId = geom.rowGameId(row);
        if (gameId == null) return;
        const stars = fetched.get(gameId);
        if (stars != null) {
          preserveServerRating(row);
          geom.fixStaticRow(row, stars);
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
      const rater = m && m[1] ? decodeURIComponent(m[1]) : null;
      const gameId = card.getAttribute('game_id');
      if (!rater || !GAME_ID_RE.test(gameId || '')) return;
      out.push({ rater: rater, gameId: gameId, row: row });
    });
    return out;
  }

  function renderFeed() {
    if (!feedFetched || !feedFetched.size || !geom) return 0;
    let painted = 0;
    feedEntries().forEach(en => {
      const inner = feedFetched.get(en.rater);
      const stars = inner ? inner.get(en.gameId) : null;
      if (stars == null) return; // rater shares nothing for this game
      preserveServerRating(en.row);
      geom.fixStaticRow(en.row, stars);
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
    const el = document.querySelector('[game_id]');
    const gid = el ? el.getAttribute('game_id') : null;
    return gid != null && GAME_ID_RE.test(gid) ? gid : null;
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
        const tip = link.getAttribute('data-tippy-content');
        if (tip) rater = tip;
        else {
          const m = /^\/u\/([^/]+)\//.exec(link.getAttribute('href') || '');
          if (m && m[1]) {
            try { rater = decodeURIComponent(m[1]); } catch (_) { rater = m[1]; }
          }
        }
      }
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
      const inner = feedFetched.get(en.rater);
      const stars = inner ? inner.get(en.gameId) : null;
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

  async function load() {
    // Invalidate older in-flight loads FIRST: a turbo:load onto a non-profile
    // page returns below, but a stale in-flight response from the previous
    // profile page must still be dropped.
    const req = ++reqSeq;
    const username = profileUsername();
    if (!username) { loadRaterSurfaces(req); return; } // feed / friend-plays surfaces: per-rater reads
    const resp = await requestRatings(username);
    if (req !== reqSeq) return; // a newer navigation owns the page now
    // Failure (unregistered, sharing off, show-others off, server down) or a
    // malformed response: the page keeps the V1 render untouched, and the sort
    // falls back to server values (the published map, if any, is retired).
    if (!resp || resp.ok !== true) {
      console.warn(LOG, 'v2-client: profile read failed for /u/' + username + '/', resp && resp.error);
      clearProfileRatings();
      return;
    }
    if (resp.disabled) {
      console.info(LOG, 'v2-client: show-others is off');
      clearProfileRatings();
      return;
    }
    if (!Array.isArray(resp.ratings)) { clearProfileRatings(); return; }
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
    publishProfileRatings(username, map);
    if (map.size) console.log(LOG, 'v2-client: rendered', map.size, 'fetched rating(s) for /u/' + username + '/');
    else console.info(LOG, 'v2-client: no shared ratings for /u/' + username + '/');
  }

  // v2.5.4/2.5.5: the shared multi-rater loader - one SW read per DISTINCT
  // rater across every present multi-rater surface (the feed's entries and
  // the friend-plays strip's entries; the SW's per-username cache makes
  // repeat raters free), then the same paint/undo contract as the profile
  // path. reqSeq invalidates a response that lands after a navigation or a
  // toggle-off, exactly like load(). Returns the rater-keyed map, or null
  // when a newer navigation or toggle owns the page now.
  async function loadRaterMaps(entries, req) {
    const raters = [];
    entries.forEach(en => { if (raters.indexOf(en.rater) === -1) raters.push(en.rater); });
    const respList = await Promise.all(raters.map(r => requestRatings(r)));
    if (req !== reqSeq) return null; // a newer navigation or toggle owns the page now
    const map = new Map();
    raters.forEach((r, i) => {
      const resp = respList[i];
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
      if (inner.size) map.set(r, inner);
    });
    feedFetched = map;
    return map;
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
  document.addEventListener('turbo:load', () => { fetched = null; fetchedFor = ''; feedFetched = null; clearProfileRatings(); load(); });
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
    document.querySelectorAll('.star-ratings-static[data-qs-server-rating]').forEach(row => {
      const val = parseFloat(row.getAttribute('data-qs-server-rating'));
      const top = row.querySelector('.stars-top');
      if (!top || !Number.isFinite(val)) return;
      top.style.width = (val * 10) + '%';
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
  }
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
      clearProfileRatings();
      undoPaint();
      // The sort loses its exact-value authority: re-run it so the site's
      // order stands again without waiting for the next mutation.
      window.dispatchEvent(new CustomEvent('bgd-qs2-profile'));
    } else {
      load(); // toggled back on: re-read, re-paint, re-publish
    }
  });
  // Lazy-rendered rows (pagination / infinite scroll) arrive as childList
  // additions; re-paint only when a real static row actually appeared. The
  // site's re-render pass can also replace the clip layer itself — a fresh
  // .stars-top carries the server width set BEFORE insertion, so no style
  // attribute ever fires and the childList observer is the only witness.
  const rowMo = new MutationObserver(records => {
    if ((!fetched || !fetched.size) && (!feedFetched || !feedFetched.size)) return;
    if (ownSurface() && (!feedFetched || !feedFetched.size)) return;
    let relevant = false;
    for (const rec of records) {
      // v2.5.5: a site text rewrite inside the friend-plays strip (the text
      // node value flipping back to the site floor) is a characterData
      // mutation. Our own re-write fires the same record type, and the
      // render's text-content check makes the second pass a no-op, so the
      // loop terminates by itself.
      if (rec.type === 'characterData' && rec.target && rec.target.parentNode &&
          rec.target.parentNode.closest && rec.target.parentNode.closest('#friend_plays')) {
        relevant = true; break;
      }
      for (const node of rec.addedNodes) {
        if (node.nodeType !== 1 || !node.querySelectorAll) continue;
        if (node.classList && node.classList.contains('star-ratings-static')) { relevant = true; break; }
        if (node.classList && node.classList.contains('stars-top')) {
          // v2.5.1: only a clip that sits inside a real static row can be a
          // remounted row clip; a stray clip (tippy popper, modal clone) never
          // carries a row to repaint and must not trigger the O(rows) pass.
          if (node.closest('.star-ratings-static')) { relevant = true; break; }
          continue;
        }
        if (node.querySelector('.star-ratings-static')) { relevant = true; break; }
        const top = node.querySelector('.stars-top');
        if (top && top.closest('.star-ratings-static')) { relevant = true; break; }
        // v2.5.2: the when-added view has no rows at all - a re-rendered card
        // (carrying the site's floored data-rating) is the relevant addition.
        if (node.matches('[game_id][data-rating]')) { relevant = true; break; }
        if (node.querySelector('[game_id][data-rating]')) { relevant = true; break; }
        // v2.5.5: a late-injected friend-plays entry carries NO star widget -
        // the entry itself (or any node inside the strip) is the relevant
        // addition; the render's text-content check keeps it idempotent.
        if (node.closest('#friend_plays')) { relevant = true; break; }
      }
      if (relevant) break;
    }
    if (relevant) renderRows();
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
    for (const rec of records) {
      const t = rec.target;
      if (rec.attributeName === 'style' && t && t.nodeType === 1 &&
          t.classList && t.classList.contains('stars-top') &&
          !/px\s*$/.test(t.style.width || '')) {
        renderRows();
        return;
      }
    }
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
        renderRows();
        return;
      }
    }
  });
  cardMo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-rating'], subtree: true });
  // Pixel clip widths go stale on resize / font swap — re-measure (same rule
  // as V1's scan-on-resize).
  window.addEventListener('resize', () => renderRows());
  // A row hidden or zero-width at paint time, or an in-place rewrite landing
  // around these events, both get a final idempotent pass here.
  if (document.readyState === 'complete') renderRows();
  else window.addEventListener('load', () => renderRows());
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => renderRows()).catch(() => {});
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
  load();
})();
