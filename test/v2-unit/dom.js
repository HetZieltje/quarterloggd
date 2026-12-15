// Small reusable fake DOM + chrome APIs for booting the REAL options.js /
// popup.js (classic-script IIFEs) in a vm sandbox, in the same spirit as
// render-safety.test.js and fakes.js. No real browser, no network.
//
// What it intentionally implements (only what those two pages use):
//  - getElementById registry, createElement, body append/remove
//  - classList add/remove/toggle/contains, className synced to it
//  - textContent get (own text + descendants) / set (clears children)
//  - appendChild/removeChild/remove, recursive querySelector(All) for the
//    selector shapes the pages use (tag, .class, #id, tag[attr="v"], [attr])
//  - addEventListener + fire()/click()/change() test drivers; click() on a
//    disabled control is a no-op (as in a browser) and anchor clicks are
//    recorded for download assertions
//  - <select> value/selectedIndex/options semantics over OPTION children
//  - focus()/select() recording document.activeElement
//  - a scriptable chrome.runtime.sendMessage (callback style, as the pages
//    call it), chrome.storage.local over a Map + onChanged, tabs.* fakes
//  - fake URL.createObjectURL/revokeObjectURL recording the Blob passed in
//  - window.confirm / navigator.clipboard / document.execCommand stubs
'use strict';

const vm = require('node:vm');
const { createEvent } = require('./fakes.js');

function descendants(el, out) {
  for (const child of el.children) {
    out.push(child);
    descendants(child, out);
  }
  return out;
}

// Match one simple selector (no combinators): tag, .class, #id, [attr],
// [attr="value"] and compounds like input[type="checkbox"].
function matchesSelector(el, selector) {
  const sel = String(selector).trim();
  if (!sel || sel.indexOf(' ') >= 0 || sel.indexOf('>') >= 0) return false;
  let rest = sel;
  const tagMatch = rest.match(/^[A-Za-z][A-Za-z0-9-]*/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[0].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest) {
    let m;
    if ((m = rest.match(/^\.([A-Za-z0-9_-]+)/))) {
      if (!el.classList.contains(m[1])) return false;
    } else if ((m = rest.match(/^#([A-Za-z0-9_-]+)/))) {
      if (el.id !== m[1]) return false;
    } else if ((m = rest.match(/^\[([A-Za-z0-9_-]+)(?:="([^"]*)")?\]/))) {
      let actual = el.getAttribute(m[1]);
      if (actual === null && m[1] === 'type') actual = el.type;
      if (actual === null && m[1] === 'id') actual = el.id;
      if (m[2] === undefined) { if (actual === null) return false; }
      else if (String(actual) !== m[2]) return false;
    } else {
      return false;
    }
    rest = rest.slice(m[0].length);
  }
  return true;
}

class FakeElement {
  constructor(tag, doc) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.ownerDocument = doc || null;
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = {};
    this.attributes = Object.create(null);
    this._listeners = Object.create(null);
    this._ownText = '';
    this._classes = new Set();
    this._value = '';
    this._selectedIndex = null;
    this.checked = false;
    this.disabled = false;
    this.href = '';
    this.download = '';
    this.title = '';
    this.files = [];
    this.type = '';
    this._id = '';

    const selfEl = this;
    this.classList = {
      add(...names) { names.forEach((n) => selfEl._classes.add(n)); },
      remove(...names) { names.forEach((n) => selfEl._classes.delete(n)); },
      toggle(name, force) {
        const want = force === undefined ? !selfEl._classes.has(name) : !!force;
        if (want) selfEl._classes.add(name); else selfEl._classes.delete(name);
        return want;
      },
      contains(name) { return selfEl._classes.has(name); },
    };

    Object.defineProperty(this, 'value', {
      get() { return this._value; },
      set(v) { this._value = v; },
      enumerable: true,
      configurable: true,
    });

    if (this.tagName === 'SELECT') {
      Object.defineProperty(this, 'options', {
        get() { return this.children.filter((c) => c.tagName === 'OPTION'); },
        enumerable: true,
      });
      Object.defineProperty(this, 'selectedIndex', {
        get() {
          if (this._selectedIndex !== null && this._selectedIndex !== undefined) {
            return this._selectedIndex;
          }
          return this.options.length ? 0 : -1;
        },
        set(v) { this._selectedIndex = v; },
        enumerable: true,
      });
      Object.defineProperty(this, 'value', {
        get() {
          const opts = this.options;
          const idx = this.selectedIndex;
          return idx >= 0 && opts[idx] ? opts[idx].value : '';
        },
        set(v) {
          const opts = this.options;
          const idx = opts.findIndex((o) => String(o.value) === String(v));
          this._selectedIndex = idx >= 0 ? idx : (v === '' ? -1 : this._selectedIndex);
          if (idx < 0 && opts.length && v !== '') this._selectedIndex = -1;
          this._value = v;
        },
        enumerable: true,
      });
    }
  }

  get id() { return this._id; }
  set id(v) {
    const doc = this.ownerDocument;
    if (doc && this._id && doc._byId.get(this._id) === this) doc._byId.delete(this._id);
    this._id = String(v || '');
    if (doc && this._id) doc._byId.set(this._id, this);
  }

  get className() { return Array.from(this._classes).join(' '); }
  set className(v) {
    this._classes = new Set(String(v || '').split(/\s+/).filter(Boolean));
  }

  get textContent() {
    let out = this._ownText;
    for (const child of this.children) out += child.textContent;
    return out;
  }
  set textContent(v) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._ownText = v === null || v === undefined ? '' : String(v);
  }

  get parentElement() { return this.parentNode; }

  setAttribute(k, v) {
    this.attributes[k] = String(v);
    if (k === 'id') this.id = v;
    if (k === 'class') this.className = v;
  }
  getAttribute(k) {
    if (k === 'id') return this._id || null;
    if (k === 'class') return this._classes.size ? this.className : null;
    return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null;
  }
  hasAttribute(k) { return this.getAttribute(k) !== null; }
  removeAttribute(k) { delete this.attributes[k]; }

  appendChild(child) {
    if (child.parentNode) child.remove();
    this.children.push(child);
    child.parentNode = this;
    return child;
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i < 0) throw new Error('removeChild: node is not a child');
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
  }

  querySelectorAll(selector) {
    return descendants(this, []).filter((el) => matchesSelector(el, selector));
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  addEventListener(type, fn) {
    (this._listeners[type] = this._listeners[type] || []).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this._listeners[type] || [];
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }
  listenerCount(type) { return (this._listeners[type] || []).length; }

  // Test driver: dispatch regardless of disabled (for guard-path checks).
  fire(type, event) {
    const ev = Object.assign({
      type: type,
      target: this,
      currentTarget: this,
      preventDefault() {},
      stopPropagation() {},
    }, event || {});
    (this._listeners[type] || []).slice().forEach((fn) => fn.call(this, ev));
    return ev;
  }

  // Browser-like click(): a disabled form control does not fire, and an
  // anchor activation is recorded on the document for download assertions.
  click() {
    if (this.disabled && (this.tagName === 'BUTTON' || this.tagName === 'INPUT' || this.tagName === 'SELECT' || this.tagName === 'TEXTAREA')) {
      return false;
    }
    if (this.tagName === 'A' && this.ownerDocument) {
      this.ownerDocument.clickLog.push({
        href: this.href, download: this.download, textContent: this.textContent,
      });
    }
    this.fire('click');
    return true;
  }
  change() { return this.fire('change'); }
  focus() {
    this._focused = true;
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur() {
    this._focused = false;
    if (this.ownerDocument && this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = null;
    }
  }
  select() { this._selected = true; }
}

// descriptor: {tag, className, text, value, checked, disabled, href,
//              type, options:[{value,text}]}. Spec may also be a bare
// string tag (shorthand for a div with that id).
function createDocument(spec, opts) {
  const options = opts || {};
  const byId = new Map();
  const doc = {
    readyState: options.readyState || 'complete',
    activeElement: null,
    clickLog: [],
    execCommandCalls: [],
    _byId: byId,
    _listeners: Object.create(null),
    addEventListener(type, fn) {
      (this._listeners[type] = this._listeners[type] || []).push(fn);
    },
    removeEventListener() {},
    dispatch(type, event) {
      (this._listeners[type] || []).slice().forEach((fn) => fn(event || { type: type }));
    },
    getElementById(id) { return byId.get(id) || null; },
    createElement(tag) { return new FakeElement(tag, doc); },
    createRange() {
      const range = {
        selectedNode: null,
        selectNodeContents(node) { range.selectedNode = node; },
      };
      return range;
    },
    execCommand(cmd) {
      doc.execCommandCalls.push(cmd);
      return options.execCommand ? !!options.execCommand(cmd) : false;
    },
  };
  doc.body = new FakeElement('body', doc);
  doc.documentElement = new FakeElement('html', doc);

  const els = {};
  Object.keys(spec || {}).forEach((id) => {
    const d = typeof spec[id] === 'string' ? { tag: spec[id] } : (spec[id] || {});
    const el = new FakeElement(d.tag || 'div', doc);
    el.id = id;
    if (d.className) el.className = d.className;
    if (d.text !== undefined) el.textContent = d.text;
    if (d.type !== undefined) el.type = d.type;
    if (d.href !== undefined) el.href = d.href;
    if (d.title !== undefined) el.title = d.title;
    if (d.checked !== undefined) el.checked = !!d.checked;
    if (d.disabled !== undefined) el.disabled = !!d.disabled;
    if (d.tag === 'select' && Array.isArray(d.options)) {
      d.options.forEach((o) => {
        const opt = new FakeElement('option', doc);
        opt.value = (o && o.value !== undefined) ? o.value : '';
        opt.textContent = (o && o.text !== undefined) ? o.text : opt.value;
        el.appendChild(opt);
      });
    }
    if (d.value !== undefined) el.value = d.value;
    els[id] = el;
  });
  return { document: doc, els: els };
}

// Scriptable chrome fake. opts.handler(msg, calls) returns the response
// object (or throws). opts.storage seeds chrome.storage.local.
function createFakeChrome(opts) {
  const options = opts || {};
  const data = new Map(Object.entries(options.storage || {}));
  const onChanged = createEvent();
  const calls = {
    sendMessage: [],
    tabsQuery: [],
    tabsCreate: [],
    tabsSendMessage: [],
    openOptionsPage: 0,
  };
  const chrome = {
    runtime: {
      lastError: null,
      getManifest() { return { version: options.manifestVersion || '2.0.0' }; },
      sendMessage(message, cb) {
        calls.sendMessage.push(message);
        const response = options.handler ? options.handler(message, calls.sendMessage) : undefined;
        const resp = response === undefined ? { ok: false, error: 'no_handler_for_' + message.type } : response;
        if (cb) cb(resp);
        return undefined;
      },
      openOptionsPage(cb) {
        calls.openOptionsPage++;
        if (cb) cb();
      },
      onMessage: createEvent(),
    },
    storage: {
      local: {
        get(keys, cb) {
          const out = {};
          const wanted = keys === null || keys === undefined ? Array.from(data.keys())
            : (Array.isArray(keys) ? keys : [keys]);
          wanted.forEach((k) => { if (data.has(k)) out[k] = data.get(k); });
          if (keys && !Array.isArray(keys) && typeof keys === 'object') {
            Object.keys(keys).forEach((k) => { if (!(k in out)) out[k] = keys[k]; });
          }
          if (cb) cb(out);
        },
        set(items, cb) {
          const changes = {};
          Object.keys(items || {}).forEach((k) => {
            changes[k] = { newValue: items[k] };
            data.set(k, items[k]);
          });
          if (cb) cb();
          if (Object.keys(changes).length) onChanged.dispatch(changes, 'local');
        },
        remove(keys, cb) {
          (Array.isArray(keys) ? keys : [keys]).forEach((k) => data.delete(k));
          if (cb) cb();
        },
        _dump() {
          const out = {};
          data.forEach((v, k) => { out[k] = v; });
          return out;
        },
      },
      onChanged: onChanged,
    },
    tabs: {
      query(query, cb) {
        calls.tabsQuery.push(query);
        if (cb) cb(options.tabsQueryResult || []);
      },
      create(props) {
        calls.tabsCreate.push(props);
        return { id: 99, url: props && props.url };
      },
      sendMessage(tabId, message, cb) {
        calls.tabsSendMessage.push({ tabId: tabId, message: message });
        if (cb) cb(options.tabsSendMessageResult);
      },
    },
  };
  chrome._calls = calls;
  chrome._data = data;
  return chrome;
}

function createFakeURL() {
  let n = 0;
  const created = [];
  const revoked = [];
  return {
    created: created,
    revoked: revoked,
    createObjectURL(blob) {
      const url = 'blob:fake-' + (++n);
      created.push({ url: url, blob: blob });
      return url;
    },
    revokeObjectURL(url) { revoked.push(url); },
  };
}

// Boot a list of classic scripts ({filename, source}) into one vm context
// with the given document + chrome. Returns the sandbox and recorders.
// opts: {document, chrome, globals, confirm, clipboard, timers, url,
//        selection, execCommand} — timers defaults to the host timers.
function bootPage(opts) {
  const options = opts || {};
  const doc = options.document;
  const chrome = options.chrome;
  const confirmCalls = [];
  const fakeURL = options.url || createFakeURL();
  const timers = options.timers || { setTimeout: setTimeout, clearTimeout: clearTimeout };
  const clipboardCalls = [];
  const clipboard = options.clipboard === null ? undefined : (options.clipboard || {
    writeText(text) { clipboardCalls.push(text); return Promise.resolve(); },
  });
  const selection = options.selection || {
    ranges: [],
    removeAllRanges() { this.ranges = []; },
    addRange(range) { this.ranges.push(range); },
  };

  const sandbox = {
    document: doc,
    chrome: chrome,
    navigator: { clipboard: clipboard, userAgent: 'v2-unit-dom' },
    Blob: Blob,
    URL: fakeURL,
    URLSearchParams: URLSearchParams,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval || setTimeout,
    clearInterval: timers.clearInterval || clearTimeout,
    console: console,
    confirm(message) {
      confirmCalls.push(String(message));
      if (typeof options.confirm === 'function') return !!options.confirm(message);
      return options.confirm === undefined ? true : !!options.confirm;
    },
    getSelection() { return selection; },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  Object.assign(sandbox, options.globals || {});

  vm.createContext(sandbox);
  (options.scripts || []).forEach((script) => {
    vm.runInContext(script.source, sandbox, { filename: script.filename || 'script.js' });
  });

  return {
    sandbox: sandbox,
    document: doc,
    chrome: chrome,
    url: fakeURL,
    confirmCalls: confirmCalls,
    clipboardCalls: clipboardCalls,
    selection: selection,
  };
}

// Let queued promise chains settle (sendMessage callbacks are synchronous,
// but .then handlers and file.text() chains need a few macrotask turns).
async function flush(turns) {
  const n = turns || 12;
  for (let i = 0; i < n; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function callsOfType(chrome, type) {
  return chrome._calls.sendMessage.filter((m) => m.type === type);
}

module.exports = {
  FakeElement: FakeElement,
  createDocument: createDocument,
  createFakeChrome: createFakeChrome,
  createFakeURL: createFakeURL,
  bootPage: bootPage,
  flush: flush,
  callsOfType: callsOfType,
  matchesSelector: matchesSelector,
};
