// Verbose debugging (opt-in, settings.verboseDebug, default off).
// When enabled: console prefix [QS], bounded ring buffer (500 entries, 48 KB,
// 24 hours) mirrored to
// chrome.storage.local under bgd_qs2_debuglog so it survives SW suspend.
// When off: log() is a no-op and retained events are removed.
(function (root) {
  'use strict';
  var KEY = 'bgd_qs2_debuglog';
  var SETTINGS_KEY = 'bgd_qs2_settings';
  var MAX = 500;
  var MAX_BYTES = 48 * 1024;
  var RETENTION_MS = 24 * 60 * 60 * 1000;
  var enabled = false;
  var ready = false;
  var buffer = [];
  var writeTimer = null;
  var persistDisabled = false;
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
    if (!enabled || persistDisabled) return;
    try {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;
      trimBuffer();
      var copy = buffer.slice();
      chrome.storage.local.set({ bgd_qs2_debuglog: copy }, function () {
        if (chrome.runtime.lastError) {
          persistDisabled = true;
          setTimeout(function () { persistDisabled = false; }, 5 * 60 * 1000);
        }
      });
    } catch (e) {}
  }
  function schedulePersist() {
    if (writeTimer) return;
    writeTimer = setTimeout(function () { writeTimer = null; persist(); }, 250);
  }
  function cleanString(value) {
    var text = String(value).replace(/BQDQS-[0-9A-Z]{8}/gi, '[redacted]');
    text = text.replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, 'Bearer [redacted]');
    text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted]');
    text = text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted]');
    text = text.replace(/https?:\/\/[^\s"'<>]+/gi, function (url) {
      var end = url.search(/[?#]/);
      return end < 0 ? url : url.slice(0, end);
    });
    text = text.replace(/(\/[^/?#\s"'<>]*)\?[^\s"'<>]*/g, '$1');
    text = text.replace(/\/users\/[A-Za-z0-9._%-]+(?=\/|$)/gi, '/users/[redacted]');
    return text.replace(/\/u\/[A-Za-z0-9._%-]+(?=\/|$)/gi, '/u/[redacted]');
  }
  function isSensitiveObject(value) {
    var keys = Object.keys(value);
    var hasToken = keys.some(function (key) { return key.toLowerCase() === 'token'; });
    var hasDevice = keys.some(function (key) { return key.toLowerCase() === 'deviceid'; });
    var hasExpiry = keys.some(function (key) { return key.toLowerCase() === 'expiresat'; });
    var hasUsernameOrServer = keys.some(function (key) {
      return /^(username|serverurl)$/i.test(key);
    });
    if (hasToken && hasDevice && (hasExpiry || hasUsernameOrServer)) return true;
    return keys.some(function (key) {
      return /^(authorization|proxy-authorization|x-device-id|x-signature|signature)$/i.test(key);
    });
  }
  function clean(v, depth) {
    if (v === null || v === undefined) return v;
    var t = typeof v;
    if (t === 'string') {
      var safe = cleanString(v);
      return safe.length > 300 ? safe.slice(0, 300) + '...' : safe;
    }
    if (t === 'number' || t === 'boolean') return v;
    if (depth > 2) return '[...]';
    var out = [];
    if (Array.isArray(v)) { for (var i = 0; i < Math.min(v.length, 8); i++) out.push(clean(v[i], depth + 1)); return out; }
    if (t === 'object') {
      if (isSensitiveObject(v)) return '[redacted]';
      out = {};
      for (var k in v) {
        if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
        var lk = String(k).toLowerCase();
        // Privacy line (rule 3): never log secrets/session material/keys.
        if (/password|cookie|secret|private|session|authorization|token|keypair|jwk|signature|nonce/.test(lk) && lk !== 'tokenType') { out[k] = '[redacted]'; continue; }
        out[k] = lk === 'headers' ? '[redacted]' : clean(v[k], depth + 1);
      }
      return out;
    }
    return String(v);
  }
  function trimBuffer() {
    var cutoff = Date.now() - RETENTION_MS;
    buffer = buffer.filter(function (entry) {
      var at = entry && Date.parse(entry.t);
      return isFinite(at) && at >= cutoff;
    });
    while (buffer.length > MAX) buffer.shift();
    while (buffer.length && JSON.stringify(buffer).length * 2 > MAX_BYTES) buffer.shift();
  }
  function clearLog() {
    if (writeTimer) { clearTimeout(writeTimer); writeTimer = null; }
    buffer = [];
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        chrome.storage.local.remove(KEY, function () {});
      }
    } catch (e) {}
  }
  function log(event, data) {
    if (!enabled) return;
    var entry = { t: new Date().toISOString(), ev: String(event || 'event').slice(0, 80), data: clean(data, 0) };
    try { console.info('[QS]', entry.ev, entry.data === undefined ? '' : entry.data); } catch (e) {}
    buffer.push(entry);
    trimBuffer();
    schedulePersist();
  }
  function refresh() {
    safeGet([SETTINGS_KEY, KEY], function (items) {
      var s = items[SETTINGS_KEY] || {};
      enabled = s.verboseDebug === true;
      ready = true;
      if (enabled) {
        buffer = Array.isArray(items[KEY]) ? items[KEY].slice(-MAX) : [];
        trimBuffer();
        log('debug.init', { surface: surface });
      } else {
        clearLog();
      }
    });
  }
  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener(function (changes, area) {
        if (area !== 'local' || !changes[SETTINGS_KEY]) return;
        var nv = (changes[SETTINGS_KEY] || {}).newValue || {};
        var wasEnabled = enabled;
        enabled = nv.verboseDebug === true;
        if (wasEnabled && !enabled) clearLog();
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
