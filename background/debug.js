// Verbose debugging (opt-in, settings.verboseDebug, default off).
// When enabled: console prefix [QS], bounded ring buffer (500 entries, 48 KB,
// 24 hours) mirrored to
// chrome.storage.local so it survives SW suspend.
// When off: log() is a no-op and retained events are removed.
//
// Every context (the service worker and each content-script instance) writes
// its OWN key and merges every context's key on read. One shared key made the
// last writer erase the others' history, which is exactly the cross-context
// trail the log exists for. The service worker keeps the base key so the
// options page can still read it directly.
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
  var own = [];
  var writeTimer = null;
  var persistDisabled = false;
  var surface = (typeof location !== 'undefined' && location.href || '');
  // Stable per-context slot: the SW owns the base key; a content script keeps
  // its id in sessionStorage so a reload of the same tab reuses one key
  // instead of leaving an orphan per document.
  var contextId = 'sw';
  try {
    if (typeof document !== 'undefined' && typeof sessionStorage !== 'undefined') {
      contextId = sessionStorage.getItem('bgd_qs2_debug_ctx') || '';
      if (!contextId) {
        contextId = 'cs_' + Math.random().toString(36).slice(2, 10);
        sessionStorage.setItem('bgd_qs2_debug_ctx', contextId);
      }
    }
  } catch (e) {
    contextId = 'cs_' + Math.random().toString(36).slice(2, 10);
  }
  var OWN_KEY = contextId === 'sw' ? KEY : KEY + '_' + contextId;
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
      trimOwn();
      var copy = own.slice();
      var batch = {};
      batch[OWN_KEY] = copy;
      chrome.storage.local.set(batch, function () {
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
  function trimOwn() {
    var cutoff = Date.now() - RETENTION_MS;
    own = own.filter(function (entry) {
      var at = entry && Date.parse(entry.t);
      return isFinite(at) && at >= cutoff;
    });
    while (own.length > MAX) own.shift();
    while (own.length && JSON.stringify(own).length * 2 > MAX_BYTES) own.shift();
  }
  function isLogKey(k) {
    return k === KEY || String(k).indexOf(KEY + '_') === 0;
  }
  // Union of every context's slot, de-duplicated by exact entry and ordered by
  // time. Stale entries are dropped here, so old keys cannot grow forever.
  function mergeAll(items) {
    var seen = {};
    var merged = [];
    var cutoff = Date.now() - RETENTION_MS;
    Object.keys(items || {}).forEach(function (k) {
      if (!isLogKey(k)) return;
      var arr = Array.isArray(items[k]) ? items[k] : [];
      arr.forEach(function (e) {
        if (!e || typeof e !== 'object') return;
        var at = Date.parse(e.t);
        if (!isFinite(at) || at < cutoff) return;
        var sig;
        try { sig = JSON.stringify(e); } catch (_) { sig = String(e.t) + e.ev; }
        if (seen[sig]) return;
        seen[sig] = true;
        merged.push(e);
      });
    });
    merged.sort(function (a, b) { return (Date.parse(a.t) || 0) - (Date.parse(b.t) || 0); });
    return merged;
  }
  function clearLog() {
    if (writeTimer) { clearTimeout(writeTimer); writeTimer = null; }
    buffer = [];
    own = [];
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        chrome.storage.local.remove(KEY, function () {});
        chrome.storage.local.get(null, function (all) {
          var others = Object.keys(all || {}).filter(function (k) {
            return String(k).indexOf(KEY + '_') === 0;
          });
          if (others.length) chrome.storage.local.remove(others, function () {});
        });
      }
    } catch (e) {}
  }
  function log(event, data) {
    if (!enabled) return;
    var entry = { t: new Date().toISOString(), ev: String(event || 'event').slice(0, 80), data: clean(data, 0) };
    try { console.info('[QS]', entry.ev, entry.data === undefined ? '' : entry.data); } catch (e) {}
    buffer.push(entry);
    own.push(entry);
    trimBuffer();
    trimOwn();
    schedulePersist();
  }
  function refresh() {
    safeGet([SETTINGS_KEY], function (items) {
      var s = items[SETTINGS_KEY] || {};
      enabled = s.verboseDebug === true;
      ready = true;
      if (!enabled) {
        buffer = [];
        own = [];
        // Off: drop this context's retained slot (the SW's base key included).
        // Other contexts clean up on the next enable's merge or a disable.
        try {
          if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
            chrome.storage.local.remove(OWN_KEY, function () {});
          }
        } catch (e) {}
        return;
      }
      // Merge on read: each context's slot holds only what it wrote.
      safeGet(null, function (all) {
        if (!enabled) return;
        buffer = mergeAll(all);
        // This context's slot is reused across reloads (sessionStorage id), so
        // adopt its history before appending: persist replaces the key.
        own = all && Array.isArray(all[OWN_KEY]) ? all[OWN_KEY].slice() : [];
        trimBuffer();
        trimOwn();
        log('debug.init', { surface: surface });
      });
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
        else if (!wasEnabled && enabled) refresh();
      });
    }
  } catch (e) {}
  refresh();
  root.QS2Debug = {
    log: log,
    isEnabled: function () { return enabled; },
    isReady: function () { return ready; },
    events: function () { return buffer.slice(); },
    setEvents: function (arr) { buffer = Array.isArray(arr) ? arr.slice(-MAX) : []; own = buffer.slice(); },
    persistNow: persist,
    refresh: refresh,
    KEY: KEY,
    surface: function () { return surface; }
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
