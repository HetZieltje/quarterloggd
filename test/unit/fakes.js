// Fakes for the unit tests: chrome.storage.local (+ onChanged), chrome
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

function selectFrom(data, keys) {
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

function createFakeAlarms(alarmCalls) {
  const onAlarm = createEvent();
  return {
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
  };
}

function createFakeChrome(options) {
  const opts = options || {};
  const data = new Map();
  const onChanged = createEvent();
  const alarmCalls = { created: [], cleared: [], active: {} };

  // Controllable delivery (opt-in): by default callbacks and onChanged are
  // synchronous, exactly as before. When holdCallbacks/holdEvents is set,
  // invocations are queued instead of fired: the underlying data mutation
  // (and the get snapshot) still happens eagerly at call time, so a held
  // callback models a durable write whose acknowledgement is delayed, and a
  // held event models delayed storage-change delivery. Queued entries can be
  // released in any order (releaseCallbackAt / deliverEventAt), which is how
  // the race tests reorder deliveries. The two queues are independent.
  const pendingCallbacks = [];
  const pendingEvents = [];
  const control = {
    controllable: opts.controllable === true || opts.holdCallbacks === true || opts.holdEvents === true,
    holdCallbacks: opts.holdCallbacks === true,
    holdEvents: opts.holdEvents === true,
    pendingCallbacks: pendingCallbacks,
    pendingEvents: pendingEvents,
    setHoldCallbacks: function (value) { control.holdCallbacks = value === true; },
    setHoldEvents: function (value) { control.holdEvents = value === true; },
    releaseCallbackAt: function (index) {
      const entry = pendingCallbacks[index];
      if (!entry) return false;
      pendingCallbacks.splice(index, 1);
      entry.run();
      return true;
    },
    releaseNextCallback: function () { return control.releaseCallbackAt(0); },
    flushCallbacks: function (limit) {
      let n = 0;
      const cap = limit || 1000;
      while (n < cap && control.releaseNextCallback()) n++;
      return n;
    },
    deliverEventAt: function (index) {
      const entry = pendingEvents[index];
      if (!entry) return false;
      pendingEvents.splice(index, 1);
      onChanged.dispatch(clone(entry.changes), entry.areaName);
      return true;
    },
    deliverNextEvent: function () { return control.deliverEventAt(0); },
    flushEvents: function (limit) {
      let n = 0;
      const cap = limit || 1000;
      while (n < cap && control.deliverNextEvent()) n++;
      return n;
    },
    dropPendingEvents: function () { pendingEvents.length = 0; },
  };

  function invokeCallback(op, detail, cb, arg) {
    if (!cb) return;
    const run = function () { cb(arg); };
    if (control.holdCallbacks) {
      pendingCallbacks.push(Object.assign({ op: op, run: run }, detail || {}));
    } else {
      run();
    }
  }

  function dispatchChange(changes, areaName) {
    if (!Object.keys(changes).length) return;
    if (control.holdEvents) {
      pendingEvents.push({ changes: clone(changes), areaName: areaName });
    } else {
      onChanged.dispatch(changes, areaName);
    }
  }

  function select(keys) {
    return selectFrom(data, keys);
  }

  const local = {
    get: function (keys, cb) {
      const items = select(keys);
      invokeCallback('get', { keys: clone(keys) }, cb, items);
    },
    set: function (items, cb) {
      const changes = {};
      Object.keys(items || {}).forEach(function (k) {
        const oldValue = data.has(k) ? clone(data.get(k)) : undefined;
        const newValue = clone(items[k]);
        data.set(k, newValue);
        changes[k] = oldValue === undefined ? { newValue: newValue } : { oldValue: oldValue, newValue: newValue };
      });
      invokeCallback('set', { items: clone(items || {}) }, cb, undefined);
      dispatchChange(changes, 'local');
    },
    remove: function (keys, cb) {
      const list = Array.isArray(keys) ? keys : [keys];
      const changes = {};
      list.forEach(function (k) {
        if (!data.has(k)) return;
        changes[k] = { oldValue: clone(data.get(k)) };
        data.delete(k);
      });
      invokeCallback('remove', { keys: clone(list) }, cb, undefined);
      dispatchChange(changes, 'local');
    },
    _dump: function () {
      const all = {};
      data.forEach(function (v, k) { all[k] = clone(v); });
      return all;
    },
    _control: control,
  };

  const chrome = {
    storage: { local: local, onChanged: onChanged },
    runtime: {
      lastError: null,
      getManifest: function () { return { version: '2.0.0' }; },
    },
    alarms: createFakeAlarms(alarmCalls),
    _control: control,
  };

  chrome._data = data;
  chrome._alarmCalls = alarmCalls;
  return chrome;
}

function createFakeFetch(handler) {
  const calls = [];
  const fn = async function (url, opts) {
    const o = opts || {};
    const call = {
      url: url,
      method: o.method || 'GET',
      headers: o.headers || {},
      body: o.body,
      credentials: o.credentials,
      cache: o.cache,
    };
    calls.push(call);
    const result = (await handler(call)) || {};
    const status = result.status === undefined ? 200 : result.status;
    const body = result.body === undefined ? '' : (typeof result.body === 'string' ? result.body : JSON.stringify(result.body));
    const rawHeaders = result.headers || {};
    // Header names are case-insensitive: store them lowercased so a handler
    // returning 'Content-Type' is still found by a 'content-type' lookup.
    const headers = {};
    Object.keys(rawHeaders).forEach(function (name) { headers[name.toLowerCase()] = rawHeaders[name]; });
    return {
      status: status,
      ok: result.ok !== undefined ? result.ok : status >= 200 && status < 300,
      headers: {
        get: function (name) {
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
  let nextSeq = 0;
  const timers = new Map();
  function effectiveDelay(ms) {
    const n = Number(ms);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  return {
    setTimeout: function (fn, ms) {
      const id = ++nextId;
      timers.set(id, { fn: fn, ms: ms, delay: effectiveDelay(ms), seq: nextSeq++ });
      return id;
    },
    clearTimeout: function (id) { timers.delete(id); },
    pending: function () {
      return Array.from(timers.entries()).map(function (e) { return { id: e[0], ms: e[1].ms }; });
    },
    // Fire the timer with the lowest due delay; equal delays keep stable
    // insertion order (the seq assigned at creation).
    runNext: async function () {
      let bestId = null;
      let best = null;
      timers.forEach(function (timer, id) {
        if (!best || timer.delay < best.delay ||
            (timer.delay === best.delay && timer.seq < best.seq)) {
          best = timer;
          bestId = id;
        }
      });
      if (!best) return false;
      timers.delete(bestId);
      await best.fn();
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

function createControllableFakeChrome(options) {
  return createFakeChrome(Object.assign({}, options || {}, { controllable: true }));
}

module.exports = {
  createFakeChrome: createFakeChrome,
  createControllableFakeChrome: createControllableFakeChrome,
  createFakeFetch: createFakeFetch,
  createFakeTimers: createFakeTimers,
  createEvent: createEvent,
  flush: flush,
  clone: clone,
};
