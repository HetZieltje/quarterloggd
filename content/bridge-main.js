// MAIN-world bridge for Backloggd Quarter Stars.
// Declared as a "world": "MAIN" content script in the manifest, so Chrome
// injects it itself — page CSP cannot block it (unlike an inline <script>
// appended by the isolated-world content script).
// Exposes window.__bgdQS on the page's main world: synchronous, Map-compatible
// .state/.previews readers backed by the data-qs-* attributes stamped in
// paintWidget (DOM is shared across worlds), plus async helpers for the
// isolated-world ops (submit/clear/scan/all). Async op responses race two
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
    // Race v1.3.15 (NEW-6) + v1.3.16 (NEW-F4): the reqId counter lives on window so
    // a replacement bridge continues the sequence, AND it is re-read on EVERY call.
    // A cached local n could rewind the shared value when an old bridge instance
    // (still referenced by a caller) and a new one interleave. JS run-to-completion
    // makes this read-modify-write atomic.
    function nextReqId() {
      var cur;
      // v1.3.17 (race N6): Number() itself can throw on hostile values
      // (Symbol, throwing valueOf), and isFinite alone admits 2^53 where
      // cur+1 === cur would silently reuse ids. Fail loudly instead.
      try { cur = Math.floor(Number(window.__bgdQSNextReqId)); } catch (_) { cur = 0; }
      if (!isFinite(cur) || cur < 0) cur = 0;
      cur += 1;
      if (!Number.isSafeInteger(cur)) throw new Error('bridge reqId space exhausted');
      window.__bgdQSNextReqId = cur;
      return cur;
    }
    function call(op, payload) {
      return new Promise(function (resolve) {
        var reqId = nextReqId();
        var done = false;
        var poll = null;
        var timeout = null;
        var respAttr = "data-qs-resp-" + reqId;
        var reqAttr = "data-qs-req-" + reqId;
        function finish(value) {
          if (done) return;
          done = true;
          if (poll) clearInterval(poll);
          // Race#10: retain and clear the timeout handle, and tell the content
          // script we gave up — a LATE response must not stamp this reqId's
          // attribute back onto <html> after finish() removed it.
          if (timeout) clearTimeout(timeout);
          try { window.postMessage({ __bgdQSReq: true, reqId: reqId, op: "cancel" }, "*"); } catch (_) {}
          // v1.11.6: request channel cleanup (DOM attribute variant).
          try { document.documentElement.removeAttribute(reqAttr); } catch (_) {}
          window.removeEventListener("message", onMsg);
          // v1.3.13: clean up our own response attribute so the document does not
          // accumulate one per call over a long session.
          try { document.documentElement.removeAttribute(respAttr); } catch (_) {}
          resolve(value);
        }
        function onMsg(e) {
          var d = e.data;
          if (!d || d.__bgdQSResp !== true || d.reqId !== reqId) return;
          finish(d.result);
        }
        // Reliable channel: the content script stamps documentElement with
        // data-qs-resp-<reqId> = {reqId, op, result} after every op. DOM attributes
        // cross worlds by definition, so this works even where cross-world
        // MessageEvent delivery does not (observed in headless testing). Per-reqId
        // keys mean concurrent calls never overwrite each other's response. Poll it
        // alongside postMessage.
        poll = setInterval(function () {
          var raw;
          try { raw = document.documentElement.getAttribute(respAttr); } catch (_) { return; }
          if (!raw) return;
          try {
            var d = JSON.parse(raw);
            if (d && d.reqId === reqId) finish(d.result);
          } catch (_) {}
        }, 25);
        // Never let a caller hang: give up after 8s.
        timeout = setTimeout(function () { finish("bridge-timeout"); }, 8000);
        window.addEventListener("message", onMsg);
        // v1.11.6: DOM request channel (attributes cross worlds even where
        // postMessage does not). The content script removes the attribute.
        var reqPayload = Object.assign({ __bgdQSReq: true, reqId: reqId, op: op }, payload || {});
        try { document.documentElement.setAttribute(reqAttr, JSON.stringify(reqPayload)); } catch (_) {}
        window.postMessage(reqPayload, "*");
      });
    }
  function field(gameId) {
    // v1.3.18: filter by dataset instead of interpolating the id into a selector
    // (arbitrary ids from callers could throw SyntaxError).
    var id = String(gameId);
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
  return {
    bridge: true,
    get version() { return document.documentElement.dataset.bgdQsVersion || null; },
    state: { get: readState, has: function (g) { return !!field(g); } },
    previews: { get: readPreview, has: function (g) { var w = field(g); return !!(w && w.dataset.qsPreview != null); } },
    all: function () { return call("all", {}); },
    submit: function (gameId, stars) { return call("submit", { gameId: String(gameId), stars: stars }); },
    clear: function (gameId) { return call("clear", { gameId: String(gameId) }); },
    scan: function () { return call("scan", {}); },
    initGame: function (gameId, nativeStars, logId) { return call("initGame", { gameId: String(gameId), nativeStars: nativeStars, logId: logId }); },
    // storage proxy (chrome.storage exists only in the content-script world)
    storageGet: function (key) { return call("storageGet", { key: String(key) }); },
    storageSet: function (key, value) { return call("storageSet", { key: String(key), value: value }); },
    storageRemove: function (key) { return call("storageRemove", { key: String(key) }); },
  };
  })();
  // v1.13.27: observe (never modify) the site's log-save request so the content
  // script can persist the exact quarter the site accepted. Two channels: the
  // fetch/XHR wrappers below and a submit capture in the content script. The
  // stamp is a one-shot DOM attribute that the content script removes.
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
        document.documentElement.setAttribute('data-qs-log-save',
          JSON.stringify({ gameId: m[1], rating: ratingOf(body), phase: phase, rid: rid, at: Date.now() }));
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
                var p = this.__qsPending;
                this.__qsPending = null;
                if (!p) return;
                try { stamp(p.url, p.body, this.status >= 200 && this.status < 400 ? 'ok' : 'fail', p.rid); } catch (_) {}
              });
            }
            xhr.__qsPending = { url: url, body: body, rid: rid };
          } catch (_) {}
        }
        return origSend.apply(this, arguments);
      };
    } catch (_) {}
  })();
})();

