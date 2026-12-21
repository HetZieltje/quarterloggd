// Content-specific fake DOM / chrome / MutationObserver rig for booting the
// REAL content layer (client.js + own-profile.js) in a vm sandbox and driving
// its normal paths.
//
// This is deliberately separate from dom.js (options/popup) and fakes.js/rig.js
// (background v2): the content script needs a faithful-enough CSS selector
// engine (:checked, [attr=value], [attr^=], descendant/comma selectors), live
// radio "value"/"checked" attributes, computed-style mirroring, controllable
// MutationObserver instances, and an account-less chrome.storage.local over a
// Map that fires onChanged. Nothing here mirrors production internals: it only
// supplies browser primitives so the real script's own logic can run.
'use strict';

const vm = require('node:vm');

/* ---------------- tiny selector engine ---------------- */

// Split at a top-level separator, ignoring quotes and bracket/paren depth.
function splitTop(s, sep) {
  const out = [];
  let depth = 0, quote = null, start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '[' || c === '(') depth++;
    else if (c === ']' || c === ')') depth--;
    else if (c === sep && depth === 0) { out.push(s.slice(start, i)); start = i + 1; }
  }
  out.push(s.slice(start));
  return out;
}

function readName(s, i) {
  let j = i;
  while (j < s.length && /[\w-]/.test(s[j])) j++;
  return [s.slice(i, j), j];
}

function attrValue(el, name) {
  if (name === 'type' && el.type) return String(el.type);
  if (name === 'value' && el.value !== undefined && el.value !== '') return String(el.value);
  if (name === 'id' && el.id) return String(el.id);
  return el.getAttribute(name);
}

// Match one compound selector (no combinators) against an element.
function matchCompound(el, compound) {
  if (!compound) return false;
  const tm = /^[A-Za-z][\w-]*/.exec(compound);
  if (tm) {
    if (el.tagName !== tm[0].toUpperCase()) return false;
    compound = compound.slice(tm[0].length);
  }
  let i = 0;
  while (i < compound.length) {
    const c = compound[i];
    if (c === '.') {
      const [name, j] = readName(compound, i + 1);
      if (!name || !el.classList.contains(name)) return false;
      i = j;
    } else if (c === '#') {
      const [name, j] = readName(compound, i + 1);
      if (!name || el.id !== name) return false;
      i = j;
    } else if (c === '[') {
      let j = i + 1, quote = null, depth = 1;
      while (j < compound.length && depth) {
        const ch = compound[j];
        if (quote) { if (ch === quote) quote = null; }
        else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '[') depth++;
        else if (ch === ']') depth--;
        j++;
      }
      if (depth) return false;
      const body = compound.slice(i + 1, j - 1);
      const m = /^\s*([\w:-]+)\s*(?:(\^=|\$=|\*=|=)\s*(?:"([^"]*)"|'([^']*)'|([^\s]+)))?\s*$/.exec(body);
      if (!m) return false;
      const actual = attrValue(el, m[1]);
      const want = m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : m[5]);
      if (!m[2]) { if (actual == null) return false; }
      else if (actual == null) return false;
      else if (m[2] === '=' && String(actual) !== want) return false;
      else if (m[2] === '^=' && String(actual).indexOf(want) !== 0) return false;
      else if (m[2] === '*=' && String(actual).indexOf(want) < 0) return false;
      else if (m[2] === '$=' && String(actual).slice(-want.length) !== want) return false;
      i = j;
    } else if (c === ':') {
      if (compound.indexOf(':not(', i) === i) {
        let j = i + 5, depth = 1;
        while (j < compound.length && depth) {
          if (compound[j] === '(') depth++;
          else if (compound[j] === ')') depth--;
          j++;
        }
        if (depth) return false;
        if (matchCompound(el, compound.slice(i + 5, j - 1))) return false;
        i = j;
      } else if (compound.indexOf(':checked', i) === i) {
        if (!el.checked) return false;
        i += 8;
      } else {
        return false; // unsupported pseudo-class: never matches
      }
    } else {
      return false;
    }
  }
  return true;
}

function matchesSelector(el, selector) {
  if (!el || el.nodeType !== 1) return false;
  return splitTop(String(selector), ',').some(full => {
    const parts = splitTop(full.trim(), ' ').filter(Boolean);
    if (!parts.length || !matchCompound(el, parts[parts.length - 1])) return false;
    let p = parts.length - 2;
    let anc = el.parentNode;
    while (p >= 0) {
      while (anc && anc.nodeType === 1 && !matchCompound(anc, parts[p])) anc = anc.parentNode;
      if (!anc || anc.nodeType !== 1) return false;
      p--;
      anc = anc.parentNode;
    }
    return true;
  });
}

function descendants(el, out) {
  for (const child of el.children) { out.push(child); descendants(child, out); }
  return out;
}

/* ---------------- elements ---------------- */

const dashed = k => 'data-' + String(k).replace(/[A-Z]/g, c => '-' + c.toLowerCase());
function camelData(k) {
  return String(k).replace(/^data-/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

class TextNode {
  constructor(value) { this.nodeType = 3; this.nodeValue = String(value); this.parentNode = null; }
}

class ContentElement {
  constructor(tag, doc) {
    this.nodeType = 1;
    this.tagName = String(tag || 'div').toUpperCase();
    this.ownerDocument = doc || null;
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.attributes = Object.create(null);
    this._classes = new Set();
    this._listeners = Object.create(null);
    this._ownText = '';
    this._computed = {};
    this._computedBefore = null;
    this._rect = null;
    this.__qsLive = false;
    this._id = '';
    this._value = '';
    this._type = '';
    this._name = '';
    this.checked = false;
    this.htmlFor = '';
    this.disabled = false;

    const el = this;
    this.style = {
      setProperty(name, v) { this[name] = String(v); },
      getPropertyValue(name) { return this[name] || ''; },
      removeProperty(name) { delete this[name]; },
    };
    this.classList = {
      add(...names) { names.forEach(n => el._classes.add(n)); },
      remove(...names) { names.forEach(n => el._classes.delete(n)); },
      toggle(name, force) {
        const want = force === undefined ? !el._classes.has(name) : !!force;
        if (want) el._classes.add(name); else el._classes.delete(name);
        return want;
      },
      contains(name) { return el._classes.has(name); },
    };

    Object.defineProperty(this, 'id', {
      get() { return this._id; },
      set(v) {
        const d = this.ownerDocument;
        if (d && this._id && d._byId.get(this._id) === this) d._byId.delete(this._id);
        this._id = String(v || '');
        if (d && this._id) d._byId.set(this._id, this);
      },
      enumerable: true, configurable: true,
    });
    Object.defineProperty(this, 'value', {
      get() { return this._value; },
      set(v) { this._value = v == null ? '' : String(v); this.attributes.value = this._value; },
      enumerable: true, configurable: true,
    });
    Object.defineProperty(this, 'type', {
      get() { return this._type; },
      set(v) { this._type = String(v || ''); this.attributes.type = this._type; },
      enumerable: true, configurable: true,
    });
    Object.defineProperty(this, 'name', {
      get() { return this._name; },
      set(v) { this._name = String(v || ''); this.attributes.name = this._name; },
      enumerable: true, configurable: true,
    });
  }

  get className() { return Array.from(this._classes).join(' '); }
  set className(v) { this._classes = new Set(String(v || '').split(/\s+/).filter(Boolean)); }

  get textContent() {
    let out = this._ownText;
    for (const c of this.children) out += c.textContent;
    return out;
  }
  set textContent(v) {
    this.children.forEach(c => { c.parentNode = null; });
    this.children = [];
    this._ownText = v == null ? '' : String(v);
  }
  get childNodes() {
    const nodes = this._ownText ? [new TextNode(this._ownText)] : [];
    nodes[0] && (nodes[0].parentNode = this);
    return nodes.concat(this.children);
  }
  get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
  get isConnected() {
    let n = this;
    while (n) {
      const d = n.ownerDocument;
      if (d && (n === d.documentElement || n === d.body)) return true;
      n = n.parentNode;
    }
    return false;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const s = this.parentNode.children;
    return s[s.indexOf(this) + 1] || null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    const s = this.parentNode.children;
    return s[s.indexOf(this) - 1] || null;
  }
  get nextElementSibling() { return this.nextSibling; }
  get previousElementSibling() { return this.previousSibling; }

  // Enough serialization for the script's one-time diagnostics (diagModal /
  // diagListing / diagSearch log outerHTML); not a full HTML serializer.
  get outerHTML() {
    const attrs = [];
    if (this._id) attrs.push('id="' + this._id + '"');
    if (this._classes.size) attrs.push('class="' + this.className + '"');
    Object.keys(this.attributes).forEach(k => {
      if (k === 'id' || k === 'class') return;
      attrs.push(k + '="' + this.attributes[k] + '"');
    });
    const open = '<' + this.tagName.toLowerCase() + (attrs.length ? ' ' + attrs.join(' ') : '') + '>';
    const inner = this._ownText + this.children.map(c => c.outerHTML).join('');
    return open + inner + '</' + this.tagName.toLowerCase() + '>';
  }

  setAttribute(k, v) {
    const key = String(k), val = String(v);
    this.attributes[key] = val;
    if (key.slice(0, 5) === 'data-') this.dataset[camelData(key)] = val;
    if (key === 'id') this.id = val;
    else if (key === 'class') this.className = val;
    else if (key === 'value') this._value = val;
    else if (key === 'type') this._type = val;
    else if (key === 'name') this._name = val;
    else if (key === 'for') this.htmlFor = val;
  }
  getAttribute(k) {
    const key = String(k);
    if (key.slice(0, 5) === 'data-') {
      const v = this.dataset[camelData(key)];
      if (v !== undefined) return String(v);
    }
    if (key === 'id') return this._id || null;
    if (key === 'class') return this._classes.size ? this.className : null;
    if (key === 'for') return this.htmlFor || null;
    return Object.prototype.hasOwnProperty.call(this.attributes, key) ? this.attributes[key] : null;
  }
  hasAttribute(k) { return this.getAttribute(k) !== null; }
  removeAttribute(k) {
    const key = String(k);
    delete this.attributes[key];
    if (key.slice(0, 5) === 'data-') delete this.dataset[camelData(key)];
    if (key === 'id') this._id = '';
    else if (key === 'for') this.htmlFor = '';
  }

  appendChild(child) {
    if (child.parentNode) child.remove();
    this.children.push(child);
    child.parentNode = this;
    return child;
  }
  append(...cs) { cs.forEach(c => this.appendChild(c)); }
  insertBefore(child, ref) {
    if (child.parentNode) child.remove();
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i < 0) this.children.push(child); else this.children.splice(i, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i < 0) throw new Error('removeChild: not a child');
    this.children.splice(i, 1);
    child.parentNode = null;
    return child;
  }
  remove() {
    if (this.parentNode) {
      const i = this.parentNode.children.indexOf(this);
      if (i >= 0) this.parentNode.children.splice(i, 1);
      this.parentNode = null;
    }
    // A detached element is no longer findable by getElementById in a browser.
    const d = this.ownerDocument;
    if (d && this._id && d._byId.get(this._id) === this) d._byId.delete(this._id);
  }
  contains(node) {
    for (let n = node; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  closest(sel) {
    for (let n = this; n && n.nodeType === 1; n = n.parentNode) if (matchesSelector(n, sel)) return n;
    return null;
  }
  matches(sel) { return matchesSelector(this, sel); }
  querySelectorAll(sel) { return descendants(this, []).filter(el => matchesSelector(el, sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }

  addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); }
  removeEventListener(type, fn) {
    const l = this._listeners[type] || [];
    const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1);
  }
  listenerCount(type) { return (this._listeners[type] || []).length; }
  dispatchEvent(ev) {
    if (!ev.target) ev.target = this;
    (this._listeners[ev.type] || []).slice().forEach(fn => fn.call(this, ev));
    return true;
  }
  fire(type, extra) {
    const ev = Object.assign({
      type, target: this, currentTarget: this,
      preventDefault() {}, stopPropagation() {},
    }, extra || {});
    return this.dispatchEvent(ev);
  }
  click(extra) { return this.fire('click', extra); }
  change(extra) { return this.fire('change', extra); }

  getBoundingClientRect() {
    const r = this._rect || { left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 };
    return Object.assign({}, r);
  }
}

/* ---------------- document / chrome / observers ---------------- */

function createObserverController() {
  const instances = [];
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; this.target = null; this.options = null; this.disconnected = false; this.disconnectCount = 0; instances.push(this); }
    observe(target, options) { this.target = target; this.options = options || {}; this.disconnected = false; }
    disconnect() { this.disconnected = true; this.disconnectCount++; }
    takeRecords() { return []; }
    emit(records) { if (!this.disconnected && typeof this.cb === 'function') this.cb(records, this); }
  }
  return {
    Class: FakeMutationObserver,
    instances,
    // Real browsers deliver a record to every observer whose options match it;
    // emit to all childList observers so both tipMo and the main scan observer
    // see the same inserted nodes.
    emitToChildListObservers(records) {
      instances.forEach(o => { if (!o.disconnected && o.options && o.options.childList) o.emit(records); });
    },
  };
}

function createStorage(initial) {
  const data = new Map(Object.entries(initial || {}));
  const onChanged = {
    _listeners: [],
    addListener(fn) { this._listeners.push(fn); },
    dispatch(changes, area) { this._listeners.slice().forEach(fn => fn(changes, area)); },
  };
  const local = {
    get(keys, cb) {
      const out = {};
      const wanted = keys === null || keys === undefined ? Array.from(data.keys())
        : (Array.isArray(keys) ? keys : [keys]);
      wanted.forEach(k => { if (data.has(k)) out[k] = data.get(k); });
      if (keys && !Array.isArray(keys) && typeof keys === 'object') {
        Object.keys(keys).forEach(k => { if (!(k in out)) out[k] = keys[k]; });
      }
      if (cb) cb(out);
    },
    set(items, cb) {
      const changes = {};
      Object.keys(items || {}).forEach(k => {
        changes[k] = { oldValue: data.has(k) ? data.get(k) : undefined, newValue: items[k] };
        data.set(k, items[k]);
      });
      if (cb) cb();
      if (Object.keys(changes).length) onChanged.dispatch(changes, 'local');
    },
    remove(keys, cb) {
      const changes = {};
      (Array.isArray(keys) ? keys : [keys]).forEach(k => {
        if (data.has(k)) { changes[k] = { oldValue: data.get(k), newValue: undefined }; data.delete(k); }
      });
      if (cb) cb();
      if (Object.keys(changes).length) onChanged.dispatch(changes, 'local');
    },
    _dump() { const o = {}; data.forEach((v, k) => { o[k] = v; }); return o; },
  };
  return { local, onChanged, data };
}

function createEvent() {
  const l = [];
  return { addListener(fn) { l.push(fn); }, fire(...a) { l.slice().forEach(fn => fn(...a)); }, count() { return l.length; } };
}

function createRig(options) {
  const opts = options || {};
  const doc = {
    readyState: opts.readyState || 'complete',
    hidden: false,
    fonts: null,
    _byId: new Map(),
    _listeners: Object.create(null),
    clickLog: [],
    addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); },
    removeEventListener() {},
    fire(type, ev) { (this._listeners[type] || []).slice().forEach(fn => fn(ev || { type })); },
    getElementById(id) { return this._byId.get(id) || null; },
    createElement(tag) { return new ContentElement(tag, doc); },
    querySelectorAll(sel) { return descendants(doc.documentElement, []).filter(el => matchesSelector(el, sel)); },
    querySelector(sel) { return doc.querySelectorAll(sel)[0] || null; },
  };
  doc.documentElement = new ContentElement('html', doc);
  doc.body = new ContentElement('body', doc);
  doc.documentElement.appendChild(doc.body);
  doc.documentElement._computed = { props: { '--back-pink-dk': '#e05c5c' } };

  const windowObj = {
    _listeners: Object.create(null),
    addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); },
    removeEventListener() {},
    fire(type, ev) { (this._listeners[type] || []).slice().forEach(fn => fn(ev || { type })); },
    postMessage() {},
    dispatchEvent() { return true; },
  };

  const storage = createStorage(opts.storage);
  const chrome = {
    runtime: {
      lastError: null,
      getManifest: () => ({ version: opts.manifestVersion || 'test' }),
      onMessage: createEvent(),
      _send: [],
      sendMessage(msg, cb) { chrome.runtime._send.push(msg); if (cb) cb({ ok: false }); return undefined; },
    },
    storage,
  };

  const observers = createObserverController();
  const rafQueue = [];
  const logs = [];
  const fetchCalls = [];
  let fetchHandler = opts.fetch || (() => Promise.resolve({ status: 200, ok: true, clone: () => ({ json: () => Promise.resolve({}) }) }));

  const geometryCalls = [];
  windowObj.__bgdQSGeometry = {
    rowGameId(row) { return (row && row._gameId) || null; },
    fixStaticRow(row, stars) {
      geometryCalls.push({ row, stars });
      row._paintedStars = stars;
      const top = row.querySelector('.stars-top');
      if (top) top.style.width = (Number(stars) * 20) + '%';
      return true;
    },
    // Returning no glyph info keeps quarter fills as plain width fractions,
    // which makes the paint assertions independent of font metrics.
    glyphInfoFor() { return null; },
  };

  const session = new Map();
  const sessionStorage = {
    getItem(k) { return session.has(k) ? session.get(k) : null; },
    setItem(k, v) { session.set(k, String(v)); },
    removeItem(k) { session.delete(k); },
    _dump() { const o = {}; session.forEach((v, k) => { o[k] = v; }); return o; },
  };

  function getComputedStyle(el, pseudo) {
    const src = (pseudo && el && el._computedBefore) || (el && el._computed) || {};
    const props = src.props || {};
    return {
      content: src.content || 'none',
      fontFamily: src.fontFamily || '',
      fontSize: src.fontSize || '',
      color: src.color || '',
      getPropertyValue(name) { return props[name] || ''; },
    };
  }

  const href = opts.href || 'http://test.local/';
  const location = Object.assign({
    hostname: 'test.local', pathname: '/', search: '', hash: '',
    href, origin: 'http://test.local',
  }, opts.location || {});
  const history = { state: null, calls: [], replaceState(s, t, url) { this.state = s; this.calls.push(String(url)); } };

  class FakeEvent { constructor(type, o) { this.type = type; Object.assign(this, o || {}); } }
  class FakeCustomEvent extends FakeEvent {}
  class FakeMouseEvent extends FakeEvent {}

  const sandbox = {
    document: doc,
    window: windowObj,
    self: windowObj,
    chrome,
    location,
    history,
    sessionStorage,
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    MutationObserver: observers.Class,
    getComputedStyle,
    requestAnimationFrame(fn) { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame() {},
    setTimeout, clearTimeout, setInterval, clearInterval, setImmediate,
    console: {
      log: (...a) => logs.push(a.map(String).join(' ')),
      warn: (...a) => logs.push(a.map(String).join(' ')),
      error: (...a) => logs.push(a.map(String).join(' ')),
      info: (...a) => logs.push(a.map(String).join(' ')),
    },
    URL, URLSearchParams, AbortController, Blob,
    Event: FakeEvent, CustomEvent: FakeCustomEvent, MouseEvent: FakeMouseEvent,
    performance: { getEntriesByType() { return []; } },
    navigator: { userAgent: 'content-fixtures' },
    fetch(url, init) {
      fetchCalls.push({ url: String(url), init });
      const r = fetchHandler(url, init);
      return r && typeof r.then === 'function' ? r : Promise.resolve(r);
    },
  };

  function flushRaf() {
    let n = 0;
    while (rafQueue.length && n++ < 100) rafQueue.shift()();
  }
  async function flushPromises(turns) {
    const count = turns || 12;
    for (let i = 0; i < count; i++) await new Promise(r => setImmediate(r));
  }
  async function settle() {
    flushRaf();
    await flushPromises();
    flushRaf();
  }

  function boot(src, filename) {
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox, { filename: filename || 'own-profile.js' });
    return sandbox;
  }

  return {
    sandbox, doc, windowObj, chrome, storage, observers, rafQueue, logs,
    fetchCalls, geometryCalls, sessionStorage, location, history,
    flushRaf, flushPromises, settle, boot,
    setFetch(fn) { fetchHandler = fn; },
    emitAdded(...nodes) {
      observers.emitToChildListObservers([{ addedNodes: nodes, target: nodes[0] ? nodes[0].parentNode || doc.body : doc.body }]);
    },
    debug() { return sandbox.window.__bgdQSDebug; },
  };
}

/* ---------------- realistic Backloggd fixtures ---------------- */

// A .star-rating-field.rating-log like the site's game-page widget: 10-point
// radios (site scale -> stars = value/2), one checked, plus mirrored labels.
function ratingField(doc, cfg) {
  const c = cfg || {};
  const gameId = c.gameId != null ? String(c.gameId) : '42';
  const name = c.name || ('rating_' + gameId);
  const cls = c.className || 'col-auto mx-auto star-rating-field rating-log';
  const field = doc.createElement(c.tag || 'div');
  field.className = cls;
  const checked = c.checkedValue == null ? 8 : c.checkedValue;
  const values = c.values || [2, 4, 6, 8, 10];
  values.forEach(v => {
    const radio = doc.createElement('input');
    radio.type = 'radio';
    radio.className = 'star-radio';
    radio.name = name;
    radio.id = 'rating_' + v + '_' + gameId;
    radio.value = String(v);
    radio.checked = Number(v) === Number(checked);
    field.appendChild(radio);
    const label = doc.createElement('label');
    label.htmlFor = radio.id;
    label.setAttribute('for', radio.id);
    label._computedBefore = { content: '"\uF005"', fontFamily: 'FontAwesome', fontSize: '24px' };
    label._computed = { color: '#777777' };
    field.appendChild(label);
  });
  if (c.cancel !== false) {
    const cancel = doc.createElement('button');
    cancel.className = 'cancel-rating';
    cancel.id = 'delete_rating_' + gameId;
    cancel.setAttribute('game_log_id', c.logId || '9001');
    field.appendChild(cancel);
  }
  if (c.parent) c.parent.appendChild(field);
  return field;
}

function gamePageMeta(doc, gameId) {
  const meta = doc.createElement('div');
  meta.id = 'game-page-meta';
  meta.setAttribute('data-game-id', String(gameId));
  doc.documentElement.appendChild(meta);
  return meta;
}

function csrfToken(doc, token) {
  const meta = doc.createElement('meta');
  meta.name = 'csrf-token';
  meta.setAttribute('name', 'csrf-token');
  meta.content = token || 'tok';
  doc.documentElement.appendChild(meta);
  return meta;
}

// Give a rendered .qs-field measurable star glyph boxes so zoneAt() can map a
// clientX onto a quarter. Five 20px stars starting at x=0.
function setStarRects(widget) {
  const labels = widget.querySelectorAll('.qs-star');
  labels.forEach((label, i) => {
    const left = i * 20;
    label._rect = { left, top: 0, right: left + 20, bottom: 20, width: 20, height: 20 };
    const base = label.querySelector('.qs-base');
    if (base) base._rect = { left, top: 0, right: left + 20, bottom: 20, width: 20, height: 20 };
  });
}

module.exports = {
  ContentElement, TextNode,
  matchesSelector,
  createRig,
  ratingField, gamePageMeta, csrfToken, setStarRects,
};
