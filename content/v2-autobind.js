// V2 profile-ownership proof from the page itself: writes a one-time challenge
// token into the signed-in user's bio and later puts the original bio back.
// On-demand capability of the content script:
//   bgd_qs_autobind_write   {token, username?} -> {ok:true} | {ok:false, reason}
//   bgd_qs_autobind_restore {token, username?} -> {ok:true} | {ok:false, reason}
//
// Since 2.3.0 the popup connects through the list-title carrier and never
// writes the bio (privacy property), so no production code sends these
// messages and the shipped manifest does not load this file. The self-heal
// below still runs wherever the script is injected (the SW refreshes it on
// install/update) to strip a marker left by an abandoned 2.1-2.2 flow.
//
// The bio text never leaves this script: the original is kept in module memory
// and is only ever posted back to Backloggd. Failures are reported as a
// reason string (no_form, no_token_field, post_failed, not_visible,
// bio_too_long, already_written, bad_token), never as an exception; a
// successful write/restore that could not be read back carries unverified:true.
'use strict';

(function () {
  // Only ever act on the real site: this script is also injected
  // programmatically into every tab by the service worker, and must stay
  // inert on extension pages and anywhere else.
  if (location.protocol !== 'https:' ||
      !/(^|\.)backloggd\.com$/.test(location.hostname)) return;
  // Programmatic injections can repeat; the first copy in this tab's
  // isolated world owns the listeners and the saved-bio state.
  if (self.__bgdQsAutobindLoaded) return;
  self.__bgdQsAutobindLoaded = true;

  var TOKEN_RE = /^BQDQS-[0-9A-HJKMNP-TV-Z]{8}$/;
  var USERNAME_RE = /^[A-Za-z0-9_-]{1,32}$/;
  var BIO_MAX = 1024; // the site's textarea maxlength
  // Every request to Backloggd gets a deadline: one hung response must not
  // leave the module busy (and every later write/restore answering busy) for
  // the life of the tab.
  var FETCH_TIMEOUT_MS = 20000;
  function fetchWithDeadline(url, opts) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = null;
    var o = opts || {};
    if (ctrl) {
      o.signal = ctrl.signal;
      timer = setTimeout(function () { try { ctrl.abort(); } catch (_) { /* already gone */ } }, FETCH_TIMEOUT_MS);
    }
    return fetch(url, o).then(function (res) {
      if (timer) clearTimeout(timer);
      return res;
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }
  // A whole line that is only a challenge marker. These lines are always
  // ours (the BQDQS format is ours), so re-writing the bio drops any stale
  // ones instead of stacking a second marker under a first.
  var MARKER_LINE_RE = /^\s*BQDQS-[0-9A-HJKMNP-TV-Z]{8}\s*$/;
  // storage.local key the popup sets after a successful autobind write and
  // removes after a successful restore; the self-heal below keys off it.
  var MARKER_KEY = 'bgd_qs2_autobind_marker';

  // Original bio + marker from the last successful write. Kept here (never
  // sent to the popup) so a restore can put the exact text back, and so a
  // second write cannot stack markers without a restore in between.
  var savedBio = null;
  var savedToken = null;

  function fetchText(path) {
    return fetchWithDeadline(path, {
      credentials: 'include',
      cache: 'no-store',
      headers: { 'Accept': 'text/html' },
    }).then(function (res) {
      if (!res.ok) throw new Error('http_' + res.status);
      return res.text();
    });
  }

  // Detached, inert document: scripts in the fetched HTML never run. The
  // createHTMLDocument path is the deterministic one; DOMParser covers
  // browsers that refuse document.write on an inert document.
  function parseDocument(html) {
    var doc = document.implementation.createHTMLDocument('bgd-settings');
    try {
      doc.open();
      doc.write(html);
      doc.close();
      if (doc.querySelector('form')) return doc;
    } catch (_) { /* fall through */ }
    try {
      var parsed = new DOMParser().parseFromString(html, 'text/html');
      if (parsed) return parsed;
    } catch (_) { /* fall through */ }
    doc.documentElement.innerHTML = html;
    return doc;
  }

  // The profile edit form is the one carrying the bio textarea. field.form
  // resolves the owner even in a detached document; the walk is a fallback.
  function findBioForm(doc) {
    var field = doc.querySelector("textarea[name='user[bio]']");
    if (!field) return null;
    var form = field.form;
    if (!form) {
      var el = field.parentElement;
      while (el && el.tagName !== 'FORM') el = el.parentElement;
      form = el;
    }
    return form ? { form: form, field: field } : null;
  }

  function csrfToken(doc, form) {
    var input = form.querySelector("input[name='authenticity_token']");
    if (input && input.value) return input.value;
    var meta = doc.querySelector("meta[name='csrf-token']");
    return meta ? (meta.getAttribute('content') || '') : '';
  }

  // Resolve the form action the way the browser would on /settings; an empty
  // action posts back to the current URL (the real site does this).
  function formAction(form) {
    var action = form.getAttribute('action') || '';
    try {
      return new URL(action, location.origin + '/settings').href;
    } catch (_) {
      return '/settings';
    }
  }

  // The real save path: the settings form never submits natively (all buttons
  // are type="button") and direct POSTs to /settings or /settings/profile
  // answer 404. The page's own JS PATCHes /users/<id>/profile/ - the id rides
  // on the save button as a user_id attribute - with the form's fields and
  // the CSRF token as a header. Verified against the live site.
  function patchEndpoint(doc) {
    var btn = doc.querySelector('button[user_id]');
    if (!btn) return null;
    var id = (btn.getAttribute('user_id') || '').trim();
    if (!/^[0-9]{1,12}$/.test(id)) return null;
    return '/users/' + id + '/profile/';
  }

  function submitForm(doc, form, field, bio) {
    field.value = bio;
    var enctype = (form.getAttribute('enctype') || '').toLowerCase();
    var urlencoded = enctype === 'application/x-www-form-urlencoded';
    var makeBody = function () {
      if (urlencoded) {
        var params = new URLSearchParams();
        new FormData(form).forEach(function (value, key) {
          if (typeof value === 'string') params.append(key, value);
        });
        return params;
      }
      return new FormData(form);
    };
    var patchPath = patchEndpoint(doc);
    var csrf = csrfToken(doc, form);
    var attempt = patchPath && csrf
      ? fetchWithDeadline(patchPath, {
          method: 'PATCH',
          body: makeBody(),
          credentials: 'include',
          redirect: 'follow',
          headers: {
            'Accept': '*/*',
            'X-CSRF-Token': csrf,
            'X-Requested-With': 'XMLHttpRequest',
          },
        }).then(function (res) {
          // A rejected PATCH (404 on other markup generations) falls through
          // to the classic form replay below.
          if (res.ok) return { ok: true, status: res.status };
          return null;
        }, function () { return null; })
      : Promise.resolve(null);
    return attempt.then(function (patched) {
      if (patched) return patched;
      var method = (form.getAttribute('method') || 'post').toUpperCase();
      return fetchWithDeadline(formAction(form), {
        method: method,
        body: makeBody(),
        credentials: 'include',
        redirect: 'follow',
        headers: { 'Accept': 'text/html' },
      }).then(function (res) {
        // Rails answers a successful update with a redirect back to /settings.
        // Accept a plain 200 too, but never a 4xx/5xx.
        return { ok: res.ok && (res.redirected || res.status === 200), status: res.status };
      });
    });
  }

  function profilePath(username) {
    return '/u/' + encodeURIComponent(username) + '/';
  }

  // The profile page's public bio element. The token also appears in public
  // list titles (the primary carrier) and elsewhere on the profile, so a
  // whole-page substring search proves nothing - only the bio element's text
  // does. Null when no bio element parses (shape drift), never a guess.
  function bioTextFrom(html) {
    var doc = parseDocument(html);
    var el = doc.querySelector('#user_bio, .user-bio, [class*="user-bio"]');
    return el ? (el.textContent || '') : null;
  }

  // Tri-state: true/false from the bio, null when the page could not be read.
  // A network failure is "unknown", never "not visible"/"gone".
  function tokenVisible(username, token) {
    return fetchText(profilePath(username)).then(function (html) {
      var bio = bioTextFrom(html);
      if (bio == null) return null;
      return bio.indexOf(token) !== -1;
    }, function () {
      return null;
    });
  }

  function tokenGone(username, token) {
    return fetchText(profilePath(username)).then(function (html) {
      var bio = bioTextFrom(html);
      if (bio == null) return null;
      return bio.indexOf(token) === -1;
    }, function () {
      return null;
    });
  }

  // One task at a time, QUEUED instead of rejected: at page load self-heal's
  // restore can be in flight exactly when the popup sends its first write, and
  // a busy rejection there surfaced as a generic failure. The chain never
  // rejects (a task error becomes post_failed) and always advances.
  var queue = Promise.resolve();
  function guarded(task) {
    var run = queue.then(function () {
      return Promise.resolve().then(task).catch(function () {
        return { ok: false, reason: 'post_failed' };
      });
    });
    queue = run.then(function () {}, function () {});
    return run;
  }

  function usernameFrom(msg) {
    if (msg && typeof msg.username === 'string' && USERNAME_RE.test(msg.username)) return msg.username;
    // On a profile page the URL still identifies the user; /settings does not.
    var m = /^\/u\/([^/?#]+)/.exec(location.pathname || '');
    if (m) {
      try {
        var decoded = decodeURIComponent(m[1]);
        if (USERNAME_RE.test(decoded)) return decoded;
      } catch (_) { /* keep looking */ }
    }
    // /settings has no /u/ URL, but its nav links to the signed-in profile.
    var links = document.querySelectorAll('a[href^="/u/"]');
    for (var i = 0; i < links.length; i++) {
      if (!/^\s*My Profile\s*$/i.test(links[i].textContent || '')) continue;
      var nm = /^\/u\/([^/?#]+)/.exec(links[i].getAttribute('href') || '');
      if (!nm) continue;
      try {
        var name = decodeURIComponent(nm[1]);
        if (USERNAME_RE.test(name)) return name;
      } catch (_) { /* keep looking */ }
    }
    return null;
  }

  // Lines that are only a challenge marker are always ours; stripping them
  // recovers the user's real content even when a previous context stacked
  // one (fresh tab, no memory of the earlier write).
  function stripMarkerLines(text) {
    return text.split('\n').filter(function (line) {
      return !MARKER_LINE_RE.test(line);
    }).join('\n');
  }

  function doWrite(msg) {
    var token = msg && typeof msg.token === 'string' ? msg.token : '';
    if (!TOKEN_RE.test(token)) return Promise.resolve({ ok: false, reason: 'bad_token' });
    var username = usernameFrom(msg);
    return guarded(function () {
      return fetchText('/settings').then(function (html) {
        var doc = parseDocument(html);
        var found = findBioForm(doc);
        if (!found) return { ok: false, reason: 'no_form' };
        if (!csrfToken(doc, found.form)) return { ok: false, reason: 'no_token_field' };
        var original = found.field.value || '';
        var suffix = '\n' + token;
        var markerPresent = original.slice(-suffix.length) === suffix || original.trim() === token;
        // In-memory ownership is only trusted while the marker is actually in
        // the bio: after a hand-removal the next write must not be refused,
        // and a stale token must not block a different one forever.
        if (!markerPresent) { savedBio = null; savedToken = null; }
        // Idempotent retry: the same token is already in the bio.
        if (savedToken === token) return { ok: true, already: true };
        // Never stack markers: a different token is still in the bio and the
        // popup has to restore it first.
        if (savedToken) return { ok: false, reason: 'already_written' };
        if (markerPresent) {
          // The marker is already there (popup reopened mid-flow): adopt it
          // instead of stacking a second copy. What we remember as "the
          // original" is the bio without any marker lines of ours.
          savedBio = stripMarkerLines(
            original.slice(-suffix.length) === suffix ? original.slice(0, -suffix.length) : '');
          savedToken = token;
          return { ok: true, already: true };
        }
        var base = stripMarkerLines(original);
        var marker = base.replace(/\s+$/, '') + '\n' + token;
        if (marker.length > BIO_MAX) return { ok: false, reason: 'bio_too_long' };
        return submitForm(doc, found.form, found.field, marker).then(function (posted) {
          if (!posted.ok) return { ok: false, reason: 'post_failed; HTTP ' + (posted.status || 'unknown') };
          savedBio = base;
          savedToken = token;
          if (!username) return { ok: true, unverified: true };
          // Self-check: the token must be publicly readable in the profile bio.
          return tokenVisible(username, token).then(function (visible) {
            if (visible === null) return { ok: true, unverified: true }; // could not read back
            return visible ? { ok: true } : { ok: false, reason: 'not_visible' };
          });
        });
      });
    });
  }

  function doRestore(msg) {
    var token = msg && typeof msg.token === 'string' ? msg.token : '';
    if (!TOKEN_RE.test(token)) return Promise.resolve({ ok: false, reason: 'bad_token' });
    var username = usernameFrom(msg);
    return guarded(function () {
      return fetchText('/settings').then(function (html) {
        var doc = parseDocument(html);
        var found = findBioForm(doc);
        if (!found) return { ok: false, reason: 'no_form' };
        if (!csrfToken(doc, found.form)) return { ok: false, reason: 'no_token_field' };
        var current = found.field.value || '';
        var suffix = '\n' + token;
        var next;
        if (savedBio !== null && current === savedBio) {
          next = current; // already back to the original text
        } else if (current.slice(-suffix.length) === suffix) {
          // Our marker is still the last line: put the exact original back
          // when this context remembers it, otherwise strip just that line.
          next = (savedToken === token && savedBio !== null) ? savedBio : current.slice(0, -suffix.length);
        } else if (current.trim() === token) {
          next = '';
        } else {
          // The bio changed in the meantime: never clobber it, and forget our
          // ownership - the marker is no longer ours to restore.
          savedBio = null;
          savedToken = null;
          return { ok: true, restored: false };
        }
        if (next === current) {
          savedBio = null;
          savedToken = null;
          return { ok: true, restored: true };
        }
        return submitForm(doc, found.form, found.field, next).then(function (posted) {
          if (!posted.ok) return { ok: false, reason: 'post_failed; HTTP ' + (posted.status || 'unknown') };
          savedBio = null;
          savedToken = null;
          if (!username) return { ok: true, restored: true, unverified: true };
          return tokenGone(username, token).then(function (gone) {
            // The PATCH already succeeded; an unreadable profile is "unknown",
            // not "still visible" - never tell the user the restore failed.
            if (gone === null) return { ok: true, restored: true, unverified: true };
            return gone ? { ok: true, restored: true } : { ok: false, reason: 'still_visible' };
          });
        });
      });
    });
  }

  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener(function (msg, _sender, sendResponse) {
      try {
        if (!msg || typeof msg.type !== 'string') return;
        if (msg.type === 'bgd_qs_autobind_write') {
          doWrite(msg).then(sendResponse, function () { sendResponse({ ok: false, reason: 'post_failed' }); });
          return true; // async response
        }
        if (msg.type === 'bgd_qs_autobind_restore') {
          doRestore(msg).then(sendResponse, function () { sendResponse({ ok: false, reason: 'post_failed' }); });
          return true; // async response
        }
      } catch (_) {
        try { sendResponse({ ok: false, reason: 'post_failed' }); } catch (_) { /* channel gone */ }
      }
    });
  }

  // Self-heal an abandoned autobind: the popup can die after the marker was
  // written but before verify/restore (closed, crashed, browser quit). The
  // pending challenge then either verifies later (fine: verify consumes the
  // token and the popup restores) or it is gone/expired/replaced - and no
  // code path would ever remove the marker. On every site page load, if the
  // popup recorded a write whose pending challenge is no longer live, strip
  // the marker right here. The storage flag keeps this to one storage read
  // per page load on the happy path.
  function selfHeal() {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local ||
          !chrome.runtime || !chrome.runtime.sendMessage) return;
      chrome.storage.local.get(MARKER_KEY, function (items) {
        var mark = items && items[MARKER_KEY];
        if (!mark || !TOKEN_RE.test(String(mark.token || ''))) return;
        chrome.runtime.sendMessage({ type: 'qs2_getStatus' }, function (st) {
          if (chrome.runtime.lastError) return; // no SW answer: try next page load
          var pending = st && st.ok && st.status ? (st.status.pending || null) : null;
          var live = Boolean(pending && pending.token === mark.token &&
            pending.expiresAt && Date.now() < pending.expiresAt);
          // Live pending: the wizard may still verify this exact token; the
          // popup restores after verify. Anything else is a dead flow.
          if (live) return;
          doRestore({ token: mark.token, username: mark.username }).then(function (r) {
            // restored:false means the marker was already gone or the bio
            // changed since - either way there is nothing of ours left to
            // clean. Only a failed restore keeps the flag for a later try.
            if (r && r.ok) {
              chrome.storage.local.remove(MARKER_KEY);
            }
          });
        });
      });
    } catch (_) { /* storage unavailable: popup-path restore still applies */ }
  }
  selfHeal();
})();
