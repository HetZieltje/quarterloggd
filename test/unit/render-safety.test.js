'use strict';

// Race#9 remainder: render exception safety of content/own-profile.js.
//
// The content script is an IIFE with no module exports, so this test boots the
// REAL file in a vm sandbox with a minimal fake DOM and then forces paint throws
// through its isolated-world debug hook (window.__bgdQSDebug). Each case asserts
// the throw is contained: state is already committed, busy is untouched, and the
// remaining paint steps still run (the next scan can heal the DOM).
//
// Run with: node test/unit/run.js (or node test/unit/render-safety.test.js
// through the runner).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('./harness.js');

const CLIENT_SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'content', 'client.js'), 'utf8');
const SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'content', 'own-profile.js'), 'utf8');
const BRIDGE_SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'content', 'bridge-main.js'), 'utf8');

function makeEl(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    nodeType: 1,
    dataset: {},
    style: { setProperty() {}, display: '' },
    attributes: Object.create(null),
    children: [],
    parentNode: null,
    isConnected: true,
    textContent: '',
    classList: {
      _set: new Set(),
      contains(c) { return this._set.has(c); },
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      toggle(c, on) {
        const want = on === undefined ? !this._set.has(c) : !!on;
        if (want) this._set.add(c); else this._set.delete(c);
        return want;
      },
    },
    appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
    append(...cs) { cs.forEach(c => this.appendChild(c)); },
    insertBefore(c, ref) {
      const i = this.children.indexOf(ref);
      if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
      c.parentNode = this;
      return c;
    },
    remove() {
      if (this.parentNode) {
        const i = this.parentNode.children.indexOf(this);
        if (i >= 0) this.parentNode.children.splice(i, 1);
      }
      this.isConnected = false;
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    removeAttribute(k) { delete this.attributes[k]; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k); },
    addEventListener() {},
    dispatchEvent() { return true; },
    closest() { return null; },
    matches() { return false; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 }; },
    get parentElement() { return this.parentNode; },
    get nextElementSibling() { return null; },
    get previousElementSibling() { return null; },
  };
  return el;
}

// Boot the real content script against a fake document. Returns the sandbox plus
// the knobs the cases override (selector routing, listeners, rAF queue, logs).
function boot() {
  const rafQueue = [];
  const logs = [];
  const docListeners = new Map();
  const documentElement = makeEl('html');
  const body = makeEl('body');
  body.dataset.authenticated = 'true';
  const doc = {
    documentElement,
    body,
    readyState: 'complete',
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    getElementById() { return null; },
    createElement(tag) { return makeEl(tag); },
  };
  const windowObj = { addEventListener() {} };
  const chrome = {
    runtime: {
      getManifest: () => ({ version: 'test' }),
      onMessage: { addListener() {} },
      lastError: null,
    },
    storage: {
      local: {
        get(_keys, cb) { if (cb) cb({}); },
        set(_items, cb) { if (cb) cb(); },
        remove(_keys, cb) { if (cb) cb(); },
      },
      onChanged: { addListener() {} },
    },
  };
  function FakeMutationObserver(cb) { this.cb = cb; }
  FakeMutationObserver.prototype.observe = function () {};
  FakeMutationObserver.prototype.disconnect = function () {};
  FakeMutationObserver.prototype.takeRecords = function () { return []; };

  const sandbox = {
    window: windowObj,
    document: doc,
    chrome,
    location: { hostname: 'test.local', pathname: '/', search: '', href: 'http://test.local/', origin: 'http://test.local' },
    sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    MutationObserver: FakeMutationObserver,
    requestAnimationFrame(fn) { rafQueue.push(fn); return rafQueue.length; },
    setTimeout,
    clearTimeout,
    console: {
      log(...a) { logs.push(a.map(String).join(' ')); },
      warn(...a) { logs.push(a.map(String).join(' ')); },
      error(...a) { logs.push(a.map(String).join(' ')); },
    },
    URL,
    URLSearchParams,
    AbortController,
    fetch: () => Promise.reject(new Error('no network in this test')),
    performance: { getEntriesByType() { return []; } },
    history: { replaceState() {}, state: null },
    Event: class { constructor(type, opts) { this.type = type; Object.assign(this, opts || {}); } },
    MouseEvent: class { constructor(type, opts) { this.type = type; Object.assign(this, opts || {}); } },
  };
  vm.createContext(sandbox);
  // Boot order: the shared client (detection + registry) before the surface.
  vm.runInContext(CLIENT_SRC, sandbox, { filename: 'client.js' });
  vm.runInContext(SRC, sandbox, { filename: 'own-profile.js' });

  const flushRaf = () => {
    while (rafQueue.length) rafQueue.shift()();
  };
  flushRaf(); // settle the initial scan against the empty fake page

  return { sandbox, doc, logs, flushRaf, docListeners };
}

function widgetsFor(doc, fields) {
  doc.querySelectorAll = sel => (sel === '.qs-field' ? fields : []);
}

test('renderAll contains a widget paint throw and keeps painting the other widgets', () => {
  const { sandbox, doc, logs } = boot();
  const dbg = sandbox.window.__bgdQSDebug;
  const bad = makeEl('div');
  bad.dataset.gameId = '42';
  bad.querySelectorAll = sel => {
    if (sel === '.qs-star') throw new Error('paint boom');
    return [];
  };
  const good = makeEl('div');
  good.dataset.gameId = '42';
  widgetsFor(doc, [bad, good]);
  dbg.state.set('42', { stars: 2, logId: null, busy: false, opSeq: 0 });

  assert.doesNotThrow(() => dbg.renderAll('42'));
  assert.equal(good.dataset.qsStars, '2'); // the second widget still painted
  assert.equal(dbg.state.get('42').stars, 2); // state never touched by a paint throw
  assert.ok(logs.some(l => l.includes('widget render failed')), logs.join('\n'));
});

test('setStateStars commits memory before a failing paint and leaves busy alone', () => {
  const { sandbox, doc } = boot();
  const dbg = sandbox.window.__bgdQSDebug;
  const bad = makeEl('div');
  bad.dataset.gameId = '42';
  bad.querySelectorAll = sel => {
    if (sel === '.qs-star') throw new Error('paint boom');
    return [];
  };
  widgetsFor(doc, [bad]);
  const s = { stars: 1, logId: null, busy: true, opSeq: 0 };
  dbg.state.set('42', s);

  assert.doesNotThrow(() => dbg.setStateStars('42', 3.25));
  assert.equal(s.stars, 3.25); // committed to state before the paint
  assert.equal(s.busy, true); // render never owns the lock
});

test('renderAll contains cancel and mirror throws independently', () => {
  const { sandbox, doc, logs } = boot();
  const dbg = sandbox.window.__bgdQSDebug;
  const field = makeEl('div');
  field.dataset.gameId = '42';
  field.dataset.qsModal = '1';
  field.querySelectorAll = sel => {
    if (sel === '.qs-cancel') throw new Error('cancel boom');
    return [];
  };
  widgetsFor(doc, [field]);
  const modal = makeEl('div');
  modal.classList.add('show');
  const holder = makeEl('div');
  holder.setAttribute('game_id', '42');
  modal.querySelector = sel => (sel === '.game-id-container[game_id]' ? holder : null);
  const mirrorField = makeEl('div');
  mirrorField.querySelector = () => { throw new Error('mirror boom'); };
  doc.getElementById = id => {
    if (id === 'journal-game-modal') return modal;
    if (id === 'modal-rating') return mirrorField;
    return null;
  };
  dbg.state.set('42', { stars: 2, logId: null, busy: false, opSeq: 0 });

  assert.doesNotThrow(() => dbg.renderAll('42'));
  assert.ok(logs.some(l => l.includes('cancel render failed')), logs.join('\n'));
  assert.ok(logs.some(l => l.includes('mirror render failed')), logs.join('\n'));
});

test('static-row and profile-card repaints contain geometry throws', () => {
  const { sandbox, doc } = boot();
  const dbg = sandbox.window.__bgdQSDebug;
  sandbox.window.__bgdQSGeometry = {
    rowGameId: () => '7',
    fixStaticRow: () => { throw new Error('geometry boom'); },
  };
  const row = makeEl('div');
  const card = makeEl('div');
  card.setAttribute('game_id', '7');
  card.setAttribute('data-rating', '0');
  card.querySelector = sel => (sel === '.star-ratings-static' ? row : null);
  doc.querySelectorAll = sel => {
    if (sel === '.star-ratings-static') return [row];
    if (sel === '.user-rating[game_id]') return [card];
    return [];
  };

  assert.doesNotThrow(() => dbg.paintStaticRowsFor('7', 4));
  assert.equal(card.getAttribute('data-rating'), '8'); // card patch committed before the row paint
  assert.doesNotThrow(() => dbg.zeroProfileCardsFor('7'));
  assert.equal(card.getAttribute('data-rating'), '0');
  assert.doesNotThrow(() => dbg.zeroStaticRowsFor('7'));
});

test('rowGameId contains a resolver throw', () => {
  const { sandbox } = boot();
  const dbg = sandbox.window.__bgdQSDebug;
  sandbox.window.__bgdQSGeometry = {
    rowGameId: () => { throw new Error('resolve boom'); },
    fixStaticRow: () => false,
  };
  assert.equal(dbg.rowGameId(makeEl('div')), null);
});

test('applySitePostRateUI contains a throw in each site-parity block', () => {
  const { sandbox, doc, logs } = boot();
  const dbg = sandbox.window.__bgdQSDebug;
  const logBtn = makeEl('div');
  logBtn.setAttribute('game_id', '7');
  logBtn.classList.add = () => { throw new Error('log button boom'); };
  doc.querySelectorAll = sel => {
    if (sel === '.played-btn-container') throw new Error('played boom');
    if (sel === '.log-editor-btn') return [logBtn];
    return [];
  };
  assert.doesNotThrow(() => dbg.applySitePostRateUI('7', 'played'));
  assert.ok(logs.some(l => l.includes('played status render failed')), logs.join('\n'));
  assert.ok(logs.some(l => l.includes('log button render failed')), logs.join('\n'));
});

test('scan contains failing steps and still runs the later ones', () => {
  const { sandbox, doc, flushRaf, logs } = boot();
  const dbg = sandbox.window.__bgdQSDebug;
  const field = makeEl('div');
  field.querySelectorAll = sel => {
    if (sel === 'input.star-radio') throw new Error('upgrade boom');
    return [];
  };
  let chipQueried = false;
  const tags = makeEl('div');
  tags.querySelectorAll = sel => {
    if (sel === 'a') { chipQueried = true; return []; }
    return [];
  };
  doc.querySelectorAll = sel => {
    if (sel === '.star-rating-field') return [field];
    if (sel === '.qs-field[data-qs-modal="1"]') throw new Error('modal scan boom');
    if (sel === '#user_games .col-cus-user-games') throw new Error('rating page boom');
    return [];
  };
  doc.getElementById = id => (id === 'filter-tags' ? tags : null);

  assert.doesNotThrow(() => dbg.scan());
  flushRaf();
  assert.equal(chipQueried, true); // the sweep continued past every contained step
  assert.ok(logs.some(l => l.includes('widget upgrade render failed')), logs.join('\n'));
  assert.ok(logs.some(l => l.includes('modal scan render failed')), logs.join('\n'));
  assert.ok(logs.some(l => l.includes('rating page refine render failed')), logs.join('\n'));
});

test('the modal-close restore contains a render throw', () => {
  const { sandbox, doc, docListeners, logs } = boot();
  const modalField = makeEl('div');
  modalField.dataset.qsRadioSnapshot = '{}';
  modalField.querySelector = () => { throw new Error('restore boom'); };
  doc.getElementById = id => (id === 'modal-rating' ? modalField : null);
  doc.querySelectorAll = () => [];

  const handlers = docListeners.get('hidden.bs.modal') || [];
  assert.ok(handlers.length > 0, 'hidden.bs.modal handlers registered');
  assert.doesNotThrow(() => {
    handlers.forEach(fn => fn({ target: { id: 'journal-game-modal' } }));
  });
  assert.ok(logs.some(l => l.includes('modal restore render failed')), logs.join('\n'));
});

test('bridge field() contains a hostile gameId toString', () => {
  const doc = { documentElement: makeEl('html'), querySelectorAll() { return []; } };
  const sandbox = {
    window: { addEventListener() {} },
    document: doc,
    location: { hostname: 'test.local' },
  };
  vm.createContext(sandbox);
  vm.runInContext(BRIDGE_SRC, sandbox, { filename: 'bridge-main.js' });
  const api = sandbox.window.__bgdQS;
  const hostile = { toString() { throw new Error('hostile id'); } };
  assert.equal(api.state.get(hostile), null);
  assert.equal(api.state.has(hostile), false);
  assert.equal(api.previews.get(hostile), null);
});
