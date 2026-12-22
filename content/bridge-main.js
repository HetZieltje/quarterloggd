// MAIN-world bridge for Quarterloggd.
// Declared as a "world": "MAIN" content script in the manifest, so Chrome
// injects it itself — page CSP cannot block it (unlike an inline <script>
// appended by the isolated-world content script).
// Exposes window.__bgdQS on the page's main world: a version reader and
// harness-only state/preview readers backed by the data-qs-* attributes stamped
// in paintWidget (DOM is shared across worlds), plus async helpers for the
// isolated-world ops. Async op responses race two
// channels: postMessage and a per-request DOM attribute on <html>
// (data-qs-resp-<reqId>) that the content script writes after every op — the
// attribute is the reliable one, since cross-world MessageEvent delivery proved
// flaky in headless testing. Per-reqId attributes (v1.3.13) keep concurrent
// calls from clobbering each other's response; each caller removes its own
// attribute when it finishes.
(function () {
  // Race#12: re-injection guard. The flag is SET and CHECKED — a second eval of
  // this file must not replace window.__bgdQS (a fresh closure restarts the
  // reqId counter at 0, which would let old/new callers cross wires).
  if (window.__bgdQSBridgeLoaded && window.__bgdQS) return;
  window.__bgdQSBridgeLoaded = true;
  window.__bgdQS = (function () {
    // Protocol version: responses carry it so a tab still running the PREVIOUS
    // isolated script (extension updated mid-tab) fails loudly instead of an
    // 'unknown op' string being mistaken for a result.
    var PROTO_VERSION = 2;
    // Stamp the protocol version on <html> so the isolated side reads THIS
    // value instead of keeping a hand-synced copy that can drift.
    try { document.documentElement.setAttribute('data-qs-proto', String(PROTO_VERSION)); } catch (_) {}
    // Request ids and nonces correlate concurrent callers; both request channels
    // are page-writable, so they do not authenticate messages against page code.
    // The per-instance counter also prevents accidental collisions between bridge
    // instances, and ids remain numeric for isolated-side validation.
    var reqBase = (function () {
      var buf = new Uint32Array(2);
      try { (window.crypto || {}).getRandomValues(buf); } catch (_) { buf[0] = Math.floor(Math.random() * 4294967296); buf[1] = Math.floor(Math.random() * 4294967296); }
      return (buf[0] % 1e9) * 1e6 + (buf[1] % 1e6);
    })();
    var reqSeq = 0;
    function nextReqId() {
      reqSeq += 1;
      if (!Number.isSafeInteger(reqBase + reqSeq)) throw new Error('bridge reqId space exhausted');
      return reqBase + reqSeq;
    }
    function call(op, payload) {
      return new Promise(function (resolve) {
        var reqId = nextReqId();
        var nonce = String(Math.floor(Math.random() * 1e9)) + '.' + String(Date.now()) + '.' + String(reqId);
        var done = false;
        var poll = null;
        var timeout = null;
        var respAttr = "data-qs-resp-" + reqId;
        var reqAttr = "data-qs-req-" + reqId;
        function finish(value, cancelled) {
          if (done) return;
          done = true;
          if (poll) clearInterval(poll);
          if (timeout) clearTimeout(timeout);
          // Race#10: only a TIMEOUT needs a cancel notice. A completed call's
          // response already arrived; cancelling it too armed the late-restamp
          // suppression for ids that can no longer answer.
          if (cancelled) {
            try { window.postMessage({ __bgdQSReq: true, reqId: reqId, op: "cancel", proto: PROTO_VERSION, nonce: nonce }, "*"); } catch (_) {}
          }
          // v1.11.6: request channel cleanup (DOM attribute variant).
          try { document.documentElement.removeAttribute(reqAttr); } catch (_) {}
          window.removeEventListener("message", onMsg);
          // Let the isolated responder finish its postMessage/stamp sequence
          // before removing the attribute, so its later stamp cannot be orphaned.
          setTimeout(function () {
            try { document.documentElement.removeAttribute(respAttr); } catch (_) {}
          }, 0);
          resolve(value);
        }
        // A response is only ours when BOTH the reqId and the op match, and its
        // protocol version must match this bridge's.
        function accept(d) {
          if (!d || d.reqId !== reqId || d.op !== op || d.nonce !== nonce) return false;
          if (d.proto !== PROTO_VERSION) {
            finish({ ok: false, error: 'bridge protocol mismatch' });
            return true;
          }
          if (typeof d.result === 'string' && d.result.indexOf('unknown op:') === 0) {
            finish({ ok: false, error: d.result });
            return true;
          }
          finish(d.result);
          return true;
        }
        function onMsg(e) {
          if (e.source !== window || e.origin !== location.origin) return;
          var d = e.data;
          if (!d || d.__bgdQSResp !== true) return;
          accept(d);
        }
        // Reliable channel: the content script stamps documentElement with
        // data-qs-resp-<reqId> = {reqId, op, proto, result, nonce} after every op. DOM
        // attributes cross worlds by definition, so this works even where
        // cross-world MessageEvent delivery does not (observed in headless
        // testing). Per-reqId keys mean concurrent calls never overwrite each
        // other's response. Poll it alongside postMessage.
        poll = setInterval(function () {
          var raw;
          try { raw = document.documentElement.getAttribute(respAttr); } catch (_) { return; }
          if (!raw) return;
          try {
            var d = JSON.parse(raw);
            if (d) accept(d);
          } catch (_) {}
        }, 25);
        // Never let a caller hang: give up after 8s. The result keeps the object
        // shape callers check (`r.ok`) instead of a bare string.
        timeout = setTimeout(function () { finish({ ok: false, error: 'timeout' }, true); }, 8000);
        window.addEventListener("message", onMsg);
        // v1.11.6: DOM request channel (attributes cross worlds even where
        // postMessage does not). The content script removes the attribute.
        var reqPayload = Object.assign({ __bgdQSReq: true, proto: PROTO_VERSION, reqId: reqId, op: op, nonce: nonce }, payload || {});
        try { document.documentElement.setAttribute(reqAttr, JSON.stringify(reqPayload)); } catch (_) {}
        window.postMessage(reqPayload, "*");
      });
    }
  function field(gameId) {
    // v1.3.18: filter by dataset instead of interpolating the id into a selector
    // (arbitrary ids from callers could throw SyntaxError).
    // Race#9 remainder: a page-supplied object can still throw from toString();
    // the readers are synchronous API surface, so contain it as "no field".
    var id;
    try { id = String(gameId); } catch (_) { return null; }
    var all = document.querySelectorAll(".qs-field");
    for (var i = 0; i < all.length; i++) {
      if (all[i].dataset.gameId === id) return all[i];
    }
    return null;
  }
  // Synchronous, Map-compatible readers backed by the data-qs-* attributes the
  // content script stamps in paintWidget (DOM is shared across worlds).
  function readState(gameId) {
    var w = field(gameId);
    if (!w) return null;
    var stars = parseFloat(w.dataset.qsStars);
    var log = w.dataset.qsLog || '';
    return { stars: isNaN(stars) ? 0 : stars, logId: log === '' ? null : log };
  }
  function readPreview(gameId) {
    var w = field(gameId);
    if (!w || w.dataset.qsPreview == null) return null;
    var p = parseFloat(w.dataset.qsPreview);
    return isNaN(p) ? null : p;
  }
  // Harness-only surface: on the real site any page script could otherwise read
  // chrome.storage.local (device key, every account's ratings, session) or drive
  // mutating ops through the bridge. The isolated side enforces the same gate -
  // this only keeps the production object minimal.
  var harness = !/(^|\.)backloggd\.com$/.test(location.hostname);
  var api = {
    bridge: true,
    get version() { return document.documentElement.dataset.bgdQsVersion || null; },
  };
  if (harness) {
    // scan is harness-only: the isolated side gates it with every other
    // side-effecting op, so production never exposes it.
    api.scan = function () { return call("scan", {}); };
    api.state = { get: readState, has: function (g) { return !!field(g); } };
    api.previews = { get: readPreview, has: function (g) { var w = field(g); return !!(w && w.dataset.qsPreview != null); } };
    api.all = function () { return call("all", {}); };
    api.submit = function (gameId, stars) { return call("submit", { gameId: String(gameId), stars: stars }); };
    api.clear = function (gameId) { return call("clear", { gameId: String(gameId) }); };
    api.initGame = function (gameId, nativeStars, logId) { return call("initGame", { gameId: String(gameId), nativeStars: nativeStars, logId: logId }); };
    // storage proxy (chrome.storage exists only in the content-script world)
    api.storageGet = function (key) { return call("storageGet", { key: String(key) }); };
    api.storageSet = function (key, value) { return call("storageSet", { key: String(key), value: value }); };
    api.storageRemove = function (key) { return call("storageRemove", { key: String(key) }); };
    // v2.6 spike diagnostics: read-only resolved-scope/alias state (the isolated
    // side answers only on a harness host, like `all`).
    api.scope = function () { return call("scope", {}); };
  }
  return api;
  })();
  // v1.13.27: observe (never modify) the site's log-save request so the content
  // script can persist the exact quarter the site accepted. Two channels: the
  // fetch/XHR wrappers below and a submit capture in the content script. The
  // stamp is a one-shot DOM attribute that the content script removes.
  // TIMING: the manifest runs this file at document_start in MAIN, so the
  // wraps below are installed before any page script captures fetch/XHR.
  // The own-profile.js submit listener remains as a fallback for saves that
  // bypass both channels.
  (function () {
    if (window.__bgdQSLogObserver) return;
    window.__bgdQSLogObserver = true;
    function ratingOf(body) {
      try {
        if (body && typeof body.get === 'function') {
          var fv = body.get('rating');
          if (fv == null) fv = body.get('rating_modal');
          return fv == null ? null : String(fv);
        }
        var s = body == null ? '' : String(body);
        var m = /(?:^|&)rating=([^&]*)/.exec(s) ||
          /(?:^|&)rating_modal=([^&]*)/.exec(s) ||
          /"rating"\s*:\s*"?([\d.]+)/.exec(s);
        if (!m) return null;
        try { return decodeURIComponent(m[1].replace(/\+/g, ' ')); } catch (_) { return m[1]; }
      } catch (_) { return null; }
    }
    function stamp(url, body, phase, rid) {
      try {
        var m = /\/log\/(\d+)(?:[/?#.]|$)/.exec(String(url || ''));
        if (!m) return;
        // One attribute holding a QUEUE: the isolated observer removes the
        // attribute when it reads, so a single-record slot lost a save whenever
        // two landed in the same observer batch.
        var list = [];
        try { list = JSON.parse(document.documentElement.getAttribute('data-qs-log-save') || '[]'); } catch (_) {}
        if (!Array.isArray(list)) list = [];
        list.push({ gameId: m[1], rating: ratingOf(body), phase: phase, rid: rid, at: Date.now() });
        if (list.length > 20) list = list.slice(-20);
        document.documentElement.setAttribute('data-qs-log-save', JSON.stringify(list));
      } catch (_) {}
    }
    var seq = 0;
    try {
      var origFetch = window.fetch;
      if (typeof origFetch === 'function') {
        window.fetch = function (input, init) {
          var url = null, body = null, rid = null;
          try {
            url = typeof input === 'string' ? input : (input && input.url);
            body = init && init.body;
            var method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
            if (method === 'POST' && /\/log\/\d+/.test(String(url))) { rid = ++seq; stamp(url, body, 'start', rid); }
          } catch (_) {}
          var p = origFetch.apply(this, arguments);
          if (rid != null) {
            try {
              p.then(function (res) {
                try { stamp(url, body, res && res.ok ? 'ok' : 'fail', rid); } catch (_) {}
              }, function () {
                try { stamp(url, body, 'fail', rid); } catch (_) {}
              });
            } catch (_) {}
          }
          return p;
        };
      }
    } catch (_) {}
    try {
      var origOpen = XMLHttpRequest.prototype.open;
      var origSend = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (method, url) {
        try { this.__qsUrl = url; this.__qsMethod = String(method || 'GET').toUpperCase(); } catch (_) {}
        return origOpen.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function (body) {
        var rid = null, url = null;
        try {
          url = this.__qsUrl;
          if (this.__qsMethod === 'POST' && /\/log\/\d+/.test(String(url || ''))) { rid = ++seq; stamp(url, body, 'start', rid); }
        } catch (_) {}
        if (rid != null) {
          try {
            var xhr = this;
            if (!xhr.__qsSaveHooked) {
              xhr.__qsSaveHooked = true;
              xhr.addEventListener('loadend', function () {
                var p = (this.__qsPendingQueue && this.__qsPendingQueue.length) ? this.__qsPendingQueue.shift() : null;
                if (!p) return;
                try { stamp(p.url, p.body, this.status >= 200 && this.status < 400 ? 'ok' : 'fail', p.rid); } catch (_) {}
              });
            }
            if (!xhr.__qsPendingQueue) xhr.__qsPendingQueue = [];
            xhr.__qsPendingQueue.push({ url: url, body: body, rid: rid });
          } catch (_) {}
        }
        return origSend.apply(this, arguments);
      };
    } catch (_) {}
  })();
})();

