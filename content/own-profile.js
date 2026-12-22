/* Quarterloggd — own-profile surface (content script, isolated world)
 *
 * The capture/render surface for the signed-in user's own pages: quarter-star
 * capture widgets (game page, search, log modal), the log-modal upgrade,
 * rating filters and rating pages, static-row and profile-card painting from
 * local storage, log-id reconciliation, and the storage bridge the test
 * harness drives through window.__bgdQS. Loaded after content/client.js
 * (surface detection, the session report and the shared observer/Turbo
 * router live there; this file registers its scan handlers with it) and
 * after the shared geometry/histogram modules it paints through.
 */
(() => {
  'use strict';
  if (window.__bgdQSOwnProfileLoaded) return;
  window.__bgdQSOwnProfileLoaded = true;

  const LOG = '[BQD]';
  // Surface detection (selfUsername / pageUser / isOwnProfileSurface) and the
  // session report live in the shared client (content/client.js, loaded
  // first) and are reached through its registry, so every call site below
  // stays identical to the merged layer. When this file is booted alone
  // (unit dead-context harness) the registry is absent and detection answers
  // conservatively: unknown self, own surface (the foreign surface stays out).
  const selfUsername = () => { const c = window.__bgdQSClient; return c && typeof c.selfUsername === 'function' ? c.selfUsername() : null; };
  const isOwnProfileSurface = () => { const c = window.__bgdQSClient; return c && typeof c.isOwnProfileSurface === 'function' ? c.isOwnProfileSurface() : true; };
  const pageUserOf = () => { const c = window.__bgdQSClient; return c && typeof c.pageUserOf === 'function' ? c.pageUserOf() : null; };
  const reportSession = () => { const c = window.__bgdQSClient; if (c && typeof c.reportSession === 'function') c.reportSession(); };

  const FALLBACK_GLYPH = '\uF005'; // FontAwesome solid star

  // gameId -> { stars:number, logId:string|null, busy:boolean }
  const state = new Map();
  const initSeq = new Map(); // v1.11.1: per-game init sequence (last init wins)
  // gameId -> number|null (hover preview in stars, quarter steps, 0.5-5.0)
  const previews = new Map();
  // Bumped on every user interaction (click/submit/clear). Async work that
  // captured an older epoch (storage reads in initGame, revalidation timers)
  // must not overwrite state the user changed meanwhile.
  let interactionEpoch = 0;
  // Bumped only at Turbo/account-scope boundaries. Submit/clear write gates use
  // this epoch: an unrelated game's click may invalidate stale reads, but must
  // not discard an in-flight mutation's stars/game_log_id persistence.
  let writeBoundaryEpoch = 0;

  /* ---------------- storage ---------------- */
  // F10 hardening (v1.3.14, audit Race#7): storageGet returns a DISCRIMINATED
  // result — {ok:true, value, present} vs {ok:false}. A failed read must never be
  // mistaken for an absent key: callers that infer "no rating" from null would
  // zero live state on a transient error (the v1.3.9 over-wipe class of bug).
  // v1.3.17 (race N4): `present` separates an ABSENT key from a key-present null
  // on successful reads (proof-of-absence callers must use it, not value==null).
  // storageSet/storageRemove resolve TRUE/FALSE from lastError so callers that
  // need the outcome (the bridge) can report it; writes are not serialized per
  // game — we rely on Chrome's per-extension FIFO completion ordering for
  // set/remove issued in JS order. F1's opSeq gates WHICH writes are issued, not
  // their persistence order.
  const storageGet = key => new Promise(res => {
    try {
      chrome.storage.local.get([key], items => {
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) {
          console.warn(LOG, 'storageGet failed:', chrome.runtime.lastError.message);
          res({ ok: false });
          return;
        }
        res({
          ok: true,
          value: items && items[key] != null ? items[key] : null,
          // v1.3.17 (race N4): value==null cannot distinguish ABSENT from a
          // key-present null. Conservative callers (proof-of-absence) need this.
          present: !!(items && Object.prototype.hasOwnProperty.call(items, key)),
        });
      });
    } catch (_) { res({ ok: false }); }
  });
  const storageSet = (key, val) => new Promise(res => {
    try {
      chrome.storage.local.set({ [key]: val }, () => {
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) {
          console.warn(LOG, 'storageSet failed:', chrome.runtime.lastError.message);
          res(false);
          return;
        }
        res(true);
      });
    } catch (err) { console.warn(LOG, 'storageSet sync failed:', err); res(false); }
  });
  const storageRemove = key => new Promise(res => {
    try {
      chrome.storage.local.remove([key], () => {
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) {
          console.warn(LOG, 'storageRemove failed:', chrome.runtime.lastError.message);
          res(false);
          return;
        }
        res(true);
      });
    } catch (err) { console.warn(LOG, 'storageRemove sync failed:', err); res(false); }
  });
  // v1.7.3: account-scoped storage. chrome.storage.local is per BROWSER profile,
  // not per Backloggd account, so unscoped keys would leak exact values and log
  // ids between accounts in the same browser. The scope is the signed-in
  // username when known (document-stable), empty otherwise (test harness keeps
  // the original unscoped keys).
  let accountScope = ''; // cached once the signed-in username is known
  let scopeAtLastScan = ''; // v1.11.1: detect the empty -> known transition
  let lastResolvedScope = ''; // survives Turbo: detects an ACCOUNT change across it
  let migrationAttemptedWithAccount = false;
  // v2.6 spike: alias projection. The service worker's registry writes the
  // name -> sid routing hint under bgd_qs2_scope_<enc(lower(name))>; this file
  // reads ONLY that hint, never device material. It is hydrated once per name
  // through a direct chrome.storage.local read, kept fresh by storage.onChanged,
  // and consumed synchronously by accountKey() - no service-worker round-trip.
  let scopeAlias = null; // {key, sid, userId, at, checkedAt} for scopeAliasKey
  let scopeAliasKey = ''; // nameScopeKey(name) the projection belongs to
  let scopeAliasReadAt = 0; // last completed read attempt (failure backoff)
  let scopeAliasEpoch = 0; // supersedes in-flight reads
  let scopeAliasInFlight = null;
  let scopeAliasInFlightKey = '';
  const SCOPE_ALIAS_RETRY_MS = 5000;

  function nameScopeKey(name) {
    try { return 'bgd_qs2_scope_' + encodeURIComponent(String(name).toLowerCase()); }
    catch (_) { return ''; } // lone surrogate in a hostile name: no alias lookup
  }

  function normalizeScopeAlias(key, v) {
    return {
      key: key,
      sid: v && typeof v === 'object' && typeof v.sid === 'string' && v.sid ? v.sid : null,
      userId: v && typeof v === 'object' && Number.isInteger(v.userId) && v.userId > 0 ? v.userId : null,
      at: v && typeof v === 'object' && Number.isFinite(v.at) ? v.at : 0,
      checkedAt: Date.now(),
    };
  }

  // One direct storage read. A FAILED read is never cached as absence
  // (storageGet returns {ok:false}, not an empty value - the Race#7 principle).
  function loadScopeAlias(name) {
    const key = nameScopeKey(name);
    if (!key) return Promise.resolve(null);
    if (scopeAliasInFlight && scopeAliasInFlightKey === key) return scopeAliasInFlight;
    const epoch = ++scopeAliasEpoch;
    scopeAliasInFlightKey = key;
    scopeAliasInFlight = storageGet(key).then(res => {
      if (scopeAliasInFlightKey === key) { scopeAliasInFlight = null; scopeAliasInFlightKey = ''; }
      scopeAliasReadAt = Date.now(); // backoff applies to failures too
      if (epoch !== scopeAliasEpoch) return null; // superseded
      if (!res.ok) return null; // retry later
      scopeAliasKey = key;
      scopeAlias = normalizeScopeAlias(key, res.value);
      applyScopeAlias();
      return scopeAlias;
    });
    return scopeAliasInFlight;
  }

  // The ONLY place the alias feeds the scope cache. A changed scope re-enters
  // the normal scan path: its late-scope branch re-initializes every widget and
  // resets the scope-keyed caches, exactly like a Turbo account switch.
  function applyScopeAlias() {
    const name = selfUsername();
    if (!name || scopeAliasKey !== nameScopeKey(name)) return;
    const next = scopeAlias && scopeAlias.sid ? scopeAlias.sid : encodeURIComponent(name);
    if (next === accountScope) return;
    accountScope = next;
    scan();
  }

  // Write boundary: a write must not run on the name fallback while the alias
  // is merely UNKNOWN. One bounded retry, then Q-F1-2: proceed on the name scope
  // (today's behavior) with a loud warning - never refuse the user's rating.
  // A KNOWN alias (even a proved-absent one) never falls back.
  async function ensureScopeReady() {
    const name = selfUsername();
    if (!name) return; // no identity: today's unscoped path
    const key = nameScopeKey(name);
    if (!key || scopeAliasKey === key) return;
    let got = await loadScopeAlias(name);
    if (!got && scopeAliasKey !== key) got = await loadScopeAlias(name); // one bounded retry
    if (!got && scopeAliasKey !== key) {
      console.warn(LOG, 'scope alias unavailable for ' + name + ' - writing to the name scope (fallback)');
    }
  }

  // Scope-keyed caches must not survive a resolved-scope change: they were
  // populated from the previous scope's storage and would paint its values.
  function resetScopeCaches() {
    exactKey = ''; exactStars.clear(); sortReqSeq++;
    filterExactKey = ''; filterExactStars.clear(); filterBinFallback.clear(); filterReqSeq++;
    // A revalidation armed under the previous scope would fire after the switch
    // and wipe keys resolved through accountKey() = the new account.
    cancelStaleRevalidations();
    staticRowStars.clear();
    personalRatingsDone = false;
    previews.clear();
    lastConfirm.clear();
    modalOptimistic.clear();
    // The cross-tab union cache and the reconcile/seed latches are scoped to the
    // previous account/document; a scope switch must drop them or the next pass
    // reuses a stale union or skips seeding.
    unionScope = ''; unionSet = null; unionEpoch = -1;
    captureReconcileKey = '';
    ownSeedScope = ''; ownSeedPending = '';
    if (modalTimer) { clearTimeout(modalTimer); modalTimer = null; }
  }

  function accountKey() {
    // v1.7.6: encodeURIComponent is injective over distinct usernames (two
    // names differing only by accents encode to distinct keys), unlike
    // character replacement, which mapped distinct accounts onto one storage
    // scope. Plain ASCII names are unchanged, so existing scopes need no
    // migration.
    // v1.8.1: retry until the nav provides the username (never cache a miss).
    // v2.6 spike: a resolved alias sid wins over a stale cached accountScope
    // (a Turbo-restored cache must not outlive a newer alias).
    const u = selfUsername();
    if (u && scopeAliasKey === nameScopeKey(u) && scopeAlias && scopeAlias.sid) {
      return scopeAlias.sid;
    }
    // Bleed fix: with the alias unresolved for the current name, fall back to
    // the encoded CURRENT username, never the cached accountScope — that cache
    // can still name a previous account, and reusing it is what let one
    // account's captures land under another account's scope.
    if (u) {
      accountScope = encodeURIComponent(u);
      return accountScope;
    }
    return accountScope;
  }
  const logKey = gameId => `bgd_qs_log_${accountKey() ? accountKey() + '_' : ''}${gameId}`;
  const starsKey = gameId => `bgd_qs_stars_${accountKey() ? accountKey() + '_' : ''}${gameId}`;

  // One-time migration of pre-v1.7.3 unscoped keys into the current account's
  // scope (only when an account is known; a no-op in the harness).
  function migrateUnscopedStorage(done) {
    const acct = accountKey();
    if (!acct) { done(); return; }
    // v2.6.8 gap 1: the batch read is a direct chrome.* call; contain the sync
    // call so a dead context does not throw out of the IIFE.
    try {
      chrome.storage.local.get(null, items => {
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) { done(); return; }
        const moves = {};
        const stale = []; // unscoped keys whose scoped copy exists after this pass
        Object.keys(items || {}).forEach(k => {
          const m = /^bgd_qs_(stars|log)_(\d+)$/.exec(k);
          if (!m) return;
          const scoped = 'bgd_qs_' + m[1] + '_' + acct + '_' + m[2];
          if (!(scoped in items)) moves[scoped] = items[k];
          stale.push(k);
        });
        // An empty moves is NOT a no-op when stale is non-empty: the scoped copy
        // already landed (a prior partial migration), so the unscoped keys must
        // still be removed - otherwise they linger and re-migrate forever.
        if (!Object.keys(moves).length) {
          if (!stale.length) { done(); return; }
          try { chrome.storage.local.remove(stale, () => { done(); }); } catch (_) { done(); }
          return;
        }
        try {
          chrome.storage.local.set(moves, () => {
            if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) { done(); return; }
            try { chrome.storage.local.remove(stale, () => { done(); }); } catch (_) { done(); }
          });
        } catch (_) { done(); }
      });
    } catch (_) { done(); /* storage unavailable: no migration this pass */ }
  }

  /* ---------------- page helpers ---------------- */
  const csrf = () => {
    const m = document.querySelector('meta[name="csrf-token"]');
    return m ? m.content : '';
  };

  // Mirror the native widget's rendering: glyph char, font, size AND colors,
  // so the clone is indistinguishable from the site's own widget.
  function mirrorMetrics(field) {
    let glyph = FALLBACK_GLYPH;
    let fontFamily = 'FontAwesome';
    let fontSize = '1.7rem';
    let baseColor = '';
    let fillColor = '';
    const label = field && field.querySelector('label');
    if (label) {
      const cs = getComputedStyle(label, '::before');
      const c = (cs.content || '').replace(/^["']|["']$/g, '');
      if (c && c !== 'none' && c !== 'normal' && c !== 'attr()') glyph = c;
      if (cs.fontFamily) fontFamily = cs.fontFamily;
      if (cs.fontSize) fontSize = cs.fontSize;
    }
    // Unchecked (base) color: the field's own computed color IS the site's
    // unchecked tone (.star-rating-field { color: var(--back-interact) }),
    // independent of which radio is checked. The old unchecked-label read was
    // poisoned at 5 stars: the site's `.star-rating-field input:checked ~
    // label` rule paints EVERY label after the checked radio pink, and with
    // the value-10 radio checked (5 stars) that radio is first in the markup,
    // so every unchecked label read the fill pink. The clone's base glyph then
    // rendered as full pink stars and hid the quarter clip entirely (user-
    // reported: lowering from 5 stars never showed until a refresh, and the
    // stale paint only cleared when the base finally read gray on a fresh
    // load). The label read stays as a fallback for fields without the site
    // rule.
    if (field) {
      const fieldColor = getComputedStyle(field).color;
      if (fieldColor) baseColor = fieldColor;
    }
    const fieldRadios = field ? [...field.querySelectorAll('input[type="radio"]')] : [];
    // v1.3.19 (race N1): exact attribute matching instead of interpolating ids
    // into CSS selectors (radio ids are site-controlled but the pattern is the
    // same injection class).
    const labelFor = r => r ? [...field.querySelectorAll('label')].find(l => l.htmlFor === r.id) : null;
    const unchecked = fieldRadios.find(r => !r.checked);
    if (!baseColor && unchecked) {
      const lab = labelFor(unchecked) || unchecked.nextElementSibling;
      const target = lab || label;
      if (target) baseColor = getComputedStyle(target).color;
    }
    // Checked (fill) color: prefer the site's theme variable, fall back to a
    // checked label's computed color, then a sane default.
    fillColor = cssVar('--back-pink-dk');
    if (!fillColor) {
      const checked = fieldRadios.find(r => r.checked);
      if (checked) {
        const lab = labelFor(checked) || checked.nextElementSibling;
        if (lab) fillColor = getComputedStyle(lab).color;
      }
    }
    if (!fillColor) fillColor = '#e05c5c';
    return { glyph, fontFamily, fontSize, baseColor, fillColor };
  }

  function cssVar(name) {
    try {
      const v = getComputedStyle(document.documentElement).getPropertyValue(name);
      return v ? v.trim() : '';
    } catch (_) { return ''; }
  }

  // Current rating in stars (0-5) from the native widget's checked radio.
  function readNativeStars(field) {
    const checked = field.querySelector('input.star-radio:checked');
    if (!checked) return 0;
    const v = parseFloat(checked.value);
    return Number.isFinite(v) ? v / 2 : 0; // site scale 0-10 -> stars 0-5
  }

  function gameIdOf(field) {
    const radio = field.querySelector('input.star-radio');
    if (radio) {
      // The site's OWN filter controls (filters[rating] etc.) are never rating
      // widgets: never adopt them, even on a page that also has a game meta id.
      if (/^filters\[/.test(radio.name || '')) return null;
      const m = /^rating_(\d+)$/.exec(radio.name || '');
      if (m) return m[1];
    }
    const meta = document.querySelector('#game-page-meta[data-game-id]');
    if (meta && radio) return meta.dataset.gameId;
    return null; // e.g. filter-sidebar fields: not a submittable rating widget
  }

  /* ---------------- state ---------------- */
  // v1.3.27 (race NEW-1/NEW-2): remove a persisted log id only if it still is
  // the id this operation proved gone. A concurrent initGame/adoption may have
  // persisted a different LIVE id for the same game; that must never be erased.
  function removeLogKeyIfMatches(gameId, expectedId) {
    storageGet(logKey(gameId)).then(r => {
      if (!r.ok || String(r.value) !== String(expectedId)) return;
      // v1.3.28 (race NEW-1): the read is a snapshot from an earlier turn. An
      // adoption may have persisted a DIFFERENT live id since (it also updates
      // memory synchronously), so never remove over it. If the adoption lands
      // after this callback, FIFO orders its set after our remove anyway.
      const cur = state.get(gameId);
      if (cur && cur.logId != null && String(cur.logId) !== String(expectedId)) return;
      storageRemove(logKey(gameId));
    });
  }

  // Strict stored rating parser (Race v1.3.15 NEW-5): storage values are written by
  // this extension as plain numbers, so accept ONLY a finite number in (0, 5].
  // Number(...) coercion would admit true, '4.25', ['4.25'], '0x1' and Infinity
  // from corrupted/foreign storage and render them as ratings.
  function validStoredStars(v) {
    const n = typeof v === 'number' ? v : NaN;
    // v1.3.25 (surface NEW-3): quarter alignment is part of the contract every
    // writer follows; a non-quarter finite value is corrupt/foreign data.
    return Number.isFinite(n) && n >= 0.5 && n <= 5 && Number.isInteger(n * 4) ? n : null;
  }

  function seedState(gameId, nativeStars) {
    let s = state.get(gameId);
    if (!s) { s = { stars: 0, logId: null, busy: false, opSeq: 0 }; state.set(gameId, s); }
    // Seed from the server render ONLY when we hold nothing better. The site's
    // checked radio is FLOORED (integers/halves), so a live in-memory value with
    // quarter precision must survive re-seeds — Turbo re-renders of an upgraded
    // field, modal upgrades of an already-rated game, scan() revisits. The old
    // unconditional `nativeStars > 0 ? nativeStars : s.stars` clobbered a live
    // 4.25 back to the floored 4 whenever any widget re-created (audit F2).
    // initGame() reconciles against chrome.storage afterwards and owns the
    // stored-vs-native decision; this function must not pre-empt it.
    if (!(s.stars > 0) && nativeStars > 0) s.stars = nativeStars;
    return s;
  }

  // Per-game operation sequence (audit F1): every user-initiated mutation of a
  // game's rating — game-page submit, modal click, clear, stale wipe — takes the
  // next number. Async continuations that captured an older op must not write
  // state/storage/rows after a newer action for the SAME game landed. Scoped per
  // game on purpose: a global epoch would let an unrelated game's click abort an
  // in-flight submit's persistence (losing its game_log_id capture).
  function nextOp(gameId) {
    const s = seedState(gameId, 0);
    s.opSeq = (s.opSeq || 0) + 1;
    return s.opSeq;
  }

  function setStateStars(gameId, stars) {
    const s = state.get(gameId);
    if (s) s.stars = stars;
    renderAll(gameId);
  }

  // v1.3.18 (race F3 partial): never interpolate a caller-supplied id into a CSS
  // selector. Bridge callers can pass arbitrary strings; `gameId="x\"y"` used to
  // throw SyntaxError out of renderAll and strand s.busy. Filtering by dataset
  // keeps rendering total for any id.
  function fieldsFor(gameId) {
    const id = String(gameId);
    return [...document.querySelectorAll('.qs-field')].filter(w => w.dataset.gameId === id);
  }

  // Race#9 remainder: render has no caller that can recover from a throw - it
  // would strand busy, abort a committed mutation's repaint, or leave a
  // half-painted widget set. Every paint step is contained: log and keep going.
  // State stays the source of truth, so the next scan repaints the DOM.
  function guardRender(label, fn) {
    try { return fn(); } catch (err) { console.error(LOG, label + ' render failed:', err); return undefined; }
  }

  function renderAll(gameId) {
    const s = state.get(gameId);
    const hasPreview = previews.has(gameId) && previews.get(gameId) != null;
    const stars = hasPreview ? previews.get(gameId) : (s ? s.stars : 0);
    const fields = guardRender('fields', () => fieldsFor(gameId)) || [];
    fields.forEach(w => guardRender('widget', () => paintWidget(w, stars, s, hasPreview)));
    // × clear-button visibility follows the COMMITTED rating (not hover preview).
    // v1.3.16: modal clones now carry a × too, so no :not([data-qs-modal]) filter.
    fields.forEach(w => guardRender('cancel', () => w.querySelectorAll('.qs-cancel').forEach(c => {
      c.classList.toggle('d-none', !(s && s.stars > 0));
    })));
    // keep the log modal's hidden mirror radio in sync with committed stars.
    // v1.13.17: only while the modal still belongs to THIS game - a shared modal
    // repopulated for another game must not have the old game's rollback written
    // into its fresh radio group (it would clobber the new prefill).
    guardRender('mirror', () => {
      if (s && fields.some(w => w.dataset.qsModal === '1') && String(modalGameId()) === String(gameId)) {
        syncMirrorRadio(gameId, s.stars);
      }
    });
  }

  // Layout-triggered repaint for widgets the scanner deliberately skips because
  // their live clone already exists. Each game is painted once even when several
  // surfaces (page, modal, filter) carry clones of it.
  function repaintLiveWidgets() {
    const ids = new Set();
    document.querySelectorAll('.qs-field').forEach(w => {
      if (w.__qsLive && w.dataset.gameId != null) ids.add(w.dataset.gameId);
    });
    ids.forEach(id => renderAll(id));
  }
  function repaintOwnSurface() {
    repaintLiveWidgets();
  }

  /* ---------------- widget ---------------- */
  function buildWidget(gameId, m, opts) {
    opts = opts || {};
    // v1.6.6: a rebuilt widget must not inherit a hover preview from an element
    // that no longer exists (its mouseleave can never fire).
    previews.delete(gameId);
    const widget = document.createElement('div');
    // v1.11.0: a restored Turbo snapshot brings back the markup but not the
    // listeners; this live marker lets scan() detect and rebuild dead clones.
    widget.__qsLive = true;
    // Inherit the native field's layout classes (col-auto mx-auto star-rating-field
    // rating-log ...) so the clone sits in the site's own centered layout instead
    // of hugging the left edge. Site rules targeting >input / >label are inert on
    // the clone (it contains spans, not radios/labels).
    widget.className = 'qs-field' + (opts.nativeClasses ? ' ' + opts.nativeClasses : '');
    widget.dataset.gameId = gameId;
    if (opts.modal) widget.dataset.qsModal = '1';
    if (opts.filter) widget.dataset.qsFilterWidget = '1';
    widget.style.setProperty('--qs-font', m.fontFamily);
    widget.style.setProperty('--qs-size', m.fontSize);
    if (m.baseColor) widget.style.setProperty('--qs-base-color', m.baseColor);
    if (m.fillColor) widget.style.setProperty('--qs-fill-color', m.fillColor);

    const stars = document.createElement('span');
    stars.className = 'qs-stars';
    stars.setAttribute('role', 'radiogroup');
    stars.setAttribute('aria-label', 'Rating');
    stars.setAttribute('tabindex', '0');
    stars.dataset.keyboardStars = '0';
    for (let pos = 1; pos <= 5; pos++) {
      const label = document.createElement('span');
      label.className = 'qs-star';
      label.dataset.pos = String(pos);
      label.setAttribute('role', 'radio');
      label.setAttribute('aria-label', pos + (pos === 1 ? ' star' : ' stars'));
      const base = document.createElement('span');
      base.className = 'qs-base';
      base.textContent = m.glyph;
      const fill = document.createElement('span');
      fill.className = 'qs-fill';
      fill.textContent = m.glyph;
      fill.setAttribute('aria-hidden', 'true');
      // Second fill layer for the clicked-and-hovered overlap (light pink).
      const both = document.createElement('span');
      both.className = 'qs-fill-hi';
      both.textContent = m.glyph;
      both.setAttribute('aria-hidden', 'true');
      label.append(base, fill, both);
      stars.append(label);
    }

    // Native-style × clear button. Stock shows a small × left of rated stars;
    // on game pages it lives inside the field we hide, so it vanished with it.
    // Deliberately namespaced (.qs-cancel, NOT the site's .cancel-rating): the
    // site's cancel handler (bundle @220820) is directly bound to
    // `#modal-rating .cancel-rating, .star-rating-field.rating-log .cancel-rating`
    // and reads game_log_id WITHOUT a guard, so a binding to our clone could
    // issue DELETE /delete-rating/undefined. Our ported CSS (quarter-stars.css)
    // replicates the site's .cancel-rating rules so it looks identical.
    // v1.3.16 (surface NEW-3): modal clones get it too. The modal's native cancel
    // sits inside #modal-rating, which upgradeModal() hides (display:none) — the
    // old assumption "the modal has its own native cancel" left the log modal
    // with NO clear affordance. clearRating matches the native handler's semantics
    // (bundle @220806: immediate DELETE + UI reset); our namespaced class keeps
    // the site's unguarded handler from binding to it.
    // v1.3.17 (race N1): only when the widget is bound to a REAL per-game id.
    // v1.13.15: off a game page, modalGameId() resolves the id from the shown
    // journal modal itself; 'modal' is returned only when no numeric id exists
    // anywhere — a × there would clear a synthetic bucket, never the actual
    // game/log. No affordance is better than a wrong one.
    if (opts.filter || /^\d+$/.test(String(gameId))) {
      const clr = document.createElement('button');
      clr.type = 'button';
      clr.className = 'qs-cancel d-none';
      clr.setAttribute('aria-label', 'Clear rating'); // v1.5.2 (F10): the icon has no text
      const ic = document.createElement('i');
      ic.className = 'fa-solid fa-xmark';
      ic.setAttribute('aria-hidden', 'true');
      clr.append(ic);
      clr.addEventListener('click', e => {
        e.preventDefault();
        if (opts.filter) {
          // replace the hidden native cancel: uncheck the picker (and tell the
          // site), forget the intent AND the resolved filter state (v1.10.2).
          document.querySelectorAll('input[name="filters[rating]"]').forEach(r => {
            if (!r.checked) return;
            r.checked = false;
            r.dispatchEvent(new Event('change', { bubbles: true }));
          });
          clearFilterIntent();
          // v1.11.8: the × also forgets the reload-persistent exact filter.
          // v1.13.19: scoped to THIS URL - the single applied slot may belong to
          // another URL and must survive (read before ?qs is stripped below).
          clearAppliedFilterFor(location.pathname + location.search);
          // v1.13.3: and strip the URL-carried quarter, or the next scan re-applies it.
          try {
            const u = new URL(location.href);
            if (u.searchParams.has('qs')) {
              u.searchParams.delete('qs');
              history.replaceState(history.state, '', u.pathname + u.search + u.hash);
            }
          } catch (_) {}
          filterIntended = null;
          filterExactKey = '';
          filterExactStars.clear();
          filterBinFallback.clear();
          filterReqSeq++;
          filterClearedKey = location.pathname + location.search; // v1.13.6: explicit clear
          setClearedFilter(filterClearedKey); // v1.13.8: durable across reloads
          setStateStars(gameId, 0);
          scan();
          return;
        }
        // v1.5.2 (parity audit F9): contain any rejection the event caller can't see.
        Promise.resolve(clearRating(gameId)).catch(err => console.error(LOG, 'clear failed:', err));
      });
      // appendChild (not insertBefore): `stars` is attached to the widget below,
      // so appending the clear button first keeps it left of the star row.
      widget.appendChild(clr);
    }

    // v1.6.3 (vision audit Deviation 1): no added status elements. Feedback goes
    // to the console only; the native widget has no such element either.
    widget.append(stars);

    // interaction (delegated on the stars wrapper)
    const commitStars = pos => {
      previews.delete(gameId);
      interactionEpoch++;
      if (opts.filter) {
        applyFilterQuarter(pos.stars);
        return;
      }
      if (opts.modal) {
        const s = state.get(gameId);
        nextOp(gameId);
        if (!modalOptimistic.has(gameId)) {
          const nativeRadio = [...document.querySelectorAll('input.star-radio')]
            .find(r => r.name === 'rating_' + String(gameId) && r.checked && !r.closest('#modal-rating'));
          modalOptimistic.set(gameId, {
            prevStars: s ? s.stars : 0,
            clicked: pos.stars,
            nativeAtClick: nativeRadio ? (parseFloat(nativeRadio.value) || 0) / 2 : null,
          });
        }
        const mo = modalOptimistic.get(gameId);
        mo.clicked = pos.stars;
        setStateStars(gameId, pos.stars);
        try { adoptSiteLogId(gameId); } catch (err) { console.error(LOG, 'modal adopt failed:', err); }
        const pt = document.getElementById('play_toggle_checkbox');
        if (pt) pt.checked = true;
        const cj = document.getElementById('cancel-journal-rating');
        if (cj) cj.classList.remove('d-none');
      } else {
        Promise.resolve(submitRating(gameId, pos.stars)).catch(err => console.error(LOG, 'submit failed:', err));
      }
    };
    // Clears any hover/keyboard preview and repaints the committed value. Used
    // by mouseleave, blur and Escape so an abandoned preview cannot stay painted.
    const clearPreview = () => {
      if (!previews.has(gameId)) return;
      previews.delete(gameId);
      renderAll(gameId);
    };
    stars.addEventListener('mousemove', e => {
      const pos = zoneAt(stars, e.clientX);
      // Same resolved value: no state change, so no repaint (avoids style churn).
      if (!pos || previews.get(gameId) === pos.stars) return;
      previews.set(gameId, pos.stars);
      renderAll(gameId);
    });
    stars.addEventListener('mouseleave', clearPreview);
    stars.addEventListener('blur', clearPreview);
    stars.addEventListener('click', e => {
      const pos = zoneAt(stars, e.clientX);
      if (!pos) return;
      commitStars(pos);
    });
    stars.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        if (previews.has(gameId)) { e.preventDefault(); clearPreview(); }
        return;
      }
      const s = state.get(gameId);
      const current = parseFloat(stars.dataset.keyboardStars) || (s && s.stars) || 0;
      let next = current;
      if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = current > 0 ? Math.min(5, current + 0.25) : 0.5;
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = Math.max(0.5, current - 0.25);
      else if (e.key === 'Home') next = 0.5;
      else if (e.key === 'End') next = 5;
      else if (/^[1-5]$/.test(e.key)) next = parseFloat(e.key);
      else if (e.key === 'Enter' || e.key === ' ') next = current > 0 ? current : 0.5;
      else return;
      e.preventDefault();
      next = Math.round(next * 4) / 4;
      stars.dataset.keyboardStars = String(next);
      stars.setAttribute('aria-valuenow', String(next));
      stars.setAttribute('aria-valuetext', next + (next === 1 ? ' star' : ' stars'));
      previews.set(gameId, next);
      renderAll(gameId);
      if (e.key === 'Enter' || e.key === ' ' || /^[1-5]$/.test(e.key)) {
        commitStars({ pos: Math.ceil(next), stars: next });
      }
    });

    // paint fresh on next frame (fonts may still be loading)
    requestAnimationFrame(() => renderAll(gameId));
    return widget;
  }

  // v2.8.72: the hover steps sit on the fill landmarks, the same points the
  // painted fill edges stop on. v2.8.70 split the star into four equal
  // quarters, which stepped the rating up before the cursor had reached the
  // elbow the .25 fill ends on and left the middle band wider than the fill
  // between the landmarks. Now the rating leaves i+.25 at the star's left
  // elbow, i+.5 at its centre line and i+.75 at its mirrored right elbow, so
  // every step happens exactly where the fill edge of the previous value
  // sits and the middle band is as wide as the painted fill between them.
  // Which star position + quarter is under clientX? Returns { pos, stars } or null.
  // Fractions are measured against the glyph box (not the padded label box).
  // The padding gaps belong to the previous star's full step: the trailing
  // quarter and the gap read prev+1, and the next star's left quarter steps up
  // to (prev+1)+.25 at that glyph's left edge. Full is also reached in the
  // trailing padding after the last star.
  function zoneAt(starsEl, clientX) {
    const labels = starsEl.children;
    const geom = window.__bgdQSGeometry;
    let prev = -1; // index of the last star box lying left of clientX
    let last = -1; // index of the last star box with a measurable glyph
    for (let i = 0; i < labels.length; i++) {
      const base = labels[i].querySelector('.qs-base');
      if (!base) continue;
      const r = base.getBoundingClientRect();
      if (r.width <= 0) continue;
      last = i;
      if (clientX >= r.left && clientX <= r.right) {
        const x = clientX - r.left;
        // The step boundaries are the fill landmarks themselves, read through
        // the same helper the paint path uses so the step and the fill can
        // never drift apart; the fixed fractions are the dead-context fallback.
        const eL = geom && geom.elbowOffsetForFrac
          ? geom.elbowOffsetForFrac(0.25, r.width) : r.width * (558 / 1664);
        const eR = geom && geom.elbowOffsetForFrac
          ? geom.elbowOffsetForFrac(0.75, r.width) : r.width * (1106 / 1664);
        // epsilon keeps a pointer exactly on a landmark in the upper band
        // instead of dropping to the lower one
        let q;
        if (x + 1e-9 < eL) q = 0;
        else if (x + 1e-9 < r.width / 2) q = 1;
        else if (x + 1e-9 < eR) q = 2;
        else q = 3;
        // v1.8.0: the supported range starts at 0.5 - the lowest quarter snaps up.
        return { pos: i + 1, stars: Math.max(0.5, i + (q + 1) / 4) };
      }
      if (clientX > r.right) { prev = i; continue; }
      break; // left of this star: leading padding or the gap before it
    }
    if (last < 0) return null;
    if (prev < 0) return { pos: 1, stars: 0.5 }; // left of the first star: lowest step
    return { pos: prev + 1, stars: prev + 1 }; // gap or trailing padding: previous star full
  }

  // Compare-before-write for the fill layers: repainting an unchanged value must
  // not emit style mutation records (the shared observer would only discard
  // them). Inline styles read back serialized (lengths rounded, colours as rgb,
  // inset() compacted), so normalize the wanted value through a detached
  // element before comparing against the inline style.
  let fillStyleProbe = null;
  function canonicalStyleValue(prop, val) {
    if (val === '' || val == null) return '';
    if (!fillStyleProbe) fillStyleProbe = document.createElement('span');
    fillStyleProbe.style[prop] = '';
    fillStyleProbe.style[prop] = val;
    return fillStyleProbe.style[prop] || val;
  }
  function setFillStyle(el, prop, val) {
    if (el.style[prop] !== canonicalStyleValue(prop, val)) el.style[prop] = val;
  }

  // Paints every widget instance for a game: positions the clipped fill layer
  // pixel-exactly over the base glyph and sets its width to the fill fraction.
  // Geometry is measured fresh on every paint (cheap: 5 small elements), so
  // scroll/resize/font-load never leaves stale values.
  function paintWidget(widget, stars, s, isPreview) {
    stars = Number(stars) || 0;
    // Stamp state onto the DOM: this is the shared surface between the content
    // script's isolated world and the main world (where the bridge reads it).
    // Race#8: data-qs-stars carries the COMMITTED rating only — a hover preview
    // must not leak into the bridge's .state reader. The visible fill uses the
    // display value; data-qs-preview marks an active preview separately.
    widget.dataset.qsStars = String(s ? s.stars : 0);
    widget.dataset.qsLog = s && s.logId != null ? String(s.logId) : '';
    if (isPreview) widget.dataset.qsPreview = String(stars);
    else widget.removeAttribute('data-qs-preview');
    const starsGroup = widget.querySelector('.qs-stars');
    if (starsGroup) {
      starsGroup.setAttribute('aria-valuemin', '0.5');
      starsGroup.setAttribute('aria-valuemax', '5');
      starsGroup.setAttribute('aria-valuenow', String(stars));
      starsGroup.setAttribute('aria-valuetext', stars + (stars === 1 ? ' star' : ' stars'));
      // Refresh on every committed paint (including 0): clearing a pending
      // preview (blur/Escape/mouseleave) on an unrated game must let the next
      // Arrow step start from 0.5, not from the abandoned preview value.
      if (!isPreview) starsGroup.dataset.keyboardStars = String(stars);
    }
    const labels = widget.querySelectorAll('.qs-star');
    // Two passes: measure every star first, then write. Interleaving
    // getBoundingClientRect with style writes forced a synchronous layout per
    // star (the read after a write reflows again).
    const measured = [];
    labels.forEach((label, i) => {
      const base = label.querySelector('.qs-base');
      const fill = label.querySelector('.qs-fill');
      const both = label.querySelector('.qs-fill-hi');
      if (!base || !fill) return;
      measured.push({
        base: base,
        fill: fill,
        both: both,
        pos: i + 1,
        br: base.getBoundingClientRect(),
        lr: label.getBoundingClientRect(),
      });
    });
    const committed = s ? s.stars : 0;
    measured.forEach(m => {
      const br = m.br;
      const lr = m.lr;
      const fill = m.fill;
      const both = m.both;
      const pos = m.pos;
      const label = m.base.closest('.qs-star');
      if (label) label.setAttribute('aria-checked', stars >= pos ? 'true' : 'false');
      if (br.width <= 0) {
        setFillStyle(fill, 'width', '0px'); setFillStyle(fill, 'visibility', 'hidden');
        if (both) { setFillStyle(both, 'width', '0px'); setFillStyle(both, 'visibility', 'hidden'); }
        return;
      }
      // Align both fill layers exactly over the base glyph box.
      const align = el => {
        setFillStyle(el, 'left', (br.left - lr.left) + 'px');
        setFillStyle(el, 'top', (br.top - lr.top) + 'px');
        setFillStyle(el, 'height', br.height + 'px');
      };
      align(fill);
      if (both) align(both);
      // Per-star committed and preview fractions drive the three-level colour
      // model (user-reported 2026-12-17): gray = neither clicked nor hovered,
      // dark pink = clicked or hovered, light pink = clicked and hovered. The
      // union fill (dark pink) covers every clicked or hovered segment; the
      // intersection fill (light pink) covers the clicked-and-hovered overlap
      // and only exists while a preview is active.
      const c = Math.max(0, Math.min(1, committed - (pos - 1)));
      const p = Math.max(0, Math.min(1, stars - (pos - 1)));
      const union = Math.max(c, p);
      const inter = isPreview ? Math.min(c, p) : 0;
      const geom = window.__bgdQSGeometry;
      const landmark = f => f === 0.25 || f === 0.5 || f === 0.75;
      const needsCurve = (union > 0 && union < 1 && !landmark(union)) ||
        (inter > 0 && inter < 1 && !landmark(inter));
      let curve = null, info = null;
      if (needsCurve) {
        try {
          info = geom && geom.glyphInfoFor ? geom.glyphInfoFor(m.base) : null;
          curve = info && geom.glyphAreaCurve ? geom.glyphAreaCurve(info) : null;
        } catch (e) { curve = null; }
      }
      // Page-exact fractional partial fill (2.6.4): the star ink is a star
      // shape, so a plain frac*width clip over-reads high fractions and
      // under-reads low ones. Same glyph calibration as the static rows
      // (geometry.js pageEdgeForFrac): clip at the page-exact fractional
      // boundary via clip-path, width pinned to the FULL base glyph so the
      // overflow clip never cuts before the fractional edge. The .25/.5/.75
      // landmarks come from the glyph's layout geometry and skip the curve.
      const setFill = (el, frac, color) => {
        if (!el) return;
        let w, clip = null;
        if (frac >= 1) w = br.width;
        else if (frac > 0) {
          if (geom && geom.pageEdgeForFrac) {
            const edge = geom.pageEdgeForFrac(curve, frac, br.left, br.width, info ? info.size : 0);
            w = br.width; // full base width; the clip-path does the fractional cut
            clip = 'inset(0px ' + (br.width - (edge - br.left)).toFixed(4) + 'px 0px 0px)';
          } else w = br.width * frac;
        } else w = 0;
        setFillStyle(el, 'width', w + 'px');
        setFillStyle(el, 'clipPath', clip || 'none');
        setFillStyle(el, 'visibility', w > 0 ? 'visible' : 'hidden');
        setFillStyle(el, 'color', color);
      };
      // Union: dark pink over every clicked or hovered segment.
      setFill(fill, union, '');
      // Intersection: light pink over the clicked-and-hovered overlap.
      setFill(both, inter, isPreview ? '#fc6399' : '');
    });
  }

  // Replicates the site's post-rate DOM updates (bundle @251319 T() and
  // @252103 A(), called from the native rate handler's success callback at
  // @270984). Selectors mirror the minified originals exactly.
  function applySitePostRateUI(gameId, logStatus) {
    const id = String(gameId);
    const byGame = sel => [...document.querySelectorAll(sel)].filter(el => el.getAttribute('game_id') === id);
    // T(): fill the Played status button + record play_type on its button
    guardRender('played status', () => {
      byGame('.played-btn-container').forEach(el => {
        el.classList.add('btn-play-fill');
        const btn = el.querySelector('button');
        if (btn) btn.setAttribute('play_type', logStatus || '');
      });
    });
    // A(): swap the Log button for its "Edit your logs" variant. NOTE: the
    // minified original uses an unquoted [game_id=N] selector, which is invalid
    // CSS for numeric values (querySelectorAll throws SyntaxError) — we filter
    // by attribute instead of interpolating the id into a selector at all.
    guardRender('log button', () => {
      byGame('.log-editor-btn').forEach(el => {
        el.classList.add('btn-general');
        el.classList.remove('btn-main');
        const nw = el.querySelector('.log-editor-btn-new');
        const ed = el.querySelector('.log-editor-btn-edit');
        if (nw) nw.classList.add('d-none');
        if (ed) ed.classList.remove('d-none');
      });
    });
  }

  /* ---------------- submission ---------------- */
  // Race#2: a fetch that never settles would leave s.busy true forever, locking
  // out every later submit/clear for this game. Bound each request with an
  // AbortController; the abort surfaces as a normal catch (revert + flash).
  // Race v1.3.16 (NEW-F1): the timer must stay armed until the BODY is read too.
  // fetch() settles at response headers; a stalled body would otherwise hang
  // res.clone().json() forever with busy=true (v1.3.15 cleared the timer too
  // early). Aborting errors the body stream, which the classified catch rethrows
  // into the outer revert path. Callers MUST call done() in a finally.
  const FETCH_TIMEOUT_MS = 15000;
  function startAbortTimer() {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), FETCH_TIMEOUT_MS);
    return { signal: c.signal, done: () => clearTimeout(t) };
  }

  async function submitRating(gameId, stars) {
    // seedState tolerates surfaces without an upgraded widget (static listing rows):
    // the submission path must not depend on a clone existing.
    // v1.11.0 (deep audit m1): the bridge can pass any string; the site id is numeric.
    if (!/^\d+$/.test(String(gameId))) {
      console.warn(LOG, 'submitRating: rejecting invalid game id', gameId);
      return;
    }
    const s = seedState(gameId, 0);
    // v1.3.27 (surface NEW-2): strict TYPE + quarter invariants. The old
    // Number(stars) coercion let true / '4.5' / ['4.5'] through as valid quarters.
    // v1.8.0: the supported range is 0.5-5.0 (0.25 is no longer a rating).
    if (typeof stars !== 'number' || !Number.isFinite(stars) || stars < 0.5 || stars > 5 || !Number.isInteger(stars * 4)) {
      console.warn(LOG, 'submitRating: rejecting invalid stars', stars);
      return;
    }
    // v2.6 spike: the first scoped write below must not run on the name
    // fallback while the alias is merely unknown (one bounded retry inside).
    await ensureScopeReady();
    if (s.busy) {
      // A second click during an in-flight submit already dropped the hover
      // preview in commitStars; repaint so the DOM does not keep that abandoned
      // preview (data-qs-preview, intersection fill) while busy holds the lock.
      renderAll(gameId);
      return;
    }
    interactionEpoch++;
    // Race v1.3.15 (NEW-1): capture the document/account boundary this op belongs
    // to. resetTurboCaches() bumps writeBoundaryEpoch on navigation but does NOT
    // advance per-game opSeq, so the op check alone would let a pre-navigation
    // request commit/revert onto the next page. Both checks are required after
    // every await; unrelated interactions bump only interactionEpoch.
    const epoch = writeBoundaryEpoch;
    const op = nextOp(gameId); // F1: claim ownership of this game's rating state
    s.busy = true;
    const prevStars = s.stars;
    try { if (globalThis.QS2Debug) globalThis.QS2Debug.log('rating.changed', { gameId: gameId, from: prevStars, to: stars, at: Date.now(), url: location.href }); } catch (_) {}
    // Race#9 (v1.3.19): once the server accepted the POST and we persisted the
    // result, a later RENDER error must never be reported as a failed rating
    // (the old catch reverted in-memory state even though server/storage had
    // already committed). `committed` separates the two phases.
    let committed = false;
    // v1.3.20 (NIT-2): res.ok means the SERVER accepted the POST even if the
    // body read later aborts; such a request must not be reverted as failed.
    let serverAccepted = false;

    const ratingValue = stars * 2; // site scale 0-10; quarters -> .5 fractions
    const bound = startAbortTimer(); // NEW-F1: armed until the body read finishes
    try {
      // optimistic render is INSIDE the try: a render throw must not strand busy
      setStateStars(gameId, stars);
      flash(gameId, '', false);
      const res = await fetch(`/rate/${gameId}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-CSRF-Token': csrf(),
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: 'rating=' + encodeURIComponent(ratingValue),
        credentials: 'same-origin',
        signal: bound.signal,
      });
      console.log(LOG, 'POST /rate/' + gameId, 'rating=' + ratingValue, '->', res.status);
      if (res.status === 403) {
        throw Object.assign(new Error('eligible'), { eligible: true });
      }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      serverAccepted = true; // headers ok: a later body-read abort is not a failed rating

      // capture game_log_id for the clear path (shape unverified -> log it).
      // Race#15: only NUMERIC ids are usable — garbage ('undefined', '', 'abc')
      // must never overwrite a valid id or poison the DELETE path.
      let logId = null, logStatus = null;
      try {
        const j = await res.clone().json();
        const candidates = [j && j.game_log_id, j && j.data?.game_log_id, j && j.gameLogId];
        for (const c of candidates) {
          if (c != null && /^\d+$/.test(String(c))) { logId = String(c); break; }
        }
        logStatus = j && (j.game_log_status ?? null);
        if (logId == null) console.log(LOG, 'rate response JSON (no usable game_log_id found):', JSON.stringify(j).slice(0, 300));
      } catch (err) {
        // Race v1.3.15 (NEW-2): this catch exists to tolerate a NON-JSON body.
        // It must not swallow abort/stream failures: after res.ok, an abort of
        // the body read would otherwise fall through to the success commit
        // (state/storage written, no log id, no revert). Only a genuine
        // SyntaxError (non-JSON payload) is swallowed.
        if (!(err && err.name === 'SyntaxError')) throw err;
      }

      // F1 freshness gate: a newer op for the SAME game (a log-modal click — the
      // only mutation that can land while busy, since submit/clear bail on busy)
      // committed after this POST went out. Last user action wins: do NOT
      // overwrite its state/storage/rows with this stale captured value. Release
      // busy here — nothing else would (the superseding modal click never set it).
      // Race NEW-1: also drop work that crossed a Turbo navigation (epoch bump).
      if (op !== s.opSeq || epoch !== writeBoundaryEpoch) {
        console.log(LOG, 'submit for', gameId, 'superseded mid-flight; dropping stale write');
        return; // finally releases busy
      }
      // Race#15: keep an existing valid id when the response carries none.
      // From here on the mutation is COMMITTED: persistence and painting below may
      // throw, but that is a render/storage problem, not a failed rating.
      committed = true;
      if (logId != null) {
        s.logId = logId;
        storageSet(logKey(gameId), s.logId);
      }
      storageSet(starsKey(gameId), stars);
      staticRowStars.set(gameId, stars); // keep listing rows in sync without a reload
      // F4: renderAll only repaints .qs-field clones — listing/profile surfaces
      // need an explicit paint, or a successful submit leaves .star-ratings-static
      // rows and .user-rating data-rating at the server's floored values until an
      // unrelated mutation happens to trigger scan().
      paintStaticRowsFor(gameId, stars);
      // Parity with the site's own rate-handler success path (bundle @270984):
      // A(game_id,true) flips the Log button to "Edit your logs" and
      // T(game_id,true,game_log_status) fills the Played status button. We POST
      // ourselves (native radios are hidden), so replicate both DOM updates —
      // otherwise the row only reflects the rating after a full refresh.
      applySitePostRateUI(gameId, logStatus);
      // v1.11.3 (deep audit M2): re-assert the committed value - a concurrent
      // initGame during the POST must not leave the widget showing something the
      // server just accepted away.
      s.stars = stars;
      renderAll(gameId);
    } catch (err) {
      console.error(LOG, 'submit failed:', err);
      // v1.3.21 (race NEW-3): the server ACCEPTED the POST but the body read
      // failed, so persistence/logId capture never ran. Persist stars
      // best-effort so a reload does not restore stale storage; the existing
      // log id (if any) stays as it was.
      // v1.3.22 (surface F1): only while this op still owns the game. A stale
      // accepted submit must not overwrite a NEWER persisted value.
      if (serverAccepted && !committed) {
        committed = true;
        if (op === s.opSeq && epoch === writeBoundaryEpoch) {
          try {
            storageSet(starsKey(gameId), stars);
            staticRowStars.set(gameId, stars);
            paintStaticRowsFor(gameId, stars);
          } catch (err3) { console.error(LOG, 'post-accept persistence failed:', err3); }
        }
      }
      // Revert ONLY when nothing was committed and this op still owns the game.
      // A committed mutation with a render error keeps its result; the next
      // scan/repaint heals the DOM.
      // v1.3.26 (surface NEW-1d): also only while the display still holds this
      // op's optimistic value — a concurrent initGame restore must win.
      if (!committed && !serverAccepted && op === s.opSeq && epoch === writeBoundaryEpoch) {
        try {
          if (Number(s.stars) === stars) {
            setStateStars(gameId, prevStars);
            flash(gameId, err && err.eligible ? "Game isn't eligible for ratings yet" : 'Rating failed — see console', true);
          }
        } catch (err2) {
          console.error(LOG, 'submit revert render failed:', err2);
        }
      }
    } finally {
      s.busy = false; // Race#9: release the lock regardless of render errors
      bound.done(); // NEW-F1: release the abort timer only after the body read settled
    }
  }

  async function clearRating(gameId) {
    // v1.11.3: mirror submit's numeric guard (the bridge can pass anything).
    if (!/^\d+$/.test(String(gameId))) {
      console.warn(LOG, 'clearRating: rejecting invalid game id', gameId);
      return;
    }
    // v2.6 spike: same write boundary as submitRating.
    await ensureScopeReady();
    const s = state.get(gameId);
    if (!s || s.busy) return;
    interactionEpoch++;
    const epoch = writeBoundaryEpoch; // Race v1.3.15 (NEW-1): navigation/scope invalidation
    const op = nextOp(gameId); // F1: claim ownership (supersedes stale async work)
    if (s.logId == null || !/^\d+$/.test(String(s.logId))) {
      // Race v1.3.15 (NEW-4): a failed log-key read in initGame can leave us with no
      // usable id even though storage still holds a valid one. Re-read ONCE before
      // giving up on the server-side DELETE.
      // v1.3.22 (race #2): claim busy BEFORE this await so a second clear cannot
      // enter the same window; every early return below unwinds it (the DELETE
      // path re-asserts it and the finally releases it).
      s.busy = true;
      const logRes = await storageGet(logKey(gameId));
      if (op !== s.opSeq || epoch !== writeBoundaryEpoch) { s.busy = false; return; } // superseded or navigated
      // Race v1.3.16 (NEW-F2): adoptSiteLogId may have restored s.logId while this
      // read was in flight (it claims no op/epoch). Re-evaluate the CURRENT id
      // first; only a still-unusable id may take the local-only fallback.
      if (s.logId != null && /^\d+$/.test(String(s.logId))) {
        // recovered in memory meanwhile: fall through to the real DELETE
      } else if (logRes.ok && logRes.value != null && /^\d+$/.test(String(logRes.value)) &&
          // v1.3.22 (surface F2): a persisted id this session proved DEAD must not
          // preempt rendered-id recovery below.
          !(deadLogIds.get(gameId) && deadLogIds.get(gameId).has(String(logRes.value)))) {
        s.logId = String(logRes.value); // recovered from storage: fall through to the real DELETE
      } else {
        // v1.3.18 (race F1): a failed read must flash BEFORE the no-op return,
        // or a clear with nothing in memory silently swallows the storage error.
        if (!logRes.ok) {
          // v1.3.17 (surface NEW-3): a FAILED log-key read proves nothing. Do not
          // destroy the local stars/log copies on a transient storage error.
          s.busy = false;
          try { flash(gameId, 'Could not clear rating — storage unavailable', true); } catch (_) {}
          return;
        }
        // nothing deletable server-side (missing or garbage id): reconcile locally
        // instead of fetching /delete-rating/undefined and flashing an error.
        if (s.logId == null && s.stars === 0) {
          // v1.3.23 (surface NEW-3): clean a readable garbage log id; keep key-
          // present null (not proved absent) and never touch failed reads.
          if (logRes.present && logRes.value != null) storageRemove(logKey(gameId));
          s.busy = false;
          return;
        }
        console.log(LOG, 'clear without a usable log id for', gameId, '- clearing local state');
        // v1.3.21 (race NEW-1): before destroying the local copy, try to recover a
        // LIVE id from the rendered site control. A dead stored id must not loop
        // forever, but a currently rendered id may be the real log.
        let adopted = false;
        if (s.stars > 0) {
          // v1.3.23 (surface NEW-2): adoption renders; a render throw here must
          // not escape with busy still claimed (the local branch below releases it).
          try { adopted = adoptSiteLogId(gameId); }
          catch (err) { console.error(LOG, 'adopt during clear recovery failed:', err); }
        }
        if (adopted && s.logId != null && /^\d+$/.test(String(s.logId))) {
          // adopted a live id: fall through to the real DELETE below
        } else {
          // v1.3.19 (Race#9): a render throw must not reject the whole clear with
          // partial local state.
          try {
            s.logId = null;
            // Race NEW-4 + v1.3.16 NEW-F3 + v1.3.17 N4 + v1.3.20 NEW-3: drop the
            // persisted id when the read proved it absent OR when it proved the
            // value is present-but-garbage (not a usable id). Keep a key-present
            // null and every failed read: neither proved what the id could be.
            if (!logRes.present || logRes.value != null) storageRemove(logKey(gameId));
            storageRemove(starsKey(gameId));
            staticRowStars.set(gameId, null);
            zeroStaticRowsFor(gameId);
            zeroProfileCardsFor(gameId); // F4 family: tooltips must not offer a deleted rating
            setStateStars(gameId, 0);
          } catch (err) {
            console.error(LOG, 'local clear failed:', err);
          }
          s.busy = false;
          return;
        }
      }
    }
    s.busy = true;
    const prevStars = s.stars;
    // Race#9 (v1.3.19): committed flag as in submitRating.
    let committed = false;
    const bound = startAbortTimer(); // NEW-F1: armed until the request settles
    // v1.3.18 (race F2): snapshot the ACTUAL request target. s.logId can change
    // while the DELETE is in flight (adoption, another op); marking whatever it
    // holds afterwards would record the wrong id as dead.
    const deletedId = String(s.logId);
    try {
      setStateStars(gameId, 0); // optimistic (inside try: render throw must not strand busy)
      const res = await fetch(`/delete-rating/${deletedId}`, {
        method: 'DELETE',
        headers: { 'X-CSRF-Token': csrf(), 'X-Requested-With': 'XMLHttpRequest' },
        credentials: 'same-origin',
        signal: bound.signal,
      });
      console.log(LOG, 'DELETE /delete-rating/' + deletedId, '->', res.status);
      // v1.3.19 (race N2): a 200/404 response PROVES the server no longer has
      // deletedId, regardless of whether local freshness later discards the rest.
      // Record that fact before the freshness gate so a superseded clear cannot
      // lose the proof (deadLogIds only ever blocks re-adoption).
      const wasDead = !!(deadLogIds.get(gameId) && deadLogIds.get(gameId).has(deletedId));
      const serverGone = res.status === 404 || res.ok;
      if (serverGone) markLogIdDead(gameId, deletedId);
      // F1 freshness gate (same semantics as submitRating): a newer action for this
      // game landed while the DELETE was in flight — that action owns state now.
      // (The server-side delete already happened; we cannot unsend it, but local
      // state must not clobber the newer value.)
      // Race NEW-1: also drop work that crossed a Turbo navigation (epoch bump).
      if (op !== s.opSeq || epoch !== writeBoundaryEpoch) {
        const supersededByOp = op !== s.opSeq; // a newer per-game action owns state
        console.log(LOG, 'clear for', gameId, 'superseded mid-flight; keeping newer state');
        // v1.3.21 (surface NF-2): the server proved this id gone; leaving it as
        // the in-memory id would let a later clear re-DELETE a dead id and treat
        // the 404 as a successful clear of the newer rating.
        if (serverGone && String(s.logId) === deletedId) {
          s.logId = null;
          // v1.3.24 (surface NEW-2): data-qs-log is the MAIN bridge's only source;
          // re-render after dropping the id (guarded: a render throw must not
          // escape the superseded branch).
          try { renderAll(gameId); } catch (_) {}
        }
        // v1.3.22 (race #1): the dead PERSISTED id must go too, or a reload
        // restores it and the next 404 wipes a live local rating. Read-compare-
        // remove: a newer op may have persisted a DIFFERENT id (the compare
        // microtask cannot interleave with a scan's synchronous adoption).
        if (serverGone) {
          removeLogKeyIfMatches(gameId, deletedId);
        }
        // v1.3.23 (surface NEW-1): epoch-only supersession (no newer per-game op)
        // is NOT "newer state owns everything". Reconcile what this clear left:
        if (!supersededByOp) {
          if (serverGone && wasDead && prevStars > 0) {
            // v1.3.25 (race NEW-1): a 200/404 for an id ALREADY known dead proves
            // nothing about the live local rating. Mirror the fresh keep-guard:
            // restore display and rows, drop only the dead log id (removed above).
            // v1.3.26 (surface NEW-1c): only while the display is still this
            // clear's optimistic zero or the old value — a concurrent initGame
            // restore must not be overwritten.
            // v1.3.26 (race NEW-1): contain the render.
            if (Number(s.stars) === 0 || Number(s.stars) === prevStars) {
              try {
                staticRowStars.set(gameId, prevStars);
                setStateStars(gameId, prevStars);
                paintStaticRowsFor(gameId, prevStars);
              } catch (err2) { console.error(LOG, 'epoch keep-path render failed:', err2); }
            }
          } else if (serverGone) {
            // The server rating is gone and nobody newer owns the local copy:
            // drop the persisted stars too, or a reload restores a rating the
            // server no longer has. Read-compare against prevStars so a newer
            // writer's value is never removed.
            storageGet(starsKey(gameId)).then(r2 => {
              // v1.3.24 (race NEW-B): only while this op still owns the game.
              if (((state.get(gameId) || {}).opSeq || 0) !== op) return;
              if (r2.ok && Number(r2.value) === prevStars) storageRemove(starsKey(gameId));
              // v1.3.24 (race NEW-A): storage/rows are cleared, but memory can hold
              // a phantom rating (initGame on the new page restores from storage
              // before this response lands). Reconcile only while nothing newer
              // owns the value.
              const cur = state.get(gameId);
              if (cur && Number(cur.stars) === prevStars) {
                cur.stars = 0;
                // v1.3.25 (race NEW-2): contain the render.
                try { renderAll(gameId); } catch (err2) { console.error(LOG, 'epoch reconcile render failed:', err2); }
              }
              // v1.3.26 (race NEW-2 follow-up): rows must follow the SERVER fact even
              // when initGame provisionally zeroed memory first (then cur.stars===0,
              // not prevStars). Only while this op still owns the game.
              if (cur && (Number(cur.stars) === 0 || Number(cur.stars) === prevStars)) {
                staticRowStars.set(gameId, null);
                zeroStaticRowsFor(gameId);
                zeroProfileCardsFor(gameId);
              }
            });
          } else {
            // The DELETE failed and no newer op owns state: roll back the
            // optimistic zero instead of leaving a wrong committed display.
            // v1.3.25 (surface NEW-1): only while the display is still our
            // optimistic zero — a concurrent initGame (which does not bump opSeq)
            // may have restored a different value that must not be overwritten.
            if (Number(s.stars) === 0) setStateStars(gameId, prevStars);
            // v1.3.24 (race NEW-C): no error flash here — after navigation it
            // would report a previous page's action on the current page.
          }
        }
        return;
      }
      // Server fact established: a later render/local error must not revert stars.
      if (serverGone) committed = true;
      // v1.3.20 (race NEW-1): a 200/404 for an id we ALREADY knew was dead proves
      // nothing about the rating currently held in memory (a superseded clear can
      // leave a newer positive rating pinned to that dead id). Wiping here would
      // destroy the live local copy while an unadopted server log survives ->
      // resurrection. Drop the dead in-memory id so adoption/next clear re-target
      // the real log, undo the optimistic zero, and keep storage untouched.
      if (serverGone && wasDead && prevStars > 0) {
        // v1.3.28 (surface N2): require serverGone. A 500/other error proves
        // nothing about the id, and the old check let wasDead short-circuit the
        // !res.ok throw (state manipulated, no error flash).
        console.log(LOG, 'response for an already-dead log id; keeping live local rating for', gameId);
        if (String(s.logId) === deletedId) s.logId = null;
        // v1.3.21 (race NEW-1): drop the dead PERSISTED id too, or the next clear's
        // recovery branch re-reads it and the 404-keep cycle repeats forever this
        // session. The stars copy stays: it is the live rating we are protecting.
        // v1.3.27 (race NEW-1): read-compare only deletedId; a concurrently
        // persisted live id must survive.
        removeLogKeyIfMatches(gameId, deletedId);
        // v1.3.22 (race NIT #4): repaint listing/profile too, not just the widget.
        // v1.3.26 (surface NEW-1c): only while the display still holds this clear's
        // optimistic zero or the old value; a concurrent initGame restore wins.
        if (Number(s.stars) === 0 || Number(s.stars) === prevStars) {
          staticRowStars.set(gameId, prevStars);
          setStateStars(gameId, prevStars);
          paintStaticRowsFor(gameId, prevStars);
        } else {
          // v1.3.27 (race NEW-4): the dead in-memory id was dropped above; refresh
          // data-qs-log even when the star restore is skipped.
          try { renderAll(gameId); } catch (_) {}
        }
        return;
      }
      if (res.status === 404) {
        // log already gone server-side (deleted outside our path): the clear is
        // effectively done — reconcile locally instead of flashing an error.
        console.log(LOG, 'log already deleted server-side; clearing local state');
        // v1.3.27 (race NEW-1/NEW-2): the response only proves deletedId is gone.
        // Never clobber a concurrently restored id/value.
        if (String(s.logId) === deletedId) s.logId = null;
        removeLogKeyIfMatches(gameId, deletedId);
        if (Number(s.stars) === 0 || Number(s.stars) === prevStars) {
          staticRowStars.set(gameId, null);
          zeroStaticRowsFor(gameId);
          zeroProfileCardsFor(gameId);
          setStateStars(gameId, 0);
        }
        // v1.3.28 (race NEW-2): persisted stars by read-compare, not under the
        // memory guard — a guard bail must not leave the server-deleted value.
        // v1.7.6: re-check op ownership like the other continuation.
        storageGet(starsKey(gameId)).then(r2 => {
          if (((state.get(gameId) || {}).opSeq || 0) !== op) return;
          if (r2.ok && Number(r2.value) === prevStars) storageRemove(starsKey(gameId));
        });
        renderAll(gameId);
        return;
      }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      // v1.3.27 (race NEW-1/NEW-2): same ownership rules on the success path.
      if (String(s.logId) === deletedId) s.logId = null;
      removeLogKeyIfMatches(gameId, deletedId);
      if (Number(s.stars) === 0 || Number(s.stars) === prevStars) {
        staticRowStars.set(gameId, null);
        zeroStaticRowsFor(gameId); // site renders width 0 for unrated rows
        zeroProfileCardsFor(gameId);
      }
      storageGet(starsKey(gameId)).then(r2 => {
        if (((state.get(gameId) || {}).opSeq || 0) !== op) return; // v1.7.6
        if (r2.ok && Number(r2.value) === prevStars) storageRemove(starsKey(gameId));
      });
      renderAll(gameId);
    } catch (err) {
      console.error(LOG, 'clear failed:', err);
      if (!committed && op === s.opSeq && epoch === writeBoundaryEpoch) {
        // revert only while this op still owns the game (F1), no navigation
        // invalidated it (Race NEW-1), and the server did not already commit.
        // v1.3.26 (surface NEW-1a): only while the display still holds this op's
        // optimistic zero — a concurrent initGame restore must win.
        try {
          if (Number(s.stars) === 0) {
            setStateStars(gameId, prevStars);
            flash(gameId, 'Could not clear rating — see console', true);
          }
        } catch (err2) {
          console.error(LOG, 'clear revert render failed:', err2);
        }
      } else if (!committed && op === s.opSeq && epoch !== writeBoundaryEpoch) {
        // v1.3.24 (surface NEW-1 / race NEW-C): epoch-only supersession with a
        // REJECTED request (no response: server outcome unknown). v1.3.23 only
        // reconciled resolved responses; here the optimistic zero would stick.
        // Roll the display back, but skip the error flash: it belongs to an
        // action started on a previous page.
        // v1.3.25 (surface NEW-1): only while the display is still our optimistic
        // zero. A concurrent initGame (which never bumps opSeq) may have restored
        // a different value that must not be overwritten by stale prevStars.
        if (Number(s.stars) === 0) {
          try { setStateStars(gameId, prevStars); }
          catch (err2) { console.error(LOG, 'clear rollback render failed:', err2); }
        }
      }
    } finally {
      s.busy = false; // Race#9: release the lock regardless of render errors
      bound.done(); // NEW-F1: release the abort timer after settlement
    }
  }

  // v1.6.3 (vision audit Deviation 1): no added status element. Log-only feedback;
  // the native widget has no message element either.
  function flash(gameId, text, isError) {
    if (!text) return;
    (isError ? console.error : console.log)(LOG, '[' + gameId + ']', text);
  }

  /* ---------------- log modal (quarter stars) ---------------- */
  // The site's log modal collects its rating at save time with
  // $('#modal-rating input[name="rating_modal"]:checked').val() -> log_data.rating;
  // the radios themselves have no click->submit handler. So: hide the native
  // radios/labels, inject our quarter-precision clone, and reuse ONE existing
  // native rating_modal radio as the carrier (value = stars*2, e.g. 6.5 for 3.25
  // stars) checked inside #modal-rating. The site's own collector then submits
  // the exact decimal — no new submit path, no extra request.
  // v1.6.3 (vision audit Deviation 2): the carrier is an EXISTING radio tagged
  // with data-qs-mirror; we never create one.
  // v1.13.19: resolve the journal modal's game WITHOUT the .show guard. Only the
  // teardown uses it (the modal is already hidden there); the upgrade path keeps
  // the guard so a closed skeleton's stale id is never adopted.
  function modalGameIdAny() {
    const modal = document.getElementById('journal-game-modal');
    if (!modal) return null;
    const holder = modal.querySelector('.game-id-container[game_id]');
    const held = holder ? holder.getAttribute('game_id') : '';
    if (/^\d+$/.test(String(held))) return held;
    const form = modal.querySelector('form[action*="/log/"]');
    const fm = form ? /\/log\/(\d+)(?:[/?#]|$)/.exec(form.getAttribute('action') || '') : null;
    return fm ? fm[1] : null;
  }

  function modalGameId() {
    // The shown journal modal carries the game it was opened for. Prefer it
    // over #game-page-meta: the shared modal can be opened for another game
    // from a feed, list or profile card while a game page is underneath, and
    // the save/upgrade paths must target the modal's game, not the page's.
    // Only trust it while the modal is actually shown: the closed skeleton
    // keeps the last game's id around.
    const modal = document.getElementById('journal-game-modal');
    if (modal && modal.classList.contains('show')) {
      const any = modalGameIdAny();
      if (any) return any;
    }
    const meta = document.querySelector('#game-page-meta[data-game-id]');
    if (meta && /^\d+$/.test(String(meta.dataset.gameId || ''))) return meta.dataset.gameId;
    return 'modal';
  }

  function mirrorCarrier(field) {
    let m = field.querySelector('input[data-qs-mirror]');
    if (!m) {
      // v1.13.16: tag an UNCHECKED radio when one exists. The checked radio's
      // value/checked state is the site's prefill evidence; tagging it first
      // made a prefilled 5.0-star log read as unrated (see upgradeModal).
      const radios = [...field.querySelectorAll('input[name="rating_modal"]')];
      m = radios.find(r => !r.checked) || radios[0];
      if (m) {
        // v1.6.5: remember the stock state so a teardown can restore it exactly.
        m.dataset.qsMirrorOrigValue = m.value;
        m.dataset.qsMirrorOrigChecked = String(m.checked);
        m.dataset.qsMirror = '1'; // tag in place, never append
      }
    }
    return m || null;
  }

  // v1.13.16: the upgrade mutates the WHOLE native radio group (the carrier's
  // value, the checked radio). Snapshot it first so a teardown restores the
  // site's prefill exactly, not just the carrier.
  // v1.13.17: the snapshot records the game it belongs to - the shared modal can
  // be repopulated for another game, and the old group must never be written
  // over the new one.
  function snapshotModalRadios(field, gameId) {
    if (field.dataset.qsRadioSnapshot != null) return;
    field.dataset.qsRadioSnapshot = JSON.stringify({
      g: /^\d+$/.test(String(gameId)) ? String(gameId) : null,
      radios: [...field.querySelectorAll('input[name="rating_modal"]')]
        .map(r => ({ id: r.id || '', v: r.value, c: r.checked })),
    });
  }

  function snapshotOwner(field) {
    const raw = field.dataset.qsRadioSnapshot;
    if (raw == null) return null;
    try {
      const rec = JSON.parse(raw);
      return rec && rec.g != null ? String(rec.g) : null;
    } catch (_) { return null; }
  }

  function restoreModalRadios(field, gameId) {
    const raw = field.dataset.qsRadioSnapshot;
    if (raw == null) return;
    let rec = null;
    try { rec = JSON.parse(raw); } catch (_) { rec = null; }
    delete field.dataset.qsRadioSnapshot;
    const cur = /^\d+$/.test(String(gameId)) ? String(gameId) : null;
    const owner = rec && rec.g != null ? String(rec.g) : null;
    // A snapshot captured for ANOTHER game must not overwrite a group the site
    // has since repopulated for the new game (id-diff rebuild path).
    if (owner != null && cur != null && owner !== cur) return;
    const snap = rec && Array.isArray(rec.radios) ? rec.radios : [];
    const radios = [...field.querySelectorAll('input[name="rating_modal"]')];
    const byId = new Map(radios.filter(r => r.id).map(r => [r.id, r]));
    snap.forEach((srec, i) => {
      // an id that no longer exists is not a licence to write onto a stranger
      const r = srec.id ? byId.get(srec.id) : radios[i];
      if (!r) return;
      r.value = srec.v;
      r.checked = !!srec.c;
    });
  }

  function syncMirrorRadio(gameId, stars) {
    const field = document.getElementById('modal-rating');
    if (!field) return;
    // A zero/absent rating must leave the group UNCHECKED: checking a
    // zero-valued carrier makes the site's save collector submit rating=0
    // (which can clear the rating we still hold in storage).
    if (!(stars > 0)) {
      field.querySelectorAll('input[name="rating_modal"]').forEach(r => { r.checked = false; });
      return;
    }
    const mirror = mirrorCarrier(field);
    if (!mirror) return; // no native radio to carry the value: add nothing
    mirror.value = String(stars * 2);
    // v1.13.20: remember what we wrote so a teardown can tell our value from a
    // site re-set on the same radio.
    mirror.dataset.qsMirrorSent = mirror.value;
    // exactly one checked radio in the group: the carrier
    field.querySelectorAll('input[name="rating_modal"]').forEach(r => { r.checked = (r === mirror); });
  }

  function upgradeModal() {
    const field = document.getElementById('modal-rating');
    if (!field) return;
    const gameId = modalGameId();
    // v1.6.3 (vision audit Deviation 3): without a real per-game id we cannot
    // replace the native cancel one-for-one, so leave the native modal untouched
    // instead of hiding affordances we cannot restore.
    if (!/^\d+$/.test(String(gameId))) return;
    if (field.dataset.qsUpgraded === '1' && field.querySelector('input[data-qs-mirror]')) return;
    // v1.13.16: read the site's prefill BEFORE any mutation. When the prefilled
    // rating is a whole 5.0 stars the first radio (value 10) is checked; the
    // old order tagged it as carrier first, then found nothing checked among
    // the untagged radios and treated an existing 5-star log as unrated - a
    // save could then submit 0 and wipe it.
    const checkedNative = field.querySelector('input[name="rating_modal"]:checked');
    const nativeStars = checkedNative ? (parseFloat(checkedNative.value) || 0) / 2 : 0;
    field.dataset.qsUpgraded = '1';
    field.dataset.qsNative = 'modal'; // scan() re-hides it if site JS re-shows it
    // idempotent: untag any carrier left over from a previous upgrade of this element
    field.querySelectorAll('input[data-qs-mirror]').forEach(el => {
      delete el.dataset.qsMirror;
      delete el.dataset.qsMirrorOrigValue;
      delete el.dataset.qsMirrorOrigChecked;
      delete el.dataset.qsMirrorSent;
    });
    snapshotModalRadios(field, gameId);

    const m = mirrorMetrics(field); // read metrics while natives are still visible

    // hide the whole native field (radios + labels + any native cancel button),
    // exactly like the game-page path. The hidden carrier radio inside it stays
    // collectible by the site's own JS (:checked works on display:none inputs).
    field.style.display = 'none';

    // reuse an existing native radio as the carrier (v1.6.3: create nothing)
    mirrorCarrier(field);

    const widget = buildWidget(gameId, m, { modal: true, nativeClasses: field.className });
    const parent = field.parentNode;
    if (parent) parent.insertBefore(widget, field.nextSibling);
    else document.body.appendChild(widget);

    // noZero: the modal's visible rating is our carrier radio once upgraded, so a
    // zero native reading here proves nothing and must never wipe live state.
    Promise.resolve(initGame(gameId, nativeStars, { noZero: true }))
      .catch(err => console.error(LOG, 'modal initGame failed:', err));
    console.log(LOG, 'upgraded log modal rating widget (game', gameId + ', native stars:', nativeStars + ')');
  }

  // v1.13.15: undo a modal upgrade in place. Used when the shared log modal is
  // reopened for a different game (non-game pages) or its id is no longer
  // resolvable: the native field, including the stock carrier value/checked
  // state, must come back before anything rebuilds on top of it.
  // v1.13.16: the whole radio group is restored from the upgrade-time snapshot -
  // a quarter click had unchecked the site's prefilled radio, so restoring only
  // the carrier could leave the group with nothing checked.
  // v1.13.17: gameId is the group's CURRENT owner; a snapshot captured for
  // another game is discarded, never written over a repopulated group.
  // v1.13.18: when the snapshot belongs to another game, the group was
  // repopulated for the new one - the carrier's stock state must not be written
  // into it either (the new prefill may sit on that very radio), only our
  // bookkeeping is dropped.
  // v1.13.20: the same applies when the carrier still exists but no longer holds
  // the value we last wrote - the site re-set it, so the group is not ours.
  function restoreModalFieldNative(field, gameId) {
    field.style.display = '';
    delete field.dataset.qsUpgraded;
    delete field.dataset.qsNative;
    // v1.13.19: a snapshot whose carrier is gone belongs to a dead session (the
    // site re-rendered the group) - discard it instead of restoring an outdated
    // prefill in the F3 recovery path.
    if (field.dataset.qsRadioSnapshot != null && !field.querySelector('input[data-qs-mirror]')) {
      delete field.dataset.qsRadioSnapshot;
    }
    const cur = /^\d+$/.test(String(gameId)) ? String(gameId) : null;
    const owner = snapshotOwner(field);
    const foreign = owner != null && cur != null && owner !== cur;
    const mirror = field.querySelector('input[data-qs-mirror]');
    const checkedNow = field.querySelector('input[name="rating_modal"]:checked');
    // v1.13.19: a checked radio that is not our carrier means the group was
    // taken over (site repopulated it, or the user acted) since the upgrade -
    // never write our stock state back over it.
    // v1.13.20: a carrier that is checked but holds a different value than the
    // one syncMirrorRadio last wrote is a takeover too (same checked radio,
    // re-set value).
    const sent = mirror ? mirror.dataset.qsMirrorSent : null;
    // v1.13.22: an unchecked carrier with a recorded sent value means the group was
    // cleared under us (syncMirrorRadio always leaves the carrier checked).
    const carrierChanged = !!(mirror && sent != null && (mirror.value !== sent || !mirror.checked));
    const reowned = carrierChanged || !!(checkedNow && checkedNow !== mirror);
    if (reowned && field.dataset.qsRadioSnapshot != null) delete field.dataset.qsRadioSnapshot;
    field.querySelectorAll('input[data-qs-mirror]').forEach(el => {
      // v1.6.5: restore the radio's stock checked/value, not just the tag.
      if (!foreign && !reowned) {
        if (el.dataset.qsMirrorOrigValue != null) el.value = el.dataset.qsMirrorOrigValue;
        el.checked = el.dataset.qsMirrorOrigChecked === 'true';
      }
      delete el.dataset.qsMirrorOrigValue;
      delete el.dataset.qsMirrorOrigChecked;
      delete el.dataset.qsMirrorSent;
      delete el.dataset.qsMirror;
    });
    restoreModalRadios(field, gameId);
  }

  // Keep at most one modal clone, directly after the live #modal-rating; drop
  // any orphan (site re-created or moved the modal) and upgrade fresh ones.
  function scanModal() {
    const modalField = document.getElementById('modal-rating');
    const clones = [...document.querySelectorAll('.qs-field[data-qs-modal="1"]')];
    if (!modalField) {
      clones.forEach(w => w.remove());
      return;
    }
    const gidNow = String(modalGameId());
    let kept = null;
    // v1.6.4 (vision re-check D1): a retained #modal-rating that was upgraded
    // under a numeric id must be torn down when the id is no longer resolvable,
    // so the native modal (including its cancel) is restored instead of staying
    // hidden behind a clone. Creates nothing.
    if (!/^\d+$/.test(gidNow)) {
      clones.forEach(w => w.remove());
      restoreModalFieldNative(modalField, gidNow);
      return;
    }
    for (const w of clones) {
      if (kept) { w.remove(); continue; } // duplicate: drop extras
      if (w.parentNode === modalField.parentNode && w.previousElementSibling === modalField) { kept = w; continue; }
      if (w.parentNode === modalField.parentNode) {
        // F3: right parent, wrong slot — the site inserted a sibling between the
        // field and our clone. MOVE it back instead of removing it (the old code
        // removed displaced clones and then refused to recreate them because
        // `qsUpgraded` stayed '1': natives hidden + no widget at all).
        modalField.parentNode.insertBefore(w, modalField.nextSibling);
        kept = w;
        continue;
      }
      w.remove(); // orphan from a re-created/moved modal: drop
    }
    if (kept && !kept.__qsLive) { kept.remove(); kept = null; } // v1.11.0: dead after Turbo restore
    if (kept && !modalField.querySelector('input[data-qs-mirror]')) { kept.remove(); kept = null; }
    // v1.13.15: the shared log modal can be reopened for ANOTHER game on any
    // page. A clone (and its mutated carrier radio) built for the previous id
    // must never serve the new one.
    if (kept && gidNow !== String(kept.getAttribute('data-game-id') || '')) {
      kept.remove();
      kept = null;
      restoreModalFieldNative(modalField, gidNow);
    }
    if (!kept) {
      // F3 recovery: no clone survived (removed, or never built), or the mirror
      // radio was stripped. Clear the flag so upgradeModal() does not early-return,
      // then rebuild from scratch.
      delete modalField.dataset.qsUpgraded;
      // v1.13.17: if a dead clone left our mutation behind, recover the native
      // group first so the rebuild snapshots the site's state, not our leftovers.
      restoreModalFieldNative(modalField, gidNow);
      upgradeModal();
    }
  }

  /* ---------------- scanning / lifecycle ---------------- */
  async function initGame(gameId, nativeStars, opts) {
    opts = opts || {};
    // v1.3.26 (surface NEW-2): nativeStars comes from the site render OR the
    // public debug bridge. Never let an invalid value reach state or rendering:
    // the native widget is half-star granular on a 0-5 scale, so anything that is
    // not a finite half-aligned number in range is treated as unrated.
    nativeStars = typeof nativeStars === 'number' && Number.isFinite(nativeStars) &&
      nativeStars >= 0 && nativeStars <= 5 && Number.isInteger(nativeStars * 2)
      ? nativeStars : 0;
    const epoch = interactionEpoch;
    // v1.11.1: per-game init sequence (the same pattern as the other async
    // readers) - two inits for one game (page widget + modal) must not race.
    const seq = (initSeq.get(gameId) || 0) + 1;
    initSeq.set(gameId, seq);
    seedState(gameId, nativeStars);
    const s = state.get(gameId);
    const logRes = await storageGet(logKey(gameId));
    // A user interaction while the storage read was in flight makes this init
    // stale: its whole purpose (restore/zero from storage) would overwrite the
    // fresher in-memory state produced by the click.
    if (initSeq.get(gameId) !== seq) return; // superseded by a newer init
    if (epoch !== interactionEpoch) {
      // v1.11.3 (deep audit M3): a click on ANOTHER game bumped the global epoch;
      // retry once instead of silently dropping this game's restore.
      if (!opts.__retried) setTimeout(() => initGame(gameId, nativeStars, Object.assign({}, opts, { __retried: true })), 0);
      return;
    }
    // A submit/clear in flight or an unconfirmed modal click owns this game's
    // state right now: reconciling from storage/native would overwrite the
    // click's value and can remove the exact stored quarter it is about to keep.
    const pendingMo = modalOptimistic.get(gameId);
    if (s.busy || (pendingMo && pendingMo.confirmed == null)) {
      renderAll(gameId);
      return;
    }
    // only numeric log ids are usable for the DELETE path; garbage (e.g. a stray
    // "undefined") must never reach /delete-rating/<x>. Race#15: also REPAIR an
    // invalid in-memory id from a valid stored one — the old `!s.logId` gate let
    // garbage block restoration forever.
    if (logRes.ok && logRes.value != null && /^\d+$/.test(String(logRes.value)) &&
        (!s.logId || !/^\d+$/.test(String(s.logId))) &&
        // v1.3.21 (race NEW-2): a stored id this session PROVED dead must never be
        // restored into memory (it would re-arm the dead-id 404 loop).
        !(deadLogIds.get(gameId) && deadLogIds.get(gameId).has(String(logRes.value)))) {
      s.logId = String(logRes.value);
    }
    const starsRes = await storageGet(starsKey(gameId));
    if (initSeq.get(gameId) !== seq) return; // superseded by a newer init
    if (epoch !== interactionEpoch) {
      // v1.11.3 (deep audit M3): a click on ANOTHER game bumped the global epoch;
      // retry once instead of silently dropping this game's restore.
      if (!opts.__retried) setTimeout(() => initGame(gameId, nativeStars, Object.assign({}, opts, { __retried: true })), 0);
      return;
    }
    // Race#7: a FAILED read is not an absent key. On transient errors preserve
    // memory + logId and skip reconciliation entirely — inferring "no rating"
    // from a failed read is exactly the v1.3.9 over-wipe class of bug.
    if (!starsRes.ok) {
      console.warn(LOG, 'initGame: storage read failed for game', gameId, '- preserving state');
      renderAll(gameId); // v1.3.17 (race N3): a log id restored above must reach data-qs-log
      return;
    }
    // Race#4 + Race NEW-5: normalize non-positive / NaN / garbage to "absent" with a
    // STRICT parser (no Number coercion of booleans/arrays/strings) and a (0,5] range.
    const storedStars = validStoredStars(starsRes.value);
    const stored = storedStars;
    // Restore exact quarter display when the server render lost our fraction.
    // The site floors 0-10 ratings at render time AND search-page radios are
    // integers only, so a stored x.75 (e.g. 3.75 stars = 7.5) renders as radio 7
    // -> nativeStars 3.5 < stored: precision was lost, restore the exact value.
    if (storedStars == null) {
      // Nothing stored for this game: if the server shows no rating either, any
      // in-memory leftovers (Turbo-cached page, earlier route) must not
      // resurrect a rating that no longer exists anywhere. noZero callers
      // (modal upgrades) can't see the real rating state and never zero.
      if (nativeStars === 0 && !opts.noZero && !s.busy) s.stars = 0;
      else if (nativeStars > 0 && !opts.noZero && !s.busy) {
        // v1.11.0: with nothing stored, the server value is the only truth -
        // cached in-memory state (possibly from another page/account) must not
        // outrank it.
        s.stars = nativeStars;
      }
    } else if (Number.isFinite(stored) && stored > 0) {
      if (nativeStars > 0 && nativeStars < stored) {
        // v1.7.4 (account safety): restore ONLY when the server render is exactly
        // the floor of our stored value (the true "flooring loss" case). Any other
        // lower native value means the server rating genuinely differs (changed
        // elsewhere, or a DIFFERENT account's rating for the same game in this
        // browser) and must win. Usernames are the only account identity the site
        // exposes, so this consistency gate is what keeps a renamed/squatted
        // account from inheriting another account's exact value.
        if (nativeStars === Math.floor(stored * 2) / 2) {
          // Race#5: never LOWER a higher live in-memory value to the stored one.
          s.stars = Math.max(s.stars, stored);
        } else {
          // v1.8.1: the rendered server value is NOT the floor of our stored one,
          // so it is a genuinely different rating (changed elsewhere). The server
          // is authoritative: adopt it everywhere and drop the stale exact copy,
          // or widget/static/sort surfaces would keep showing the old value.
          s.stars = nativeStars;
          staticRowStars.set(gameId, nativeStars);
          // v1.11.1: the modal caller's noZero contract forbids storage side
          // effects from an unverifiable reading (display adoption is fine).
          // A removal here would read as a user clear and queue a 0 tombstone,
          // deleting the server rating the site just showed; persist the adopted
          // positive value instead so storage and display agree.
          if (!opts.noZero) storageSet(starsKey(gameId), nativeStars);
        }
      } else if (nativeStars === 0 && !opts.noZero && !s.busy) {
        // Server shows NO rating while we hold one: either the log was deleted
        // outside our clear path (stale storage — user-reported resurrection bug)
        // or the page simply hasn't hydrated this widget yet. Show nothing for now
        // and revalidate against the DOM; only WIPE when both signals agree the
        // rating is really gone: we hold a log id AND the page demonstrably
        // finished hydrating (v1.3.9 first cut wiped a live 4.25★ on a
        // Turbo-cached load — too aggressive).
        // A live in-memory value that exactly matches storage is this session's
        // own capture whose native radios have not hydrated yet. Preserve it;
        // a fresh document starts at zero and still takes the stale-cleanup path.
        if (s.stars !== stored) {
          s.stars = 0;
          scheduleStaleRevalidation(gameId);
        }
      } else if (nativeStars > stored) {
        // v2.8.62 (precedence): a VALID stored quarter is the user's own
        // capture, so a higher server value cannot outrank it. The site floors
        // 0-10 ratings at render time, so a stored 0.75 can come back as 4.5
        // (9/2) and adopting upward overwrote the exact local quarter in
        // storage and in staticRowStars on every load. The server value is
        // adopted upward only when nothing valid is stored (the branches
        // above), never over a stored quarter.
        // A higher in-memory value this session is a live capture: keep it (Race#5).
        if (!s.busy) s.stars = s.stars > nativeStars ? s.stars : stored;
      } else if (nativeStars === 0 && opts.noZero && !s.busy) {
        // noZero callers (modal) cannot verify absence - never zero, and surface
        // the exact stored quarter instead of leaving the carrier at 0.
        s.stars = Math.max(s.stars, stored);
      }
    }
    // F2 follow-through: a HIGHER native reading means the server genuinely holds
    // a newer/higher rating than memory or storage (re-rated on another device
    // while this page was open) — take it. A LOWER native reading is just the
    // floored render of our exact value and must never clobber it (audit F2).
    // v2.8.62: upward adoption is gated on there being NO valid stored quarter —
    // a stored value is the user's own capture and outranks the server render
    // (see the precedence branch above); writing it here would undo that.
    if (nativeStars > s.stars && !s.busy && storedStars == null) {
      s.stars = nativeStars;
      // v1.11.0: the server is authoritative UPWARD too - repaint and persist so
      // profile rows, tooltips, sort and the histogram do not keep a stale lower value.
      staticRowStars.set(gameId, nativeStars);
      if (!opts.noZero) storageSet(starsKey(gameId), nativeStars); // v1.11.3: third site
    }
    renderAll(gameId);
  }

  // Stale-storage reconciliation companion to initGame's nativeStars===0 branch:
  // re-check the DOM shortly (hydration race), then trust the server and wipe.
  // Timers are per game and cancelled on Turbo navigation: a timer armed on one
  // page must never fire against the next page's DOM/state.
  const staleTimers = new Map(); // gameId -> timeout id
  function scheduleStaleRevalidation(gameId, attempt) {
    if (staleTimers.has(gameId)) return;
    const timer = setTimeout(() => {
      staleTimers.delete(gameId);
      const epoch = interactionEpoch;
      const s = state.get(gameId);
      if (!s || s.stars !== 0) return; // user acted or a widget hydrated meanwhile
      const checked = [...document.querySelectorAll('input.star-radio')]
        .find(r => r.name === 'rating_' + String(gameId) && r.checked);
      if (checked) {
        storageGet(starsKey(gameId)).then(r => {
          // Race#7: a failed read is not an absent key — keep the zeroed state.
          if (epoch !== interactionEpoch || !r.ok) return;
          const st = validStoredStars(r.value);
          if (st != null) {
            s.stars = st; renderAll(gameId);
            // Race#16: the widget is not the only surface — listing rows and
            // profile cards must follow the restored value too.
            staticRowStars.set(gameId, st);
            paintStaticRowsFor(gameId, st);
          }
        }).catch(err => console.error(LOG, 'stale checked restore failed:', err));
        return;
      }
      if ((attempt || 0) < 2) { scheduleStaleRevalidation(gameId, (attempt || 0) + 1); return; }
      // Final attempt: wipe ONLY when the rating is provably gone server-side.
      // Without a stored log id we cannot verify deletion, and on Turbo-cached /
      // lazily-hydrated pages the checked radio may simply not exist yet — wiping
      // then destroys live ratings (user-reported 2026-12-06: a 4.25★ was wiped).
      const hasLogId = s.logId != null && /^\d+$/.test(String(s.logId));
      const pageHydrated = pageHydratedFor(gameId);
      if (!hasLogId || !pageHydrated) {
        // Race#6: inconclusive — the local copy may still be real. Restore any
        // stored value into memory so the widget doesn't sit at zero while
        // storage holds a rating (the old code logged "keeping local copy" but
        // left s.stars = 0 rendered).
        console.log(LOG, 'no checked radio for game', gameId, 'but cannot prove the log is gone' +
          (hasLogId ? '' : ' (no stored log id)') + (pageHydrated ? '' : ' (page not hydrated)') +
          '; keeping local copy');
        storageGet(starsKey(gameId)).then(r => {
          if (epoch !== interactionEpoch || !r.ok) return;
          const st = validStoredStars(r.value);
          if (st != null && s.stars === 0) {
            s.stars = st; renderAll(gameId);
            staticRowStars.set(gameId, st);
            paintStaticRowsFor(gameId, st);
          }
        }).catch(err => console.error(LOG, 'stale inconclusive restore failed:', err));
        return;
      }
      // F5: full reconciliation — the old code removed the keys but left s.logId,
      // painted rows and rendered state stale (a later clear could then DELETE a
      // dead log id, and listing fills kept showing an already-wiped rating).
      // v1.8.1: require a LIVE control (numeric log id, not hidden), not merely
      // an element with that id - a stale/hidden control must not resurrect.
      const delBtn = document.getElementById('delete_rating_' + gameId);
      const delLogId = delBtn && delBtn.getAttribute('game_log_id');
      if (delBtn && /^\d+$/.test(String(delLogId)) && !delBtn.classList.contains('d-none')) {
        console.log(LOG, 'stale candidate for', gameId, 'still has a rendered log; keeping local copy');
        storageGet(starsKey(gameId)).then(r => {
          if (epoch !== interactionEpoch || !r.ok) return;
          const st = validStoredStars(r.value);
          if (st != null && s.stars === 0) {
            s.stars = st; renderAll(gameId);
            staticRowStars.set(gameId, st);
            paintStaticRowsFor(gameId, st);
          }
        }).catch(err => console.error(LOG, 'stale keep restore failed:', err));
        return;
      }
      console.log(LOG, 'stale storage for game', gameId, '- server has no rating; clearing local copy');
      interactionEpoch++; // authoritative change: invalidate pending async reads (F6)
      // Race#1: the wipe is a mutation like any other — claim an op number so an
      // in-flight submit/clear that fails afterwards cannot revert onto state we
      // just wiped (its failure branch checks `op === s.opSeq`).
      nextOp(gameId);
      s.logId = null;
      storageRemove(logKey(gameId));
      storageRemove(starsKey(gameId));
      staticRowStars.set(gameId, null);
      zeroStaticRowsFor(gameId);
      zeroProfileCardsFor(gameId);
      renderAll(gameId);
    }, 1500);
    staleTimers.set(gameId, timer);
  }
  function cancelStaleRevalidations() {
    staleTimers.forEach(t => clearTimeout(t));
    staleTimers.clear();
  }

  // Non-circular hydration signal for the wipe decision above. Counting our own
  // upgraded widgets was circular (we create them, so the page always "looked
  // hydrated" once the extension had run). The site itself sets
  // loaded_game_log="true" on a quick-access bar after /api/user/games/logs
  // responded (bundle @249809 E()), which is genuine server hydration.
  function pageHydratedFor(gameId) {
    const bar = [...document.querySelectorAll('.quick-access-bar')]
      .find(b => b.getAttribute('game_id') === String(gameId));
    if (bar) return bar.getAttribute('loaded_game_log') === 'true';
    return document.readyState === 'complete';
  }

  // Zero the listing rows' clip layer for a game (clear path / stale wipe).
  // Gated like fixStaticRows: we only ever paint rows on own surfaces, so there
  // is nothing of ours to zero anywhere else.
  function zeroStaticRowsFor(gameId) {
    if (!isOwnProfileSurface()) return;
    guardRender('zero static rows', () => {
      document.querySelectorAll('.star-ratings-static').forEach(r => {
        if (rowGameId(r) === gameId) bgdFixStaticRow(r, 0);
      });
    });
  }

  // F4: positive counterpart of zeroStaticRowsFor — paint every static row for a
  // game with a freshly committed value so submitRating updates listing surfaces
  // immediately instead of waiting for an unrelated scan() to happen.
  function paintStaticRowsFor(gameId, stars) {
    if (!isOwnProfileSurface()) return;
    guardRender('paint static rows', () => {
      document.querySelectorAll('.star-ratings-static').forEach(r => {
        if (rowGameId(r) !== gameId) return;
        if (!bgdFixStaticRow(r, stars)) return;
        noteRowPaint(r, gameId, stars);
      });
    });
    patchProfileCardsFor(gameId, stars);
  }

  // F4: re-patch the .user-rating cards' data-rating attribute (the tooltip's
  // source of truth — tippy onShow computes width from it) for one game.
  // v1.3.19 (race N1): filter by attribute instead of id interpolation.
  function profileCardsFor(gameId) {
    const id = String(gameId);
    return [...document.querySelectorAll('.user-rating[game_id]')]
      .filter(card => card.getAttribute('game_id') === id);
  }
  // Preserve the site's rendered value across our patch. A zero read from the
  // site is kept for the sort (it is the server's value); only a committed
  // value of our own refreshes it.
  function noteCardServerRating(card, cur) {
    if (card.dataset.qsLocalWritten === cur) return;
    card.setAttribute('data-qs-server-rating', cur);
  }
  function patchProfileCardsFor(gameId, stars) {
    if (!isOwnProfileSurface()) return;
    siteZeroGames.delete(String(gameId)); // our committed value supersedes a site zero reading
    guardRender('paint profile cards', () => {
      profileCardsFor(gameId).forEach(card => {
        const exact = String(stars * 2); // our value on the site's 0-10 scale
        // v1.9.4/1.9.5: keep the SERVER-rendered value accurate before patching, so
        // later scans never compare local against itself. A value we did not write
        // ourselves is the server's (site re-render, clear, new submit).
        const cur = card.getAttribute('data-rating') || '0';
        // Our committed value is the server's now: refresh the preserved
        // reading so a later reconcile cannot read a pre-submit zero as a
        // deleted rating.
        card.setAttribute('data-qs-server-rating', exact);
        if (cur !== exact) card.setAttribute('data-rating', exact);
        card.dataset.qsLocalWritten = exact;
        const row = card.querySelector('.star-ratings-static');
        if (row && !row.closest('.tippy-box, [data-tippy-root]')) {
          if (bgdFixStaticRow(row, stars)) {
            noteRowPaint(row, gameId, stars);
          }
        }
        // The card is the reference an open popper was cloned from, so a card
        // repaint must refresh that popper: nothing else re-runs it when the
        // local quarter resolves after the tooltip was already shown.
        refixOpenTips(card, false);
      });
    });
  }

  // F4/F5: after a clear/wipe the tooltip must not keep offering the deleted
  // rating — zero the cards' data-rating so tippy renders empty like the site.
  function zeroProfileCardsFor(gameId) {
    if (!isOwnProfileSurface()) return;
    siteZeroGames.delete(String(gameId)); // a cleared card is not deletion evidence
    guardRender('zero profile cards', () => {
      profileCardsFor(gameId).forEach(card => {
        // v1.9.5: a clear is a server fact too - keep the preserved value honest.
        card.setAttribute('data-qs-server-rating', '0');
        card.dataset.qsLocalWritten = '0';
        if (card.getAttribute('data-rating') !== '0') card.setAttribute('data-rating', '0');
        const row = card.querySelector('.star-ratings-static');
        if (row && !row.closest('.tippy-box, [data-tippy-root]')) bgdFixStaticRow(row, 0);
      });
    });
  }

  // v2.8.61: the clones a native field owns under its parent subtree (not only
  // direct children: a re-render or inserted sibling can displace one). A dead
  // clone (no __qsLive: a Turbo-restored snapshot restores markup/attributes,
  // not JS listeners) and duplicates are removed; a displaced live clone is
  // moved back into the slot after its native field. Returns true when a live
  // clone now serves the field. Filter clones are a page singleton and modal
  // clones belong to scanModal, so neither is touched from a game-field check.
  function ensureLiveClone(field, gameId, isFilter) {
    const parent = field.parentNode;
    if (!parent) return false;
    const scope = isFilter ? document : parent;
    const id = String(gameId);
    let live = null;
    [...scope.querySelectorAll('.qs-field')].forEach(w => {
      if (isFilter ? w.dataset.qsFilterWidget !== '1' : (w.dataset.qsFilterWidget || w.dataset.qsModal)) return;
      if (!w.__qsLive) { w.remove(); return; }
      if (!isFilter && w.dataset.gameId !== id) return;
      if (live) { w.remove(); return; } // duplicate live clone for the same field
      live = w;
    });
    if (!live) return false;
    if (field.nextElementSibling !== live) parent.insertBefore(live, field.nextSibling);
    return true;
  }

  // v1.10.1: the site's OWN rating picker in the filter menu, clone-replaced like
  // every other star input so the user actually SEES quarter options. The native
  // radios stay in the form (hidden) and are still what the site submits.
  const FILTER_WIDGET_ID = '__filter__';
  function upgradeFilterField(field) {
    const radios = [...field.querySelectorAll('input[name="filters[rating]"]')];
    if (!radios.length) return;
    // A fresh picker replacing the old one in place must reuse its live clone
    // instead of building a second one.
    if (ensureLiveClone(field, FILTER_WIDGET_ID, true)) {
      field.dataset.qsFilterUpgraded = '1';
      field.dataset.qsNative = 'filter';
      field.style.display = 'none';
      renderAll(FILTER_WIDGET_ID);
      return;
    }
    field.dataset.qsFilterUpgraded = '1';
    const checked = radios.find(r => r.checked);
    // v1.10.2: if a quarter intent targets this same bin, seed the picker with
    // the EXACT quarter (it is what the grid is narrowed to) instead of the
    // half-star the radio carries. v1.13.6: the URL-applied quarter wins too,
    // or a reload shows the half-star in the picker while the chip says 4.25.
    const pend = readFilterIntent();
    // v1.13.8: strict parse + bin check, same as the refinement.
    const Nm = /(?:^|[;\/])rating:(\d+)/.exec(location.pathname);
    const Np = Nm ? parseInt(Nm[1], 10) : null;
    const pq = parseQs();
    const uq = pq && pq.value != null && Np != null && Math.floor(pq.value * 2) === Np ? pq.value : null;
    const fi = (typeof filterIntended !== 'undefined' && filterIntended) || null;
    const seed = uq != null ? uq
      : (fi && Np != null && fi.N === Np && validStoredStars(fi.value) != null ? validStoredStars(fi.value)
      : (pend && pend.bin === (checked ? parseInt(checked.value, 10) : -1)
      ? (validStoredStars(pend.value) || (parseInt(checked.value, 10) || 0) / 2)
      : checked ? (parseInt(checked.value, 10) || 0) / 2 : 0));
    const s = state.get(FILTER_WIDGET_ID);
    if (!s) state.set(FILTER_WIDGET_ID, { stars: seed, logId: null, busy: false, opSeq: 0 });
    else s.stars = seed;
    const m = mirrorMetrics(field);
    field.style.display = 'none';
    const widget = buildWidget(FILTER_WIDGET_ID, m, { nativeClasses: field.className, filter: true });
    widget.__qsLive = true; // property: Turbo restores attributes, not listeners
    field.dataset.qsNative = 'filter'; // scan() re-hides it if site JS re-shows it
    if (field.parentNode) field.parentNode.insertBefore(widget, field.nextSibling);
    renderAll(FILTER_WIDGET_ID);
  }

  function upgradeField(field) {
    if (field.dataset.qsUpgraded) return;
    const radios = field.querySelectorAll('input.star-radio');
    if (!radios.length) return;
    const gameId = gameIdOf(field);
    // v1.6.4 (vision re-check D2): numeric ids gate both the hide below and the
    // .qs-cancel replacement created by buildWidget, so the native cancel is
    // never hidden without a replacement.
    if (!/^\d+$/.test(String(gameId))) return;

    // A fresh native field replacing the old one in place leaves the live
    // clone under the same parent; reuse it (moved back beside this field)
    // instead of hiding the field and building a second widget.
    if (ensureLiveClone(field, gameId, false)) {
      field.dataset.qsUpgraded = '1';
      field.dataset.qsNative = gameId;
      field.style.display = 'none';
      const nativeStars = readNativeStars(field);
      Promise.resolve(initGame(gameId, nativeStars))
        .catch(err => console.error(LOG, 'initGame failed:', err));
      return;
    }

    field.dataset.qsUpgraded = '1';
    field.dataset.qsNative = gameId;

    const m = mirrorMetrics(field);
    const widget = buildWidget(gameId, m, { nativeClasses: field.className });

    field.style.display = 'none';
    const parent = field.parentNode;
    if (parent) parent.insertBefore(widget, field.nextSibling);
    else document.body.appendChild(widget);

    const nativeStars = readNativeStars(field);
    Promise.resolve(initGame(gameId, nativeStars))
      .catch(err => console.error(LOG, 'initGame failed:', err));

    console.log(LOG, 'upgraded rating widget for game', gameId, '(native stars:', nativeStars + ')');
  }

  // Profile-games page (/u/<user>/games/): hovering a cover opens a tippy
  // tooltip whose fill width the SITE computes as width:(10 * data-rating)%
  // (see bundle: onShow -> content.replace("width:0%","width:"+10*e+"%")).
  // The server renders data-rating floored, so overwrite the attribute with the
  // exact decimal from our storage layer and the site's own code paints the
  // quarter precision. Only reader of data-rating is that onShow, so decimals
  // are safe here.
  function upgradeProfileCards() {
    // .user-rating cards are own-profile-only by design (live probe: 0 on other
    // users' profiles); the surface gate is defense-in-depth for the same reason
    // as fixStaticRows — never patch another user's rating display.
    if (!isOwnProfileSurface()) return;
    const cards = [...document.querySelectorAll('.user-rating[game_id]')];
    if (!cards.length) return;
    const apply = () => cards.forEach(card => {
      if (!card.isConnected) return; // F6: Turbo replaced this card mid-read
      const gameId = card.getAttribute('game_id');
      const stars = staticRowStars.get(gameId);
      if (stars == null) return; // no stored value: server truth stands
      const exact = String(stars * 2); // our value on the site's 0-10 scale
      // v1.9.4/1.9.5: keep the SERVER-rendered value accurate before patching. A
      // value we did not write ourselves is the server's.
      const cur = card.getAttribute('data-rating') || '0';
      if (card.dataset.qsLocalWritten !== cur) {
        // A zero the site actually rendered is deletion evidence; a zero
        // carried over our own mark is not.
        if (cur === '0') siteZeroGames.add(gameId);
        else siteZeroGames.delete(gameId);
      }
      noteCardServerRating(card, cur);
      if (cur !== exact) card.setAttribute('data-rating', exact);
      card.dataset.qsLocalWritten = exact;
      // The site re-renders cards from its own data (Turbo cache / quick-access
      // bar load) and overwrites data-rating back to the floored value — and on
      // some listing surfaces there is no .star-ratings-static row for fixStaticRows
      // to catch. Paint whatever static row DOES exist under this card directly,
      // pixel-exact, so the fill is right regardless of what the site wrote.
      let row = card.querySelector('.star-ratings-static');
      if (!row) {
        // The when-added view renders the static row as a SIBLING of the card
        // inside the game's column, not under it, so the descendant lookup
        // above misses and the site's floored % width stays visible (.25
        // under-fills, .75 over-fills against the real glyph row). Paint the
        // column's row instead, but only when it resolves to THIS game.
        const col = card.closest('.col-cus-user-games');
        const sib = col ? col.querySelector('.star-ratings-static') : null;
        if (sib && col) {
          const ids = new Set([...col.querySelectorAll('[game_id]')].map(el => el.getAttribute('game_id')));
          if (ids.size === 1 && ids.has(gameId)) row = sib;
        }
      }
      if (row && !row.closest('.tippy-box, [data-tippy-root]')) {
        if (bgdFixStaticRow(row, stars)) {
          noteRowPaint(row, gameId, stars);
        }
      }
      // An open popper cloned from this card keeps whatever data-rating it saw
      // at show time; re-derive it now that the local quarter resolved/changed.
      refixOpenTips(card, false);
    });
    const missing = [...new Set(cards.map(c => c.getAttribute('game_id')))]
      .filter(id => !staticRowStars.has(id));
    if (!missing.length) { apply(); return; }
    // One batched read for every card not resolved yet. Re-runs on later scans
    // pick up ratings made elsewhere in this tab session — the old one-shot
    // qsRatingPatched guard went stale across Turbo navigations (user-reported:
    // sorted view / tooltip kept showing the floored value after re-rating).
    // F6: same freshness guards as fixStaticRows — per-game op sequence + epoch;
    // a submit/clear landing mid-read owns newer state and must not be clobbered.
    const ops = new Map(missing.map(id => [id, (state.get(id) || {}).opSeq || 0]));
    const epoch = interactionEpoch;
    try {
      chrome.storage.local.get(missing.map(g => starsKey(g)), items => {
        if (epoch !== interactionEpoch) { setTimeout(scan, 0); return; }
        // Race#7: a failed batch read must not cache nulls (would mark games as
        // "no stored value" and suppress repaint). Leave them unknown; retry next scan.
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) {
          console.warn(LOG, 'upgradeProfileCards batch read failed:', chrome.runtime.lastError.message);
          return;
        }
        missing.forEach(id => {
          if (((state.get(id) || {}).opSeq || 0) !== ops.get(id)) return; // newer op owns this game
          staticRowStars.set(id, validStoredStars(items ? items[starsKey(id)] : null));
        });
        apply();
      });
    } catch (_) { /* storage unavailable: server truth stands */ }
  }

  // Static rating rows on listing/sorted views (.star-ratings-static): the server
  // writes a FLOORED percentage into .stars-top's inline width (3.75 stars -> 70%),
  // so quarter precision is lost there and the fill can render thin even when the
  // value is right. Rewrite the clip width pixel-exact from our storage layer via
  // bgdFixStaticRow below. Rows inside tippy poppers are skipped here — the
  // tipMo observer further down owns those (same helper, same world).
  // v2 wave 2A: the pixel-exact clip rewrite itself now lives in
  // content/geometry.js (first file of the isolated-world content_scripts
  // array) so foreign.js can call the SAME renderer for foreign profiles.
  // This thin delegate keeps every capture call site — and the __bgdQSDebug hook —
  // behavior-identical; the geometry function is pure DOM over its arguments.
  function bgdFixStaticRow(rowEl, stars) {
    // The geometry module is a separate content script: if it failed to load (or
    // a hostile row shape makes it throw), every caller is a paint path that must
    // keep going. Report "not painted" so callers fall back to the site's render.
    try { return window.__bgdQSGeometry.fixStaticRow(rowEl, stars); }
    catch (err) { console.error(LOG, 'static row geometry failed:', err); return false; }
  }

  // Tippy rating tooltips: popper clones live in the shared page DOM, so this
  // isolated-world script fixes them too (no MAIN-world hook needed). The site's
  // onShow sets .stars-top width from data-rating as a raw percentage; re-paint
  // pixel-exact once per show and again whenever the site rewrites the style
  // (setContent can land after our first pass). Reference lookup: tippy sets
  // aria-describedby on the reference pointing at the popper id; we invert that.
  function tipRefOf(box) {
    // The site's tippy puts the popper id on the [data-tippy-root] wrapper and
    // points the reference's aria-describedby at it; the .tippy-box itself
    // carries no id there (verified live 2026-12-14: root id "tippy-1", box
    // idless). Prefer the box's own id (the test fixtures set it on the box),
    // then fall back to the containing root's id — without the fallback the
    // whole tooltip repaint path is dead on the real site and the popper keeps
    // the site's raw over-reading percentage.
    let id = box.id;
    if (!id) {
      const root = box.closest('[data-tippy-root]');
      if (root && root.id) id = root.id;
    }
    if (!id) return null;
    return [...document.querySelectorAll('[aria-describedby]')]
      .find(el => el.getAttribute('aria-describedby') === String(id)) || null;
  }
  function tipStarsOf(ref) {
    if (!ref) return null;
    const rating = parseFloat(ref.getAttribute('data-rating'));
    return Number.isFinite(rating) && rating > 0 ? rating / 2 : null;
  }
  // v2.8.56: a popper cloned from the hidden template can be measured before
  // the site lays it out (zero-width spans), so the first fixTipPopper pass
  // bails and the observer never re-fires, leaving the site's over-reading
  // percentage on the when-added hover overlay. Retry a few times on the next
  // frames until the paint sticks, bounded per box so a dead popper can't spin.
  const tipRetryCount = new WeakMap();
  function scheduleTipRetry(box) {
    const n = tipRetryCount.get(box) || 0;
    if (n >= 6) return;
    tipRetryCount.set(box, n + 1);
    requestAnimationFrame(() => { if (box.isConnected) fixTipPopper(box); });
  }
  function fixTipPopper(box) {
    // Race#18 / Surface#5: tooltips are rating displays like any other - never
    // repaint them outside surfaces we own (defense-in-depth; the gate is cheap
    // and poppers can in principle appear anywhere). v2.5.2: a foreign surface
    // is owned when the foreign surface patched the reference card itself.
    // v2.5.3 (security review MINOR): the mark alone is page-writable, so the
    // gate checks the VALUE against state the page cannot see - the client's
    // fetched map lives in this same isolated world. The mark must equal the
    // live data-rating (the wipe cycle can floor the attribute while the mark
    // stands), the map must hold the same value for this game, and the value
    // must be a valid quarter before anything is painted.
    const ref = tipRefOf(box);
    if (!ref) return false;
    const gid = ref.getAttribute('game_id');
    const row = box.querySelector('.star-ratings-static');
    if (!row) return false;
    if (!isOwnProfileSurface()) {
      const v = parseFloat(ref.dataset.qsLocalWritten);
      const cur = parseFloat(ref.getAttribute('data-rating'));
      const client = window.__bgdQS2Client;
      const map = client && typeof client.fetched === 'function' ? client.fetched() : null;
      // The when-added sorted view can leave the reference card unpatched (no
      // qsLocalWritten mark) while the fetched map still holds the exact value;
      // the tooltip must not keep the site's floored percentage there. Prefer
      // the authoritative map value so the popper repaints pixel-exact.
      const mapStars = map && gid != null ? map.get(gid) : null;
      if (Number.isFinite(mapStars) && mapStars >= 0.5 && mapStars <= 5) {
        const ok = bgdFixStaticRow(row, mapStars);
        if (!ok) scheduleTipRetry(box);
        return ok;
      }
      if (!Number.isFinite(v) || !Number.isFinite(cur) || v !== cur) return false;
      if (!map || map.get(gid) !== v / 2) return false;
      const stars = v / 2;
      if (!(stars >= 0.5 && stars <= 5)) return false; // clampQuarter contract
      const ok = bgdFixStaticRow(row, stars);
      if (!ok) scheduleTipRetry(box);
      return ok;
    }
    // Own surface: prefer the stored exact quarter over the card's floored
    // data-rating so the when-added sorted tooltip stays exact too.
    const stored = gid != null ? staticRowStars.get(gid) : null;
    const stars = (Number.isFinite(stored) && stored >= 0.5 && stored <= 5) ? stored : tipStarsOf(ref);
    if (stars == null) return false; // unrated card: keep stock rendering
    const ok = bgdFixStaticRow(row, stars);
    if (!ok) { scheduleTipRetry(box); return ok; }
    return ok;
  }
  // One shared observer for every popper (a fresh MutationObserver per box kept
  // hundreds alive on listing pages). A WeakSet marks watched boxes without an
  // attribute: Turbo restores attributes but not the observation, and the set is
  // reset on navigation so the previous document's boxes can be collected.
  const tipBoxOpts = { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] };
  let watchedTipBoxes = new Set();
  let tipBoxMo = null;
  function watchTipBox(box) {
    if (watchedTipBoxes.has(box)) return;
    watchedTipBoxes.forEach(b => { if (!b.isConnected) watchedTipBoxes.delete(b); });
    if (watchedTipBoxes.size >= 20) {
      if (tipBoxMo) tipBoxMo.disconnect();
      watchedTipBoxes.forEach(b => { if (b !== box) watchedTipBoxes.delete(b); });
    }
    watchedTipBoxes.add(box);
    if (!tipBoxMo) {
      tipBoxMo = new MutationObserver(records => {
        records.forEach(rec => {
          const box = rec.target && rec.target.nodeType === 1 && rec.target.closest
            ? rec.target.closest('.tippy-box') : null;
          if (box) fixTipPopper(box);
        });
      });
    }
    tipBoxMo.observe(box, tipBoxOpts);
  }
  function resetTipBoxWatch() {
    if (tipBoxMo) { tipBoxMo.disconnect(); tipBoxMo = null; }
    watchedTipBoxes = new Set();
  }
  // Race review NIT: an open popper is cloned from the hidden template at show
  // time and its own observer only sees mutations INSIDE the popper, so a
  // re-patch of the reference card (or a toggle-off undo) changes the card
  // without touching the open clip. The foreign surface calls this hook right after
  // it rewrites a reference card: siteLook=false re-runs the gate (exact
  // quarter while ownership holds), siteLook=true forces the site's percentage
  // look for the card's current data-rating (the undo shape).
  function refixOpenTips(ref, siteLook) {
    if (!ref || ref.nodeType !== 1) return;
    const tipId = ref.getAttribute('aria-describedby');
    if (!tipId) return;
    document.querySelectorAll('.tippy-box').forEach(box => {
      // The reference points at the popper root's id on the real site (the box
      // itself carries none); match either the box's id or its root's id.
      const root = box.closest('[data-tippy-root]');
      const boxId = box.id || (root && root.id) || null;
      if (boxId !== tipId) return;
      const row = box.querySelector('.star-ratings-static');
      if (!row) return;
      if (!siteLook && fixTipPopper(box)) return; // gate passed: exact quarter
      const cur = parseFloat(ref.getAttribute('data-rating'));
      const top = row.querySelector('.stars-top');
      const geom = window.__bgdQSGeometry;
      if (geom && typeof geom.restoreStaticRow === 'function') geom.restoreStaticRow(row);
      if (top && Number.isFinite(cur) && cur > 0) top.style.width = (cur * 10) + '%';
      // Undo the 2.6.4 fractional clip-path so the restored site width is the
      // only clip again (the exact-quarter paint had pinned the width to the
      // full glyph extent and cut with clip-path).
      if (top && top.style.clipPath) top.style.clipPath = '';
    });
  }
  window.__bgdQS2RefixTips = refixOpenTips;
  const tipMo = new MutationObserver(records => {
    records.forEach(rec => {
      for (const node of rec.addedNodes) {
        if (node.nodeType !== 1 || !node.querySelectorAll) continue;
        const boxes = [];
        if (node.classList && (node.classList.contains('tippy-box') || node.hasAttribute('data-tippy-root'))) boxes.push(node);
        boxes.push(...node.querySelectorAll('.tippy-box'));
        boxes.forEach(b => { fixTipPopper(b); watchTipBox(b); });
      }
    });
  });
  tipMo.observe(document.documentElement, { childList: true, subtree: true });

  const staticRowStars = new Map(); // gameId -> stars|null, resolved once per page
  // Game ids whose card the SITE rendered with no rating: positive deletion
  // evidence for the capture reconcile. Our own patches never add one.
  const siteZeroGames = new Set();
  const RECENT_ROW_MS = 3000;
  // row -> {at, gameId, stars}. Bounded by AGE (the old Set kept every row ever
  // painted alive for the document's lifetime and re-measured it on every scan).
  // Stamped only on the first paint and on a value change: re-stamping on every
  // scan kept every row "recent" forever, so the heal window never expired.
  const recentlyFixedRows = new Map();
  function noteRowPaint(row, gameId, stars) {
    const prev = recentlyFixedRows.get(row);
    if (prev && prev.gameId === gameId && prev.stars === stars) return;
    recentlyFixedRows.set(row, { at: Date.now(), gameId: gameId, stars: stars });
  }


  // Which game owns a .star-ratings-static row? v2 wave 2A: the resolver moved
  // to content/geometry.js together with the painter (foreign.js renders
  // foreign profile rows through the same path). This delegate keeps every capture
  // call site — and the __bgdQSDebug hook — behavior-identical.
  function rowGameId(row) {
    // Same containment as bgdFixStaticRow: resolution is a paint-path step and a
    // throw here used to abort the whole scan sweep. Unknown id = leave the row.
    try { return window.__bgdQSGeometry.rowGameId(row); }
    catch (err) { console.error(LOG, 'row game id resolution failed:', err); return null; }
  }

  // v2.8.57: a listing row can be painted before the site lays it out or before
  // the webfont glyph exists, so the first paint bails and the row keeps the
  // site's floored/over-reading width (the intermittent "doesn't apply" / "no
  // elbow" the user saw). Retry a bounded few frames per row until it sticks,
  // and re-scan when the font set finishes loading so every row re-measures
  // against the real glyph.
  const rowRetryCount = new WeakMap();
  function scheduleRowRetry(row, gameId) {
    const n = rowRetryCount.get(row) || 0;
    if (n >= 6) return;
    rowRetryCount.set(row, n + 1);
    requestAnimationFrame(() => {
      if (!row.isConnected) return;
      // The row may have been re-associated with another game in place (a
      // reused listing cell): the captured id is only a hint, so never paint it
      // when the live resolver names a different game.
      const liveId = rowGameId(row);
      const id = liveId != null && liveId !== gameId ? liveId : gameId;
      const v = staticRowStars.get(id);
      if (v != null && bgdFixStaticRow(row, v)) {
        noteRowPaint(row, id, v);
      }
    });
  }
  if (document.fonts && typeof document.fonts.addEventListener === 'function') {
    // Font metrics can change the star box width: re-measure rows and widgets
    // when a font batch settles so the pinned boxes match the real glyph.
    const fontSettled = () => { scan(); repaintOwnSurface(); };
    document.fonts.addEventListener('loadingdone', fontSettled);
    document.fonts.addEventListener('loadingerror', fontSettled);
  }

  function fixStaticRows() {
    if (!isOwnProfileSurface()) return; // never repaint other users' / community rows
    const rows = [...document.querySelectorAll('.star-ratings-static')];
    if (!rows.length) return;
    const pending = [];
    rows.forEach(row => {
      const gameId = rowGameId(row);
      if (!gameId) return;
      if (staticRowStars.has(gameId)) {
        const v = staticRowStars.get(gameId);
        // null = no stored value: leave the site's own render untouched (server
        // truth). Clearing a rating zeroes rows explicitly in clearRating().
        if (v != null && bgdFixStaticRow(row, v)) {
          noteRowPaint(row, gameId, v);
        } else if (v != null) {
          scheduleRowRetry(row, gameId);
          if (!row.dataset.qsWarned) {
            row.dataset.qsWarned = '1';
            console.warn(LOG, 'static row for game', gameId, 'has a stored value but could not be fixed (markup?)');
          }
        }
        return;
      }
      pending.push([row, gameId]);
    });
    if (!pending.length) return;
    // one storage read for every unknown row on the page (sorted views have many)
    const keys = [...new Set(pending.map(([, g]) => starsKey(g)))];
    // F6: capture per-game op sequence + global epoch BEFORE the async read. A
    // submit/clear/wipe landing mid-read owns newer state; writing these stale
    // results over it would resurrect old values (audit F6 interleavings 1-2).
    const ops = new Map(pending.map(([, gameId]) => [gameId, (state.get(gameId) || {}).opSeq || 0]));
    const epoch = interactionEpoch;
    try {
      chrome.storage.local.get(keys, items => {
        if (epoch !== interactionEpoch) { setTimeout(scan, 0); return; } // state changed mid-read; retry via scan
        // Race#7: a failed batch read must NOT cache nulls — that would mark the
        // games as "no stored value" and suppress repaint until an unrelated
        // mutation. Leave them unknown so the next scan retries.
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) {
          console.warn(LOG, 'fixStaticRows batch read failed:', chrome.runtime.lastError.message);
          return;
        }
        pending.forEach(([row, gameId]) => {
          if (!row.isConnected || rowGameId(row) !== gameId) return; // DOM moved under us
          if (((state.get(gameId) || {}).opSeq || 0) !== ops.get(gameId)) return; // newer op owns this game
          const raw = items ? items[starsKey(gameId)] : null;
          const stars = validStoredStars(raw);
          staticRowStars.set(gameId, stars);
          if (stars != null && bgdFixStaticRow(row, stars)) {
            noteRowPaint(row, gameId, stars);
          } else if (stars != null) scheduleRowRetry(row, gameId);
        });
      });
    } catch (_) { /* storage unavailable: leave server truth */ }
  }

  // Self-heal: px clip widths are measured against live layout — a row painted
  // before fonts settle or after a Turbo re-render can be stale. Re-measure rows
  // we touched in the last few seconds on every scan (bounded, idempotent: no
  // writes when geometry is unchanged).
  function healRecentRows() {
    if (!recentlyFixedRows.size) return;
    // Race v1.3.15 (Surface NEW-2): same own-surface rule as every other row painter
    // (defense-in-depth; entries only enter the set via gated callers).
    if (!isOwnProfileSurface()) return;
    const cutoff = Date.now() - RECENT_ROW_MS;
    for (const [row, rec] of recentlyFixedRows) {
      if (!row.isConnected || rec.at < cutoff) { recentlyFixedRows.delete(row); continue; }
      const gameId = rowGameId(row);
      const v = gameId != null ? staticRowStars.get(gameId) : null;
      if (v == null) continue;
      bgdFixStaticRow(row, v);
    }
  }

  const reportedGroups = new Set(); // gameIds the fallback scanner decided to skip (diagnostics)

  // Surface NEW-1 (v1.3.15): the site owns the POST for modal/log-editor submissions,
  // so we never see the created game_log_id in a response. Once the log is hydrated the
  // site renders <button id="delete_rating_<gid>" game_log_id="<id>">; adopt that id for
  // any game whose rating is checked server-side but whose id we never captured.
  // Without it, clear falls back to local-only reconciliation and the rating
  // resurrects after reload. Only fills a missing/invalid id, never replaces a valid one.
  // v1.3.17 (surface NEW-1): ids this session proved DEAD (deleted or 404). After a
  // clear the site's delete button can linger with the superseded id; re-adopting it
  // would make a later clear DELETE a dead id and leave the live log (surface NEW-2).
  const deadLogIds = new Map(); // gameId -> Set<id>
  function markLogIdDead(gameId, id) {
    if (id == null) return;
    let set = deadLogIds.get(gameId);
    if (!set) { set = new Set(); deadLogIds.set(gameId, set); }
    set.add(String(id));
  }
  function adoptSiteLogId(gameId) {
    // v1.3.20 (surface N-1): adoption writes per-game state, and state outlives
    // Turbo navigations. On another user's profile the site renders THEIR delete
    // buttons for the same game ids, so an ungated adopt could overwrite the
    // viewer's log id with a foreign one (cross-user contamination feeding the
    // clear/resurrect chain).
    // v1.3.21 (surface NF-1): the clone-presence escape hatch was context-blind
    // (a foreign user's game page also hosts an upgraded clone). Never adopt on
    // a /u/ page that is not ours; elsewhere (game pages, search) the rendered
    // delete control belongs to the viewer's own rating context.
    if (!isOwnProfileSurface() && /^\/u\//.test(location.pathname)) return false;
    const btn = document.getElementById('delete_rating_' + gameId);
    const id = btn && btn.getAttribute('game_log_id');
    if (!id || !/^\d+$/.test(String(id))) return false;
    const s = state.get(gameId);
    if (!s) return false;
    // Surface v1.3.16 (H1): only adopt for a game that currently HOLDS a rating.
    // After a clear the server-side residue (checked radio, delete button) can
    // linger until reload; re-adopting then would resurrect a stale id that later
    // blocks adoption of a genuinely new log or DELETEs a superseded one.
    if (!(s.stars > 0)) return false;
    // v1.3.17 (surface NEW-2): never re-adopt an id we already proved dead.
    const dead = deadLogIds.get(gameId);
    if (dead && dead.has(String(id))) return false;
    if (s.logId != null && /^\d+$/.test(String(s.logId))) {
      // v1.3.18 (surface NEW-M1): a DIFFERENT rendered id means the site now
      // exposes a newer log for this game (modal re-rate). Keeping the old id
      // makes a later clear DELETE a superseded id (404 -> treated as cleared)
      // while the live log survives -> the rating resurrects after reload.
      // Never replace while a mutation is in flight (it may be about to persist
      // its own captured id); same id needs no work.
      if (String(id) === String(s.logId) || s.busy) return false;
      console.log(LOG, 'replacing superseded log id for game', gameId, ':', s.logId, '->', id);
    }
    s.logId = String(id);
    storageSet(logKey(gameId), s.logId);
    // v1.3.17 (race N3): data-qs-log is the MAIN-world bridge's only source for
    // this id — a silently changed s.logId would leave .state.get() stale.
    // v1.3.24 (surface NEW-3/NEW-4): rendering is best-effort here. The id is
    // already committed to memory + storage; a render throw must not turn a
    // successful adoption into a caller exception with partial state.
    try { renderAll(gameId); } catch (err) { console.error(LOG, 'adopt render failed:', err); }
    console.log(LOG, 'adopted site log id for game', gameId, '->', s.logId);
    return true;
  }
  // v1.3.17 (surface NEW-1): scan the site's RENDERED delete controls, not the
  // checked radios. The modal's own radios (name rating_modal, no star-radio
  // class) can never match `input.star-radio:checked`, so a first-ever rating
  // made through the log modal had no post-save adoption trigger at all.
  function adoptRenderedLogIds() {
    document.querySelectorAll('.cancel-rating[id^="delete_rating_"]').forEach(btn => {
      const gid = btn.id.slice('delete_rating_'.length);
      if (!/^\d+$/.test(gid)) return;
      // v1.3.24 (surface NEW-4): one bad target must not abort the rest of the scan.
      try { adoptSiteLogId(gid); } catch (err) { console.error(LOG, 'adoption failed for game', gid, err); }
    });
  }

  /* ---------------- native sort refinement (v1.6.0) ---------------- */
  // The vision: no added UI anywhere. The site's own sort control stays the only
  // control; when it sorts by user rating we make the LOADED order quarter-aware.
  // CSS `order` only: the DOM is never reordered, so pagination and the site's
  // links keep working.
  const exactStars = new Map(); // gameId -> best-known stars for the loaded page
  let exactKey = '';
  let sortReqSeq = 0; // v1.6.2: monotonic request id for the async exact-value read
  // A local rating change must re-resolve AND re-apply the order.
  // v2.6.8 gap 1: the storage.onChanged registration is a direct chrome.*
  // access; guard it so a dead context does not throw at script execution.
  // v2.6.8 gap 1: addListener can throw on a dead context despite the
  // existence check, so contain both registrations below.
  try {
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      let starsTouched = false;
      for (const k of Object.keys(changes)) {
        if (!k.startsWith('bgd_qs_stars_')) continue;
        // v2.8.51: a pull from another device lands here. Apply the new value
        // to the in-memory state and repaint the open widget so the page
        // follows the other device without a reload. The trailing numeric run
        // is the game id, for scoped and legacy unscoped keys alike.
        const m = /_(\d+)$/.exec(k);
        if (!m) continue;
        const gid = m[1];
        // Only the CURRENT account's exact key may touch state, caches or the
        // paint. A prefix test alone also accepts another account's key
        // (bgd_qs_stars_<other>_<gid>) and a name that merely starts with this
        // account's (bgd_qs_stars_alice_bob_123); the one-time migration's
        // removal of an unscoped key arrives with newValue undefined and must
        // not zero an open widget either.
        if (k !== starsKey(gid)) continue;
        starsTouched = true;
        const s = state.get(gid);
        if (!s || s.busy) continue; // no widget here, or a local op owns the value
        const raw = changes[k].newValue;
        const next = raw === undefined || raw === null ? 0 : validStoredStars(raw);
        if (next === null || s.stars === next) continue;
        s.stars = next;
        renderAll(gid);
      }
      if (starsTouched) {
        exactKey = '';
        personalRatingsDone = false; // re-apply the histogram tooltips too
        filterExactKey = ''; // v1.9.1: the rating-page filter cache is stale too
        filterExactStars.clear();
        filterBinFallback.clear();
        sortReqSeq++; // v1.9.3: invalidate in-flight reads, not just the caches
        filterReqSeq++;
        interactionEpoch++; // M1: generation token so in-flight fixStaticRows/refinePersonalRatings reads bail on stale values
        writeBoundaryEpoch++; // M1: same gate for any write-path in-flight work
        staticRowStars.clear(); // v1.9.5: resolved rows are stale after a rating change
        scan(); // v1.6.2: invalidation alone left the visual order stale
      }
    });
    // v2.6 spike: adopt the current name's alias from the event payload (no
    // read). This is what lets an open tab follow a bind made elsewhere without
    // a (signedIn, username) pair change or a reload; a removal falls back.
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      const name = selfUsername();
      const key = name ? nameScopeKey(name) : '';
      if (!key || !Object.prototype.hasOwnProperty.call(changes, key)) return;
      scopeAliasEpoch++; // supersede any in-flight read: the event payload is newer
      scopeAliasKey = key;
      scopeAlias = normalizeScopeAlias(key, changes[key].newValue);
      scopeAliasReadAt = Date.now();
      applyScopeAlias();
    });
  }
  } catch (_) { /* dead context: no storage listener this page */ }

  // v2.8.51: page-load sync. Ask the worker for an immediate pull+drain once
  // per document, so a freshly opened or refreshed page shows the newest
  // values from the other device instead of waiting for the periodic alarm.
  // Fire-and-forget; the engine's pull guard collapses concurrent pulls.
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
      chrome.runtime.sendMessage({ type: 'bgd_qs2_pullnow' }, () => { void chrome.runtime.lastError; });
    }
  } catch (_) { /* extension context gone (reload/update) */ }

  function collectionScope() {
    return isOwnProfileSurface() && /^\/u\/[^/]+\/games(\/|$)/.test(location.pathname);
  }

  // v2.5.0: the quarter-aware sort also refines the site's rating sort on a
  // FOREIGN user's collection view (/u/<other>/games/.../by/user-rating...).
  // The exact values come from the foreign surface's published show-others map
  // (window.__bgdQS2Profile); rows without an exact value fall back to the
  // server-rendered value, exactly like the own-profile path falls back from
  // storage to the server value. When no published map matches this page the
  // site's own order stands untouched (v2.5.1). The bare foreign profile
  // (/u/<other>/ without /games) carries no path-level sort state and stays
  // untouched. `own` is the caller's already-computed own-scope answer, passed
  // so the gate does not re-run the anchor scan every refine; the debug probe
  // calls it bare and gets the self-evaluation.
  function foreignCollectionScope(own) {
    if (own === undefined) own = isOwnProfileSurface();
    if (own) return false;
    return /^\/u\/[^/]+\/games(\/|$)/.test(location.pathname);
  }


  // v1.8.2: on bare sorted views there is no [data-rating]; derive the server
  // half-star from the row's own rendered width (%), else its rating link.
  // Shared by the sort and rating-page refinements.
  function gidOfCol(col) {
    const card = col.querySelector('.user-rating[game_id]') || col.querySelector('[game_id]');
    if (card) return card.getAttribute('game_id');
    const row = col.querySelector('.star-ratings-static');
    return row ? rowGameId(row) : null;
  }
  function serverStarsOf(col) {
    // v1.9.4: prefer the value preserved before our own patching touched it.
    const preserved = col.querySelector('[data-qs-server-rating]');
    if (preserved) return (parseFloat(preserved.getAttribute('data-qs-server-rating')) || 0) / 2;
    const rated = col.querySelector('[data-rating]');
    if (rated) return (parseFloat(rated.getAttribute('data-rating')) || 0) / 2;
    const top = col.querySelector('.star-ratings-static .stars-top');
    const width = top && top.style.width;
    if (width && /%$/.test(width)) return parseFloat(width) / 20; // width% = stars/5*100
    const link = col.querySelector('a[href*="rating:"]');
    const lm = link && /rating:(\d+)/.exec(link.getAttribute('href'));
    return lm ? parseInt(lm[1], 10) / 2 : 0;
  }

  function refineNativeSort() {
    const ownScope = collectionScope();
    const foreignScope = !ownScope && foreignCollectionScope(ownScope);
    if (!ownScope && !foreignScope) {
      // v1.6.2: clear any order we left behind (retained-DOM navigation), so it
      // can never reorder another user's or another page's collection.
      document.querySelectorAll('.col-cus-user-games').forEach(c => { c.style.order = ''; });
      return;
    }
    const cols = [...document.querySelectorAll('#user_games .col-cus-user-games')];
    // The site's sort lives in the path: /by/user-rating/ or /by/user-rating:asc/
    const m = /\/by\/user-rating(:([a-z]+))?(\/|$)/.exec(location.pathname);
    const sortingByRating = !!m;
    if (!sortingByRating || !cols.length) {
      cols.forEach(c => { c.style.order = ''; });
      return;
    }
    let asc = !!(m && m[2] === 'asc');
    if (!m[2] || (m[2] !== 'asc' && m[2] !== 'desc')) {
      // Direction not (usably) in the path: the button shows the CURRENT
      // direction in data-tippy-content and links to the OPPOSITE one in its href.
      const btn = document.getElementById('sort-direction-btn');
      if (btn) {
        const tip = (btn.getAttribute('data-tippy-content') || '').toLowerCase();
        const href = (btn.getAttribute('href') || '').toLowerCase();
        if (tip.includes('asc')) asc = true;
        else if (tip.includes('desc')) asc = false;
        else if (href.includes('user-rating:asc')) asc = false; // toggles to asc => now desc
        else if (href.includes('user-rating:desc')) asc = true;
      }
    }
    // Sorted views render bare static rows inside the columns (no .user-rating).
    const sortKey = () => cols.map(c => {
      const gid = gidOfCol(c);
      return gid + ':' + serverStarsOf(c);
    }).join(',');
    const apply = () => {
      const ranked = cols.map((col, i) => {
        const gid = gidOfCol(col);
        const v = gid != null ? exactStars.get(gid) : null;
        return { col, i, v: v == null ? null : v };
      }).sort((a, b) => {
        // Unrated games always sort last, in either direction.
        if (a.v == null && b.v == null) return a.i - b.i;
        if (a.v == null) return 1;
        if (b.v == null) return -1;
        const d = asc ? a.v - b.v : b.v - a.v;
        return d !== 0 ? d : a.i - b.i; // stable ties keep the server order
      });
      ranked.forEach((x, k) => { x.col.style.order = String(k); });
    };
    if (foreignScope) {
      // v2.5.0: foreign collection view. Exact values come from the foreign surface's
      // published show-others map - synchronous, no storage read. The published
      // username must match this page's /u/<name> segment (pageUserOf is the one
      // decoder both scripts use), and the publish version participates in the
      // cache key so a refreshed map re-orders even when the rows did not change.
      const v2 = window.__bgdQS2Profile;
      const pageUser = pageUserOf();
      const match = !!(v2 && pageUser != null && v2.username === pageUser && v2.ratings instanceof Map);
      // v2.5.1: ordering authority exists only when at least one row on this
      // page resolves to an exact value in the published map. An empty map
      // (share-off target shaped ok:true with zero ratings, nobody shared
      // anything) or a map with no overlap with the visible rows carries no
      // exact value to justify moving the site's rows.
      let hasExact = false;
      if (match) {
        for (const col of cols) {
          const gid = gidOfCol(col);
          if (gid != null && v2.ratings.has(gid)) { hasExact = true; break; }
        }
      }
      if (!match || !hasExact) {
        // v2.5.1 (sign-off round): no exact-value authority for this page -
        // the site's own order stands. Clear any order a previous map left
        // behind and never re-rank without exact values to justify moving the
        // site's rows: the server-value re-rank wrote inline order on every
        // column for no benefit and could scramble the site order when the
        // direction heuristic misreads, and on the site's bare sorted views it
        // read a clip width the paint had already overwritten in pixels.
        cols.forEach(c => { c.style.order = ''; });
        exactKey = '';
        return;
      }
      const fkey = sortKey() + '|v2' + v2.version;
      if (fkey === exactKey) { apply(); return; }
      exactKey = fkey;
      exactStars.clear();
      cols.forEach(col => {
        const gid = gidOfCol(col);
        if (gid == null) return;
        const fv = v2.ratings.get(gid);
        // Security review NIT: defense in depth - the producer clamps every
        // value to a valid quarter before publishing, but the sort never
        // trusts foreign data blindly: a non-finite or out-of-range value is
        // treated as "no exact value".
        const exact = (typeof fv === 'number' && Number.isFinite(fv) && fv >= 0.5 && fv <= 5) ? fv : null;
        const sv = serverStarsOf(col);
        exactStars.set(gid, exact != null ? exact : (sv > 0 ? sv : null));
      });
      apply();
      return;
    }
    const key = sortKey();
    if (key === exactKey) { apply(); return; }
    // v1.6.2: guard the async read (stale callbacks must not repopulate the cache
    // for an old page; a newer request owns it).
    const req = ++sortReqSeq;
    const ids = cols.map(gidOfCol).filter(Boolean);
    // v2.6.8 gap 1: the batch read is a direct chrome.* call; contain the sync
    // call so a dead context does not throw out of the IIFE.
    try {
      chrome.storage.local.get(ids.map(starsKey), items => {
        if (req !== sortReqSeq) return; // a newer read was issued
        if (!collectionScope()) return; // navigated away
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) return; // retry on a later scan
        exactKey = key;
        exactStars.clear();
        cols.forEach(col => {
          const gid = gidOfCol(col);
          if (gid == null) return;
          const lv = validStoredStars(items ? items[starsKey(gid)] : null);
          const sv = serverStarsOf(col);
          exactStars.set(gid, lv != null ? lv : (sv > 0 ? sv : null));
        });
        apply();
      });
    } catch (_) { /* storage unavailable: no exact values this pass */ }
  }

  /* ---------------- native rating-page refinement (v1.9.0) ---------------- */  // The site's rating filter is server-side and exact on the FLOORED value, and
  // its range token is ignored by the server (both verified live). Without added
  // UI, the only quarter-capable request is an existing quarter bar click plus
  // local exact values: the click records the intended exact value, and on the
  // resulting /rating:N/ page cards that are not exactly that value are hidden.
  // A plain /rating:N/ navigation means the half-star N/2. Hide-only: the server
  // page can omit a quarter match whose floor is outside N, which cannot be
  // recovered client-side.
  const FILTER_INTENT_KEY = 'bgd_qs_filter_intent';
  // v1.13.23: the rating URL this tab last refined, so leaving the page retires
  // only THAT page's applied record (the applied slot is shared).
  const LAST_REFINED_KEY = 'bgd_qs_filter_last';
  let filterExactKey = '';
  let filterReqSeq = 0;
  let filterIntended = null; // resolved exact request for this page load (one-shot intent)
  // A sort change is a SOFT navigation in the same document whose URL drops
  // ?qs, while a fresh visit is a new document. Remember the last resolved
  // quarter under a per-document id: the refinement may revive it only in
  // this same document (sort change), never on a fresh navigation/reload.
  const QS_DOC_ID = String(Date.now()) + '.' + String((Math.random() || 0.5)).slice(2);
  const LAST_QUARTER_KEY = 'bgd_qs_filter_last_quarter';
  function rememberLastQuarter(N, value) {
    try {
      sessionStorage.setItem(LAST_QUARTER_KEY, JSON.stringify({
        N, value, doc: QS_DOC_ID,
        scope: location.pathname.split('/').slice(0, 4).join('/'),
        at: Date.now(),
      }));
    } catch (_) {}
  }
  function recallLastQuarter(N) {
    try {
      const j = JSON.parse(sessionStorage.getItem(LAST_QUARTER_KEY) || 'null');
      if (!j || j.doc !== QS_DOC_ID || j.N !== N) return null;
      if (j.scope !== location.pathname.split('/').slice(0, 4).join('/')) return null;
      if (!(Date.now() - (j.at || 0) < 5 * 60 * 1000)) return null;
      const v = validStoredStars(j.value);
      return v != null && Math.floor(v * 2) === N && Math.abs(v * 2 - N) > 1e-9 ? v : null;
    } catch (_) { return null; }
  }
  // A half-star resolution retires the remembered quarter for this bin: the
  // user just chose the half-star floor, so a stale quarter must not revive on
  // a later sort change in the same document (user report: filter 0.75 then
  // 0.5, the 0.75 stuck).
  function forgetLastQuarter(N) {
    try {
      const j = JSON.parse(sessionStorage.getItem(LAST_QUARTER_KEY) || 'null');
      if (!j || j.doc !== QS_DOC_ID || j.N !== N) return;
      if (j.scope !== location.pathname.split('/').slice(0, 4).join('/')) return;
      sessionStorage.removeItem(LAST_QUARTER_KEY);
    } catch (_) {}
  }
  let filterClearedKey = ''; // v1.13.6: URL the user explicitly cleared - do not re-default it
  const filterExactStars = new Map();
  // gids whose filter value is the SERVER-rendered one (no published exact
  // quarter): apply() compares those at half-star BIN level, not exact quarter.
  const filterBinFallback = new Set();

  function setFilterIntent(v, bin) {
    try {
      sessionStorage.setItem(FILTER_INTENT_KEY, JSON.stringify({
        value: v,
        // the bin the native control will actually submit (defaults to the floor)
        bin: bin != null ? bin : Math.floor(v * 2),
        at: Date.now(),
      }));
    } catch (_) {}
  }
  function readFilterIntent() {
    try {
      // a logged-out page disproves any remembered account state (v1.13.6)
      if (document.body && document.body.dataset.authenticated === 'false') { clearFilterIntent(); return null; }
      const j = JSON.parse(sessionStorage.getItem(FILTER_INTENT_KEY) || 'null');
      if (!j) return null;
      // expired OR future-dated (clock skew) -> invalid, drop it (v1.10.2)
      if (!(Date.now() - (j.at || 0) < 10 * 60 * 1000) || (j.at || 0) > Date.now()) { clearFilterIntent(); return null; }
      return j;
    } catch (_) { return null; }
  }
  function clearFilterIntent() { try { sessionStorage.removeItem(FILTER_INTENT_KEY); } catch (_) {} }

  // v1.11.8: the exact filter that was APPLIED for a URL survives reloads
  // (F5 must not silently swap the quarter view for the half-star default).
  // v1.13.25: it is a per-URL MAP, not one shared slot - clearing page A can no
  // longer touch page B's record at all, which removes the whole scoping class.
  const APPLIED_INTENT_KEY = 'bgd_qs_filter_applied';
  const APPLIED_TTL = 30 * 60 * 1000;
  function readAppliedMap() {
    try {
      const raw = JSON.parse(sessionStorage.getItem(APPLIED_INTENT_KEY) || 'null');
      if (!raw || typeof raw !== 'object') return {};
      // migrate the pre-1.13.25 single-slot shape {url, value, at}
      if (typeof raw.url === 'string') {
        return (Date.now() - (raw.at || 0) < APPLIED_TTL) ? { [raw.url]: { value: raw.value, at: raw.at } } : {};
      }
      const out = {};
      Object.keys(raw).forEach(k => {
        const e = raw[k];
        if (!e || typeof e !== 'object') return;
        if (!(Date.now() - (e.at || 0) < APPLIED_TTL)) return; // TTL = pruning, not semantics
        out[k] = { value: e.value, at: e.at };
      });
      return out;
    } catch (_) { return {}; }
  }
  function writeAppliedMap(map) {
    try {
      // v1.13.26: TTL ownership lives here - never persist an expired entry, and
      // drop the key entirely when nothing live remains.
      const now = Date.now();
      const live = {};
      Object.keys(map).forEach(k => {
        const e = map[k];
        if (e && typeof e === 'object' && now - (e.at || 0) < APPLIED_TTL) live[k] = e;
      });
      if (!Object.keys(live).length) sessionStorage.removeItem(APPLIED_INTENT_KEY);
      else sessionStorage.setItem(APPLIED_INTENT_KEY, JSON.stringify(live));
    } catch (_) {}
  }
  function setAppliedFilter(url, value) {
    const map = readAppliedMap();
    const key = String(url);
    // v1.13.4: only write when the record actually changes - rewriting on
    // every scan slid its 30-minute window indefinitely.
    if (map[key] && map[key].value === value) return;
    map[key] = { value, at: Date.now() };
    writeAppliedMap(map);
  }
  function readAppliedFilter() {
    const map = readAppliedMap();
    // Exact URL on purpose: a record written for /rating:7/?qs=3.75 must not
    // narrow a plain /rating:7/ visit (the v1.13.5 rule; the filter review
    // explicitly confirmed this must stay exact).
    const exact = map[location.pathname + location.search];
    return exact ? validStoredStars(exact.value) : null;
  }
  // v1.13.23: one normalized comparison for every applied-record check: the
  // record always carries the ?qs URL it was written for, so ?qs is removed and
  // the remaining query is sorted before comparing.
  function normUrl(u) {
    try {
      const x = new URL(u, location.origin);
      x.searchParams.delete('qs');
      x.searchParams.sort();
      return x.pathname + x.search;
    } catch (_) { return String(u || ''); }
  }
  function clearAppliedFilterFor(url) {
    const map = readAppliedMap();
    let changed = false;
    Object.keys(map).forEach(k => {
      if (normUrl(k) !== normUrl(url)) return;
      delete map[k];
      changed = true;
    });
    if (changed) writeAppliedMap(map);
  }
  // v1.13.19/20/23: the honoured-clear branch runs on the CLEANED URL; forget
  // this page's exact filter only, never another page's record.
  function clearAppliedFilterForUrl() {
    clearAppliedFilterFor(location.pathname + location.search);
  }

  // v1.13.8: ONE strict parser for ?qs, shared by the refinement and the picker seed.
  function parseQs() {
    try {
      const raw = new URLSearchParams(location.search).get('qs');
      if (raw == null) return null;
      if (!/^\d+(\.\d+)?$/.test(raw)) return { raw, value: null };
      return { raw, value: validStoredStars(Number(raw)) };
    } catch (_) { return null; }
  }

  function setClearedFilter(url) { try { sessionStorage.setItem('bgd_qs_filter_cleared', url); } catch (_) {} }
  function readClearedFilter() { try { return sessionStorage.getItem('bgd_qs_filter_cleared') || ''; } catch (_) { return ''; } }
  function clearClearedFilter() { try { sessionStorage.removeItem('bgd_qs_filter_cleared'); } catch (_) {} }

  function refineNativeRatingPage() {
    const cols = [...document.querySelectorAll('#user_games .col-cus-user-games')];
    // v1.13.31 (user): the site's own count ("Showing N games with") must not
    // keep counting the cards the exact filter hides. Only the existing text is
    // changed; the original is stored and put back when the filter is left.
    // Only the count paragraph that belongs to THIS grid is rewritten: matching
    // every "Showing N games" subtitle on the page let an unrelated list's count
    // follow our filter. The first pass tags the candidate closest to #user_games;
    // later passes reuse the tag (and re-pick only if the site re-rendered it).
    const showingCounts = () => {
      const tagged = [...document.querySelectorAll('p.subtitle-text[data-qs-count]')]
        .filter(el => el.isConnected && !el.closest('.modal'));
      if (tagged.length) return tagged;
      const grid = document.getElementById('user_games');
      if (!grid) return [];
      const commonDepth = el => {
        let d = 0;
        for (let n = el; n; n = n.parentElement, d++) if (n.contains(grid)) return d;
        return -1;
      };
      let best = null, bestDepth = Infinity;
      [...document.querySelectorAll('p.subtitle-text')]
        .filter(el => !el.closest('.modal') && /Showing\s+\d+\s+games?/i.test(el.textContent || ''))
        .forEach(el => {
          const d = commonDepth(el);
          if (d >= 0 && d < bestDepth) { bestDepth = d; best = el; }
        });
      if (!best) return [];
      best.dataset.qsCount = '1';
      return [best];
    };
    const updateShowingCount = () => {
      const hidden = document.querySelectorAll('#user_games .col-cus-user-games[data-qs-rating-hidden]').length;
      showingCounts().forEach(el => {
        const shown = el.textContent;
        // v1.13.34: track the last SEEN text on every pass (not only on write), so a
        // site rewrite is adopted even when nothing was hidden yet.
        if (el.dataset.qsLastCount != null && shown !== el.dataset.qsLastCount) el.dataset.qsOrigCount = shown;
        if (el.dataset.qsOrigCount == null) el.dataset.qsOrigCount = shown;
        const orig = el.dataset.qsOrigCount;
        const n = parseInt((orig.match(/\d+/) || ['0'])[0], 10);
        // v1.13.32: write only on change - textContent assignment always queues a
        // childList mutation, which would retrigger scan() through the document
        // observer forever (one full scan per frame).
        // v1.13.38 (user): rewrite the noun along with the number - the site bakes
        // singular/plural around its own count, so subtracting hidden cards left
        // "Showing 1 games" and, from the site's singular, "0 game".
        const shownN = Math.max(0, n - hidden);
        let next = orig.replace(/(Showing\s+)(\d+)(\s+)(games?)\b/i, (m0, pre, num, sep, word) => {
          const noun = shownN === 1 ? 'game' : 'games';
          return pre + shownN + sep + (/^[A-Z]/.test(word) ? noun[0].toUpperCase() + noun.slice(1) : noun);
        });
        // unknown noun shape: still subtract (the old number-only rewrite)
        if (next === orig && shownN !== n) next = orig.replace(/\d+/, String(shownN));
        if (shown !== next) el.textContent = next;
        el.dataset.qsLastCount = next;
      });
    };
    const restoreShowingCount = () => {
      document.querySelectorAll('[data-qs-orig-count]').forEach(el => {
        // v1.13.33/34: only put the original back if our text is still displayed
        if (el.dataset.qsLastCount != null && el.textContent === el.dataset.qsLastCount) el.textContent = el.dataset.qsOrigCount;
        delete el.dataset.qsOrigCount;
        delete el.dataset.qsLastCount;
      });
    };
    // v1.9.2: restore DOCUMENT-wide (a retained/morphed node may have left
    // #user_games) and preserve any inline display the site had set.
    const restore = () => {
      document.querySelectorAll('[data-qs-rating-hidden]').forEach(c => {
        c.style.display = c.dataset.qsPrevDisplay || '';
        delete c.dataset.qsRatingHidden;
        delete c.dataset.qsPrevDisplay;
      });
      // v1.11.2 (caught by the new suite section): the native empty state must go too.
      const msg = document.querySelector('[data-qs-empty]');
      if (msg) msg.remove();
      const grid = document.getElementById('user_games');
      if (grid && grid.style.display === 'none') grid.style.display = '';
      restoreShowingCount();
    };
    // v2.5.11: the rating filter also refines a FOREIGN user's collection view
    // (/u/<other>/games/<tab>/by/<sort>/rating:N/): the user caught it not
    // hiding the games that should not be there on other people's pages. The
    // exact quarters there come from the foreign surface's published show-others map
    // (window.__bgdQS2Profile), the same source the foreign sort branch reads.
    const m = (collectionScope() || foreignCollectionScope()) ? /(?:^|[;/])rating:(\d+)(?::[a-z]+)?(?:[;/]|$)/.exec(location.pathname) : null;
    if (!m) {
      restore();
      filterIntended = null;
      // v1.13.5: leaving the rating page (native chip ×, site cancel, back...)
      // retires the applied record so a later plain visit is not narrowed.
      // v1.13.23: only the record of the rating page THIS tab was on.
      // v1.13.25: with no marker there is nothing to attribute - leave the
      // per-URL map alone (it is TTL-pruned) instead of clearing every entry.
      try {
        const map = readAppliedMap();
        const last = sessionStorage.getItem(LAST_REFINED_KEY);
        const keys = last
          ? Object.keys(map).filter(k => /\/rating:/.test(k) && normUrl(k) === normUrl(last))
          : [];
        if (keys.length) {
          keys.forEach(k => { delete map[k]; });
          writeAppliedMap(map);
          sessionStorage.removeItem(LAST_REFINED_KEY);
        }
      } catch (_) {}
      return;
    }
    try { sessionStorage.setItem(LAST_REFINED_KEY, location.pathname + location.search); } catch (_) {}
    // Still on a rating page but the grid is momentarily empty (Turbo morph /
    // pagination): keep the resolved intent (v1.10.2).
    if (!cols.length) return;
    const N = parseInt(m[1], 10);
    // v1.13.7: install the native-cancel hook on EVERY rating-page entry, not
    // only after a picker click (URL-loaded quarter state needs it too).
    const pickerField = document.querySelector('.star-rating-field.rating-filter') ||
      [...document.querySelectorAll('.star-rating-field')].find(f => f.querySelector('input[name="filters[rating]"]'));
    if (pickerField) hookNativeCancel(pickerField.querySelector('.cancel-rating'));
    const here = location.pathname + location.search;
    // v1.13.6: an explicit clear means "remove the filter", like the native
    // cancel - it must not be reinterpreted as the half-star default.
    const pendingNow = readFilterIntent();
    const urlNow = (() => {
      const p = parseQs();
      if (!p || p.value == null) return null;
      return Math.floor(p.value * 2) === N ? p.value : null; // same bin as urlQs (v1.13.12)
    })();
    // v1.13.11: the durable record is for a RELOAD of the same URL (or back/
    // forward), never for a fresh navigation to it.
    const navType = (() => { try { return (performance.getEntriesByType('navigation')[0] || {}).type || 'navigate'; } catch (_) { return 'navigate'; } })();
    const clearedHere = filterClearedKey === here ||
      ((navType === 'reload' || navType === 'back_forward') && readClearedFilter() === here);
    if (clearedHere) {
      // v1.13.8/1.13.11: only a USABLE same-bin pick (or a URL quarter) lifts it.
      if ((pendingNow && pendingNow.bin === N && validStoredStars(pendingNow.value) != null && !(pendingNow.at > Date.now())) || urlNow != null) {
        filterClearedKey = '';
        clearClearedFilter();
      } else {
        filterIntended = null;
        filterExactKey = '';
        filterExactStars.clear();
        filterBinFallback.clear();
        clearAppliedFilterForUrl(); // v1.13.19/20: URL-scoped (the record carries ?qs)
        restore();
        return;
      }
    } else if (readClearedFilter() === here) {
      // v1.13.12: a FRESH navigation to a URL with a stale cleared record is not
      // treated as cleared - retire the record so a later reload is not poisoned.
      clearClearedFilter();
    }
    // Resolve once per N, but a FRESH pending intent always re-resolves (v1.9.3:
    // a later click in the same bin must not be ignored), and leaving the rating
    // page retires the resolved value so a later plain visit is not re-filtered.
    // v1.13.0: a quarter carried in the URL (?qs=3.75) is first-class state -
    // it survives reload and back/forward without any consumption bookkeeping.
    const urlQs = (() => {
      try {
        const parsed = parseQs();
        if (!parsed) return null;
        const q = parsed.value;
        const ok = q != null && Math.floor(q * 2) === N;
        if (!ok) {
          // a qs we cannot honour must not stay in the address bar
          const u = new URL(location.href);
          u.searchParams.delete('qs');
          history.replaceState(history.state, '', u.pathname + u.search + u.hash);
          return null;
        }
        return q;
      } catch (_) { return null; }
    })();
    const pending = readFilterIntent();
    const pendingUsable = !!(pending && validStoredStars(pending.value) != null &&
      pending.bin === N && !(pending.at > Date.now()));
    // v1.13.5/1.13.7: the URL is authoritative; a fresh picker choice re-resolves
    // and keeps the URL in sync (applyFilterQuarter writes ?qs), so a stale
    // same-bin intent can never override what the address bar says.
    if (!filterIntended || filterIntended.N !== N || pendingUsable ||
        (urlQs != null && filterIntended.value !== urlQs)) {
      const intent = pending;
      const iv = intent ? validStoredStars(intent.value) : null; // never trust raw storage
      let value = N / 2;
      // True when the request is an EXACT quarter, even one that lands on the
      // half-star landmark (4.5): a site-rendered half value can neither prove
      // nor disprove it, so the bin fallback below may not keep it visible.
      let exact = false;
      const usable = pendingUsable;
      if (urlQs != null) {
        // v1.13.6: the URL is authoritative; a stale same-bin intent must not
        // override it (a fresh picker choice already synced the URL).
        value = urlQs;
        exact = true;
        clearFilterIntent();
        setAppliedFilter(location.pathname + location.search, urlQs);
      } else if (usable) {
        value = iv;
        exact = true;
        clearFilterIntent();
        // v1.13.6: sync the address bar FIRST, then record the applied value
        // under the URL the user actually sees.
        try {
          const u = new URL(location.href);
          u.searchParams.set('qs', String(iv));
          history.replaceState(history.state, '', u.pathname + u.search + u.hash);
        } catch (_) {}
        setAppliedFilter(location.pathname + location.search, iv);
      } else {
        const applied = readAppliedFilter();
        if (applied != null) { value = applied; exact = true; }
        else {
          const lastQ = recallLastQuarter(N);
          if (lastQ != null) { value = lastQ; exact = true; }
        }
      }
      filterIntended = { N, value, exact };
      if (Math.abs(value * 2 - N) > 1e-9) rememberLastQuarter(N, value);
      else forgetLastQuarter(N); // half-star choice: retire any stale quarter
    }
    let intended = filterIntended.value;
    // Revive a remembered quarter only when there is NO fresh picker choice and
    // no ?qs: a fresh same-bin pick (pendingUsable) is the user's current intent
    // and must not be overridden by the remembered quarter (user report: change
    // the filter 0.75 -> 0.5, the 0.75 stuck and re-took the page).
    if (urlQs == null && !pendingUsable && Math.abs(intended * 2 - N) <= 1e-9) {
      const lastQ2 = recallLastQuarter(N);
      if (lastQ2 != null) { intended = lastQ2; filterIntended = { N, value: lastQ2, exact: true }; }
    }
    // A sort change navigates without ?qs, so a surviving quarter intent must
    // re-assert itself in the address bar (and the filter widget, seeded from
    // the URL earlier in this scan) or the next sort/filter action falls back
    // to the half-star bin. Only a quarter intended value is re-asserted: a
    // plain half-star page never gains a ?qs it did not ask for.
    if (intended != null && Math.floor(intended * 2) === N && Math.abs(intended * 2 - N) > 1e-9) {
      const pqNow = parseQs();
      if (!pqNow || pqNow.value !== intended) {
        try {
          const u = new URL(location.href);
          u.searchParams.set('qs', String(intended));
          history.replaceState(history.state, '', u.pathname + u.search + u.hash);
          setAppliedFilter(location.pathname + location.search, intended);
        } catch (_) {}
      }
      const fs = state.get(FILTER_WIDGET_ID);
      if (fs && fs.stars !== intended) { fs.stars = intended; renderAll(FILTER_WIDGET_ID); }
    }
    const ids = cols.map(gidOfCol).filter(Boolean);
    // v2.5.11: on a foreign page the published map's version joins the cache
    // key so a refreshed map re-applies the filter even when the grid did not
    // change (same rule as the foreign sort's cache key).
    const foreignFilter = !collectionScope() && foreignCollectionScope();
    const pubNow = foreignFilter ? window.__bgdQS2Profile : null;
    const key = cols.map(c => gidOfCol(c) + ':' + serverStarsOf(c)).join(',') +
      (foreignFilter ? '|pub:' + (pubNow ? pubNow.version : 0) : '');
    const apply = () => {
      const decisions = cols.map(col => {
        const gid = gidOfCol(col);
        const v = gid != null ? filterExactStars.get(gid) : null;
        let hide;
        if (v == null) {
          hide = false;
        } else if (gid != null && filterBinFallback.has(gid)) {
          // Server-derived value (no exact quarter known for this game). The
          // site floors its render to a half-star bin, so a HALF filter is
          // compared at bin level: exact comparison would hide a game whose
          // true quarter matches the intent but whose floor lands in another
          // bin (3.75 intent against a 3.5 render). Under a QUARTER filter the
          // bin proves nothing about the quarter, so a foreign page keeps only
          // games whose exact value is known to match.
          hide = foreignFilter && filterIntended && filterIntended.exact
            ? true
            : Math.floor(v * 2) !== Math.floor(intended * 2);
        } else {
          // v1.9.3: hide only on a PROVEN mismatch. An unknown value (unparseable
          // markup, unrated) stays visible, so a markup change cannot blank the page.
          hide = Math.abs(v - intended) > 1e-9;
        }
        return { col, hide };
      });
      // v1.10.3/1.10.4 (user): follow NATIVE behaviour when nothing matches. The
      // site renders an empty state paragraph in #user-games-container instead of
      // the grid; reproduce exactly that (same classes/text) and drop it again
      // when cards are shown.
      const allHidden = decisions.length > 0 && decisions.every(d => d.hide);
      decisions.forEach(({ col, hide }) => {
        if (hide) {
          if (!col.dataset.qsRatingHidden) col.dataset.qsPrevDisplay = col.style.display || '';
          col.style.display = 'none';
          col.dataset.qsRatingHidden = '1';
        } else if (col.dataset.qsRatingHidden) {
          col.style.display = col.dataset.qsPrevDisplay || '';
          delete col.dataset.qsRatingHidden;
          delete col.dataset.qsPrevDisplay;
        }
      });
      updateShowingCount();
      const container = document.getElementById('user-games-container');
      const grid = document.getElementById('user_games');
      const msg = container ? container.querySelector('[data-qs-empty]') : null;
      if (allHidden && container) {
        if (grid) grid.style.display = 'none';
        if (!msg) {
          const p = document.createElement('p');
          p.className = 'subtitle-text text-center mt-3';
          p.setAttribute('data-qs-empty', '1');
          p.textContent = 'No games found with current filters';
          container.appendChild(p);
        }
      } else {
        if (msg) msg.remove();
        if (grid && grid.style.display === 'none') grid.style.display = '';
      }
    };
    if (key === filterExactKey) { apply(); return; }
    const req = ++filterReqSeq;
    const populate = items => {
      if (req !== filterReqSeq || !(collectionScope() || foreignFilter)) return;
      filterExactKey = key;
      filterExactStars.clear();
      filterBinFallback.clear();
      // v2.5.11: foreign pages read the published show-others map for the exact
      // quarters; rows without an exact value fall back to the server-rendered
      // value, exactly like the own path falls back from storage to the server.
      const pub = foreignFilter ? window.__bgdQS2Profile : null;
      const pubOk = !!pub && pub.username === pageUserOf() && pub.ratings instanceof Map;
      // The client marks its read settled for this page user once the server
      // answer lands (publish or retire). Before that the map has simply not
      // arrived and every row must stay visible; after it, a missing exact
      // quarter means the page genuinely has none for this game.
      const pubSettled = foreignFilter && window.__bgdQS2ProfileSettled === pageUserOf();
      // Share-off and retired maps both mean "no exact quarters exist": the
      // first publishes an EMPTY map, the second publishes none at all.
      const pubEmpty = pubOk && pub.ratings.size === 0;
      cols.forEach(col => {
        const gid = gidOfCol(col);
        if (gid == null) return;
        const sv = serverStarsOf(col);
        let v;
        if (foreignFilter) {
          const exact = pubOk ? pub.ratings.get(gid) : null;
          if (exact != null) {
            v = exact;
          } else if (pubSettled && (pubEmpty || !pubOk) && sv > 0) {
            // The read settled with no exact quarter for this game (share-off
            // target, show-others retired, or the read failed): fall back to
            // the server-rendered value but compare it at HALF-STAR BIN level.
            // The server floor is a bin, so exact-quarter comparison would hide
            // genuinely matching games whose true quarter floors into a
            // different render (a 3.75 intent against a 3.5 floor). Bin-level
            // keeps the whole viewed bin visible and hides the rest - the
            // native rating page's own bin filtering, reproduced for pages that
            // list every game.
            v = sv;
            filterBinFallback.add(gid);
          } else if (pubOk && pubSettled && sv > 0) {
            // The published read SETTLED and the map is present: a game absent
            // from it has no shared quarter, so the server-rendered value is
            // the only evidence. It is the site's half-star FLOOR, never an
            // exact quarter, so it is bin-compared like every fallback.
            v = sv;
            filterBinFallback.add(gid);
          } else {
            // The not-yet-settled transient: the map may still land and re-run
            // this refine, so nothing is hidden on a guess.
            v = null;
          }
        } else {
          const lv = validStoredStars(items ? items[starsKey(gid)] : null);
          // v1.9.2: same account-consistency gate as initGame - a stale local
          // value must not override a genuinely different server rating.
          const usable = lv != null && (sv === 0 || Math.floor(lv * 2) === Math.floor(sv * 2)) ? lv : null;
          v = usable != null ? usable : (sv > 0 ? sv : null);
          if (usable == null && v != null) filterBinFallback.add(gid); // floored sv: bin-compare
        }
        filterExactStars.set(gid, v);
      });
      apply();
    };
    if (foreignFilter) {
      // The published map may not have arrived yet (the client fetches after
      // load): populate now with what exists and let the bgd-qs2-profile
      // listener re-run this refine when the map lands.
      populate(null);
    } else {
      // v2.6.8 gap 1: the batch read is a direct chrome.* call; contain the
      // sync call so a dead context does not throw out of the IIFE.
      try {
        chrome.storage.local.get(ids.map(starsKey), items => {
          if (req !== filterReqSeq || !collectionScope()) return;
          if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) { restore(); return; } // show, don't blank
          populate(items);
        });
      } catch (_) { /* storage unavailable: no exact filter values this pass */ }
    }
    // v1.9.5: a column hidden earlier that morphed OUT of #user_games must not
    // stay hidden forever - restore anything hidden that is not in this grid.
    document.querySelectorAll('[data-qs-rating-hidden]').forEach(c => {
      if (cols.includes(c)) return;
      c.style.display = c.dataset.qsPrevDisplay || '';
      delete c.dataset.qsRatingHidden;
      delete c.dataset.qsPrevDisplay;
    });
  }

  // v1.10.0: make the site's OWN rating picker quarter-capable as an INPUT.
  // The 10 native radios still submit the half-star value the server understands
  // (so the server page is unchanged), but the pointer position inside the star
  // row is remembered as the intended exact quarter; the resulting /rating:N/
  // page then hides non-matching cards locally (refineNativeRatingPage above).
  // No element is added: only a click listener and a remembered value.
  // v1.10.1: the quarter-selection logic of the native picker, shared by the
  // click handler and the debug hook (the page cancels synthetic clicks, so the
  // branch must be verifiable without a pointer event).
  // v1.13.5/1.13.7: the site's own cancel clears the filter - retire our exact
  // state too, or a later visit re-applies the stale quarter. Mirrors the clone's
  // ×: strip ?qs FIRST, then record the CLEANED URL for the guard.
  function hookNativeCancel(nativeCancel) {
    if (!nativeCancel || nativeCancel.__qsCancelHooked) return;
    nativeCancel.__qsCancelHooked = true;
    nativeCancel.addEventListener('click', () => {
      clearFilterIntent();
      // v1.13.19: forget only THIS URL's applied record (the slot is shared);
      // capture it before the ?qs strip below.
      clearAppliedFilterFor(location.pathname + location.search);
      filterIntended = null;
      filterExactKey = '';
      filterExactStars.clear();
      filterBinFallback.clear();
      filterReqSeq++;
      try {
        const u = new URL(location.href);
        if (u.searchParams.has('qs')) {
          u.searchParams.delete('qs');
          history.replaceState(history.state, '', u.pathname + u.search + u.hash);
        }
      } catch (_) {}
      filterClearedKey = location.pathname + location.search; // the URL the user now sees
      setClearedFilter(filterClearedKey); // v1.13.8: durable across reloads
      setStateStars(FILTER_WIDGET_ID, 0);
      scan();
    }, true); // capture: before the site clears its radios
  }

  function applyFilterQuarter(stars) {
    const wantBin = Math.max(1, Math.min(10, Math.floor(stars * 2)));
    const radio = document.querySelector('input[name="filters[rating]"][value="' + wantBin + '"]');
    if (radio) {
      radio.checked = true;
      radio.dispatchEvent(new Event('change', { bubbles: true }));
      const grp = radio.closest('.rating-filter') || radio.closest('.star-rating-field');
      const nativeCancel = grp && grp.parentElement ? grp.parentElement.querySelector('.cancel-rating') : null;
      if (nativeCancel) nativeCancel.classList.remove('d-none');
      hookNativeCancel(nativeCancel);
    }
    setFilterIntent(stars, wantBin);
    setStateStars('__filter__', stars);
    clearClearedFilter(); // a new pick supersedes an explicit clear
    // v1.13.5: keep the address bar in sync immediately, so a same-bin change is
    // not overridden by the previous ?qs on the next scan.
    try {
      const u = new URL(location.href);
      if (u.searchParams.has('qs')) {
        u.searchParams.set('qs', String(stars));
        history.replaceState(history.state, '', u.pathname + u.search + u.hash);
      }
    } catch (_) {}
  }

  /* ---------------- personal ratings histogram refinement ---------------- */
  // The site's own "Personal Ratings" bars are half-star columns computed from
  // floored server values. The native way is ONE BAR PER RATING, so the quarter
  // adaptation rebuilds the chart as one native-style column per QUARTER: the
  // shared histogram module (content/histogram.js, treatColumns) replaces the
  // half-star columns with nineteen single-bar quarter columns in the site's
  // own markup and classes, and the axis legend is rewritten to match. Only
  // columns that link to OUR OWN rating views are touched; the global
  // "Game Ratings" aggregate on the homepage is never modified.
  let personalRatingsDone = false;
  let personalRatingsWarned = false;

  // Any of OUR OWN collection rating views (profile uses /played/, the home
  // widget uses /added/); the global aggregate has no such links. Re-queried
  // inside the async callback (v1.7.6: the captured list could go stale).
  function personalColumns() {
    const self = selfUsername();
    if (!self) return [];
    const ownPrefix = '/u/' + self + '/games/';
    return [...document.querySelectorAll('.top-tooltip')].filter(col => {
      const a = col.querySelector('a[href]');
      const href = (a && a.getAttribute('href')) || '';
      // v1.8.2: usernames can be percent-encoded in hrefs - compare decoded.
      let path = href;
      try { path = decodeURIComponent(href); } catch (_) {}
      return path.startsWith(ownPrefix) && /rating:\d+/.test(path);
    });
  }

  function refinePersonalRatings() {
    const colsNow = personalColumns();
    if (!colsNow.length) return;
    // The done flag belongs to the chart already treated. A newly inserted
    // native-shaped column is a late/replaced chart and must be refined even
    // though no storage or navigation event reset the flag.
    const hasNative = colsNow.some(col => !col.querySelector('a[data-qs-native]'));
    if (personalRatingsDone && !hasNative) return;
    const epoch = interactionEpoch; // v1.8.1: a Turbo navigation invalidates this read
    // v2.6.8 gap 1: the batch read is a direct chrome.* call; contain the
    // sync call so a dead context does not throw out of the IIFE.
    try {
      chrome.storage.local.get(null, items => {
        if (epoch !== interactionEpoch) return; // navigated away
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) return; // retry later
        personalRatingsDone = true;
        const own = personalColumns(); // v1.7.6: fresh list, not the captured one
        // The home page can carry two histogram hosts (the visible native one
        // plus a collapsed duplicate). Treat the host that is actually on
        // screen so the rebuilt chart lands in the native place instead of
        // stacking below it.
        const visHost = own.map(c => c.parentElement)
          .find(h => h && h.getBoundingClientRect().height > 0);
        // A hidden tab (or a collapsed host) reports every height as 0. Treating
        // columns from TWO hosts as one chart would make hist.treatColumns
        // rebuild into cols[0]'s host and remove the originals from the other,
        // and the done flag then blocks any rebuild - the second host stays
        // empty for good. When no host is visible, restrict to the first
        // column's host instead of merging them.
        const cols = visHost
          ? own.filter(c => c.parentElement === visHost)
          : (own[0] && own[0].parentElement ? own.filter(c => c.parentElement === own[0].parentElement) : own);
        // v1.8.1: only THIS account's keys (v1.7.3 scoped them; reading every
        // bgd_qs_stars_* key mixed other accounts' values into this histogram).
        const scope = accountKey();
        const prefix = 'bgd_qs_stars_' + (scope ? scope + '_' : '');
        const exact = Object.keys(items || {})
          .filter(k => k.startsWith(prefix))
          .filter(k => scope || /^bgd_qs_stars_\d+$/.test(k)) // harness: legacy numeric only
          .map(k => validStoredStars(items[k]))
          .filter(v => v != null);
        // v2.8.41: with no quarter ratings of our own (nothing local and nothing
        // seeded from the server) there is nothing to refine; leave the site's
        // native histogram standing instead of splitting it into empty columns.
        // But if a previous paint already quarter-split this chart (clearing the
        // last rating), put the site's saved native columns and legend back so
        // the stale quarter chart does not stand.
        if (!exact.length) {
          const host = cols[0] && cols[0].parentElement;
          if (host && host.__qsOriginalCols && host.__qsOriginalCols.length) {
            const orig = host.__qsOriginalCols;
            [...host.children].forEach(c => { if (orig.indexOf(c) === -1) c.remove(); });
            orig.forEach(c => host.appendChild(c));
            delete host.__qsOriginalCols;
            delete host.__qsOwner;
            const hist = window.__bgdQSHistogram;
            if (hist && hist.restoreAxis) {
              let axisRow = null;
              for (const sib of [host.nextElementSibling, host.previousElementSibling]) {
                if (sib && sib.querySelector && sib.querySelector('.subtitle-text')) { axisRow = sib; break; }
              }
              hist.restoreAxis(axisRow);
            }
          }
          return;
        }
        // Quarter counts (index 1..20 = 0.25★..5★). The site's own histogram
        // is cached server-side and can lag minutes behind a rating the user
        // just made, so its counts are only a fallback for games that have no
        // local value: the site rounds each rating to the nearest half star,
        // the local exact values are subtracted from the half bin they came
        // from and every local value then lands in its own quarter bin.
        const hist = window.__bgdQSHistogram;
        if (!hist) return; // module missing: leave the native histogram standing
        const qc = new Array(21).fill(0);
        let parsedCols = 0;
        // Re-treat idempotence (same rule as the foreign renderGraph): once
        // treated, the live columns are the generated quarter ones whose
        // rating:N hrefs carry the floored half-star bin - parsing them as
        // native columns would re-bin every count into the wrong quarter. The
        // saved native originals are the count source; a Turbo restore that
        // lost them leaves generated columns carrying exact per-quarter
        // counts, which are read directly with the moves skipped (they are
        // already baked in).
        // countSource lives in the shared histogram module; fall back to the
        // inline detection when an older module is still loaded so the page
        // never breaks on the missing export.
        const cs = typeof hist.countSource === 'function'
          ? hist.countSource(cols)
          : (() => {
            const out = { originals: null, quarterDirect: false };
            const firstTreated = cols[0] && cols[0].querySelector && cols[0].querySelector('a[data-qs-native]');
            if (firstTreated) {
              const colHost = cols[0].parentElement;
              if (colHost && colHost.__qsOriginalCols && colHost.__qsOriginalCols.length) {
                out.originals = colHost.__qsOriginalCols;
              } else if (cols.every(c => c.querySelector && c.querySelector('a[data-qs-native]'))) {
                out.quarterDirect = true;
              }
            }
            return out;
          })();
        const countCols = cs.originals || cols;
        const quarterDirect = cs.quarterDirect;
        const siteC = new Array(11).fill(0); // half-star bin -> site count
        countCols.forEach(col => {
          const a = col.querySelector('a[href]');
          const cm = /^(\d+) \|/.exec(col.getAttribute('data-tippy-content') || '');
          const c = cm ? parseInt(cm[1], 10) : 0;
          if (cm) parsedCols++;
          if (quarterDirect) {
            const qi = a && a.hasAttribute('data-qs-qi') ? parseInt(a.getAttribute('data-qs-qi'), 10) : 0;
            if (qi >= 1 && qi <= 20) qc[qi] += c;
          } else {
            const m = /rating:(\d+)/.exec((a && a.getAttribute('href')) || '');
            const n = m ? parseInt(m[1], 10) : 0;
            if (n >= 1 && n <= 10) siteC[n] += c;
          }
        });
        if (!quarterDirect) {
          // v2.8.85: the site's personal-ratings histogram is cached
          // server-side and kept a rating the user just made out for minutes
          // (user-visible: two games at 5 stars, the 5-star column still
          // showed one). The local exact values are the fresher truth for this
          // account, so the site counts survive only as the remainder for
          // games with no local value: subtract the local values the site
          // must have counted from their half bin, then place every local
          // exact value into its quarter. The site counts a rating at the half
          // star it FLOORS to (submitRating posts stars*2 and backloggd keeps
          // the floored value, own-profile.js:955/1022), so a local value is
          // subtracted from floor(v*2), never round(v*2): rounding would leave
          // a 2.75 game counted in the 2.5 bin and wrongly pull a 2.25 game out
          // of it, inflating the 2.5 bar past what the 2.5 filter shows (the
          // foreign renderGraph already moves counts by floor(stars*2)).
          const localHalf = new Array(11).fill(0);
          exact.forEach(v => { const h = Math.floor(v * 2); if (h >= 1 && h <= 10) localHalf[h]++; });
          for (let h = 1; h <= 10; h++) qc[2 * h] = Math.max(0, siteC[h] - localHalf[h]);
          exact.forEach(v => { const tq = Math.round(v * 4); if (tq >= 1 && tq <= 20) qc[tq]++; });
        }
        if (!parsedCols) {
          // Tooltip format changed/unknown: every count is 0, max would become 1
          // and every native bar would be flattened to 1%. Leave the site's own
          // histogram untouched instead.
          if (!personalRatingsWarned) {
            personalRatingsWarned = true;
            console.warn(LOG, 'personal ratings histogram: no parseable counts - leaving native bars untouched');
          }
          return;
        }
        // The shared histogram module (content/histogram.js) paints the
        // quarter bars from the prepared counts: one bar per quarter column,
        // hover/click wiring. Scaling by the largest DISPLAYED quarter count
        // (after the moves above) lives there.
        // Rebuild the site's half-star columns into nineteen one-bar quarter
        // columns; the site's own CSS lays them out as equal-share columns.
        // The rebuild detaches the captured columns from the host, so the
        // host (and the axis row beside it) is captured before it.
        const host = cols[0] && cols[0].parentElement;
        // owner 'own': this chart renders from local storage, so the foreign
        // surface's show-others undo must leave it standing.
        hist.treatColumns(cols, qc, {
          owner: 'own',
          onClickIntent: v => setFilterIntent(v),
        });
        // v1.11.9: the axis legend must match the columns - one quarter
        // label under each native column, not the site's 1★ minimum.
        const axisRow = (() => {
          if (!host) return null;
          for (const sib of [host.nextElementSibling, host.previousElementSibling]) {
            if (sib && sib.querySelector && sib.querySelector('.subtitle-text')) return sib;
          }
          return null;
        })();
        if (axisRow) hist.rewriteAxis(axisRow);
      });
    } catch (_) { /* storage unavailable: leave the native histogram standing */ }
  }

  /* ---------------- stale capture reconciliation ---------------- */
  // A rating deleted on the site itself is never delivered as a storage change,
  // so its capture would stay local (and keep counting in the histogram)
  // forever. The site's own renders are the evidence: a card the site rendered
  // with no rating, or a game the COMPLETE collection no longer lists. Absence
  // from a filtered listing alone is not evidence, because a rating that moved
  // to another bin is absent from the old one too.
  let captureReconcileKey = '';
  // True when this list links to another page of itself: the visible cards are
  // then only a slice and absence proves nothing.
  function paginationHasOtherPage() {
    let here;
    try { here = new URL(location.href); } catch (_) { return true; }
    const herePage = here.searchParams.get('page') || '1';
    // The collection's lazy turbo-frame is the pager the site actually uses;
    // nav.pagy is only the old shape. A frame pointing at another page means
    // the rendered cards are a slice.
    const frame = document.querySelector('turbo-frame#games_pagination[src]');
    if (frame) {
      try {
        const u = new URL(frame.getAttribute('src'), here.href);
        if ((u.searchParams.get('page') || '1') !== herePage) return true;
      } catch (_) { return true; } // unreadable src: assume another page
    }
    return [...document.querySelectorAll('nav.pagy a[href], .pagination a[href]')].some(a => {
      try {
        const u = new URL(a.getAttribute('href') || '', here.href);
        // A path-style pager changes the pathname instead of the page param,
        // so any path or page difference is another page of this list.
        if (u.pathname !== here.pathname) return true;
        return (u.searchParams.get('page') || '1') !== herePage;
      } catch (_) { return true; } // unreadable link: assume another page
    });
  }
  function ratingPageBin() {
    if (!collectionScope()) return null;
    // The rating filter is honoured only on a status tab: the all-games view
    // serves the whole list for rating:N, which would read as one huge bin.
    const base = /^\/u\/[^/]+\/games\/(played|playing|backlog|wishlist)(?:\/(.*))?$/.exec(location.pathname);
    if (!base) return null;
    const segs = (base[2] || '').split('/').filter(Boolean);
    let bin = null;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      // An optional sort pair: by/<sort>.
      if (seg === 'by') {
        const sort = segs[i + 1];
        if (!sort || /^rating:/.test(sort)) return null;
        i++;
        continue;
      }
      const m = /^rating:(\d+)(?::[a-z]+)?$/.exec(seg);
      if (m && bin == null) { bin = parseInt(m[1], 10); continue; }
      // Any other segment is another active filter (platform, year, genre, a
      // sub-status) that narrows the list while the page still looks whole.
      return null;
    }
    return bin != null && bin >= 1 && bin <= 10 ? bin : null;
  }
  // The card's SERVER rating: data-rating is ours once we wrote it, and the
  // preserved original then lives in data-qs-server-rating. A saved zero is
  // only "the site had no rating at load", so while our mark is displayed it
  // is unknown, never proof that the rating is gone.
  function cardServerStars(card) {
    const cur = card.getAttribute('data-rating') || '0';
    const ours = card.dataset && card.dataset.qsLocalWritten != null && card.dataset.qsLocalWritten === cur;
    const raw = ours ? card.dataset.qsServerRating : cur;
    if (ours && (raw == null || raw === '' || parseFloat(raw) === 0)) return null;
    const v = parseFloat(raw);
    if (!Number.isFinite(v)) return ours ? null : 0;
    return v > 0 ? v / 2 : 0;
  }
  // The complete card set of the current status list, or null when it cannot
  // be shown complete. The site paginates the collection with the lazy
  // turbo-frame above; its turbo_stream fragment is a plain same-origin read,
  // so the remaining pages are fetched instead of waiting for the user to
  // scroll them in. Only an UNFILTERED status list is read (a platform, year,
  // genre or rating filter narrows the list, and absence would prove nothing),
  // and the union must match the page's own "Showing N games" count.
  function showingCount(root) {
    const scope = root || document;
    const candidates = [...scope.querySelectorAll('p.subtitle-text')]
      .filter(p => (!p.closest || !p.closest('.modal')) && /Showing\s+\d+\s+games?/i.test(p.textContent || ''));
    if (!candidates.length) return null;
    const grid = (scope.getElementById && scope.getElementById('user_games')) ||
      (scope.querySelector && scope.querySelector('#user_games')) || null;
    let el = candidates[0];
    if (grid) {
      let best = null, bestDepth = Infinity;
      candidates.forEach(p => {
        let d = 0;
        for (let n = p; n; n = n.parentElement, d++) {
          if (n.contains && n.contains(grid)) {
            if (d < bestDepth) { bestDepth = d; best = p; }
            break;
          }
        }
      });
      if (!best) return null;
      el = best;
    }
    const m = /Showing\s+(\d+)\s+games?/i.exec(el.textContent || '');
    return m ? parseInt(m[1], 10) : null;
  }
  function cleanStatusList() {
    const base = /^\/u\/[^/]+\/games\/(?:played|playing|backlog|wishlist)(?:\/(.*))?$/.exec(location.pathname);
    if (!base) return false;
    const segs = (base[1] || '').split('/').filter(Boolean);
    for (let i = 0; i < segs.length; i++) {
      if (segs[i] !== 'by') return false; // rating: or any other active filter
      if (!segs[i + 1]) return false;
      i++;
    }
    return true;
  }
  function hasNextPagerLink(root, currentUrl) {
    let here;
    try { here = new URL(currentUrl); } catch (_) { return true; }
    const herePage = parseInt(here.searchParams.get('page') || '1', 10) || 1;
    return [...root.querySelectorAll('nav.pagy a[href], .pagination a[href]')].some(a => {
      const rel = (a.getAttribute('rel') || '').toLowerCase();
      if (/\bnext\b/.test(rel)) return true;
      try {
        const u = new URL((a.getAttribute('href') || '').replace(/&amp;/g, '&'), here.href);
        if (u.origin !== here.origin) return false;
        const pm = /\/page\/(\d+)\/?$/.exec(u.pathname);
        const p = pm ? parseInt(pm[1], 10) : (parseInt(u.searchParams.get('page') || '1', 10) || 1);
        if (u.pathname !== here.pathname && !pm) return true;
        return p > herePage;
      } catch (_) { return true; }
    });
  }
  function nextPageState(root, currentUrl) {
    const frame = root.querySelector('turbo-frame#games_pagination[src]');
    if (!frame) {
      return hasNextPagerLink(root, currentUrl)
        ? { state: 'invalid', url: null }
        : { state: 'none', url: null };
    }
    // The frame src carries the HTML entity (&amp;) for its query separator;
    // decode it before resolving so the page parameter is kept.
    const raw = (frame.getAttribute('src') || '').replace(/&amp;/g, '&').trim();
    if (!raw) return { state: 'none', url: null };
    let u;
    try { u = new URL(raw, currentUrl); }
    catch (_) { return { state: 'invalid', url: null }; }
    let baseOrigin = location.origin;
    try { baseOrigin = new URL(location.href).origin; } catch (_) {}
    if (u.origin !== baseOrigin) return { state: 'invalid', url: null };
    // A frame repeating the current URL is a pagination loop: end the chain
    // with what we have instead of burning hops until the cap.
    if (u.href === currentUrl) return { state: 'repeat', url: null };
    return { state: 'next', url: u.href };
  }
  function parseCollectionPage(html, currentUrl) {
    if (typeof DOMParser !== 'function') return null;
    let doc;
    try { doc = new DOMParser().parseFromString(html, 'text/html'); }
    catch (_) { return null; }
    if (!doc) return null;
    // A turbo_stream response wraps appended markup in <turbo-stream><template>.
    const tpls = [...doc.querySelectorAll('turbo-stream template')];
    const roots = tpls.length ? tpls.map(t => t.content || t) : [doc];
    const gids = [];
    roots.forEach(root => {
      const grid = (root.getElementById && root.getElementById('user_games')) ||
        (root.querySelector && root.querySelector('#user_games')) || null;
      const cardRoot = grid || root;
      [...cardRoot.querySelectorAll('.col-cus-user-games')].forEach(col => {
        const card = col.querySelector('.user-rating[game_id]') || col.querySelector('[game_id]');
        const gid = card ? String(card.getAttribute('game_id')) : '';
        if (/^\d+$/.test(gid)) gids.push(gid);
      });
    });
    let pager = { state: 'none', url: null };
    for (let i = 0; i < roots.length; i++) {
      const p = nextPageState(roots[i], currentUrl);
      if (p.state !== 'none') { pager = p; break; }
    }
    if (pager.state === 'none' && tpls.length) pager = nextPageState(doc, currentUrl);
    return { total: showingCount(doc), gids, pager };
  }
  // Shared pagination walker for both the live document (seeds seen from the
  // rendered page-1 cards and walks forward via turbo-frame) and fetched status
  // tabs (starts empty and fetches from page 1). Returns the complete gid set,
  // or null whenever completeness cannot be proven.
  function walkTabPages(opts, done) {
    let total = opts.total != null ? opts.total : null;
    const seen = new Set(opts.seed || []);
    let currentUrl;
    try { currentUrl = new URL(opts.startUrl, location.href).href; }
    catch (_) { done(null); return; }
    if (opts.live) {
      if (total == null || !cleanStatusList()) { done(null); return; }
      // The live document is only page 1 of the walk. A clean status list opened
      // past the first page would seed `seen` with a slice and then walk only
      // forward, ending "complete" while page-1 games are missing; refuse the
      // proof off the first page.
      let herePage = '1';
      try { herePage = new URL(currentUrl).searchParams.get('page') || '1'; } catch (_) {}
      if (herePage !== '1') { done(null); return; }
    }
    let hops = 0;
    const advance = (pager) => {
      if (total != null && seen.size >= total) { done(seen); return; }
      // The pagination chain ending (no next pager, or a repeated current URL)
      // is the completeness signal when "Showing N" overcounts; cross-origin,
      // invalid frames, missing pagers beside a nav next link, and the hop cap
      // all leave the walk incomplete.
      if (pager.state === 'none' || pager.state === 'repeat') {
        done(total != null ? seen : null);
        return;
      }
      if (pager.state !== 'next') { done(null); return; }
      if (hops >= 30) { done(null); return; }
      hops++;
      currentUrl = pager.url;
      fetchPage();
    };
    const fetchPage = () => {
      fetch(currentUrl, { credentials: 'same-origin' })
        .then(r => r.ok ? r.text() : '')
        .then(html => {
          if (!html) { done(null); return; }
          const parsed = parseCollectionPage(html, currentUrl);
          if (!parsed) { done(null); return; }
          // Remember the total from the first full page: later turbo fragments
          // carry no "Showing N" subtitle.
          if (total == null && parsed.total != null) total = parsed.total;
          parsed.gids.forEach(gid => seen.add(gid));
          if (total == null) { done(null); return; }
          advance(parsed.pager);
        })
        .catch(() => done(null));
    };
    if (opts.live) {
      advance(nextPageState(document, currentUrl));
    } else {
      fetchPage();
    }
  }
  function readCompleteList(cards, done) {
    walkTabPages({
      live: true,
      startUrl: location.href,
      total: showingCount(document),
      seed: cards.map(c => c.gid),
    }, done);
  }
  // Fetch one status tab's complete card set from scratch (the current tab is
  // read from the live document by readCompleteList; the other three need their
  // own fetch). Returns the gid set, or null when the tab cannot be shown
  // complete (no readable "Showing N", a dead page, invalid/cross-origin pager,
  // or the hop cap).
  function fetchTabGids(tab, done) {
    const self = selfUsername();
    if (!self) { done(null); return; }
    walkTabPages({
      live: false,
      startUrl: '/u/' + encodeURIComponent(self) + '/games/' + tab,
      total: null,
      seed: null,
    }, done);
  }
  // The union of every status tab's complete card set: the live document's tab
  // via readCompleteList plus the other three fetched. null when any tab cannot
  // be shown complete, so a slice never retires anything. Cached per scope for
  // the document lifetime because collection membership does not change within
  // one document.
  let unionScope = '';
  let unionSet = null;
  let unionEpoch = -1;
  function collectionUnion(cards, done) {
    const scope = accountKey();
    const epoch = interactionEpoch;
    if (unionScope === scope && unionSet && unionEpoch === epoch) { done(unionSet); return; }
    const pathTab = /^\/u\/[^/]+\/games\/(played|playing|backlog|wishlist)/.exec(location.pathname);
    const current = pathTab ? pathTab[1] : 'played';
    const others = ['played', 'playing', 'backlog', 'wishlist'].filter(t => t !== current);
    readCompleteList(cards, cur => {
      if (!cur) { done(null); return; }
      const union = new Set(cur);
      let idx = 0;
      const nextTab = () => {
        if (idx >= others.length) {
          // Only cache when the scope and epoch still match what was captured,
          // so a mid-fetch navigation or account switch cannot store a stale or
          // other-account union for the next reconcile.
          if (accountKey() === scope && interactionEpoch === epoch) { unionScope = scope; unionSet = union; unionEpoch = epoch; }
          done(union); return;
        }
        fetchTabGids(others[idx++], set => {
          if (!set) { done(null); return; }
          set.forEach(g => union.add(g));
          nextTab();
        });
      };
      nextTab();
    });
  }
  // On the own profile there is no collection grid, but the histogram still
  // counts every local capture, so a capture for a game the collection no
  // longer lists must be retired here too. The union of all four status tabs
  // is the membership proof; an unreadable tab leaves the whole pass unknown
  // and retries on the next scan.
  function retireAbsentOnProfile() {
    const scope = accountKey();
    const prefix = 'bgd_qs_stars_' + (scope ? scope + '_' : '');
    const runKey = 'profile|' + location.pathname + location.search;
    if (captureReconcileKey === runKey) return;
    captureReconcileKey = runKey;
    const epoch = interactionEpoch;
    try {
      chrome.storage.local.get(null, items => {
        if (epoch !== interactionEpoch) { captureReconcileKey = ''; return; }
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) { captureReconcileKey = ''; return; }
        if (accountKey() !== scope) { captureReconcileKey = ''; return; }
        const absent = [];
        Object.keys(items || {}).forEach(k => {
          if (!k.startsWith(prefix)) return;
          if (!scope && !/^bgd_qs_stars_\d+$/.test(k)) return; // harness legacy keys
          const gid = k.slice(prefix.length);
          if (!/^\d+$/.test(gid)) return;
          if (validStoredStars(items[k]) == null) return;
          absent.push(gid);
        });
        if (!absent.length) return;
        const union = new Set();
        const tabs = ['played', 'playing', 'backlog', 'wishlist'];
        let idx = 0;
        const next = () => {
          if (epoch !== interactionEpoch || accountKey() !== scope) return;
          if (idx >= tabs.length) {
            const stale = new Map();
            absent.forEach(gid => {
              if (union.has(gid)) return;
              const v = validStoredStars(items[prefix + gid]);
              if (v != null) stale.set(gid, v);
            });
            if (!stale.size) return;
            const ids = [...stale.keys()];
            chrome.storage.local.get(ids.map(gid => prefix + gid), again => {
              if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) return;
              if (accountKey() !== scope) return;
              if (epoch !== interactionEpoch) return; // navigated/interacted mid-proof
              ids.forEach(gid => {
                const now = validStoredStars(again ? again[prefix + gid] : null);
                if (now == null || now !== stale.get(gid)) return;
                const s = state.get(gid);
                if (s && s.busy) return; // a live edit owns this capture
                storageRemove(prefix + gid);
              });
            });
            return;
          }
          const tab = tabs[idx++];
          fetchTabGids(tab, set => {
            if (!set) { captureReconcileKey = ''; return; } // unknown: retry next scan
            set.forEach(g => union.add(g));
            next();
          });
        };
        next();
      });
    } catch (_) { captureReconcileKey = ''; }
  }
  function reconcileStaleCaptures() {
    if (!isOwnProfileSurface()) return;
    const grid = document.getElementById('user_games');
    if (!grid) {
      // No collection grid: only the bare own profile retires absent captures
      // here; a games route without a grid simply has nothing to reconcile.
      if (!/^\/u\/[^/]+\/games(\/|$)/.test(location.pathname)) retireAbsentOnProfile();
      return;
    }
    const cols = [...grid.querySelectorAll('.col-cus-user-games')];
    if (!cols.length) return;
    const scope = accountKey();
    const cards = cols.map(col => {
      const card = col.querySelector('.user-rating[game_id]') || col.querySelector('[game_id]');
      if (!card) return null;
      const gid = card.getAttribute('game_id');
      return /^\d+$/.test(String(gid)) ? { gid: String(gid), server: cardServerStars(card), siteZero: siteZeroGames.has(String(gid)) } : null;
    }).filter(Boolean);
    if (!cards.length) return;
    // One pass per rendered grid state: a Turbo page with a new grid re-runs,
    // the same grid after our own removal does not loop.
    const runKey = scope + '|' + location.pathname + location.search + '|' +
      cards.map(c => c.gid + ':' + c.server + (c.siteZero ? ':z' : '')).join(',');
    if (captureReconcileKey === runKey) return;
    captureReconcileKey = runKey;
    const epoch = interactionEpoch;
    try {
      chrome.storage.local.get(null, items => {
        if (epoch !== interactionEpoch) { captureReconcileKey = ''; return; } // navigated away: retry next scan
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) {
          captureReconcileKey = ''; // failed read: retry on the next scan
          return;
        }
        if (accountKey() !== scope) { captureReconcileKey = ''; return; } // account switched mid-read
        const prefix = 'bgd_qs_stars_' + (scope ? scope + '_' : '');
        const logPrefix = 'bgd_qs_log_' + (scope ? scope + '_' : '');
        const stale = new Map(); // gameId -> captured value
        // A rendered card with no site rating proves its capture stale. An
        // unknown reading (our value displayed over a saved zero) proves
        // nothing, and neither does a seed or pull with no site log.
        cards.forEach(c => {
          if (c.server !== 0 && !c.siteZero) return;
          const v = validStoredStars(items ? items[prefix + c.gid] : null);
          if (v == null) return;
          if (items[logPrefix + c.gid] == null) return;
          stale.set(c.gid, v);
        });
        // A rating:N page that fits one page lists every game the site rates N.
        // An unidentifiable column leaves the set incomplete, so the bin rule
        // waits for a fully readable page.
        const bin = ratingPageBin();
        if (bin != null && cards.length === cols.length && !paginationHasOtherPage()) {
          const present = new Set(cards.map(c => c.gid));
          Object.keys(items || {}).forEach(k => {
            if (!k.startsWith(prefix)) return;
            if (!scope && !/^bgd_qs_stars_\d+$/.test(k)) return; // harness legacy keys
            const gid = k.slice(prefix.length);
            if (!/^\d+$/.test(gid) || present.has(gid)) return;
            const v = validStoredStars(items[k]);
            if (v == null || Math.floor(v * 2) !== bin) return;
            // Only a capture the site itself produced is retired here: a value
            // seeded or pulled from the sync server has no site log to judge.
            if (items[logPrefix + gid] == null) return;
            // Absence from bin N only means the site no longer lists the game
            // there: its rating may have moved to another bin. Re-read the
            // game's card before removing; only a zero site rating proves the
            // rating is gone.
            const card = document.querySelector('.user-rating[game_id="' + gid + '"]');
            if (!card || cardServerStars(card) !== 0) return;
            stale.set(gid, v);
          });
        }
        const finish = () => {
          if (!stale.size) return;
          // Read-compare-remove: a submit landing between the read above and the
          // removal owns the newer value and must not be deleted.
          const ids = [...stale.keys()];
          chrome.storage.local.get(ids.map(gid => prefix + gid), again => {
            if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) { captureReconcileKey = ''; return; }
            if (accountKey() !== scope) { captureReconcileKey = ''; return; }
            if (epoch !== interactionEpoch) { captureReconcileKey = ''; return; } // navigated/interacted mid-proof
            ids.forEach(gid => {
              const s = state.get(gid);
              if (s && s.busy) return;
              const now = validStoredStars(again ? again[prefix + gid] : null);
              if (now == null || now !== stale.get(gid)) return;
              // The removal is the tombstone signal: the worker's onChanged
              // handler queues 0 and pushes it, so a later pull cannot revive it.
              storageRemove(prefix + gid);
            });
          });
        };
        // The complete status lists are membership evidence: a capture whose
        // game is nowhere in the collection was deleted on the site (a rating
        // that moved keeps its game listed). Every page of every status tab is
        // read first, so a slice never retires anything; a tab that cannot be
        // shown complete leaves the whole proof unknown. The site log is not
        // part of this proof: a seed or pull capture for a game the site no
        // longer lists is just as stale as one the site produced, and gating on
        // the log is what let a deleted game's capture survive forever.
        const present = new Set(cards.map(c => c.gid));
        const absent = [];
        Object.keys(items || {}).forEach(k => {
          if (!k.startsWith(prefix)) return;
          if (!scope && !/^bgd_qs_stars_\d+$/.test(k)) return; // harness legacy keys
          const gid = k.slice(prefix.length);
          if (!/^\d+$/.test(gid) || present.has(gid)) return;
          if (validStoredStars(items[k]) == null) return;
          absent.push(gid);
        });
        // The union proof seeds from the trimmed card list, so a column whose
        // card lacks a numeric game_id would read as "absent from the whole
        // collection". Only trust the union when every column contributed a card.
        if (bin == null && absent.length && cards.length === cols.length) {
          collectionUnion(cards, full => {
            if (epoch !== interactionEpoch || accountKey() !== scope) { captureReconcileKey = ''; return; }
            if (full) {
              absent.forEach(gid => {
                if (full.has(gid)) return;
                const v = validStoredStars(items[prefix + gid]);
                if (v != null) stale.set(gid, v);
              });
            }
            finish();
          });
          return;
        }
        finish();
      });
    } catch (_) { captureReconcileKey = ''; }
  }

  /* ---------------- own server-rating seed (v2.8.41) ---------------- */
  // On a fresh install the logged-in user's own quarter ratings may already live
  // on the sync server (from another computer) while this computer's local
  // storage is empty. Without a seed the own pages would show nothing until this
  // computer is linked. This seeds those server ratings into local storage, but
  // ONLY for games that have no local value yet, so local edits are never
  // overwritten and an unlinked computer stays unlinked. The storage.onChanged
  // listener re-renders the page once the seed lands. Gated by the SW's own
  // show-others flag (it returns an empty list when that flag is off).
  // Keyed to the resolved account scope and latched only after a clean local
  // read: a transient read error retries on the next scan instead of
  // suppressing the seed for the whole document, and an in-document account
  // switch seeds the new account rather than the previous one's latch.
  let ownSeedScope = '';
  let ownSeedPending = '';
  function seedOwnServerRatings() {
    const self = selfUsername();
    if (!self) return;
    const scopeNow = accountKey();
    if (ownSeedScope === scopeNow || ownSeedPending === scopeNow) return;
    ownSeedPending = scopeNow;
    try {
      chrome.storage.local.get(null, items => {
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) {
          if (ownSeedPending === scopeNow) ownSeedPending = '';
          return; // read failed: the next scan retries
        }
        ownSeedPending = '';
        ownSeedScope = scopeNow;
        if (accountKey() !== scopeNow) return; // account switched mid-read: next scan re-seeds
        const prefix = 'bgd_qs_stars_' + (scopeNow ? scopeNow + '_' : '');
        // A null tombstone is not local data: counting it would block the seed
        // forever after a server-side deletion or a delete-all (same rule as
        // listAccountsWithData).
        const localCount = Object.keys(items || {})
          .filter(k => k.startsWith(prefix))
          .filter(k => validStoredStars(items[k]) != null)
          .length;
        if (localCount > 0) return; // already has local quarter ratings; nothing to seed
        const seedEpoch = interactionEpoch;
        chrome.runtime.sendMessage({ type: 'qs2_getProfileRatings', username: self }, resp => {
          if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) return;
          if (!resp || !resp.ok || !Array.isArray(resp.ratings) || !resp.ratings.length) return;
          // The round trip can outlive the local read: an account switch, a
          // submit or a clear-all landing mid-flight must not be overwritten by
          // a stale seed, and each seeded write is queued as an edit. Recheck
          // scope/epoch and drop any key that gained a value in the meantime.
          if (accountKey() !== scopeNow) return;
          if (seedEpoch !== interactionEpoch) return;
          const patch = {};
          resp.ratings.forEach(r => {
            if (!r || !/^\d{1,12}$/.test(String(r.gameId))) return;
            // Storage values are the same strict quarter contract every other
            // writer follows: a server value outside (0,5] or off the quarter
            // grid is corrupt, never a rating to persist.
            const stars = validStoredStars(r.stars);
            if (stars == null) return;
            patch[prefix + r.gameId] = stars;
          });
          const patchKeys = Object.keys(patch);
          if (!patchKeys.length) return;
          // Re-read the target keys so a value that arrived during the round trip
          // is never clobbered by the seed.
          chrome.storage.local.get(patchKeys, cur => {
            if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) return;
            if (accountKey() !== scopeNow) return;
            const final = {};
            patchKeys.forEach(k => {
              if (validStoredStars(cur ? cur[k] : null) == null) final[k] = patch[k];
            });
            if (!Object.keys(final).length) return;
            chrome.storage.local.set(final, () => {
              if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) {
                console.warn(LOG, 'own server seed failed:', chrome.runtime.lastError.message);
              }
            });
          });
        });
      });
    } catch (_) {
      if (ownSeedPending === scopeNow) ownSeedPending = '';
    }
  }

  // v1.10.6: the active-filter chip ("Rating: 3.5 x") is the site's own element.
  // When a quarter intent is active for this page, show the exact quarter in the
  // SAME format; the x icon and the link are untouched.
  function refineActiveFilterChip() {
    const tags = document.getElementById('filter-tags');
    if (!tags) return;
    // v1.13.11: the rating tag need not be the FIRST active filter.
    const a = [...tags.querySelectorAll('a')].find(x => [...x.childNodes].some(n => n.nodeType === 3 && /Rating:/.test(n.nodeValue || '')));
    if (!a) return;
    const node = [...a.childNodes].find(n => n.nodeType === 3 && /Rating:/.test(n.nodeValue || ''));
    if (!node) return;
    const m = /(?:^|[;/])rating:(\d+)/.exec(location.pathname);
    const N = m ? parseInt(m[1], 10) : null;
    if (N == null) return;
    // v1.13.8: also RESTORE the native text after a clear (never keep a stale quarter)
    const text = filterIntended && filterIntended.N === N
      ? 'Rating: ' + filterIntended.value + ' '
      : 'Rating: ' + (N / 2) + ' ';
    if (node.nodeValue !== text) node.nodeValue = text;
  }

  let scanQueued = false;
  let scanQueuedExplicit = false;
  let lastScanAt = 0;
  const SCAN_MIN_GAP_MS = 100;
  function scan(fromObserver) {
    if (scanQueued) { if (!fromObserver) scanQueuedExplicit = true; return; }
    scanQueued = true;
    const run = () => {
      scanQueued = false;
      const explicitAgain = scanQueuedExplicit; scanQueuedExplicit = false;
      lastScanAt = Date.now();
      // v2.6 spike: hydrate a late identity's alias once (5s backoff after a
      // failed read). This scan proceeds on the fallback; the read's completion
      // re-enters scan() through applyScopeAlias.
      const aliasName = selfUsername();
      if (aliasName && scopeAliasKey !== nameScopeKey(aliasName) &&
          Date.now() - scopeAliasReadAt >= SCOPE_ALIAS_RETRY_MS) {
        loadScopeAlias(aliasName);
      }
      // v1.11.1: if the account scope only became known AFTER widgets were
      // reconciled, re-run reconciliation against the scoped keys and retry the
      // one-time migration.
      const scopeNow = accountKey();
      const signedOut = !!(document.body && document.body.dataset.authenticated === 'false');
      const scopeChanged = !!(lastResolvedScope &&
        (signedOut || (scopeNow && scopeNow !== lastResolvedScope)));
      if (scopeChanged) {
        // Account changed in the same document (Turbo login/logout/switch, or
        // v2.6 alias adoption): log ids and op sequences belong to the previous
        // account - a later clear could DELETE its log and the 404 path then
        // zeroed the new account's rating. Stars re-reconcile from the new
        // scope's storage below. The boundary epoch bump makes in-flight work
        // from the old scope treat itself as superseded, exactly like Turbo.
        interactionEpoch++;
        writeBoundaryEpoch++;
        resetScopeCaches();
        migrationAttemptedWithAccount = false; // still-unscoped keys may migrate
        state.forEach(s => { s.logId = null; s.opSeq = 0; });
        initSeq.clear();
        deadLogIds.clear();
        if (signedOut) lastResolvedScope = '';
      }
      if (scopeNow && !signedOut) lastResolvedScope = scopeNow;
      if (scopeNow && scopeAtLastScan !== scopeNow) {
        scopeAtLastScan = scopeNow;
        // M1: generation token so in-flight reads under the old scope bail on stale values
        interactionEpoch++;
        writeBoundaryEpoch++;
        // First resolve ('' -> name) or a non-scopeChanged transition: caches
        // may hold unscoped values from before identity resolved, and the
        // migration below is about to move them.
        resetScopeCaches();
        // v1.13.35: migrate the unscoped keys BEFORE the re-init. The old order
        // re-read the (still empty) scoped key and overwrote a just-restored exact
        // value with the floored server value.
        const reinitScoped = () => {
          document.querySelectorAll('[data-qs-native]').forEach(f => {
            const gid = f.dataset.qsNative;
            if (!/^\d+$/.test(String(gid))) return;
            const checked = f.querySelector('input.star-radio:checked');
            const native = checked ? (parseFloat(checked.value) || 0) / 2 : 0;
            Promise.resolve(initGame(gid, native)).catch(err => console.error(LOG, 're-init after scope resolve failed:', err));
          });
        };
        if (!migrationAttemptedWithAccount) {
          migrationAttemptedWithAccount = true;
          migrateUnscopedStorage(reinitScoped);
        } else {
          reinitScoped();
        }
      }
      // upgrade any new native widgets (Turbo navigation, modal opening, re-renders)
      document.querySelectorAll('.star-rating-field').forEach(f => {
        if (f.classList.contains('qs-field')) return; // our clone, not a native field
        const isFilter = !!f.querySelector('input[name="filters[rating]"]');
        // The shared log modal (#modal-rating) is owned by scanModal()/
        // upgradeModal(), not this loop: its radios carry no .star-radio class,
        // so gameIdOf() returns null and ensureLiveClone() can never match its
        // clone. Without this skip the block below strips the modal's
        // qsUpgraded flag (upgradeField then early-returns on the missing
        // radios), leaving an upgraded, hidden field with no flag.
        if (f.querySelector('input[name="rating_modal"]')) return;
        if (f.dataset.qsUpgraded || f.dataset.qsFilterUpgraded) {
          // Reuse the live clone from anywhere under the owning container (or
          // anywhere for the singleton filter picker) and move it back if a
          // sibling displaced it; dead and duplicate clones are dropped. Only
          // when no live clone survives is the marker cleared so the upgrade
          // below rebuilds one instead of leaving the hidden native with none.
          const gameId = isFilter ? FILTER_WIDGET_ID : gameIdOf(f);
          if (ensureLiveClone(f, gameId, isFilter)) return;
          delete f.dataset.qsUpgraded;
          delete f.dataset.qsFilterUpgraded;
        }
        if (isFilter) { guardRender('filter upgrade', () => upgradeFilterField(f)); return; }
        guardRender('widget upgrade', () => upgradeField(f));
      });
      // v1.10.2: a restored Turbo snapshot has the attribute but no live widget
      // listeners. Drop every dead filter clone - the upgrade loop above
      // rebuilds the live one from the picker's marker.
      document.querySelectorAll('.qs-field[data-qs-filter-widget="1"]').forEach(w => {
        if (!w.__qsLive) w.remove();
      });
      // drop filter clones whose native picker is gone (re-rendered/removed).
      // Adjacency is not ownership: a sibling inserted between picker and clone
      // must not orphan a still-needed clone - move it back while a picker exists.
      document.querySelectorAll('.qs-field[data-qs-filter-widget="1"]').forEach(w => {
        const prev = w.previousElementSibling;
        if (prev && prev.querySelector && prev.querySelector('input[name="filters[rating]"]')) return;
        const picker = [...document.querySelectorAll('.star-rating-field')]
          .find(f => f.querySelector('input[name="filters[rating]"]'));
        if (!picker) { w.remove(); return; }
        if (picker.parentNode) picker.parentNode.insertBefore(w, picker.nextSibling);
      });
      // fallback: rating radio groups whose wrapper isn't .star-rating-field
      // (search results, listing cards reuse the same widget partial but the
      // wrapper may differ). Only auto-upgrade pure-widget containers; anything
      // else is logged for diagnosis instead of being guessed at.
      // Each step is independent: one hostile surface must not abort the rest
      // of the sweep. A contained step logs and the next scan retries it.
      guardRender('radio groups', scanRadioGroups);
      guardRender('modal scan', scanModal);
      // v1.9.3: run BEFORE upgradeProfileCards/fixStaticRows, which overwrite
      // [data-rating] with our local value (that made the filter's account gate
      // circular).
      guardRender('rating page refine', refineNativeRatingPage);
      // v1.11.3 (deep audit M5): run the sort BEFORE fixStaticRows rewrites the
      // server's % widths to px (the fallback would otherwise read nothing).
      guardRender('sort refine', refineNativeSort); // v1.6.0: quarter-aware refinement of the site's own sort, no new UI
      guardRender('profile cards', upgradeProfileCards);
      guardRender('capture reconcile', reconcileStaleCaptures);
      guardRender('static rows', fixStaticRows);
      guardRender('recent rows', healRecentRows);
      guardRender('log id adoption', adoptRenderedLogIds); // Surface NEW-1: recover log ids the site knows but we never captured
      guardRender('personal ratings', refinePersonalRatings); // v1.6.7: exact values appended to the site's own ratings tooltips
      guardRender('own server seed', seedOwnServerRatings); // v2.8.41: seed own server ratings on a fresh install
      guardRender('active filter chip', refineActiveFilterChip); // v1.10.6: the active-filter chip shows the exact quarter
      // cancelledReqIds is bounded like the bridge dedup state: a cancel can
      // only match a req id still in bridgeReqNonces, so an evicted id can no
      // longer be cancelled and a late response for it cannot restamp.
      diagModal();
      diagListing();
      diagSearch();
      // The native quarter anchor IS the visible bar now, so it must stay
      // shown; the old two-bar model hid it and that would blank the chart.
      // v2.4.0: every scan (init, Turbo re-scan, observer re-runs) re-evaluates
      // the browser session report; dedupe keeps unchanged pairs silent.
      reportSession();
      if (explicitAgain) scan();
    };
    // Mutation-driven scans coalesce: a mutating page otherwise re-ran the full
    // sweep every animation frame. Explicit callers keep the immediate path.
    const wait = fromObserver ? Math.max(0, SCAN_MIN_GAP_MS - (Date.now() - lastScanAt)) : 0;
    if (wait) setTimeout(run, wait);
    else if (document.hidden) setTimeout(run, 0); // rAF paused in hidden tabs: explicit scans must not be lost
    else requestAnimationFrame(run);
  }

  // Group un-upgraded star-radio inputs by their rating_<gameId> name and upgrade
  // them even when the container isn't .star-rating-field. Containers this
  // scanner already upgraded (marker without the .star-rating-field class) are
  // never seen by the main loop, so they are revisited here: a dead clone left
  // by a Turbo restore is dropped and a missing one is rebuilt instead of the
  // hidden native staying with no widget.
  function scanRadioGroups() {
    const groups = new Map();
    const upgraded = new Set();
    document.querySelectorAll('input.star-radio').forEach(r => {
      const m = /^rating_(\d+)$/.exec(r.name || '');
      if (!m) return;
      const up = r.closest('[data-qs-upgraded]');
      if (up) {
        if (!up.classList.contains('star-rating-field') && !up.classList.contains('qs-field')) upgraded.add(up);
        return;
      }
      const arr = groups.get(m[1]);
      if (arr) arr.push(r); else groups.set(m[1], [r]);
    });
    upgraded.forEach(container => {
      const gameId = gameIdOf(container);
      if (!/^\d+$/.test(String(gameId))) return;
      if (ensureLiveClone(container, gameId, false)) return;
      delete container.dataset.qsUpgraded;
      upgradeField(container);
    });
    groups.forEach((radios, gameId) => {
      if (reportedGroups.has(gameId)) return;
      const container = tightestContainer(radios);
      if (!container) {
        reportedGroups.add(gameId);
        console.warn(LOG, 'rating group', gameId, ': no common container found');
        return;
      }
      if (container.matches('.star-rating-field') || isSafeWidgetContainer(container)) {
        upgradeField(container);
        return;
      }
      reportedGroups.add(gameId);
      console.warn(LOG, 'skipped rating group', gameId, '— container is not a pure widget:', container);
    });
  }

  // Smallest ancestor containing exactly this group's radios and no others.
  function tightestContainer(radios) {
    let node = radios[0].parentElement;
    while (node && node !== document.documentElement) {
      const mine = node.querySelectorAll('input.star-radio');
      if (mine.length === radios.length && radios.every(r => node.contains(r))) return node;
      node = node.parentElement;
    }
    return null;
  }

  // A container safe to hide wholesale: only widget-ish content, no links/media.
  function isSafeWidgetContainer(el) {
    return !el.querySelector('a, img, video, iframe, svg, canvas, input:not(.star-radio)');
  }

  // One-time diagnostics: capture structures we can't see from here so the
  // per-surface handlers can be written against real DOM.
  let modalDiag = false;
  // v1.11.0 (deep audit m11): diagnostics persist page markup into extension storage
  // and console. Keep them off production Backloggd unless explicitly requested.
  const diagEnabled = () => !/(^|\.)backloggd\.com$/.test(location.hostname) || /[?&]qsdiag=1/.test(location.search);
  // v1.5.7 (race NO-GO): per-GAME snapshot map (was a single slot that leaked
  // across modal switches). Reconciled on modal close; cleared on Turbo.
  const modalOptimistic = new Map(); // gameId -> {prevStars, clicked}
  let modalTimer = null;
  function diagModal() {
    if (!diagEnabled() || modalDiag) return;
    const m = document.getElementById('modal-rating');
    if (!m) return;
    modalDiag = true;
    const radios = [...m.querySelectorAll('input[type=radio]')]
      .map(r => ({ name: r.name, id: r.id, value: r.value, checked: r.checked }));
    console.log(LOG, 'modal-rating present; radios:', JSON.stringify(radios).slice(0, 600));
    console.log(LOG, 'modal-rating HTML:', m.outerHTML.slice(0, 1200));
  }

  let listingDiag = false;
  function diagListing() {
    if (!diagEnabled() || listingDiag) return;
    const cards = document.querySelectorAll('.user-rating');
    if (!cards.length) return;
    listingDiag = true;
    console.log(LOG, `listing surface: ${cards.length} .user-rating card(s); first card HTML:`, cards[0].outerHTML.slice(0, 800));
    // v1.3.9 follow-up: the user's sorted-view + profile pages still render wrong
    // fills. Capture what rating markup these cards ACTUALLY contain (the earlier
    // paste truncated before any star row) so the paint path can be written against
    // real DOM instead of guessed structure.
    const rated = [...cards].filter(c => parseFloat(c.getAttribute('data-rating')) > 0);
    console.log(LOG, `listing diag: ${rated.length} card(s) with data-rating>0`);
    rated.slice(0, 3).forEach(c => {
      const rows = c.querySelectorAll('.star-ratings-static');
      console.log(LOG, 'card', c.getAttribute('game_id'), 'data-rating=' + c.getAttribute('data-rating'),
        '| .star-ratings-static:', rows.length,
        '| star-ish nodes:', c.querySelectorAll('[class*="star"]').length,
        '| HTML tail:', c.outerHTML.slice(-900));
    });
  }

  // Search-results page (/games/search/...): the widget partial there uses a
  // .star-rating-search container (radio ids rating_<value>_<gameId>) plus an
  // adjacent #delete_rating_<gameId> button carrying game_log_id. The server-
  // rendered markup (radio names, wrapper structure) is not in the JS bundle and
  // the site is behind an anti-bot wall, so capture it here on first sight via
  // console to write the per-surface handler against real DOM.
  let searchDiag = false;
  function diagSearch() {
    if (!diagEnabled() || searchDiag) return;
    const groups = document.querySelectorAll('.star-rating-search');
    if (!groups.length) return;
    searchDiag = true;
    const first = groups[0];
    const radios = [...first.querySelectorAll('input[type=radio]')]
      .map(r => ({ name: r.name, id: r.id, value: r.value, checked: r.checked }));
    console.log(LOG, `search surface: ${groups.length} .star-rating-search group(s); first group radios:`, JSON.stringify(radios).slice(0, 900));
    console.log(LOG, 'search container HTML:', first.outerHTML.slice(0, 1500));
    const del = document.querySelector('[id^="delete_rating_"]');
    if (del) {
      console.log(LOG, 'delete button sample:', del.outerHTML.slice(0, 300),
        JSON.stringify({ id: del.id, gameLogId: del.getAttribute('game_log_id'), cls: del.className }));
    }
  }

  // Relevance filter (mirrors the foreign added-node classification): our own .qs-field
  // inserts and text writes retriggered a full sweep at 10 Hz. Only added nodes
  // that could carry rating/identity surfaces trigger a scan.
  const SCAN_RELEVANT = '.star-rating-field,.star-ratings-static,.star-radio,.top-tooltip,.col-cus-user-games,.cancel-rating,#modal-rating,.user-rating,.stars-top,.star-rating-search';
  // The scan observer's relevance classification: only added nodes that could
  // carry rating/identity surfaces trigger a scan. The single MutationObserver
  // lives in content/client.js and hands every record batch here; the scan
  // scheduling below (coalescing, minimum gap) is unchanged.
  function ownOnMutations(records) {
    const relevant = records.some(rec => {
      const added = [...(rec.addedNodes || [])].some(n => {
        if (n.nodeType !== 1 || !n.querySelectorAll) return false;
        if (n.classList && n.classList.contains('qs-field')) return false;
        if (n.matches && n.matches(SCAN_RELEVANT)) return true;
        if (n.querySelector(SCAN_RELEVANT)) return true;
        return !!(n.querySelector && n.querySelector('a[href*="/u/"]'));
      });
      if (added) return true;
      // In-place site updates carry no added nodes: an attribute write on a
      // rating surface (data-rating/style/class), a text-node change inside
      // one, or the removal of one must still schedule a scan, or the site
      // re-rendering a rating in place would never reach the own surface.
      // Our own painted nodes are excluded so our writes do not retrigger
      // the sweep.
      const isOurs = n => {
        if (!(n && n.nodeType === 1 && n.hasAttribute)) return false;
        if (n.hasAttribute('data-qs-native')) return true;
        if (n.classList && n.classList.contains('qs-field')) return true;
        if (n.hasAttribute('data-qs-local-written')) {
          // N2: treat as ours only when the mark matches the live value; a site
          // re-render that overwrote data-rating must not be classified as ours.
          return n.getAttribute('data-rating') === n.dataset.qsLocalWritten;
        }
        return false;
      };
      if (rec.type === 'attributes') {
        const t = rec.target;
        if (!t || t.nodeType !== 1 || isOurs(t)) return false;
        const name = rec.attributeName;
        if (name !== 'data-rating' && name !== 'style') return false; // N1: class arm dead (observer never delivers class records)
        if (t.matches && t.matches(SCAN_RELEVANT)) return true;
        const p = t.parentElement;
        return !!(p && p.nodeType === 1 && p.matches && p.matches(SCAN_RELEVANT));
      }
      if (rec.type === 'characterData') {
        const p = rec.target && rec.target.parentElement;
        if (!p || p.nodeType !== 1 || isOurs(p)) return false;
        return !!(p.matches && p.matches(SCAN_RELEVANT));
      }
      return [...(rec.removedNodes || [])].some(n => {
        if (n.nodeType !== 1 || !n.querySelectorAll) return false;
        if (isOurs(n)) return false;
        return !!(n.matches && n.matches(SCAN_RELEVANT)) || !!n.querySelector(SCAN_RELEVANT);
      });
    });
    if (relevant) { scan(records); return; }
    // A foreign node can be the only evidence that the shared modal was
    // re-rendered (the site may leave a plain node behind). Reconcile only the
    // modal in that case; ignoring our own .qs-field roots prevents a rebuild
    // from scheduling itself again.
    const foreign = records.some(rec => [...(rec.addedNodes || []), ...(rec.removedNodes || [])].some(n => {
      if (n.nodeType !== 1) return false;
      return !(n.classList && n.classList.contains('qs-field'));
    }));
    if (foreign) guardRender('modal recovery', scanModal);
  }
  // F8 (audit): Turbo swaps replace the DOM wholesale — drop caches keyed to
  // the old document (hover previews, fallback-scanner skip list) so freshly
  // injected content is reconsidered instead of masked by stale negatives.
  function resetTurboCaches() {
    cancelStaleRevalidations(); previews.clear(); reportedGroups.clear();
    // Race#3 / Surface#4: identity detection can fail once before the nav is
    // hydrated (cached null would poison the gate for the whole document) and
    // pending async work must not cross a navigation boundary — bump the epoch
    // so in-flight storage reads/renders from the old page are dropped.
    // Detection cache + session-report pair live in the shared client
    // (content/client.js); reset them there so the next scan re-detects
    // identity and re-reports the pair after a navigation.
    { const c = window.__bgdQSClient; if (c && typeof c.resetIdentity === 'function') c.resetIdentity(); }
    accountScope = ''; // v1.8.2: a Turbo navigation may land on another account/context
    scopeAtLastScan = ''; // v1.11.1: re-detect the scope on the next scan
    // 2.6.1: accountScope is '' again, so widgets reconciled before identity
    // re-resolves write UNSCOPED keys; the one-shot migration gate must
    // re-arm with the scope, or those keys strand for this document's life
    // (the same one-shot class as the engine's migrated skip).
    migrationAttemptedWithAccount = false;
    interactionEpoch++;
    captureReconcileKey = ''; // a dropped reconcile pass must retry on the new page
    unionScope = ''; unionSet = null; unionEpoch = -1; // the union is per-document
    ownSeedScope = ''; ownSeedPending = ''; // re-seed after a navigation
    writeBoundaryEpoch++;
    // Caches keyed to the previous document/account generation: a restored
    // Turbo snapshot brings back markup, not observations.
    initSeq.clear();
    deadLogIds.clear();
    resetTipBoxWatch();
    lastScanAt = 0;
    // v1.6.2: sort cache/requests must not cross a navigation either.
    exactKey = '';
    exactStars.clear();
    sortReqSeq++;
    // v1.9.1: same for the rating-page filter cache/requests. The resolved
    // per-page intent is NOT cleared here: turbo:load also fires right after the
    // click that produced it (v1.9.2 fix); it is retired when N changes.
    filterExactKey = '';
    filterExactStars.clear();
    filterBinFallback.clear();
    filterReqSeq++;
    // v1.13.13: keep a guard that refers to the CURRENT URL (just set by the
    // native-cancel hook, or re-armed by popstate); real navigations away drop it.
    if (filterClearedKey && filterClearedKey !== location.pathname + location.search) filterClearedKey = '';
    staticRowStars.clear(); // v1.9.5: row cache must not survive a navigation
    siteZeroGames.clear(); // a restored snapshot brings markup, not observations
    // v2.8.62: heal bookkeeping is keyed to rows of the previous document —
    // expire it with them so old rows do not stay "recent" for the new page.
    recentlyFixedRows.clear();
    // v1.5.7: a pending modal-save reconciliation must not cross a navigation.
    if (modalTimer) { clearTimeout(modalTimer); modalTimer = null; }
    modalOptimistic.clear();
    lastConfirm.clear(); // v1.13.29: a delayed fail must not roll back the next page
    personalRatingsDone = false; // v1.6.7: new page, re-apply on next scan
  }
  // v1.9.4: back/forward navigation emits no turbo:click, so retire the resolved
  // quarter intent here too (a later plain visit must not inherit it).
  window.addEventListener('popstate', () => {
    filterIntended = null;
    // v1.13.12: a Turbo back/forward is same-document, so performance.navigation
    // keeps the ORIGINAL type; re-arm the in-memory guard from the durable record
    // when it matches this URL (fresh navigations are retired by the gate).
    const rec = readClearedFilter();
    if (rec && rec === location.pathname + location.search) filterClearedKey = rec;
  });
  // Turbo handler, registered with the shared client router
  // (content/client.js dispatches turbo:load own-first, then foreign).
  function ownOnTurboLoad() { resetTurboCaches(); scan(); }

  // v2.5.1 security review: the foreign surface signals a published or retired
  // profile map with this isolated-world event. It is still a DOM event on a
  // shared window, so page code can dispatch its own copy: only re-run the
  // refinements when the published map actually changed (identity + version).
  let lastRefineProfileSig = null;
  window.addEventListener('bgd-qs2-profile', () => {
    const pub = window.__bgdQS2Profile;
    const sig = pub ? String(pub.username) + ':' + String(pub.version) : 'none';
    if (sig === lastRefineProfileSig) return;
    lastRefineProfileSig = sig;
    try { refineNativeSort(); } catch (err) { console.warn(LOG, 'post-publish refine failed:', err); }
    // v2.5.11: the foreign rating filter reads the published map too, so a map
    // landing after the first refine must re-run the filter refine as well.
    try { refineNativeRatingPage(); } catch (err) { console.warn(LOG, 'post-publish filter refine failed:', err); }
  });
  // Turbo click handler, registered with the shared client router
  // (content/client.js). The body is the own-surface navigation bookkeeping
  // verbatim; only the listener registration moved.
  function ownOnTurboClick(ev) {
    // v1.9.3: a navigation STARTS here. Retire the previous page's resolved
    // intent now (the click that produced the current intent runs its handler
    // before this document-level listener, so its own navigation keeps it in
    // sessionStorage and resolves it on arrival). turbo:load must NOT clear it:
    // it fires after the first scans of the new page.
    // A SORT change within the same rating page keeps the same rating:N bin
    // and only drops ?qs (the site's sort navigation does not carry it):
    // retire the intent there and the quarter refinement desyncs from the
    // URL/radio even though nothing about the filter changed. Keep it when
    // the destination is the same bin on the same collection path prefix.
    let keepIntent = false;
    try {
      const dest = ev && ev.detail && ev.detail.url ? new URL(String(ev.detail.url), location.origin) : null;
      if (dest && filterIntended) {
        const dm = /(?:^|[;/])rating:(\d+)(?::[a-z]+)?(?:[;/]|$)/.exec(dest.pathname);
        const sameUser = dest.pathname.indexOf('/u/') === location.pathname.indexOf('/u/') &&
          dest.pathname.split('/').slice(0, 3).join('/') === location.pathname.split('/').slice(0, 3).join('/');
        keepIntent = !!(dm && parseInt(dm[1], 10) === filterIntended.N && sameUser);
      }
    } catch (_) {}
    if (!keepIntent) filterIntended = null;
    // v1.13.12: do NOT retire the durable cleared record here. The native-cancel
    // clear happens in a capture handler and Turbo then fires turbo:click for
    // the same interaction; clearing here lost the explicit clear on reload.
    // The navigation-type gate decides whether the record applies.
    resetTurboCaches();
    setTimeout(scan, 0);
  }

  // (shown.bs.modal is handled below together with the modal-snapshot settle)
  // v1.5.6 (parity MAJOR): the modal's optimistic quarter is display-only. When
  // the modal closes: if the site's saved state changed (page-widget checked
  // radio differs from the pre-click snapshot) persist the exact value; otherwise
  // roll the display back. v1.5.7: per-game snapshots, page radio only,
  // rollback-only when unverifiable, rollback only while memory holds the click.
  // Floor-coincidence edge: an unconfirmed save loses exact precision, never
  // creates a phantom.
  // v1.13.27: the site's log save is the one event that can confirm a modal
  // quarter. Two independent observations feed noteLogSave(): a capture-phase
  // submit listener (covers jQuery/form submits) and the MAIN-world fetch/XHR
  // stamps `data-qs-log-save` written by bridge-main.js. A FAILED request undoes
  // an optimistic confirmation (v1.13.28).
  const lastConfirm = new Map(); // gid -> {stars, prevStars, rid, at}
  function noteLogSave(gameId, ratingRaw, phase, rid, source) {
    const gid = String(gameId);
    if (ratingRaw == null || ratingRaw === '') return; // Number(null) would read as 0
    const r = Number(ratingRaw);
    if (!/^\d+$/.test(gid) || !Number.isFinite(r) || r < 0 || r > 10) return;
    const stars = r / 2;
    if (phase === 'fail') {
      const rec = lastConfirm.get(gid);
      if (!rec || rec.stars !== stars) return;
      if (Date.now() - rec.at > 15000) { lastConfirm.delete(gid); return; }
      // A fail only undoes the request it belongs to; the submit channel has no id.
      if (rec.rid != null && rid != null && rec.rid !== rid) return;
      lastConfirm.delete(gid);
      const s = state.get(gid);
      if (!s || Number(s.stars) !== stars) return;
      storageGet(starsKey(gid)).then(res => {
        if (!res.ok || res.value !== stars) return;
        const s2 = state.get(gid);
        if (!s2 || Number(s2.stars) !== stars) return;
        // a concurrent confirmation for this game supersedes this fail
        if (lastConfirm.has(gid)) return;
        storageRemove(starsKey(gid));
        setStateStars(gid, rec.prevStars);
        const mo2 = modalOptimistic.get(gid);
        if (mo2 && mo2.confirmed === stars) delete mo2.confirmed;
        console.log(LOG, 'log save FAILED for game', gid + ', undid exact', stars);
      });
      return;
    }
    if (phase === 'start') return;
    const inModal = [...document.querySelectorAll('.qs-field[data-qs-modal="1"]')]
      .some(w => w.getAttribute('data-game-id') === gid);
    if (!inModal) return; // no modal session for this game
    const mo = modalOptimistic.get(gid);
    // The carrier held the LAST clicked quarter when the site read it, so the
    // observation only confirms that exact value (a later click wins).
    if (mo && Number(mo.clicked) === stars) {
      mo.confirmed = stars;
      // bound the record set: Map keeps insertion order
      if (lastConfirm.size > 200) lastConfirm.delete(lastConfirm.keys().next().value);
      lastConfirm.set(gid, { stars, prevStars: mo.prevStars, rid: rid == null ? null : rid, at: Date.now() });
      // Persist now: the site may navigate before the modal's hidden reconcile.
      storageSet(starsKey(gid), stars);
      staticRowStars.set(gid, stars);
      paintStaticRowsFor(gid, stars);
    }
    console.log(LOG, 'log save observed (' + source + ') for game', gid + ', rating', r);
  }
  document.addEventListener('submit', ev => {
    const form = ev.target;
    const action = form && form.getAttribute ? (form.getAttribute('action') || '') : '';
    const m = /\/log\/(\d+)(?:[/?#]|$)/.exec(action);
    if (!m) return;
    const field = document.getElementById('modal-rating');
    const checked = field && field.querySelector('input[name="rating_modal"]:checked');
    // M4: submit channel only remembers the candidate value (mo.clicked is set by
    // commitStars when the user picks a quarter). Do NOT confirm/persist here: a
    // submit can be canceled by the site's own handler or never reach the server,
    // so confirming without bridge evidence leaves a phantom capture. Persistence
    // happens when bridge-main observes the matching request (rid) complete via
    // noteLogSave's 'ok' path.
    if (checked) {
      const mo = modalOptimistic.get(m[1]);
      if (mo) mo.clicked = Number(checked.value) / 2; // site scale 0-10 -> stars
    }
  }, true);
  const logSaveMo = new MutationObserver(records => {
    records.forEach(rec => {
      if (rec.attributeName !== 'data-qs-log-save') return;
      const raw = document.documentElement.getAttribute('data-qs-log-save');
      try { document.documentElement.removeAttribute('data-qs-log-save'); } catch (_) {}
      if (!raw) return;
      let list;
      try { list = JSON.parse(raw); } catch (err) { console.warn(LOG, 'bad log-save stamp:', err && err.message); return; }
      // the bridge stamps a QUEUE (array) so two saves in one observer batch are
      // not lost; older bridge instances stamped a single record.
      if (!Array.isArray(list)) list = [list];
      list.forEach(d => {
        if (!d) return;
        try { noteLogSave(d.gameId, d.rating, d.phase || 'ok', d.rid != null ? d.rid : null, 'bridge'); } catch (err) { console.error(LOG, 'bridge log-save note failed:', err); }
      });
    });
  });
  logSaveMo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-qs-log-save'] });
  function reconcileModalOptimistic() {
    modalOptimistic.forEach((mo, gid) => {
      const s = state.get(gid);
      // v1.12.0: only while memory still holds this session's latest click.
      if (!s || Number(s.stars) !== mo.clicked) return;
      // v1.13.27: a save observed for this exact value already persisted it.
      if (mo.confirmed != null && mo.confirmed === mo.clicked) return;
      // The site's save updates the PAGE widget's native radio; that is the only
      // reliable, self-independent signal we have (the modal group is ours).
      const nativeRadio = [...document.querySelectorAll('input.star-radio')]
        .find(r => r.name === 'rating_' + String(gid) && r.checked && !r.closest('#modal-rating'));
      const nativeNow = nativeRadio ? (parseFloat(nativeRadio.value) || 0) / 2 : null;
      const saved = mo.nativeAtClick != null && nativeNow != null && nativeNow !== mo.nativeAtClick;
      if (saved) {
        // observed save: keep the clicked quarter and persist it
        storageSet(starsKey(gid), mo.clicked);
        staticRowStars.set(gid, mo.clicked);
        paintStaticRowsFor(gid, mo.clicked);
      } else {
        // cancelled, failed, or unverifiable: roll back (never a phantom).
        // Floor-coincidence limit: a save whose floored radio equals the old
        // value is not observable and loses exact precision here.
        setStateStars(gid, mo.prevStars);
      }
    });
    modalOptimistic.clear();
  }
  document.addEventListener('hidden.bs.modal', () => {
    if (!modalOptimistic.size) return;
    if (modalTimer) clearTimeout(modalTimer);
    const reconcile = () => {
      // v1.5.8: while another modal is open, simply wait again (the map is kept
      // deliberately so entries reconcile after the LAST modal closes) instead
      // of dropping them on a bail/navigation. This also keeps the rollback
      // from fighting a newly opened modal's prefill.
      if (document.querySelector('.modal.show')) {
        modalTimer = setTimeout(reconcile, 400);
        return;
      }
      modalTimer = null;
      reconcileModalOptimistic();
    };
    modalTimer = setTimeout(reconcile, 400);
  });
  document.addEventListener('shown.bs.modal', () => {
    // v1.5.9: a NEW modal session must not inherit a stale snapshot. Settle any
    // pending entries first (their page-radio evidence is still readable), then
    // let the new session snapshot fresh.
    if (modalOptimistic.size) {
      if (modalTimer) { clearTimeout(modalTimer); modalTimer = null; }
      reconcileModalOptimistic();
    }
    // The shared modal can already contain the previous game's clone when the
    // shown event fires. Reconcile its identity synchronously so callers never
    // observe (or click) that stale clone while the deferred scan is pending.
    guardRender('modal reconcile', scanModal);
    scan();
  });
  // v1.13.15: on pages without #game-page-meta (home feed, profiles, lists) the
  // shared journal modal holds a per-game id of its own. Restore the native
  // field when it closes so the next opening (possibly a different game) starts
  // clean; shown.bs.modal rebuilds for the new id.
  document.addEventListener('hidden.bs.modal', ev => {
    const t = ev && ev.target;
    // v1.13.24: only the journal modal's own close may restore its field - a
    // nested modal's hidden event must not retire the snapshot mid-session.
    if (t && t.id && t.id !== 'journal-game-modal') return;
    const meta = document.querySelector('#game-page-meta[data-game-id]');
    if (meta && /^\d+$/.test(String(meta.dataset.gameId || ''))) {
      // v1.13.23: the modal clone persists on game pages, but its snapshot must
      // not outlive the session - a later F3 rebuild could otherwise restore an
      // outdated prefill. The carrier keeps its own stock metadata.
      const f = document.getElementById('modal-rating');
      if (f) delete f.dataset.qsRadioSnapshot;
      return; // game-page lifecycle
    }
    if (document.querySelector('#journal-game-modal.show')) return; // not fully closed
    const modalField = document.getElementById('modal-rating');
    if (!modalField) return;
    document.querySelectorAll('.qs-field[data-qs-modal="1"]').forEach(w => w.remove());
    // v1.13.19: the modal is already hidden, so modalGameId() would say 'modal';
    // read the container/form directly so a group repopulated for ANOTHER game
    // is never overwritten with the closed game's prefill.
    guardRender('modal restore', () => restoreModalFieldNative(modalField, modalGameIdAny() || 'modal'));
  });
  // v2.6 spike: the one-time unscoped migration must target the RESOLVED scope,
  // so hydrate the alias first when the identity is already known; without a
  // name the migration is a no-op and the late-scope branch handles it later.
  function bootScoped() {
    const name = selfUsername();
    if (!name) { scan(); return; }
    loadScopeAlias(name).then(() => migrateUnscopedStorage(scan), () => migrateUnscopedStorage(scan));
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootScoped);
  else bootScoped();

  // debug hooks for the empirical test phase (isolated world). NOTE: distinct name
  // from the MAIN-world bridge object (window.__bgdQS) — page-context eval reaches
  // the main world, so this hook must not collide with it.
  // Detection entries (isOwnProfileSurface / selfUsername / pageUser) are
  // provided by the shared client (content/client.js, loaded first); this
  // surface extends the same object with its capture entries.
  window.__bgdQSDebug = Object.assign(window.__bgdQSDebug || {}, {
    state, previews, scan, submitRating, clearRating, logKey, starsKey, initGame,
    // Race#9 remainder: the render entry points exposed so a probe can force a
    // paint throw and assert the caller still sees a consistent state/busy.
    renderAll, setStateStars, applySitePostRateUI,
    zoneAt,
    // v1.3.13: surface helpers exposed for live probing (the test drivers
    // drive these directly — e.g. F2 seedState preservation, F3 modal recovery).
    fixStaticRows, upgradeProfileCards,
    paintStaticRowsFor, zeroStaticRowsFor, patchProfileCardsFor, zeroProfileCardsFor,
    scanModal, rowGameId,
    // v1.3.15: reviewer-fix helpers exposed for live probing.
    // v1.3.17: adoption internals for dead-id / rendered-button tests.
    validStoredStars, adoptSiteLogId, adoptRenderedLogIds, markLogIdDead, deadLogIds,
    // v1.6.1: sort-refinement internals for live probing.
    // pageUser and the surface gates come from content/client.js.
    exactStars, refineNativeSort, foreignCollectionScope,
    // v1.10.1: the native picker's quarter-selection branch, callable without a
    // pointer event (the page cancels synthetic clicks).
    applyFilterQuarter,
    // v1.13.0: filter internals for live probing.
    filterExactStars, getFilterIntended: () => filterIntended,
    // v2.8.62: row/tooltip retry internals for live probing (one chain per row,
    // the heal window, and the tooltip painter).
    staticRowStars, recentlyFixedRows, rowRetryCount,
    scheduleRowRetry, healRecentRows,
    fixTipPopper, refixOpenTips, RECENT_ROW_MS,
  });

  /* Debug bridge to the main world: the main-world half lives in
   * content/bridge-main.js, declared as a "world": "MAIN" content script in
   * the manifest (page CSP cannot block Chrome-injected content scripts,
   * unlike inline <script> injection from this isolated-world script).
   *
   * Response channels (the bridge races both):
   *  1. postMessage — classic channel, but cross-world MessageEvent delivery
   *     proved unreliable in headless testing: requests arrive and execute,
   *     yet responses never surfaced in the main world.
   *  2. DOM stamp on <html> (data-qs-resp-<reqId>) — attributes are shared
   *     across worlds by definition (the data-qs-* state bridge relies on this),
   *     so this is the reliable channel; the bridge polls its own reqId's
   *     attribute and removes it when it finishes.
   *
   * submit/clear respond immediately with 'accepted' and run in the background:
   * an await inside the responder must never be able to stall the response.
   * Callers verify completion by polling state / the network log. */
  // Race#10: reqIds the caller cancelled (timeout). bridgeRespond refuses to
  // stamp them, so a late response cannot recreate a removed data-qs-resp-* attr.
  // Bounded like the dedup state below: a cancel only matches a req id still in
  // bridgeReqNonces, so an evicted oldest id can no longer be cancelled.
  const cancelledReqIds = new Map();
  // The MAIN-world bridge stamps its protocol version on <html>
  // (data-qs-proto); read it so the two halves can never silently disagree
  // after one side ships first. The constant is the fallback for a missing
  // stamp (bridge not injected on this page).
  const BRIDGE_PROTOCOL = (() => {
    const stamped = parseInt(document.documentElement.getAttribute('data-qs-proto'), 10);
    return stamped > 0 ? stamped : 2;
  })();

  function bridgeRespond(reqId, op, result, nonce) {
    // Race#10: never stamp a response for a cancelled (timed-out) request — the
    // caller has already removed its per-reqId attribute and stopped polling;
    // re-creating it here would leak data-qs-resp-* attributes on <html>.
    if (cancelledReqIds.has(String(reqId))) return;
    // proto lets the main-world bridge reject an answer from a mismatched script
    // version instead of treating an 'unknown op' string as a result.
    try { window.postMessage({ __bgdQSResp: true, reqId, op, proto: BRIDGE_PROTOCOL, result, nonce: nonce || null }, '*'); } catch (err) { console.warn(LOG, 'bridgeRespond postMessage failed:', err); }
    const payload = JSON.stringify({ reqId, op, proto: BRIDGE_PROTOCOL, result, nonce: nonce || null });
    // F9 (audit): per-reqId attribute stamp. The legacy single slot was removed in
    // v1.3.15 (Surface NEW-3): nothing read it, and it retained the last payload.
    try { document.documentElement.setAttribute('data-qs-resp-' + reqId, payload); } catch (err) { console.warn(LOG, 'bridgeRespond stamp failed:', err); }
  }

  // Harness storage tooling may only touch capture keys - never device keys,
  // session/settings, diagnostics or another account's scope. Scoped keys must
  // belong to the current account once it is known; the legacy unscoped numeric
  // form is allowed because the CDP harness seeds fixtures under it.
  // v2.6 spike: the harness also seeds the registry ROUTING hint families
  // (scope/uid/pub) - never active_scope, session, device or merge keys. The
  // caller keeps the whole proxy harness-gated (non-Backloggd host only).
  function bridgeStorageKeyAllowed(key) {
    const k = String(key);
    if (/^bgd_qs2_(?:scope|uid|pub)_[A-Za-z0-9_%:.-]+$/.test(k)) return true;
    const m = /^bgd_qs_(?:stars|log)_(.+)$/.exec(k);
    if (!m) return false;
    const rest = m[1];
    if (/^\d+$/.test(rest)) return true;
    const scope = accountKey();
    if (!scope) return true; // identity not resolved yet: key family is the bound
    return rest.indexOf(scope + '_') === 0 && /^\d+$/.test(rest.slice(scope.length + 1));
  }

  // v1.11.6: the REQUEST travels over the same DOM attribute channel as the
  // response. Chrome 158 no longer delivers MAIN->ISOLATED postMessage in this
  // harness, and attributes are shared across worlds by definition. Deduped by
  // reqId in case both channels deliver.
  const handledBridgeReq = new Set();
  const bridgeReqNonces = new Map();
  // Ops the handler actually answers. Anything else is never recorded, so a
  // page spamming unknown ops cannot grow the dedup state.
  const BRIDGE_OPS = new Set([
    'submit', 'clear', 'storageGet', 'storageSet', 'storageRemove',
    'all', 'scope', 'scan', 'initGame',
  ]);
  // Bounded FIFO for the dedup state. The dedup only has to cover the
  // two-channel delivery race for one request (milliseconds) plus any late
  // cancel; the cap is far beyond any burst, and an evicted id can no longer
  // receive a duplicate or a cancel that still matters.
  const BRIDGE_DEDUP_CAP = 1024;
  function rememberBridgeReq(rid, nonce) {
    handledBridgeReq.add(rid);
    bridgeReqNonces.set(rid, nonce);
    while (handledBridgeReq.size > BRIDGE_DEDUP_CAP) {
      const oldest = handledBridgeReq.values().next().value;
      handledBridgeReq.delete(oldest);
      bridgeReqNonces.delete(oldest);
    }
  }
  function handleBridgeRequest(d) {
    if (!d || d.__bgdQSReq !== true) return;
    // Validate before recording: protocol, bounded numeric id, known op.
    if (d.proto !== BRIDGE_PROTOCOL) return;
    const rid = String(d.reqId);
    if (!/^\d{1,18}$/.test(rid)) return;
    // v1.11.7: a cancel is a LATE notice for a reqId we already handled - route
    // it before dedupe only when its protocol and nonce match that request.
    if (d.op === 'cancel') {
      if (typeof d.nonce !== 'string' || !d.nonce ||
          bridgeReqNonces.get(rid) !== d.nonce) return;
      cancelledReqIds.set(rid, Date.now());
      while (cancelledReqIds.size > BRIDGE_DEDUP_CAP) {
        cancelledReqIds.delete(cancelledReqIds.keys().next().value);
      }
      try { document.documentElement.removeAttribute('data-qs-resp-' + rid); } catch (_) {}
      return;
    }
    if (!BRIDGE_OPS.has(d.op)) return;
    if (handledBridgeReq.has(rid)) return;
    rememberBridgeReq(rid, typeof d.nonce === 'string' ? d.nonce : null);
    const { op, gameId } = d;
    // Both request channels are page-writable, so mutating/storage ops exist
    // only in the local harness (non-Backloggd host); the real site gets none.
    const harness = !/(^|\.)backloggd\.com$/.test(location.hostname);
    if (op === 'submit') {
      if (!harness) { bridgeRespond(d.reqId, op, 'error: forbidden', d.nonce); return; }
      bridgeRespond(d.reqId, op, 'accepted', d.nonce);
      Promise.resolve(submitRating(String(gameId), d.stars))
        .catch(err => console.error(LOG, 'bridge submit failed:', err));
    } else if (op === 'clear') {
      if (!harness) { bridgeRespond(d.reqId, op, 'error: forbidden', d.nonce); return; }
      bridgeRespond(d.reqId, op, 'accepted', d.nonce);
      Promise.resolve(clearRating(String(gameId)))
        .catch(err => console.error(LOG, 'bridge clear failed:', err));
    } else if (op === 'storageGet' || op === 'storageSet' || op === 'storageRemove') {
      // test/debug hook: chrome.storage lives in THIS world only; the main-world
      // bridge proxies through here so page-context tooling can seed/inspect it.
      if (!harness || !bridgeStorageKeyAllowed(d.key)) {
        bridgeRespond(d.reqId, op, 'error: forbidden', d.nonce);
        return;
      }
      Promise.resolve((async () => {
        if (op === 'storageGet') return await storageGet(String(d.key));
        if (op === 'storageSet') {
          const ok = await storageSet(String(d.key), d.value);
          return ok ? 'ok' : 'error: storage write failed';
        }
        const ok = await storageRemove(String(d.key));
        return ok ? 'ok' : 'error: storage remove failed';
      })()).then(r => bridgeRespond(d.reqId, op, r, d.nonce))
        .catch(err => bridgeRespond(d.reqId, op, 'error: ' + (err && err.message), d.nonce));
    } else {
      let result = null;
      try {
        if (op === 'all') result = harness ? [...state.entries()].map(([k, v]) => [k, { ...v }]) : 'error: forbidden';
        // v2.6 spike diagnostics: the resolved scope and the alias projection.
        // Read-only and harness-only, like `all`.
        else if (op === 'scope') result = harness ? {
          scope: accountKey(),
          lastResolvedScope,
          aliasKey: scopeAliasKey,
          aliasSid: scopeAlias ? scopeAlias.sid : null,
          // diagnostics for the §6h spike: the scope-keyed row cache
          staticRow4001: staticRowStars.has('4001') ? staticRowStars.get('4001') : 'absent',
        } : 'error: forbidden';
        else if (op === 'scan') {
          // A scan reads/writes storage through adoption and can replace the
          // filter URL: same harness-only rule as every other side-effecting op.
          if (!harness) result = 'error: forbidden';
          else { scan(); result = 'ok'; }
        }
        // test/debug hook: re-run a game's init decision path (storage restore +
        // stale revalidation) without a page reload — used by the CDP suite to
        // exercise the conservative-wipe guard deterministically. `logId` optionally
        // overrides the in-memory log id (the main-world state proxy is write-only,
        // so tests cannot reset it directly). Harness-only: the page must never set
        // a log id or drive reconciliation on the real site.
        else if (op === 'initGame') {
          if (!harness) result = 'error: forbidden';
          else {
            const s = state.get(String(gameId));
            // v1.11.3: the override is a LOG ID - only null or digits.
            if (s && d.logId !== undefined && (d.logId === null || /^\d+$/.test(String(d.logId)))) s.logId = d.logId;
            // v1.3.27 (surface NEW-2): pass the RAW value. Number(...) coercion here
            // would turn true -> 1 or '4.5' -> 4.5 before initGame's type check ran.
            // v1.7.6: initGame is async; never leave its rejection unhandled.
            Promise.resolve(initGame(String(gameId), d.nativeStars))
              .catch(err => console.error(LOG, 'bridge initGame failed:', err));
            result = 'ok';
          }
        }
        else result = 'unknown op: ' + op;
      } catch (err) { result = 'error: ' + (err && err.message); }
      bridgeRespond(d.reqId, op, result, d.nonce);
    }
  }

  // Channel 1 (historical): cross-world postMessage, origin-checked. May not be
  // delivered on newer Chromium, so it is no longer the only request channel.
  window.addEventListener('message', e => {
    if (e.origin !== location.origin || e.source !== window) return;
    handleBridgeRequest(e.data);
  });
  // Channel 2 (v1.11.6): request stamped on <html> by the MAIN-world bridge,
  // consumed here by a MutationObserver (attributes cross worlds by definition).
  const bridgeReqMo = new MutationObserver(records => {
    records.forEach(rec => {
      const name = rec.attributeName;
      if (rec.type !== 'attributes' || !name || !name.startsWith('data-qs-req-')) return;
      const raw = document.documentElement.getAttribute(name);
      if (raw == null) return;
      let parsed;
      try { parsed = JSON.parse(raw); }
      catch (err) { console.warn(LOG, 'bridge request not yet parseable, deferred:', err && err.message); return; }
      try { document.documentElement.removeAttribute(name); } catch (err) { console.warn(LOG, 'bridge request attr remove failed:', err); }
      handleBridgeRequest(parsed);
    });
  });
  bridgeReqMo.observe(document.documentElement, { attributes: true });

  // Register this surface with the shared client router (content/client.js):
  // its single observer / Turbo / resize dispatch reaches the handlers below.
  // Every handler body is the own-profile implementation above.
  if (window.__bgdQSClient && typeof window.__bgdQSClient.registerOwn === 'function') {
    window.__bgdQSClient.registerOwn({
      scan: scan,
      onRepaint: repaintOwnSurface,
      onMutations: ownOnMutations,
      onTurboLoad: ownOnTurboLoad,
      onTurboClick: ownOnTurboClick,
    });
  }

})();