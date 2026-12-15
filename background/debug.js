// Verbose debugging (opt-in, settings.verboseDebug, default off).
// When enabled: console prefix [QS], bounded ring buffer (500) mirrored to
// chrome.storage.local under bgd_qs2_debuglog so it survives SW suspend.
// When off: log() is a no-op check on a cached boolean (initialized from
// storage, kept current via onChanged) - no writes.
(function (root) {
  'use strict';
  var KEY = 'bgd_qs2_debuglog';
  var SETTINGS_KEY = 'bgd_qs2_settings';
  var MAX = 500;
  var enabled = false;
  var ready = false;
  var buffer = [];
  var writeTimer = null;
  var surface = (typeof location !== 'undefined' && location.href || '');
  function safeGet(keys, cb) {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) { cb({}); return; }
      chrome.storage.local.get(keys, function (items) {
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) { cb({}); return; }
        cb(items || {});
      });
    } catch (e) { cb({}); }
  }
  function persist() {
    if (!enabled) return;
    try {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;
      var copy = buffer.slice();
      chrome.storage.local.set({ bgd_qs2_debuglog: copy }, function () {});
    } catch (e) {}
  }
  function schedulePersist() {
    if (writeTimer) return;
    writeTimer = setTimeout(function () { writeTimer = null; persist(); }, 250);
  }
  function clean(v, depth) {
    if (v === null || v === undefined) return v;
    var t = typeof v;
    if (t === 'string') return v.length > 300 ? v.slice(0, 300) + '...' : v;
    if (t === 'number' || t === 'boolean') return v;
    if (depth > 2) return '[...]';
    var out = [];
    if (Array.isArray(v)) { for (var i = 0; i < Math.min(v.length, 8); i++) out.push(clean(v[i], depth + 1)); return out; }
    if (t === 'object') {
      out = {};
      for (var k in v) {
        if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
        var lk = String(k).toLowerCase();
        // Privacy line (rule 3): never log secrets/session material/keys.
        if (/password|cookie|secret|private|session|authorization|token|keypair|jwk|signature|nonce/.test(lk) && lk !== 'tokenType') { out[k] = '[redacted]'; continue; }
        out[k] = clean(v[k], depth + 1);
      }
      return out;
    }
    return String(v);
  }
  function log(event, data) {
    if (!enabled) return;
    var entry = { t: new Date().toISOString(), ev: String(event || 'event').slice(0, 80), data: clean(data, 0) };
    try { console.info('[QS]', entry.ev, entry.data === undefined ? '' : entry.data); } catch (e) {}
    buffer.push(entry);
    while (buffer.length > MAX) buffer.shift();
    schedulePersist();
  }
  function refresh() {
    safeGet([SETTINGS_KEY, KEY], function (items) {
      var s = items[SETTINGS_KEY] || {};
      enabled = s.verboseDebug === true;
      if (Array.isArray(items[KEY])) buffer = items[KEY].slice(-MAX);
      ready = true;
      if (enabled) log('debug.init', { surface: surface });
    });
  }
  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener(function (changes, area) {
        if (area !== 'local' || !changes[SETTINGS_KEY]) return;
        var nv = (changes[SETTINGS_KEY] || {}).newValue || {};
        enabled = nv.verboseDebug === true;
        if (!enabled && writeTimer) { clearTimeout(writeTimer); writeTimer = null; }
      });
    }
  } catch (e) {}
  refresh();
  root.QS2Debug = {
    log: log,
    isEnabled: function () { return enabled; },
    isReady: function () { return ready; },
    events: function () { return buffer.slice(); },
    setEvents: function (arr) { buffer = Array.isArray(arr) ? arr.slice(-MAX) : []; },
    persistNow: persist,
    refresh: refresh,
    KEY: KEY,
    surface: function () { return surface; }
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
