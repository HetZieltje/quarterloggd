'use strict';

// Fixture-backed NORMAL-PATH coverage for the real content layer
// (content/client.js + content/own-profile.js, booted together in order).
// render-safety.test.js / dead-context.test.js cover error containment only;
// this file boots the real IIFE (no mocks of its functions) against a faithful
// fake DOM/chrome and asserts what the script DOES on its happy paths:
//  1. a real .star-rating-field.rating-log radio fixture is upgraded, a pointer
//     click captures a quarter rating, persists it and repaints the UI;
//     plus the fallback radio-group container and the rating-filter picker;
//  2. chrome.storage.onChanged invalidates and repaints/refreshes a rating;
//  3. a controllable MutationObserver discovers widgets inserted after boot
//     and the documented teardown removes modal/filter clones on removal.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('./harness.js');
const {
  ContentElement, createRig, ratingField, gamePageMeta, csrfToken, setStarRects,
} = require('./content-fixtures.js');

const CLIENT_SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'content', 'client.js'), 'utf8');
const OWN_SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'content', 'own-profile.js'), 'utf8');
const HIST_SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'content', 'histogram.js'), 'utf8');
// Boot order matters (geometry stub is pre-installed by the rig): the shared
// client first (surface detection + registry), then the own-profile surface.
const SRC = CLIENT_SRC + '\n;\n' + OWN_SRC;

const wait = ms => new Promise(r => setTimeout(r, ms));

function okRateResponse(logId) {
  return {
    status: 200,
    ok: true,
    clone() { return { json: () => Promise.resolve({ game_log_id: logId || '9001', game_log_status: 'played' }) }; },
  };
}

// Common game-page fixture: csrf meta, #game-page-meta, one native widget with
// a checked 4-star (site value 8) radio, and the site's post-rate parity nodes.
async function bootGamePage(seed) {
  const rig = createRig({
    storage: seed || {},
    location: { hostname: 'test.local', pathname: '/games/42', href: 'http://test.local/games/42' },
  });
  csrfToken(rig.doc, 'csrf-42');
  gamePageMeta(rig.doc, 42);
  const wrap = rig.doc.createElement('div');
  rig.doc.body.appendChild(wrap);
  const field = ratingField(rig.doc, { gameId: 42, checkedValue: 8, parent: wrap, logId: '9001' });

  const played = rig.doc.createElement('div');
  played.className = 'played-btn-container';
  played.setAttribute('game_id', '42');
  played.appendChild(rig.doc.createElement('button'));
  wrap.appendChild(played);
  const logBtn = rig.doc.createElement('div');
  logBtn.className = 'log-editor-btn btn-main';
  logBtn.setAttribute('game_id', '42');
  const fresh = rig.doc.createElement('div');
  fresh.className = 'log-editor-btn-new';
  const edit = rig.doc.createElement('div');
  edit.className = 'log-editor-btn-edit d-none';
  logBtn.append(fresh, edit);
  wrap.appendChild(logBtn);

  rig.setFetch((url) => {
    if (String(url).indexOf('/rate/42') === 0) return Promise.resolve(okRateResponse('9001'));
    if (String(url).indexOf('/delete-rating/') === 0) return Promise.resolve({ status: 200, ok: true });
    return Promise.resolve({ status: 200, ok: true });
  });
  rig.boot(SRC);
  await rig.settle();
  return { rig, field, wrap, played, logBtn, fresh, edit, clone: field.nextElementSibling };
}

/* ------------------------------------------------------------------ *
 * 1) Normal rating-field/radio + click capture flow
 * ------------------------------------------------------------------ */

test('game-page .star-rating-field.rating-log is upgraded from its checked radio and renders quarter stars', async () => {
  const { rig, field, clone } = await bootGamePage();
  const dbg = rig.debug();

  assert.equal(field.dataset.qsUpgraded, '1');
  assert.equal(field.style.display, 'none');
  assert.ok(clone && clone.classList.contains('qs-field'), 'clone inserted as next sibling');
  assert.equal(clone.dataset.gameId, '42');
  assert.equal(clone.querySelectorAll('.qs-star').length, 5);
  assert.ok(clone.querySelectorAll('.qs-star').every(s => s.querySelector('.qs-base') && s.querySelector('.qs-fill')));
  // Native radio value 8 (site 0-10 scale) seeds 4 stars, with no stored value.
  assert.equal(dbg.state.get('42').stars, 4);
  assert.equal(clone.dataset.qsStars, '4');
  // The native widget's ::before glyph and colors are mirrored, not invented.
  assert.equal(clone.style.getPropertyValue('--qs-font'), 'FontAwesome');
  assert.equal(clone.querySelector('.qs-base').textContent, '\uF005');
});

test('a native-style click on the cloned quarter bar captures 3.75 stars, persists it and repaints the UI', async () => {
  const { rig, field, clone, played, logBtn, fresh, edit } = await bootGamePage();
  setStarRects(clone); // five 20px glyph boxes: star 4 spans x=60..80

  clone.querySelector('.qs-stars').fire('click', { clientX: 70 }); // 50% into star 4 => 3.75
  await rig.settle();

  const post = rig.fetchCalls.find(c => c.url === '/rate/42');
  assert.ok(post, 'POST /rate/42 issued');
  assert.equal(post.init.method, 'POST');
  assert.equal(post.init.body, 'rating=7.5'); // 3.75 stars on the site's 0-10 scale
  assert.equal(post.init.headers['X-CSRF-Token'], 'csrf-42');

  const s = rig.debug().state.get('42');
  assert.equal(s.stars, 3.75);
  assert.equal(s.logId, '9001');
  assert.equal(s.busy, false);
  assert.equal(rig.storage.data.get('bgd_qs_stars_42'), 3.75);
  assert.equal(rig.storage.data.get('bgd_qs_log_42'), '9001');

  assert.equal(clone.dataset.qsStars, '3.75');
  assert.equal(clone.dataset.qsLog, '9001');
  // Fractional fill: star 4 is 75% filled, star 5 empty; committed (not preview).
  const fills = clone.querySelectorAll('.qs-fill');
  assert.equal(fills[3].style.width, '15px');
  assert.equal(fills[4].style.width, '0px');
  assert.equal(fills[4].style.visibility, 'hidden');
  assert.equal(clone.hasAttribute('data-qs-preview'), false);
  assert.equal(clone.querySelector('.qs-cancel').classList.contains('d-none'), false);

  // Site-parity post-rate DOM updates (the native success handler's T()/A()).
  assert.ok(played.classList.contains('btn-play-fill'));
  assert.equal(played.querySelector('button').getAttribute('play_type'), 'played');
  assert.ok(logBtn.classList.contains('btn-general'));
  assert.equal(logBtn.classList.contains('btn-main'), false);
  assert.ok(fresh.classList.contains('d-none'));
  assert.equal(edit.classList.contains('d-none'), false);
  assert.ok(rig.logs.some(l => l.indexOf('POST /rate/42 rating=7.5') >= 0));
});

test('clicking the native-style × clear button deletes the log and clears capture/storage/UI', async () => {
  const { rig, clone } = await bootGamePage({ bgd_qs_stars_42: 4, bgd_qs_log_42: '9001' });

  assert.equal(rig.debug().state.get('42').logId, '9001'); // restored from storage by initGame
  clone.querySelector('.qs-cancel').fire('click', { preventDefault() {} });
  await rig.settle();

  const del = rig.fetchCalls.find(c => c.url === '/delete-rating/9001');
  assert.ok(del, 'DELETE /delete-rating/9001 issued');
  assert.equal(del.init.method, 'DELETE');
  const s = rig.debug().state.get('42');
  assert.equal(s.stars, 0);
  assert.equal(s.logId, null);
  assert.equal(s.busy, false);
  assert.equal(rig.storage.data.has('bgd_qs_stars_42'), false);
  assert.equal(rig.storage.data.has('bgd_qs_log_42'), false);
  assert.equal(clone.dataset.qsStars, '0');
  assert.equal(clone.dataset.qsLog, '');
  assert.ok(clone.querySelector('.qs-cancel').classList.contains('d-none'));
});

test('a fallback rating radio group (no .star-rating-field wrapper) is still upgraded', async () => {
  const rig = createRig({ location: { hostname: 'test.local', pathname: '/games/55', href: 'http://test.local/games/55' } });
  gamePageMeta(rig.doc, 55);
  const block = rig.doc.createElement('div');
  block.className = 'rating-block';
  rig.doc.body.appendChild(block);
  ratingField(rig.doc, { gameId: 55, checkedValue: 8, parent: block, cancel: false });
  rig.boot(SRC);
  await rig.settle();

  const clone = block.querySelector('.qs-field');
  assert.ok(clone, 'fallback container got a live clone');
  assert.equal(clone.dataset.gameId, '55');
  assert.equal(rig.debug().state.get('55').stars, 4);
  assert.equal(clone.dataset.qsStars, '4');
});

test('the site rating-filter picker is upgraded and a quarter click records the exact intent', async () => {
  const rig = createRig({ location: { hostname: 'test.local', pathname: '/search', href: 'http://test.local/search' } });
  const wrap = rig.doc.createElement('div');
  rig.doc.body.appendChild(wrap);
  const cancel = rig.doc.createElement('button');
  cancel.className = 'cancel-rating';
  wrap.appendChild(cancel);
  const field = ratingField(rig.doc, {
    gameId: 0, name: 'filters[rating]', className: 'star-rating-field rating-filter',
    checkedValue: 8, values: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], parent: wrap, cancel: false,
  });
  const radios = field.querySelectorAll('input[name="filters[rating]"]');
  let changes = 0;
  radios.forEach(r => r.addEventListener('change', () => { changes++; }));
  rig.boot(SRC);
  await rig.settle();

  const clone = field.nextElementSibling;
  assert.ok(clone && clone.dataset.qsFilterWidget === '1', 'filter picker got a quarter clone');
  assert.equal(clone.dataset.qsStars, '4'); // checked site bin 8 => 4 stars
  setStarRects(clone);

  clone.querySelector('.qs-stars').fire('click', { clientX: 70 }); // 3.75 stars
  await rig.settle();

  assert.equal(rig.debug().state.get('__filter__').stars, 3.75);
  assert.equal(clone.dataset.qsStars, '3.75');
  const intent = JSON.parse(rig.sessionStorage.getItem('bgd_qs_filter_intent'));
  assert.equal(intent.value, 3.75);
  assert.equal(intent.bin, 7);
  assert.equal(radios.find(r => r.value === '7').checked, true, 'native bin radio checked');
  assert.equal(changes, 1, 'change event dispatched to the site');
});

/* ------------------------------------------------------------------ *
 * 2) chrome.storage.onChanged -> repaint / refresh
 * ------------------------------------------------------------------ */

test('a bgd_qs_stars_ storage change repaints static rows and refreshes the native sort', async () => {
  const rig = createRig({
    storage: { bgd_qs_stars_42: 2, bgd_qs_stars_43: 4 },
    location: {
      hostname: 'test.local',
      pathname: '/u/TestUser/games/by/user-rating/',
      href: 'http://test.local/u/TestUser/games/by/user-rating/',
    },
  });
  const grid = rig.doc.createElement('div');
  grid.id = 'user_games';
  rig.doc.body.appendChild(grid);
  const cols = {};
  [
    ['42', '4'], ['43', '8'], ['44', '6'],
  ].forEach(([gid, rating]) => {
    const col = rig.doc.createElement('div');
    col.className = 'col-cus-user-games';
    const card = rig.doc.createElement('div');
    card.className = 'user-rating';
    card.setAttribute('game_id', gid);
    card.setAttribute('data-rating', rating);
    const row = rig.doc.createElement('div');
    row.className = 'star-ratings-static';
    row._gameId = gid;
    row.appendChild(rig.doc.createElement('div')).className = 'stars-top';
    card.appendChild(row);
    col.appendChild(card);
    grid.appendChild(col);
    cols[gid] = col;
  });
  rig.boot(SRC);
  await rig.settle();

  // Server-floored order (desc): 43(4★), 44(3★), 42(2★).
  assert.equal(cols['43'].style.order, '0');
  assert.equal(cols['44'].style.order, '1');
  assert.equal(cols['42'].style.order, '2');
  assert.ok(rig.geometryCalls.some(c => c.row._gameId === '42' && c.stars === 2));

  // A realistic external rating change: 42 goes from 2 to 4.5 stars.
  const before = rig.geometryCalls.length;
  rig.chrome.storage.local.set({ bgd_qs_stars_42: 4.5 });
  await rig.settle();

  assert.ok(
    rig.geometryCalls.slice(before).some(c => c.row._gameId === '42' && c.stars === 4.5),
    'the changed rating is repainted on its static row',
  );
  assert.equal(cols['42'].style.order, '0', 'sort refreshed from the new exact value');
  assert.equal(cols['43'].style.order, '1');
  assert.equal(cols['44'].style.order, '2');
});

/* ------------------------------------------------------------------ *
 * 3) Controllable MutationObserver: discover inserted widgets / teardown
 * ------------------------------------------------------------------ */

test('observer discovers a rating widget inserted after boot, renders it, and tears modal/filter clones down on removal', async () => {
  const rig = createRig({ location: { hostname: 'test.local', pathname: '/games/77', href: 'http://test.local/games/77' } });
  gamePageMeta(rig.doc, 77);
  rig.boot(SRC);
  await rig.settle();
  assert.equal(rig.doc.querySelectorAll('.qs-field').length, 0, 'nothing upgraded at boot');

  // Insert a supported .star-rating-field widget AFTER boot, then deliver a
  // childList record to the same observers the real script registered.
  const field = ratingField(rig.doc, { gameId: 77, checkedValue: 6, parent: rig.doc.body, logId: '7777' });
  rig.emitAdded(field);
  await wait(140); // scan(fromObserver) is debounced by SCAN_MIN_GAP_MS
  await rig.settle();

  assert.equal(field.dataset.qsUpgraded, '1');
  const clone = field.nextElementSibling;
  assert.ok(clone && clone.classList.contains('qs-field'), 'inserted widget discovered and cloned');
  assert.equal(clone.dataset.qsStars, '3');
  assert.equal(rig.debug().state.get('77').stars, 3);

  // A log-modal rating widget inserted later is discovered too.
  const modal = rig.doc.createElement('div');
  modal.id = 'modal-rating';
  const mRadio = rig.doc.createElement('input');
  mRadio.type = 'radio';
  mRadio.name = 'rating_modal';
  mRadio.value = '8';
  mRadio.checked = true;
  const mOther = rig.doc.createElement('input');
  mOther.type = 'radio';
  mOther.name = 'rating_modal';
  mOther.value = '2';
  mOther.checked = false;
  modal.append(mRadio, mOther);
  rig.doc.body.appendChild(modal);
  rig.emitAdded(modal);
  await wait(140);
  await rig.settle();

  const mClone = rig.doc.querySelector('.qs-field[data-qs-modal="1"]');
  assert.ok(mClone, 'modal widget discovered and rendered');
  assert.equal(modal.style.display, 'none');
  assert.ok(modal.querySelector('input[data-qs-mirror]'), 'native carrier radio tagged in place');
  assert.ok(rig.debug().state.get('77'), 'state retained for the game across widget surfaces');

  // Remove the modal field: the real script promises clone teardown.
  modal.remove();
  const probe = rig.doc.createElement('div');
  probe.className = 'star-rating-field';
  rig.doc.body.appendChild(probe);
  rig.emitAdded(probe);
  await wait(140);
  await rig.settle();
  assert.equal(rig.doc.querySelectorAll('.qs-field[data-qs-modal="1"]').length, 0, 'orphan modal clone removed');
  assert.ok(rig.debug().state.get('77'), 'widget teardown does not erase captured rating state');
});

test('an observer-driven scan replaces a dead (Turbo-restored) clone and keeps the captured rating', async () => {
  const { rig, field, clone } = await bootGamePage();

  // A restored snapshot brings back the markup but not the live listeners.
  clone.__qsLive = false;
  const probe = rig.doc.createElement('div');
  probe.className = 'star-rating-field';
  rig.doc.body.appendChild(probe);
  rig.emitAdded(probe);
  await wait(140);
  await rig.settle();

  const rebuilt = field.nextElementSibling;
  assert.notEqual(rebuilt, clone, 'dead clone replaced, not reused');
  assert.equal(clone.isConnected, false, 'dead clone removed');
  assert.ok(rebuilt && rebuilt.classList.contains('qs-field') && rebuilt.__qsLive, 'fresh live clone rendered');
  assert.equal(rebuilt.dataset.qsStars, '4');
  assert.equal(rig.debug().state.get('42').stars, 4, 'rebuild preserves captured state');
});

test('removing the rating-filter picker drops its clone on the next observer-driven scan', async () => {
  const rig = createRig({ location: { hostname: 'test.local', pathname: '/search', href: 'http://test.local/search' } });
  const wrap = rig.doc.createElement('div');
  rig.doc.body.appendChild(wrap);
  const field = ratingField(rig.doc, {
    gameId: 0, name: 'filters[rating]', className: 'star-rating-field rating-filter',
    checkedValue: 6, values: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], parent: wrap, cancel: false,
  });
  rig.boot(SRC);
  await rig.settle();
  assert.equal(rig.doc.querySelectorAll('.qs-field[data-qs-filter-widget="1"]').length, 1);

  field.remove();
  const probe = rig.doc.createElement('div');
  probe.className = 'star-rating-field';
  rig.doc.body.appendChild(probe);
  rig.emitAdded(probe);
  await wait(140);
  await rig.settle();
  assert.equal(rig.doc.querySelectorAll('.qs-field[data-qs-filter-widget="1"]').length, 0, 'orphan filter clone removed');
});

/* ------------------------------------------------------------------ *
 * 4) Personal-ratings histogram quarter buckets
 * ------------------------------------------------------------------ */

// The site bins a rating at the half star it FLOORS to (submitRating posts
// stars*2 and backloggd keeps the floored value), so the site's 2.5 half-bin
// holds the true 2.5 games PLUS every 2.75 game floored into it. The histogram
// must subtract each local value from floor(v*2) - the bin the site actually
// counted it in - or the 2.5 bar keeps the 2.75 games and wrongly pulls the 2.25
// games out, reading higher than the 2.5 filter shows. Fixture built to the
// user's real numbers: true 2.5 = 28, true 2.75 = 14, site 2.5 bin = 42, and the
// buggy round-based bucket read the 2.5 bar as 34.
test('the personal-ratings histogram buckets each local quarter exactly and never inflates a half-star bar with the quarter above it', async () => {
  const seed = {};
  let gid = 100;
  for (let i = 0; i < 8; i++) seed['bgd_qs_stars_TestUser_' + (gid++)] = 2.5;   // 8 local 2.5
  for (let i = 0; i < 14; i++) seed['bgd_qs_stars_TestUser_' + (gid++)] = 2.75; // 14 local 2.75
  for (let i = 0; i < 8; i++) seed['bgd_qs_stars_TestUser_' + (gid++)] = 2.25;  // 8 local 2.25

  const rig = createRig({
    storage: seed,
    location: {
      hostname: 'test.local',
      pathname: '/u/TestUser/games/by/user-rating/',
      href: 'http://test.local/u/TestUser/games/by/user-rating/',
    },
  });
  // Identity: the nav "My Profile" link resolves the signed-in account.
  const nav = rig.doc.createElement('a');
  nav.textContent = 'My Profile';
  nav.setAttribute('href', '/u/TestUser');
  rig.doc.body.appendChild(nav);

  // The site's native half-star histogram columns. Each column carries its count
  // in data-tippy-content and its half-bin in the rating:N href.
  const host = rig.doc.createElement('div');
  host.id = 'ratings-bars-height';
  rig.doc.body.appendChild(host);
  const column = (bin, count) => {
    const col = rig.doc.createElement('div');
    col.className = 'top-tooltip';
    col.setAttribute('data-tippy-content', count + ' | ' + (bin / 2) + ' \u2605 Ratings');
    const a = rig.doc.createElement('a');
    a.setAttribute('href', '/u/TestUser/games/by/user-rating/rating:' + bin + '/');
    const bar = rig.doc.createElement('div');
    bar.className = 'bar-h';
    a.appendChild(bar);
    col.appendChild(a);
    host.appendChild(col);
    return col;
  };
  // Site 2.5 bin (5): 20 site-only + 8 local 2.5 + 14 local 2.75 = 42.
  // Site 2.0 bin (4): the 8 local 2.25 games the site floored into it.
  column(5, 42);
  column(4, 8);

  // Capture the quarter buckets the shared histogram module is handed.
  let capturedQc = null;
  rig.windowObj.__bgdQSHistogram = {
    countSource: () => ({ originals: null, quarterDirect: false }),
    treatColumns: (cols, qc) => { capturedQc = qc; return 0; },
    rewriteAxis: () => {},
  };

  rig.boot(SRC);
  await rig.settle();

  assert.ok(capturedQc, 'refinePersonalRatings painted the histogram');
  // qi = stars*4: 8=2.0, 9=2.25, 10=2.5, 11=2.75.
  assert.equal(capturedQc[10], 28, '2.5 bar = the true 2.5 count, not the floored-bin total');
  assert.equal(capturedQc[11], 14, '2.75 bar = the local 2.75 count');
  assert.equal(capturedQc[9], 8, '2.25 bar = the local 2.25 count');
  assert.equal(capturedQc[8], 0, '2.0 bar must not absorb the 2.25 games');
});

/* ------------------------------------------------------------------ *
 * 5) Stale capture reconciliation against the site's own listing
 * ------------------------------------------------------------------ */

// Minimal DOMParser backed by ContentElement so the shared pagination walker
// can parse fetched pages and <turbo-stream><template> fragments inside the vm
// sandbox. Attribute values intentionally stay raw (without decoding &amp;) so
// the tests also exercise own-profile.js's entity decoding.
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
function makeFakeDOMParser() {
  return class FakeDOMParser {
    parseFromString(html) {
      const s = String(html || '');
      const fakeDoc = {
        _byId: new Map(),
        getElementById(id) { return fakeDoc._byId.get(id) || null; },
        querySelectorAll(sel) { return root.querySelectorAll(sel); },
        querySelector(sel) { return root.querySelector(sel); },
      };
      const root = new ContentElement('body', fakeDoc);
      const stack = [root];
      const tokenRe = /<!--[\s\S]*?-->|<\/([A-Za-z][\w-]*)\s*>|<([A-Za-z][\w-]*)([^>]*?)(\/?)>|([^<]+)/g;
      let m;
      while ((m = tokenRe.exec(s)) !== null) {
        if (m[0].indexOf('<!--') === 0) continue;
        if (m[1]) {
          const closeTag = m[1].toUpperCase();
          for (let i = stack.length - 1; i > 0; i--) {
            if (stack[i].tagName === closeTag) { stack.length = i; break; }
          }
          continue;
        }
        if (m[2]) {
          const tag = m[2].toLowerCase();
          const upper = tag.toUpperCase();
          const el = new ContentElement(tag, fakeDoc);
          const attrRe = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
          let am;
          while ((am = attrRe.exec(m[3] || '')) !== null) {
            const val = am[2] !== undefined ? am[2] : (am[3] !== undefined ? am[3] : (am[4] !== undefined ? am[4] : ''));
            el.setAttribute(am[1], val);
          }
          stack[stack.length - 1].appendChild(el);
          if (tag === 'script' || tag === 'style') {
            const endRe = new RegExp('</' + tag + '\\s*>', 'i');
            endRe.lastIndex = 0;
            const rest = s.slice(tokenRe.lastIndex);
            const em = endRe.exec(rest);
            if (em) {
              el.textContent = rest.slice(0, em.index);
              tokenRe.lastIndex += em.index + em[0].length;
            }
            continue;
          }
          if (tag === 'template') {
            const fragDoc = {
              _byId: new Map(),
              getElementById(id) { return fragDoc._byId.get(id) || null; },
            };
            const content = new ContentElement('#fragment', fragDoc);
            content.getElementById = (id) => fragDoc._byId.get(id) || null;
            el.content = content;
            if (!m[4]) stack.push(Object.assign(content, { tagName: upper, _isTemplateSlot: true, _el: el }));
            continue;
          }
          if (!m[4] && !VOID_TAGS.has(tag)) stack.push(el);
          continue;
        }
        if (m[5]) {
          const parent = stack[stack.length - 1];
          parent._ownText = (parent._ownText || '') + m[5];
        }
      }
      return fakeDoc;
    }
  };
}

// Boots the own-profile surface on a collection page with a #user_games grid.
// cards are [gameId, site data-rating, optional extra attributes] triples;
// pager is a link to another page.
function bootCollection(seed, cards, opts) {
  const o = opts || {};
  const pathname = o.pathname || '/u/TestUser/games/played/rating:9/';
  const rig = createRig({
    storage: seed,
    location: {
      hostname: 'test.local',
      pathname,
      search: o.search || '',
      href: 'http://test.local' + pathname + (o.search || ''),
    },
    fetch: o.fetch,
  });
  rig.sandbox.DOMParser = makeFakeDOMParser();
  // Identity: the nav "My Profile" link resolves the signed-in account.
  const nav = rig.doc.createElement('a');
  nav.textContent = 'My Profile';
  nav.setAttribute('href', '/u/TestUser');
  rig.doc.body.appendChild(nav);
  if (!o.noGrid) {
    const grid = rig.doc.createElement('div');
    grid.id = 'user_games';
    rig.doc.body.appendChild(grid);
    cards.forEach(([gid, rating, attrs]) => {
      const col = rig.doc.createElement('div');
      col.className = 'col-cus-user-games';
      const card = rig.doc.createElement('div');
      card.className = 'user-rating';
      card.setAttribute('game_id', gid);
      card.setAttribute('data-rating', rating);
      Object.keys(attrs || {}).forEach(k => card.setAttribute(k, attrs[k]));
      col.appendChild(card);
      grid.appendChild(col);
    });
  }
  if (o.frameSrc) {
    const frame = rig.doc.createElement('turbo-frame');
    frame.id = 'games_pagination';
    frame.setAttribute('src', o.frameSrc);
    rig.doc.body.appendChild(frame);
  }
  if (o.pager) {
    const pager = rig.doc.createElement('nav');
    pager.className = 'pagy nav';
    const next = rig.doc.createElement('a');
    next.setAttribute('href', o.pager);
    pager.appendChild(next);
    rig.doc.body.appendChild(pager);
  }
  if (o.subtitle) {
    const sub = rig.doc.createElement('p');
    sub.className = 'subtitle-text';
    sub.textContent = o.subtitle;
    rig.doc.body.appendChild(sub);
  }
  rig.boot(SRC);
  return rig;
}

test('a zero site rating retires its capture; absence from a bin does not', async () => {
  const rig = bootCollection({
    bgd_qs_stars_TestUser_101: 4.5, bgd_qs_log_TestUser_101: '9001', // gone from the page
    bgd_qs_stars_TestUser_102: 4.5, bgd_qs_log_TestUser_102: '9002', // still rated 4.5
    bgd_qs_stars_TestUser_103: 3, bgd_qs_log_TestUser_103: '9003',   // card shows no rating
    bgd_qs_stars_TestUser_104: 4.5,                                 // no site log: seeded
  }, [['102', '9'], ['103', '0']]);
  await rig.settle();

  assert.equal(rig.storage.data.get('bgd_qs_stars_TestUser_101'), 4.5, 'absent from the bin is not proof of deletion');
  assert.equal(rig.storage.data.has('bgd_qs_stars_TestUser_103'), false, 'card proves no site rating: retired');
  assert.equal(rig.storage.data.get('bgd_qs_stars_TestUser_102'), 4.5, 'listed capture kept');
  assert.equal(rig.storage.data.get('bgd_qs_stars_TestUser_104'), 4.5, 'seeded value without a site log kept');
  // The retirement is a removal, so the worker sees it as a clear and queues
  // the tombstone push.
  assert.equal(rig.storage.data.has('bgd_qs_log_TestUser_101'), true, 'log id untouched by the capture pass');
});

test('a saved zero from before our own submit is not deletion evidence', async () => {
  const rig = bootCollection({
    bgd_qs_stars_TestUser_102: 4.5, bgd_qs_log_TestUser_102: '9002',
  }, [['102', '9', { 'data-qs-server-rating': '0', 'data-qs-local-written': '9' }]]);
  await rig.settle();

  assert.equal(rig.storage.data.get('bgd_qs_stars_TestUser_102'), 4.5, 'unknown server reading: kept');
});

test('a zero card does not retire a capture with no site log', async () => {
  const rig = bootCollection({
    bgd_qs_stars_TestUser_105: 4.5, // seeded from the server: no site log to judge
  }, [['105', '0']]);
  await rig.settle();

  assert.equal(rig.storage.data.get('bgd_qs_stars_TestUser_105'), 4.5, 'seeded capture kept');
});

test('a seeded capture for a game nowhere in the collection is retired by the cross-tab union', async () => {
  const rig = bootCollection({
    bgd_qs_stars_TestUser_201: 4.5, // seeded from the server: no site log to judge
    bgd_qs_stars_TestUser_202: 4.5, bgd_qs_log_TestUser_202: '9002', // still played
  }, [['202', '9']], {
    pathname: '/u/TestUser/games/played/',
    subtitle: 'Showing 1 games',
    // The other three status tabs are empty: each serves a zero-game page, so
    // the union proves 201 is nowhere in the collection and 202 stays listed.
    fetch: () => Promise.resolve({
      ok: true, status: 200, text: () => Promise.resolve('<p class="subtitle-text">Showing 0 games</p>'),
    }),
  });
  await rig.settle();

  assert.equal(rig.storage.data.has('bgd_qs_stars_TestUser_201'), false, 'nowhere in the collection: retired');
  assert.equal(rig.storage.data.get('bgd_qs_stars_TestUser_202'), 4.5, 'still listed: kept');
});

test('the profile page retires a capture for a game nowhere in the collection without a grid', async () => {
  const rig = bootCollection({
    bgd_qs_stars_TestUser_301: 3.5, // seeded from the server: no site log
    bgd_qs_stars_TestUser_302: 4.5, // also nowhere in the collection
  }, [], {
    noGrid: true,
    pathname: '/u/TestUser/',
    fetch: () => Promise.resolve({
      ok: true, status: 200, text: () => Promise.resolve('<p class="subtitle-text">Showing 0 games</p>'),
    }),
  });
  await rig.settle();

  assert.equal(rig.storage.data.has('bgd_qs_stars_TestUser_301'), false, 'profile retires the absent capture');
  assert.equal(rig.storage.data.has('bgd_qs_stars_TestUser_302'), false, 'profile retires the second absent capture');
});

test('the per-tab reader keeps the first page total across a subtitle-less fragment page', async () => {
  let playedHop = 0;
  const rig = bootCollection({
    bgd_qs_stars_TestUser_401: 3.5, // nowhere in the collection
    bgd_qs_stars_TestUser_1: 4.5,   // listed on played page 1
  }, [], {
    noGrid: true,
    pathname: '/u/TestUser/',
    fetch: (url) => {
      if (String(url).indexOf('/games/played') !== -1) {
        playedHop++;
        if (playedHop === 1) {
          return Promise.resolve({
            ok: true, status: 200, text: () => Promise.resolve(
              '<p class="subtitle-text">Showing 2 games</p>' +
              '<div id="user_games"><div class="col-cus-user-games"><div class="user-rating" game_id="1"></div></div></div>' +
              '<turbo-frame id="games_pagination" src="/u/TestUser/games/played/page/2"></turbo-frame>'),
          });
        }
        // The fragment page carries no subtitle and no frame: the remembered
        // total (2) must still make the exhausted chain complete.
        return Promise.resolve({
          ok: true, status: 200, text: () => Promise.resolve(
            '<turbo-stream action="append"><template>' +
            '<div class="col-cus-user-games"><div class="user-rating" game_id="2"></div></div>' +
            '</template></turbo-stream>'),
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('<p class="subtitle-text">Showing 0 games</p>') });
    },
  });
  await rig.settle();

  assert.equal(rig.storage.data.has('bgd_qs_stars_TestUser_401'), false, 'absent capture retired across the fragment page');
  assert.equal(rig.storage.data.get('bgd_qs_stars_TestUser_1'), 4.5, 'listed capture kept');
});

test('the per-tab reader decodes the entity frame src and stops on a repeated page URL', async () => {
  const playedUrls = [];
  const rig = bootCollection({
    bgd_qs_stars_TestUser_501: 3.5, // nowhere in the collection
    bgd_qs_stars_TestUser_1: 4.5,   // listed on played page 1
    bgd_qs_stars_TestUser_2: 4.5,   // listed on played page 2
  }, [], {
    noGrid: true,
    pathname: '/u/TestUser/',
    fetch: (url) => {
      const u = String(url);
      if (u.indexOf('/games/played') !== -1) {
        playedUrls.push(u);
        if (playedUrls.length === 1) {
          // The real site carries the HTML entity for the query separator.
          return Promise.resolve({
            ok: true, status: 200, text: () => Promise.resolve(
              '<p class="subtitle-text">Showing 5 games</p>' +
              '<div id="user_games"><div class="col-cus-user-games"><div class="user-rating" game_id="1"></div></div></div>' +
              '<turbo-frame id="games_pagination" src="/u/TestUser/games/played?page=2&amp;slug=x"></turbo-frame>'),
          });
        }
        // Page 2 repeats its own frame URL: the walker must end the chain here
        // instead of re-fetching the same page until the hop cap.
        return Promise.resolve({
          ok: true, status: 200, text: () => Promise.resolve(
            '<div class="col-cus-user-games"><div class="user-rating" game_id="2"></div></div>' +
            '<turbo-frame id="games_pagination" src="/u/TestUser/games/played?page=2&slug=x"></turbo-frame>'),
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('<p class="subtitle-text">Showing 0 games</p>') });
    },
  });
  await rig.settle();

  assert.equal(playedUrls.length, 2, 'entity src decoded to one real page-2 hop, repeat URL ended the chain');
  assert.equal(playedUrls[1].indexOf('&amp;'), -1, 'the second hop used a decoded & not the entity');
  assert.equal(rig.storage.data.has('bgd_qs_stars_TestUser_501'), false, 'absent capture retired once the chain ended');
  assert.equal(rig.storage.data.get('bgd_qs_stars_TestUser_1'), 4.5, 'listed capture kept');
  assert.equal(rig.storage.data.get('bgd_qs_stars_TestUser_2'), 4.5, 'page-2 listed capture kept');
});

test('fetchTabGids ignores ids outside the collection card nodes', async () => {
  const rig = bootCollection({
    bgd_qs_stars_TestUser_601: 4, // real card inside #user_games .col-cus-user-games
    bgd_qs_stars_TestUser_602: 4, // bare div outside .col-cus-user-games
    bgd_qs_stars_TestUser_603: 4, // text inside <script>
    bgd_qs_stars_TestUser_604: 4, // .col-cus-user-games outside #user_games
  }, [], {
    noGrid: true,
    pathname: '/u/TestUser/',
    fetch: (url) => {
      if (String(url).indexOf('/games/played') !== -1) {
        return Promise.resolve({
          ok: true, status: 200, text: () => Promise.resolve(
            '<div class="sidebar"><p class="subtitle-text">Showing 99 games</p>' +
            '<div class="col-cus-user-games"><div class="user-rating" game_id="604"></div></div></div>' +
            '<div class="modal"><p class="subtitle-text">Showing 50 games</p></div>' +
            '<div class="collection"><p class="subtitle-text">Showing 1 games</p>' +
            '<div id="user_games"><div class="col-cus-user-games"><div class="user-rating" game_id="601"></div></div></div></div>' +
            '<div game_id="602"></div>' +
            '<script>var raw = \'game_id="603"\';</script>'),
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('<p class="subtitle-text">Showing 0 games</p>') });
    },
  });
  await rig.settle();

  assert.equal(rig.storage.data.get('bgd_qs_stars_TestUser_601'), 4, 'card inside #user_games kept');
  assert.equal(rig.storage.data.has('bgd_qs_stars_TestUser_602'), false, 'bare game_id outside card ignored and retired');
  assert.equal(rig.storage.data.has('bgd_qs_stars_TestUser_603'), false, 'script game_id ignored and retired');
  assert.equal(rig.storage.data.has('bgd_qs_stars_TestUser_604'), false, 'card outside #user_games ignored and retired');
});

test('a cross-origin frame src ends the chain as incomplete and retires nothing', async () => {
  const fetched = [];
  const rig = bootCollection({
    bgd_qs_stars_TestUser_701: 4.5, // absent from page 1
    bgd_qs_stars_TestUser_1: 4.5,   // listed on page 1
  }, [], {
    noGrid: true,
    pathname: '/u/TestUser/',
    fetch: (url) => {
      const u = String(url);
      fetched.push(u);
      if (u.indexOf('/games/played') !== -1) {
        return Promise.resolve({
          ok: true, status: 200, text: () => Promise.resolve(
            '<p class="subtitle-text">Showing 5 games</p>' +
            '<div id="user_games"><div class="col-cus-user-games"><div class="user-rating" game_id="1"></div></div></div>' +
            '<turbo-frame id="games_pagination" src="https://other.example/u/TestUser/games/played?page=2"></turbo-frame>'),
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('<p class="subtitle-text">Showing 0 games</p>') });
    },
  });
  await rig.settle();

  assert.equal(fetched.some(u => u.indexOf('other.example') !== -1), false, 'cross-origin frame never fetched');
  assert.equal(rig.storage.data.get('bgd_qs_stars_TestUser_701'), 4.5, 'incomplete proof retires nothing');
  assert.equal(rig.storage.data.get('bgd_qs_stars_TestUser_1'), 4.5, 'listed capture kept');

  const liveRig = bootCollection({
    bgd_qs_stars_TestUser_702: 4.5,
    bgd_qs_stars_TestUser_2: 4.5,
  }, [['2', '9']], {
    pathname: '/u/TestUser/games/played/',
    subtitle: 'Showing 5 games',
    frameSrc: 'https://other.example/u/TestUser/games/played?page=2',
    fetch: () => Promise.resolve({
      ok: true, status: 200, text: () => Promise.resolve('<p class="subtitle-text">Showing 0 games</p>'),
    }),
  });
  await liveRig.settle();

  assert.equal(liveRig.fetchCalls.some(c => c.url.indexOf('other.example') !== -1), false, 'live cross-origin frame never fetched');
  assert.equal(liveRig.storage.data.get('bgd_qs_stars_TestUser_702'), 4.5, 'live cross-origin frame retires nothing');
});

test('seen below total with no confirmed pager end returns null so nothing retires', async () => {
  // Hop cap hit while valid next-page frames keep arriving.
  let page = 1;
  const rigHop = bootCollection({
    bgd_qs_stars_TestUser_801: 4,
    bgd_qs_stars_TestUser_1: 4,
  }, [], {
    noGrid: true,
    pathname: '/u/TestUser/',
    fetch: (url) => {
      if (String(url).indexOf('/games/played') !== -1) {
        const cur = page++;
        return Promise.resolve({
          ok: true, status: 200, text: () => Promise.resolve(
            (cur === 1 ? '<p class="subtitle-text">Showing 50 games</p>' : '') +
            '<div id="user_games"><div class="col-cus-user-games"><div class="user-rating" game_id="' + cur + '"></div></div></div>' +
            '<turbo-frame id="games_pagination" src="/u/TestUser/games/played?page=' + (cur + 1) + '"></turbo-frame>'),
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('<p class="subtitle-text">Showing 0 games</p>') });
    },
  });
  await rigHop.settle();
  await rigHop.settle();
  // The failed proof resets the reconcile key, so a later scan retries the tab:
  // each retry re-fetches only the root page, which carries no "Showing N" here
  // (the mock subtitles just the first response), and aborts before paging.
  // Count the paged fetches instead: exactly the 30 hops past page 1.
  const paged = rigHop.fetchCalls.filter(c => c.url.indexOf('/games/played') !== -1 && /[?&]page=/.test(c.url));
  assert.equal(paged.length, 30, 'stopped at the 30-hop cap');
  assert.ok(rigHop.fetchCalls.filter(c => c.url.indexOf('/games/played') !== -1).length >= 31, 'walked the root plus 30 hops at least once');
  assert.equal(rigHop.storage.data.get('bgd_qs_stars_TestUser_801'), 4, 'hop-cap walk retires nothing');

  // No turbo-frame, but a nav.pagy next-page link remains with seen < total.
  const rigNav = bootCollection({
    bgd_qs_stars_TestUser_802: 4,
    bgd_qs_stars_TestUser_1: 4,
  }, [], {
    noGrid: true,
    pathname: '/u/TestUser/',
    fetch: (url) => {
      if (String(url).indexOf('/games/played') !== -1) {
        return Promise.resolve({
          ok: true, status: 200, text: () => Promise.resolve(
            '<p class="subtitle-text">Showing 5 games</p>' +
            '<div id="user_games"><div class="col-cus-user-games"><div class="user-rating" game_id="1"></div></div></div>' +
            '<nav class="pagy nav"><a href="/u/TestUser/games/played?page=2">Next</a></nav>'),
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('<p class="subtitle-text">Showing 0 games</p>') });
    },
  });
  await rigNav.settle();
  assert.equal(rigNav.storage.data.get('bgd_qs_stars_TestUser_802'), 4, 'unconfirmed pager end with nav next link retires nothing');
});

test('the shared walker stops on a repeated URL from a live fragment walk too', async () => {
  const pageUrls = [];
  const rig = bootCollection({
    bgd_qs_stars_TestUser_901: 3.5, // nowhere in the collection
    bgd_qs_stars_TestUser_1: 4.5,   // live page 1
    bgd_qs_stars_TestUser_2: 4.5,   // turbo-stream fragment page 2
  }, [['1', '9']], {
    pathname: '/u/TestUser/games/played/',
    subtitle: 'Showing 5 games',
    frameSrc: '/u/TestUser/games/played/?page=2&amp;slug=x',
    fetch: (url) => {
      const u = String(url);
      if (u.indexOf('/games/played') !== -1) {
        pageUrls.push(u);
        return Promise.resolve({
          ok: true, status: 200, text: () => Promise.resolve(
            '<turbo-stream action="append"><template>' +
            '<div class="col-cus-user-games"><div class="user-rating" game_id="2"></div></div>' +
            '<turbo-frame id="games_pagination" src="/u/TestUser/games/played/?page=2&amp;slug=x"></turbo-frame>' +
            '</template></turbo-stream>'),
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('<p class="subtitle-text">Showing 0 games</p>') });
    },
  });
  await rig.settle();

  assert.equal(pageUrls.length, 1, 'live fragment walk decoded &amp; and stopped on repeat URL');
  assert.equal(pageUrls[0].indexOf('&amp;'), -1, 'live walk decoded the entity separator');
  assert.equal(rig.storage.data.has('bgd_qs_stars_TestUser_901'), false, 'absent capture retired once the chain ended');
  assert.equal(rig.storage.data.get('bgd_qs_stars_TestUser_1'), 4.5, 'live page-1 capture kept');
  assert.equal(rig.storage.data.get('bgd_qs_stars_TestUser_2'), 4.5, 'fragment page-2 capture kept');
});

test('a rating page with another active filter is not treated as the whole bin', async () => {
  const rig = bootCollection({
    bgd_qs_stars_TestUser_101: 4.5, bgd_qs_log_TestUser_101: '9001',
  }, [['102', '9']], { pathname: '/u/TestUser/games/played/rating:9/platform:1/' });
  await rig.settle();

  assert.equal(rig.storage.data.get('bgd_qs_stars_TestUser_101'), 4.5, 'narrowed page: kept');
});

test('a path-style pager marks the page as partial', async () => {
  const rig = bootCollection({
    bgd_qs_stars_TestUser_101: 4.5, bgd_qs_log_TestUser_101: '9001',
  }, [['102', '9']], { pager: '/u/TestUser/games/played/rating:9/page/2' });
  await rig.settle();

  assert.equal(rig.storage.data.get('bgd_qs_stars_TestUser_101'), 4.5, 'other pages may hold it: kept');
});

test('a paginated rating page retires nothing it cannot see', async () => {
  const rig = bootCollection({
    bgd_qs_stars_TestUser_101: 4.5, bgd_qs_log_TestUser_101: '9001',
  }, [['102', '9']], { pager: '?page=2' });
  await rig.settle();

  assert.equal(rig.storage.data.get('bgd_qs_stars_TestUser_101'), 4.5, 'other pages may hold it: kept');
});

test('a rating filter the all-games view ignores retires nothing', async () => {
  const rig = bootCollection({
    bgd_qs_stars_TestUser_101: 4.5, bgd_qs_log_TestUser_101: '9001',
  }, [['102', '9']], { pathname: '/u/TestUser/games/rating:9/' });
  await rig.settle();

  assert.equal(rig.storage.data.get('bgd_qs_stars_TestUser_101'), 4.5, 'the all-games view is not one bin');
});

/* ------------------------------------------------------------------ *
 * 6. Tombstones must not block the own server seed
 * ------------------------------------------------------------------ */

test('a tombstone does not block the own server seed', async () => {
  const rig = bootCollection({ bgd_qs_stars_TestUser_101: null }, [['102', '9']]);
  await rig.settle();

  assert.ok(rig.chrome.runtime._send.some(m => m.type === 'qs2_getProfileRatings'),
    'a null tombstone is not local data: the seed still runs');
});

test('a live local quarter still blocks the own server seed', async () => {
  const rig = bootCollection({ bgd_qs_stars_TestUser_101: 3 }, [['102', '9']]);
  await rig.settle();

  assert.equal(rig.chrome.runtime._send.some(m => m.type === 'qs2_getProfileRatings'), false,
    'local ratings already exist: nothing to seed');
});

/* ------------------------------------------------------------------ *
 * 7. The auth observer follows the body without keeping the old one
 * ------------------------------------------------------------------ */

test('a Turbo body swap disconnects the auth observer from the old body', async () => {
  const rig = createRig({ location: { hostname: 'test.local', pathname: '/', href: 'http://test.local/' } });
  rig.boot(CLIENT_SRC, 'client.js');
  await rig.settle();

  const authObs = rig.observers.instances.find(o =>
    o.options && Array.isArray(o.options.attributeFilter) && o.options.attributeFilter.indexOf('data-authenticated') >= 0);
  assert.ok(authObs, 'auth observer armed on the body');
  assert.equal(authObs.target, rig.doc.body);

  const newBody = rig.doc.createElement('body');
  rig.doc.documentElement.appendChild(newBody);
  rig.doc.body = newBody;
  rig.doc.fire('turbo:load');
  await wait(10);

  assert.equal(authObs.disconnectCount, 1, 'the detached body is released');
  assert.equal(authObs.target, newBody, 'the observer follows the new body');
});

/* ------------------------------------------------------------------ *
 * 8. The axis undo restores only what the module changed
 * ------------------------------------------------------------------ */

test('the axis undo leaves the site inline styles alone', async () => {
  const rig = createRig({ location: { hostname: 'test.local', pathname: '/', href: 'http://test.local/' } });
  rig.boot(HIST_SRC, 'histogram.js');

  const parent = rig.doc.createElement('div');
  parent.style.display = 'flex';
  parent.style.flexDirection = 'column';
  parent.style.justifyContent = 'center';
  parent.__qsCentred = true;
  const axisRow = rig.doc.createElement('div');
  axisRow.style.position = 'relative';
  axisRow.style.marginTop = '4px';
  const orig = rig.doc.createElement('div');
  orig.className = 'subtitle-text';
  axisRow.appendChild(orig);
  axisRow.__qsNativeAxis = true;
  axisRow.__qsOriginalAxis = [orig];
  parent.appendChild(axisRow);

  rig.windowObj.__bgdQSHistogram.restoreAxis(axisRow);

  assert.equal(axisRow.style.position, 'relative', 'site position kept');
  assert.equal(axisRow.style.marginTop, '4px', 'site margin kept');
  assert.equal(parent.style.display, 'flex', 'site display kept');
  assert.equal(parent.style.flexDirection, 'column', 'site direction kept');
  assert.equal(parent.style.justifyContent, 'center', 'site justification kept');
  assert.equal(axisRow.__qsNativeAxis, undefined, 'the module marker is dropped');
});
