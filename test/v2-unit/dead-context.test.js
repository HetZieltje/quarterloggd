'use strict';

// v2.6.8 gap 1: dead/invalidated extension context in the content scripts.
// Boots the REAL content scripts in a vm sandbox with (a) chrome undefined and
// (b) chrome.* throwing "Extension context invalidated" synchronously, and
// asserts execution degrades gracefully instead of throwing uncaught.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('./harness.js');

const QS_SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'content', 'quarter-stars.js'), 'utf8');
const V2_SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'content', 'v2-client.js'), 'utf8');

function makeEl(tag) {
  return {
    tagName: String(tag).toUpperCase(), nodeType: 1, dataset: {},
    style: { setProperty() {} }, textContent: '', children: [],
    classList: { contains() { return false; }, add() {}, remove() {} },
    querySelector() { return null; }, querySelectorAll() { return []; },
    getAttribute() { return null; }, setAttribute() {}, hasAttribute() { return false; },
    addEventListener() {}, dispatchEvent() { return true; },
    closest() { return null; }, matches() { return false; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 }; },
    appendChild(c) { return c; },
  };
}

function throwingChrome() {
  const boom = () => { throw new Error('Extension context invalidated.'); };
  return {
    runtime: { getManifest: boom, onMessage: { addListener: boom }, sendMessage: boom, lastError: null },
    storage: { local: { get: boom, set: boom, remove: boom }, onChanged: { addListener: boom } },
  };
}

function boot(src, chrome, filename) {
  const rafQueue = [];
  const documentElement = makeEl('html');
  const body = makeEl('body');
  body.dataset.authenticated = 'true';
  const doc = {
    documentElement, body, readyState: 'complete',
    addEventListener() {}, querySelectorAll() { return []; },
    querySelector() { return null; }, getElementById() { return null; },
    createElement(t) { return makeEl(t); },
  };
  const windowObj = { addEventListener() {}, dispatchEvent() { return true; } };
  function FakeMO(cb) { this.cb = cb; }
  FakeMO.prototype.observe = function () {};
  FakeMO.prototype.disconnect = function () {};
  FakeMO.prototype.takeRecords = function () { return []; };
  const sandbox = {
    window: windowObj, document: doc,
    location: { hostname: 'test.local', pathname: '/', search: '', href: 'http://test.local/', origin: 'http://test.local' },
    sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    MutationObserver: FakeMO,
    requestAnimationFrame(fn) { rafQueue.push(fn); return rafQueue.length; },
    setTimeout, clearTimeout, setInterval, clearInterval,
    console: { log() {}, warn() {}, error() {}, info() {} },
    URL, URLSearchParams, AbortController,
    fetch: () => Promise.reject(new Error('no network')),
    Event: class { constructor(t, o) { this.type = t; Object.assign(this, o || {}); } },
    CustomEvent: class { constructor(t, o) { this.type = t; Object.assign(this, o || {}); } },
    MouseEvent: class { constructor(t, o) { this.type = t; Object.assign(this, o || {}); } },
    navigator: { userAgent: 'node' },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  };
  if (chrome !== undefined) sandbox.chrome = chrome;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename });
  while (rafQueue.length) rafQueue.shift()();
  return sandbox;
}

test('quarter-stars.js boots with chrome undefined', () => {
  assert.doesNotThrow(() => boot(QS_SRC, undefined, 'quarter-stars.js'));
});

test('quarter-stars.js boots when every chrome.* call throws (dead context)', () => {
  let sandbox;
  assert.doesNotThrow(() => { sandbox = boot(QS_SRC, throwingChrome(), 'quarter-stars.js'); });
  assert.ok(sandbox.window.__bgdQSDebug, 'debug hook still installed');
});

test('v2-client.js boots with chrome undefined', () => {
  assert.doesNotThrow(() => boot(V2_SRC, undefined, 'v2-client.js'));
});

test('v2-client.js boots and its auto load() survives a dead context', () => {
  let sandbox;
  assert.doesNotThrow(() => { sandbox = boot(V2_SRC, throwingChrome(), 'v2-client.js'); });
  assert.ok(sandbox.window.__bgdQS2Client, 'client hook still installed');
  assert.doesNotThrow(() => sandbox.window.__bgdQS2Client.load());
});

test('v2-client.js with a live chrome still boots (alive behavior unchanged)', () => {
  const live = {
    runtime: {
      getManifest: () => ({ version: '9.9.9' }),
      sendMessage(_m, cb) { if (cb) cb({ ok: false }); return Promise.resolve(); },
      lastError: null,
    },
    storage: { onChanged: { addListener() {} }, local: { get(_k, cb) { if (cb) cb({}); } } },
  };
  let sandbox;
  assert.doesNotThrow(() => { sandbox = boot(V2_SRC, live, 'v2-client.js'); });
  assert.ok(sandbox.window.__bgdQS2Client);
});
