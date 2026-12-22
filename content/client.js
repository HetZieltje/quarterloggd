/* Quarterloggd — shared content client (entry point, isolated world)
 *
 * The one entry point for the content layer: surface detection (own profile
 * vs foreign vs other), the single MutationObserver/Turbo router dispatching
 * record batches and navigation events to the surface modules, the
 * show-others settings-toggle wiring, and the resize/font/load
 * registrations. Loaded first of the layer files (after the shared
 * geometry and histogram modules): the surface modules
 * (own-profile.js, foreign.js) register their handlers into the registry
 * below when they execute, and every dispatch resolves them at event time,
 * so no surface depends on load order beyond geometry/histogram first.
 *
 * Surface detection answers one question — whose profile is this page, and
 * is it the signed-in user's own? The own-profile surface paints from local
 * storage; foreign surfaces paint from server reads. This file only
 * detects and routes.
 */
(() => {
  'use strict';
  if (window.__bgdQSLoaded) return;
  window.__bgdQSLoaded = true;

  const LOG = '[BQD]';
  // v2.6.8 gap 1: getManifest can throw once the execution context is dead.
  let EXT_VERSION = 'dev';
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest) {
      EXT_VERSION = chrome.runtime.getManifest().version;
    }
  } catch (_) { /* dead context: keep 'dev' */ }
  // Stamp the version on <html> so the MAIN-world bridge (and the user's
  // console) can read it synchronously: document.documentElement.dataset.bgdQsVersion
  document.documentElement.dataset.bgdQsVersion = EXT_VERSION;

  // Whose profile are we on? The nav's "My Profile" link (present on every page
  // when logged in, absent otherwise) identifies the signed-in user; compare it
  // against the URL's /u/<name> segment. Cache hits per page load; retry misses
  // briefly because the nav can hydrate after this script starts.
  let selfUsernameCache;
  let selfUsernameMissAt = 0;
  // v2.0.0: the toolbar popup asks for the signed-in username to prefill the
  // Cloud connect wizard. Best effort: no response payload means the popup
  // leaves the field empty. Runs in the isolated world only, so nothing on
  // the page can spoof the answer into extension chrome.
  // v2.6.8 gap 1: addListener itself can throw on a dead context despite the
  // existence check above it, so contain the registration too.
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener(function (msg, _sender, sendResponse) {
        if (msg && msg.type === 'bgd_qs_get_username') {
          try { sendResponse({ username: selfUsername() || null }); } catch (_) { /* noop */ }
          return false;
        }
        if (msg && msg.type === 'bgd_qs_delete_list') {
          deleteCodeList(msg).then(function (res) {
            try { sendResponse(res); } catch (_) { /* noop */ }
          });
          return true; // keep the channel open for the async delete reply
        }
        return false;
      });
    }
  } catch (_) { /* dead context: no username listener this page */ }

  // v2.8.42: delete the challenge code list from the signed-in account. The
  // popup hands over the lowercased code slug; this reads the list's edit page,
  // lifts its delete form (action plus CSRF token) and posts the delete
  // same-origin, so the popup never touches cookies.
  function deleteCodeList(msg) {
    const slug = String((msg && msg.slug) || '').toLowerCase();
    const username = String((msg && msg.username) || selfUsername() || '');
    if (!slug || !username) return Promise.resolve({ ok: false, error: 'missing_slug' });
    const editUrl = '/u/' + encodeURIComponent(username) + '/list/' + encodeURIComponent(slug) + '/edit/';
    return fetch(editUrl, { credentials: 'same-origin' })
      .then(function (r) { return r.text(); })
      .then(function (html) {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const form = [...doc.querySelectorAll('form.button_to')].find(function (f) {
          const m = /^\/api\/list\/\d+$/.test(f.getAttribute('action') || '');
          return m && f.querySelector('input[name="_method"][value="delete"]');
        });
        if (!form) return { ok: false, error: 'form_not_found' };
        const action = form.getAttribute('action');
        const tokenEl = form.querySelector('input[name="authenticity_token"]');
        const body = new URLSearchParams();
        body.set('_method', 'delete');
        if (tokenEl && tokenEl.value) body.set('authenticity_token', tokenEl.value);
        return fetch(action, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString()
        }).then(function (r) {
          return r.ok ? { ok: true } : { ok: false, error: 'delete_failed' };
        });
      })
      .catch(function () { return { ok: false, error: 'delete_error' }; });
  }

  function myProfileLink() {
    return [...document.querySelectorAll('a')]
      .find(x => (x.textContent || '').trim() === 'My Profile') || null;
  }

  // Cheap relevance test for a mutation batch: only a node that IS an anchor,
  // contains one, or sits inside one can change the nav identity link. Without
  // it every childList batch on a feed/collection page re-ran the full anchor
  // scan in refreshIdentityLink.
  function nodeTouchesIdentity(node) {
    if (!node) return false;
    if (node.nodeType === 1) {
      if (node.tagName === 'A') return true;
      if (node.querySelector && node.querySelector('a')) return true;
    }
    const parent = node.parentNode;
    return !!(parent && parent.nodeType === 1 &&
      (parent.tagName === 'A' || (parent.closest && parent.closest('a'))));
  }
  // Does node equal el or contain it? Used once the identity link is known: a
  // feed card full of anchors cannot affect it while it is still connected, so
  // the batch is irrelevant and no anchor scan runs.
  function subtreeTouches(node, el) {
    if (!node || !el) return false;
    if (node === el) return true;
    if (node.nodeType !== 1 || typeof node.contains !== 'function') return false;
    return node.contains(el);
  }
  function batchTouchesIdentity(records) {
    return records.some(rec => {
      // A record without a type is the unit fixtures' childList shape.
      if (rec.type === 'characterData') {
        // The link's label text can change in place.
        return !!(identityLink && rec.target && rec.target.parentNode &&
          subtreeTouches(rec.target.parentNode, identityLink));
      }
      if (rec.type && rec.type !== 'childList') return false;
      const t = rec.target;
      if (identityLink) {
        if (subtreeTouches(t, identityLink)) return true;
        for (const n of rec.addedNodes || []) if (subtreeTouches(n, identityLink)) return true;
        for (const n of rec.removedNodes || []) if (subtreeTouches(n, identityLink)) return true;
        // Still in the document: unrelated additions cannot become the identity
        // link until it goes away.
        if (identityLink.isConnected !== false) return false;
      }
      // Unresolved (or the link is detached): the record's target is the
      // container, so only an anchor target (or one inside an anchor) matters -
      // never "does this container hold any anchor", which would re-open the
      // full scan on every body-level batch. Added/removed nodes are checked
      // for an anchor of their own.
      if (t && t.nodeType === 1 && (t.tagName === 'A' || (t.closest && t.closest('a')))) return true;
      for (const n of rec.addedNodes || []) if (nodeTouchesIdentity(n)) return true;
      for (const n of rec.removedNodes || []) if (nodeTouchesIdentity(n)) return true;
      return false;
    });
  }

  function selfUsername() {
    if (selfUsernameCache !== undefined) return selfUsernameCache;
    const now = Date.now();
    if (selfUsernameMissAt && now - selfUsernameMissAt < 1000) return null;
    selfUsernameMissAt = 0;
    const miss = () => { selfUsernameMissAt = Date.now(); return null; };
    const decode = seg => { try { return decodeURIComponent(seg); } catch (_) { return seg; } };
    let name = null;
    // 1) explicit nav link (older layouts)
    const a = myProfileLink();
    const m = a && /^\/u\/([^/?#]+)/.exec(a.getAttribute('href') || '');
    if (m) name = decode(m[1]);
    // 2) v1.13.2: "Edit Profile" only renders on your OWN profile page; v1.13.4:
    // accept it only on the profile ROOT so a global control can never make
    // another user's page look like ours.
    if (!name) {
      const edit = [...document.querySelectorAll('a, button')]
        .find(x => /^\s*Edit Profile\s*$/i.test(x.textContent || ''));
      const pm = edit && /^\/u\/([^/?#]+)\/?$/.exec(location.pathname);
      if (pm) name = decode(pm[1]);
    }
    // v1.8.1: never cache a MISS - the nav can hydrate after the first scan, and a
    // cached null would disable every own-surface feature for the whole page.
    if (name) {
      selfUsernameCache = name;
      selfUsernameMissAt = 0;
      try { sessionStorage.setItem('bgd_qs_self', JSON.stringify({ name, at: Date.now() })); } catch (_) {}
      // foreign.js skips a /u/<name> page while identity is unknown; announce
      // the hydrated identity so its load() re-runs now that the verdict is knowable.
      try { window.dispatchEvent(new CustomEvent('bgd-qs-self')); } catch (_) {}
      return name;
    }
    // v1.13.1: some pages render no identity marker at all; fall back to the last
    // confirmed identity for this tab. v1.13.4: a logged-out page disproves it,
    // and the cache expires, so an account switch cannot inherit the old name.
    try {
      if (document.body && document.body.dataset.authenticated === 'false') {
        sessionStorage.removeItem('bgd_qs_self');
        return miss();
      }
      const raw = sessionStorage.getItem('bgd_qs_self');
      if (!raw) return miss();
      let cached = null, at = 0;
      try { const j = JSON.parse(raw); if (j && typeof j === 'object') { cached = j.name; at = j.at || 0; } } catch (_) {}
      // v1.13.6: a legacy plain-string entry has no timestamp - treat it as expired.
      if (!cached) { sessionStorage.removeItem('bgd_qs_self'); return miss(); }
      // v1.13.8: an entry without a timestamp is invalid too.
      if (!(at > 0) || Date.now() - at > 30 * 60 * 1000) { sessionStorage.removeItem('bgd_qs_self'); return miss(); }
      selfUsernameCache = cached;
      // Same hydration announcement as the fresh-resolve path above.
      try { window.dispatchEvent(new CustomEvent('bgd-qs-self')); } catch (_) {}
      return cached;
    } catch (_) { return miss(); }
  }

  // v2.4.0 session-follow: report the page's sign-in state to the service
  // worker after each scan. Evidence rules mirror selfUsername():
  // body[data-authenticated="false"] is a positive signed-out signal, the nav
  // identity resolves a signed-in name; anything else is UNKNOWN and is never
  // reported - a missing marker is not evidence of signed-out. Only a changed
  // (signedIn, username) pair is sent (reset on Turbo: a navigation may flip
  // the page's auth state without a reload). Fire-and-forget with a catch:
  // a sleeping worker wakes, a dying context must not throw.
  let lastSessionReport = null; // last reported {signedIn, username} pair
  let sessionReportSeq = 0;
  function reportSession() {
    let report = null;
    if (document.body && document.body.dataset.authenticated === 'false') {
      report = { signedIn: false, username: null };
    } else {
      const name = selfUsername();
      if (name) report = { signedIn: true, username: name };
    }
    if (!report) return; // unknown - never guess
    const prev = lastSessionReport;
    if (prev && prev.signedIn === report.signedIn &&
        (prev.username || null) === (report.username || null)) return;
    try {
      const p = chrome.runtime.sendMessage({
        type: 'bgd_qs2_session',
        signedIn: report.signedIn,
        username: report.username,
      });
      const seq = ++sessionReportSeq;
      if (p && typeof p.then === 'function') {
        p.then(() => {
          if (seq === sessionReportSeq) lastSessionReport = report;
        }, () => {});
      } else {
        lastSessionReport = report;
      }
    } catch (_) { /* extension context gone (reload/update) */ }
  }

  // Own-profile-surface gate (audit scope note, CONFIRMED live on a foreign
  // profile 2026-12-07: that profile renders 8 .star-ratings-static rows that
  // resolve via the single-card scope walk to game ids — had the logged-in user
  // also rated any of those games, fixStaticRows would repaint their rating
  // display with OUR stored value). Product rule: community/other-user displays
  // stay untouched.
  // Only /u/<self>/... pages are guaranteed own-rating surfaces; everything else
  // (other profiles, game pages, feeds) keeps server truth for static rows.
  // The non-backloggd escape hatch exists solely for the local test harness —
  // the manifest restricts production injection to backloggd.com anyway.
  function isOwnProfileSurface() {
    if (!/(^|\.)backloggd\.com$/.test(location.hostname)) return true; // test harness
    const self = selfUsername();
    if (!self) return false;
    const m = /^\/u\/([^/?#]+)/.exec(location.pathname);
    if (!m) return false;
    // Surface#3: malformed percent-encoding in the URL must not throw out of the
    // gate — compare against the raw segment instead.
    let name;
    try { name = decodeURIComponent(m[1]); } catch (_) { name = m[1]; }
    // Usernames are case-insensitive on the site: a URL segment differing only in
    // case (or Unicode normalization) is still the signed-in user's own page.
    const norm = v => { try { return String(v).normalize('NFC').toLowerCase(); } catch (_) { return String(v).toLowerCase(); } };
    return norm(name) === norm(self);
  }

  // v2.5.1: the ONE page-user decoder, shared by the foreign sort branch and
  // the foreign surface (its profileUsername delegates here; this file loads
  // first). Same charset the server enforces before any URL interpolation, so
  // the sort's username equality check can never disagree with the fetch that
  // produced the published map.
  const PAGE_USER_RE = /^[A-Za-z0-9_-]{1,32}$/;
  function pageUserOf() {
    const m = /^\/u\/([^/?#]+)/.exec(location.pathname);
    if (!m) return null;
    // Malformed percent-encoding must not throw out of the extraction - fall
    // back to the raw segment (the client's original parity rule).
    let name;
    try { name = decodeURIComponent(m[1]); } catch (_) { name = m[1]; }
    return PAGE_USER_RE.test(name) ? name : null;
  }

  // Surface registry: the own-profile and foreign modules register their
  // handlers when they execute. This file loads first, so both may still be
  // absent while it runs; every dispatch below resolves at event time and
  // no-ops for an unregistered surface.
  let ownModule = null;
  let foreignModule = null;
  // Late-registration flush flags: a font-ready or window-load completion
  // that lands between this file and a surface module must still reach the
  // surface when it registers (promise/event callbacks can interleave with
  // the back-to-back script executions).
  let fontsReadyFired = false;
  let windowLoadFired = document.readyState === 'complete';
  function registerOwn(api) {
    ownModule = api || null;
    if (ownModule && (fontsReadyFired || windowLoadFired) &&
        typeof ownModule.scan === 'function') ownModule.scan();
  }
  function registerForeign(api) {
    foreignModule = api || null;
    if (!foreignModule) return;
    if (fontsReadyFired && typeof foreignModule.onFontsReady === 'function') foreignModule.onFontsReady();
    if (windowLoadFired && typeof foreignModule.onWindowLoad === 'function') foreignModule.onWindowLoad();
  }
  function resetIdentity() {
    selfUsernameCache = undefined;
    selfUsernameMissAt = 0;
    sessionReportSeq++;
    lastSessionReport = null; // v2.4.0: re-report the pair after a navigation
    // The sessionStorage mirror of the cache must go too: without it a
    // same-tab account switch or logout on a page with no identity marker
    // would rehydrate the old name from sessionStorage.
    try { sessionStorage.removeItem('bgd_qs_self'); } catch (_) { /* dead context */ }
  }
  window.__bgdQSClient = {
    selfUsername: selfUsername,
    pageUserOf: pageUserOf,
    pageUser: pageUserOf,
    isOwnProfileSurface: isOwnProfileSurface,
    reportSession: reportSession,
    resetIdentity: resetIdentity,
    registerOwn: registerOwn,
    registerForeign: registerForeign,
  };
  // Debug surface: detection entries live here (the own-profile surface
  // extends the same object with its capture entries when it executes).
  window.__bgdQSDebug = {
    isOwnProfileSurface: isOwnProfileSurface,
    selfUsername: selfUsername,
    pageUser: pageUserOf,
  };

  // The single scan/render observer for the layer: one registration with the
  // union of both surfaces' watched mutation kinds, dispatching each batch
  // to the registered surface classifiers — own-profile relevance scan first,
  // then the foreign render scopes (the delivery order the former separate
  // observers registered in). Each classifier keeps its own guards verbatim;
  // a batch with nothing relevant settles in both with no writes.
  let identityLink = null;
  let identityLinkMo = null;
  function refreshIdentityLink() {
    const link = myProfileLink();
    if (link === identityLink) return;
    if (identityLinkMo) identityLinkMo.disconnect();
    identityLink = link;
    identityLinkMo = null;
    resetIdentity();
    if (identityLink) {
      identityLinkMo = new MutationObserver(() => resetIdentity());
      identityLinkMo.observe(identityLink, { attributes: true, attributeFilter: ['href'] });
    }
  }
  refreshIdentityLink();
  // The auth-marker observer must follow the BODY across Turbo navigations:
  // Turbo replaces document.body, and an observer left on the detached old body
  // would never see a later data-authenticated flip.
  let authMo = null;
  let authTarget = null;
  function armAuthMo() {
    const body = document.body;
    if (!body || body === authTarget) return;
    if (!authMo) authMo = new MutationObserver(() => resetIdentity());
    // An observer may watch several targets, but the previous body is detached
    // after a Turbo swap: disconnecting releases it instead of retaining every
    // old body for the tab's lifetime.
    else authMo.disconnect();
    authTarget = body;
    authMo.observe(body, { attributes: true, attributeFilter: ['data-authenticated'] });
  }
  armAuthMo();

  const mainMo = new MutationObserver(records => {
    if (batchTouchesIdentity(records)) refreshIdentityLink();
    if (ownModule && typeof ownModule.onMutations === 'function') ownModule.onMutations(records);
    if (foreignModule && typeof foreignModule.onMutations === 'function') foreignModule.onMutations(records);
  });
  // The subtree-wide style/data-rating filter is deliberate: both surfaces
  // need those writes, and their classifiers discard unrelated records.
  mainMo.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['style', 'data-rating'] });

  // Turbo router: own-profile resets and rescans before the foreign surface
  // drops its maps and re-reads (the former per-file listener order); a
  // click reaches only the own-surface navigation bookkeeping.
  // One back/forward navigation emits both popstate and turbo:load, and each
  // signal used to run the whole reset+scan sweep (the second scan then forced
  // another full render pass). They share one dispatch per task: the first
  // signal arms navPending and sweeps on a macrotask, the flag clears before
  // the sweep, and a second signal arriving in the same task is dropped.
  let navPending = false;
  function dispatchTurboLoad() {
    if (navPending) return;
    navPending = true;
    setTimeout(() => {
      navPending = false;
      armAuthMo(); // Turbo may have swapped the body element
      if (ownModule && typeof ownModule.onTurboLoad === 'function') ownModule.onTurboLoad();
      if (foreignModule && typeof foreignModule.onTurboLoad === 'function') foreignModule.onTurboLoad();
    }, 0);
  }
  document.addEventListener('turbo:load', dispatchTurboLoad);
  document.addEventListener('turbo:click', ev => {
    if (ownModule && typeof ownModule.onTurboClick === 'function') ownModule.onTurboClick(ev);
    if (foreignModule && typeof foreignModule.onTurboClick === 'function') foreignModule.onTurboClick(ev);
  });
  window.addEventListener('popstate', dispatchTurboLoad);

  // Pixel clip widths go stale on resize / font swap — re-measure on both
  // surfaces (the former per-file listeners, dispatched own-first). The own
  // repaint also covers live upgraded clones, which scan() intentionally skips.
  function repaintSurfaces() {
    if (ownModule && typeof ownModule.scan === 'function') ownModule.scan();
    if (ownModule && typeof ownModule.onRepaint === 'function') ownModule.onRepaint();
    if (foreignModule && typeof foreignModule.onResize === 'function') foreignModule.onResize();
  }
  window.addEventListener('resize', repaintSurfaces);
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      fontsReadyFired = true;
      if (ownModule && typeof ownModule.scan === 'function') ownModule.scan();
      if (ownModule && typeof ownModule.onRepaint === 'function') ownModule.onRepaint();
      if (foreignModule && typeof foreignModule.onFontsReady === 'function') foreignModule.onFontsReady();
    }).catch(() => {});
  }
  // A DPR-only change emits no resize event. Re-arm a one-shot resolution query
  // after every transition so monitor moves and emulation changes both run the
  // same immediate repaint without requiring a CSS viewport change.
  let resolutionQuery = null;
  function watchResolution() {
    if (!window.matchMedia) return;
    if (resolutionQuery && typeof resolutionQuery.removeEventListener === 'function') {
      resolutionQuery.removeEventListener('change', onResolutionChange);
    }
    const dpr = window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
    resolutionQuery = window.matchMedia('(resolution: ' + dpr + 'dppx)');
    if (typeof resolutionQuery.addEventListener === 'function') {
      resolutionQuery.addEventListener('change', onResolutionChange, { once: true });
    }
  }
  function onResolutionChange() {
    watchResolution();
    repaintSurfaces();
  }
  watchResolution();
  window.addEventListener('load', () => {
    windowLoadFired = true;
    if (foreignModule && typeof foreignModule.onWindowLoad === 'function') foreignModule.onWindowLoad();
  });

  // Security review NIT: the show-others toggle must take effect on an open
  // foreign page immediately, not at the next navigation. The SW owns the
  // settings store; watch it here and hand the flip to the foreign surface,
  // which undoes the paint when the toggle flips off (the page returns to
  // the exact native look) and re-reads when it flips back on.
  const SETTINGS_KEY = 'bgd_qs2_settings'; // store.js PREFIX + 'settings'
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
    if (foreignModule && typeof foreignModule.onShowOthersFlip === 'function') foreignModule.onShowOthersFlip(isShow);
  });
  }
  } catch (_) { /* dead context: no storage listener this page */ }

  console.log(LOG, 'quarter-star content script v' + EXT_VERSION + ' loaded on', location.pathname);
})();
