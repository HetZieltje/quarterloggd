// Fakes for the V2 unit tests: chrome.storage.local (+ onChanged), chrome
// alarms, fetch and timers. No Chrome is needed to run these tests.
'use strict';

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function createEvent() {
  const listeners = [];
  return {
    listeners: listeners,
    addListener: function (fn) { listeners.push(fn); },
    removeListener: function (fn) {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    hasListener: function (fn) { return listeners.indexOf(fn) >= 0; },
    dispatch: function () {
      const args = arguments;
      listeners.slice().forEach(function (fn) { fn.apply(null, args); });
    },
  };
}

function createFakeChrome() {
  const data = new Map();
  const onChanged = createEvent();
  const onAlarm = createEvent();
  const alarmCalls = { created: [], cleared: [], active: {} };

  function select(keys) {
    if (keys === null || keys === undefined) {
      const all = {};
      data.forEach(function (v, k) { all[k] = clone(v); });
      return all;
    }
    if (typeof keys === 'string') {
      const out = {};
      if (data.has(keys)) out[keys] = clone(data.get(keys));
      return out;
    }
    if (Array.isArray(keys)) {
      const out = {};
      keys.forEach(function (k) { if (data.has(k)) out[k] = clone(data.get(k)); });
      return out;
    }
    const out = {};
    Object.keys(keys || {}).forEach(function (k) {
      out[k] = data.has(k) ? clone(data.get(k)) : clone(keys[k]);
    });
    return out;
  }

  const local = {
    get: function (keys, cb) {
      const items = select(keys);
      if (cb) cb(items);
    },
    set: function (items, cb) {
      const changes = {};
      Object.keys(items || {}).forEach(function (k) {
        const oldValue = data.has(k) ? clone(data.get(k)) : undefined;
        const newValue = clone(items[k]);
        data.set(k, newValue);
        changes[k] = oldValue === undefined ? { newValue: newValue } : { oldValue: oldValue, newValue: newValue };
      });
      if (cb) cb();
      if (Object.keys(changes).length) onChanged.dispatch(changes, 'local');
    },
    remove: function (keys, cb) {
      const list = Array.isArray(keys) ? keys : [keys];
      const changes = {};
      list.forEach(function (k) {
        if (!data.has(k)) return;
        changes[k] = { oldValue: clone(data.get(k)) };
        data.delete(k);
      });
      if (cb) cb();
      if (Object.keys(changes).length) onChanged.dispatch(changes, 'local');
    },
    _dump: function () {
      const all = {};
      data.forEach(function (v, k) { all[k] = clone(v); });
      return all;
    },
  };

  const chrome = {
    storage: { local: local, onChanged: onChanged },
    runtime: {
      lastError: null,
      getManifest: function () { return { version: '2.0.0' }; },
    },
    alarms: {
      onAlarm: onAlarm,
      create: function (name, info) {
        alarmCalls.created.push({ name: name, info: info });
        // Chrome replaces a same-named alarm; scheduledTime only meaningful
        // for one-shot ({ when }) alarms - period alarms report Infinity so
        // "is the existing fire time early enough" checks treat them as late.
        alarmCalls.active[name] = {
          name: name,
          scheduledTime: info && info.when ? info.when : Infinity,
          periodInMinutes: info ? info.periodInMinutes : undefined,
        };
      },
      get: function (name, cb) {
        const found = alarmCalls.active[name] || null;
        if (cb) { cb(found); return; }
        return Promise.resolve(found);
      },
      clear: function (name, cb) {
        alarmCalls.cleared.push(name);
        delete alarmCalls.active[name];
        if (cb) cb(true);
      },
    },
  };

  chrome._data = data;
  chrome._alarmCalls = alarmCalls;
  return chrome;
}

function createFakeFetch(handler) {
  const calls = [];
  const fn = async function (url, opts) {
    const o = opts || {};
    const call = { url: url, method: o.method || 'GET', headers: o.headers || {}, body: o.body };
    calls.push(call);
    const result = (await handler(call)) || {};
    const status = result.status === undefined ? 200 : result.status;
    const body = result.body === undefined ? '' : (typeof result.body === 'string' ? result.body : JSON.stringify(result.body));
    const headers = result.headers || {};
    return {
      status: status,
      ok: result.ok !== undefined ? result.ok : status >= 200 && status < 300,
      headers: {
        get: function (name) {
          if (headers[name] !== undefined) return headers[name];
          return headers[String(name).toLowerCase()];
        },
      },
      text: async function () { return body; },
    };
  };
  fn.calls = calls;
  return fn;
}

function createFakeTimers() {
  let nextId = 0;
  const timers = new Map();
  return {
    setTimeout: function (fn, ms) {
      const id = ++nextId;
      timers.set(id, { fn: fn, ms: ms });
      return id;
    },
    clearTimeout: function (id) { timers.delete(id); },
    pending: function () {
      return Array.from(timers.entries()).map(function (e) { return { id: e[0], ms: e[1].ms }; });
    },
    runNext: async function () {
      const first = timers.entries().next();
      if (first.done) return false;
      const id = first.value[0];
      const timer = first.value[1];
      timers.delete(id);
      await timer.fn();
      return true;
    },
    runAll: async function (limit) {
      let n = 0;
      const cap = limit || 100;
      while (n < cap && await this.runNext()) n++;
      return n;
    },
    clear: function () { timers.clear(); },
    size: function () { return timers.size; },
  };
}

function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

module.exports = {
  createFakeChrome: createFakeChrome,
  createFakeFetch: createFakeFetch,
  createFakeTimers: createFakeTimers,
  createEvent: createEvent,
  flush: flush,
  clone: clone,
};
