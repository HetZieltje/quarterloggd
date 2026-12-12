/* Quarterloggd V2 - toolbar action popup.
 *
 * Same message protocol as the options page (see options.js header):
 * every request is { type, ...payload }, every response { ok, ... } or
 * { ok:false, error }. All extension communication goes through the service
 * worker; this popup never talks to the API and never reads chrome.storage
 * directly.
 *
 * UI: a Local/Cloud switch. Cloud connects through the one-time profile
 * challenge (qs2_startChallenge -> token on the public profile -> qs2_verify).
 * When a Backloggd tab is available the token is written and removed
 * automatically (content/v2-autobind.js); the manual paste step is the
 * fallback. The mode flips to 'sync' only after a successful verify.
 */
'use strict';

(function () {
  var USERNAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

  function $(id) {
    return document.getElementById(id);
  }

  var els = {
    version: $('pp-version'),
    modeLocal: $('pp-mode-local'),
    modeCloud: $('pp-mode-cloud'),
    msg: $('pp-msg'),
    main: $('pp-main'),
    status: $('pp-status'),
    shareRow: $('pp-share-row'),
    share: $('pp-share'),
    showOthers: $('pp-show-others'),
    disconnect: $('pp-disconnect'),
    wizard: $('pp-wizard'),
    stepUser: $('pp-step-user'),
    stepConnect: $('pp-step-connect'),
    stepToken: $('pp-step-token'),
    autoFail: $('pp-auto-fail'),
    connectTitle: $('pp-connect-title'),
    connectStatus: $('pp-connect-status'),
    connectManual: $('pp-connect-manual'),
    username: $('pp-username'),
    start: $('pp-start'),
    openSite: $('pp-open-site'),
    token: $('pp-token'),
    copy: $('pp-copy'),
    restart: $('pp-restart'),
    profileLink: $('pp-profile-link'),
    verify: $('pp-verify'),
    expiry: $('pp-expiry'),
    openOptions: $('pp-open-options')
  };

  var state = {
    settings: { storageMode: 'local', showOthers: true, shareEnabled: true },
    status: null,
    pendingUsername: null,
    pendingToken: null,
    // True while the connect wizard is the active surface. Set on init when a
    // stored challenge is pending (reopened popup resumes the flow) and while
    // the user is in the wizard; an explicit Local click clears it.
    wizardOpen: false,
    // The automatic flow is skipped once the user chooses the manual wizard:
    // showWizard then stays on the user/token step instead of starting a new
    // challenge. A failed automatic attempt does NOT set this - a fresh Cloud
    // click must retry automatically.
    manualMode: false,
    // Why the last automatic attempt failed, shown on the manual token step
    // until the user restarts, a retry succeeds, or a fresh Cloud click.
    autoFailReason: null,
    // One automatic attempt per Cloud click: a later render must not start a
    // second challenge behind the user's back.
    autoAttempted: false,
    connecting: false,
    // Generation counter: a newer action (manual fallback, restart, Local)
    // invalidates the in-flight automatic flow so its late promises cannot
    // repaint the wizard.
    connectSeq: 0,
    // Token this popup's automatic flow wrote into the profile bio; kept so a
    // later successful verify (manual or automatic) can restore the bio.
    autoWroteToken: null,
    autoUsername: null,
    loaded: false
  };

  /* ---------------------------------------------------------------- messaging */

  function send(message) {
    return new Promise(function (resolve) {
      if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
        resolve({ ok: false, error: 'Extension runtime unavailable.' });
        return;
      }
      try {
        chrome.runtime.sendMessage(message, function (response) {
          var lastError = chrome.runtime.lastError;
          if (lastError) {
            resolve({ ok: false, error: lastError.message || String(lastError) });
            return;
          }
          if (!response || typeof response !== 'object') {
            resolve({ ok: false, error: 'No response from the extension service worker.' });
            return;
          }
          resolve(response);
        });
      } catch (error) {
        resolve({ ok: false, error: error.message || String(error) });
      }
    });
  }

  /* -------------------------------------------------------------------- utils */

  function showMsg(ok, text) {
    els.msg.textContent = text;
    els.msg.classList.remove('hidden', 'ok', 'error');
    els.msg.classList.add(ok ? 'ok' : 'error');
  }

  function clearMsg() {
    els.msg.textContent = '';
    els.msg.classList.add('hidden');
    els.msg.classList.remove('ok', 'error');
  }

  function manifestVersion() {
    try {
      return chrome.runtime.getManifest().version;
    } catch (error) {
      return 'unknown';
    }
  }

  function formatTime(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '';
    try {
      return new Date(value).toLocaleString();
    } catch (error) {
      return String(value);
    }
  }

  function boundUser() {
    var status = state.status || {};
    if (status.device && status.device.username) return status.device.username;
    if (status.devices && status.devices.length && status.devices[0].name) return status.devices[0].name;
    return null;
  }

  /* ------------------------------------------------------------------ render */

  function currentMode() {
    return state.settings && state.settings.storageMode === 'sync' ? 'cloud' : 'local';
  }

  // The wizard step depends on whether a challenge is pending. The pending
  // challenge lives in storage (the service worker clears it on verify,
  // disconnect, or replacement), so a reopened popup resumes exactly where
  // the user left off instead of dropping the token they already pasted.
  function showWizard() {
    els.main.classList.add('hidden');
    els.wizard.classList.remove('hidden');
    els.disconnect.classList.add('hidden');
    var pending = (state.status && state.status.pending) || null;
    if (state.pendingToken && pending && pending.expiresAt && Date.now() > pending.expiresAt) {
      state.pendingToken = null;
      state.pendingUsername = null;
    }
    if (state.pendingToken) {
      showTokenStep(pending);
      return;
    }
    if (state.manualMode) {
      showUserStep();
      return;
    }
    if (state.autoAttempted) {
      // Already tried for this Cloud click: no silent second challenge.
      showUserStep();
      return;
    }
    // Automatic connect: detect the signed-in user on the active Backloggd
    // tab, then write the token into the bio, verify and restore it. The
    // manual wizard remains one click away (and is the failure fallback).
    state.autoAttempted = true;
    showConnectStep('Connecting...', 'Looking for your Backloggd tab...');
    prefillUsername().then(function (username) {
      if (state.pendingToken || state.manualMode) return; // the user moved on
      if (username) autoConnect(username);
      else showUserStep();
    });
  }

  function showTokenStep(pending) {
    var exp = pending && pending.expiresAt;
    els.token.textContent = state.pendingToken;
    els.profileLink.href = 'https://backloggd.com/settings';
    els.expiry.textContent = exp
      ? 'Token expires ' + formatTime(exp) + ' and is single use.'
      : 'The token is single use and expires after 15 minutes.';
    if (state.autoFailReason) {
      els.autoFail.textContent = state.autoFailReason
        + ' Refresh your Backloggd tab(s), then flip Local and Cloud to retry automatically.';
      els.autoFail.classList.remove('hidden');
    } else {
      els.autoFail.classList.add('hidden');
    }
    els.stepUser.classList.add('hidden');
    els.stepConnect.classList.add('hidden');
    els.stepToken.classList.remove('hidden');
  }

  function showUserStep() {
    els.stepToken.classList.add('hidden');
    els.stepConnect.classList.add('hidden');
    els.stepUser.classList.remove('hidden');
    els.openSite.classList.toggle('hidden', !!els.username.value);
    if (els.username.value) els.start.focus();
    else els.username.focus();
  }

  function showConnectStep(title, statusText) {
    els.stepUser.classList.add('hidden');
    els.stepToken.classList.add('hidden');
    els.stepConnect.classList.remove('hidden');
    els.connectTitle.textContent = title;
    els.connectStatus.textContent = statusText || '';
  }

  // Ask the active tab's content script for the signed-in username so the
  // user does not have to type it. Resolves with the username or null; the
  // field stays editable because detection is best effort and silent when the
  // active tab is not backloggd.com.
  function prefillUsername() {
    if (els.username.value) return Promise.resolve(els.username.value);
    return new Promise(function (resolve) {
      var done = false;
      var finish = function (username) {
        if (done) return;
        done = true;
        if (username && !els.username.value) els.username.value = username;
        resolve(username || null);
      };
      try {
        chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
          var tab = tabs && tabs[0];
          if (!tab || typeof tab.id !== 'number') { finish(null); return; }
          try {
            chrome.tabs.sendMessage(tab.id, { type: 'bgd_qs_get_username' }, function (res) {
              if (chrome.runtime.lastError) { finish(null); return; } // not a site tab
              finish(res && res.username ? String(res.username) : null);
            });
          } catch (_) { finish(null); }
        });
      } catch (_) { finish(null); }
      // Never let a sleeping tab hold the wizard hostage.
      setTimeout(function () { finish(null); }, 1500);
    });
  }

  /* -------------------------------------------------- automatic connect */

  // Sends a message to the active Backloggd tab; when that tab has no content
  // script, tries every other tab and skips the ones that fail. tab.url is not
  // readable without the tabs permission, so candidates are filtered only when
  // Chrome exposes a url; sendMessage errors count as "not the site tab".
  function tryTab(tab, message) {
    return new Promise(function (resolve) {
      if (!tab || typeof tab.id !== 'number') { resolve(null); return; }
      try {
        chrome.tabs.sendMessage(tab.id, message, function (response) {
          if (chrome.runtime.lastError) { resolve(null); return; }
          resolve(response && typeof response === 'object' ? response : { ok: false, reason: 'no_response' });
        });
      } catch (_) { resolve(null); }
    });
  }

  function sendToBackloggdTab(message) {
    return new Promise(function (resolve) {
      var finish = function (res) { resolve(res || { ok: false, reason: 'no_site_tab' }); };
      try {
        chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
          var active = tabs && tabs[0];
          tryTab(active, message).then(function (res) {
            if (res) { finish(res); return; }
            try {
              chrome.tabs.query({}, function (all) {
                var queue = (all || []).filter(function (t) {
                  return t && t.id !== (active && active.id) &&
                    (!t.url || t.url.indexOf('backloggd.com') !== -1);
                });
                var next = function (i) {
                  if (i >= queue.length) { finish(null); return; }
                  tryTab(queue[i], message).then(function (r) {
                    if (r) finish(r);
                    else next(i + 1);
                  });
                };
                next(0);
              });
            } catch (_) { finish(null); }
          });
        });
      } catch (_) { finish(null); }
    });
  }

  function cancelAutoConnect() {
    state.connectSeq++;
    state.connecting = false;
  }

  // Raw server error codes read like log lines; translate the ones a user
  // can act on. Unknown codes fall through to the raw text.
  function friendlyConnectError(error, retryAfterSeconds) {
    var code = String(error || '');
    if (code === 'rate_limited') {
      var mins = retryAfterSeconds > 0 ? Math.max(1, Math.round(retryAfterSeconds / 60)) : null;
      return 'The server is limiting new tokens right now'
        + (mins ? ' - try again in about ' + mins + ' minute' + (mins === 1 ? '' : 's') : '')
        + (state.pendingToken
          ? '. Your pending token below is still valid: verify it, or flip Local and Cloud to retry with it.'
          : '.');
    }
    if (code === 'challenges_outstanding') {
      return 'The server still holds an older pending token for your username; it expires within 15 minutes.';
    }
    if (code === 'challenge_expired') return 'The pending token has expired - start the challenge again.';
    if (code === 'anubis_blocked') {
      return 'Backloggd is bot-blocking the sync server from reading profiles right now. Try again in a few minutes'
        + (state.pendingToken ? ' - your pending token below stays valid until it expires.' : '.');
    }
    return null;
  }

  function autoConnect(username, reuseToken) {
    var seq = ++state.connectSeq;
    state.connecting = true;
    state.autoUsername = username;
    var alive = function () { return seq === state.connectSeq; };
    var setStatus = function (text) { if (alive()) els.connectStatus.textContent = text; };

    var fail = function (message) {
      if (!alive()) return;
      state.connecting = false;
      state.autoFailReason = message;
      showMsg(false, message + ' Connect manually below.');
      showWizard();
    };

    var bind = function (token) {
      state.pendingUsername = username;
      state.pendingToken = token;
      setStatus('Adding the token to your Backloggd profile...');
      // Tabs opened before the last extension reload still run old content
      // scripts; the service worker (re)injects the current autobind script
      // into every tab it can before the write.
      return send({ type: 'qs2_injectAutobind' }).catch(function () {}).then(function () {
        return sendToBackloggdTab({ type: 'bgd_qs_autobind_write', token: token, username: username });
      }).then(function (write) {
        if (!alive()) return;
        if (!write || !write.ok) {
          return fail('Could not update your Backloggd profile (' + ((write && write.reason) || 'no site tab') + ').');
        }
        state.autoWroteToken = token;
        // Record the write so a later page load can self-heal an abandoned
        // flow (popup died before verify/restore): the autobind content
        // script strips the marker once no live pending challenge matches.
        try {
          chrome.storage.local.set({ bgd_qs2_autobind_marker: { token: token, username: username, at: Date.now() } });
        } catch (_) { /* best effort: in-tab restore paths still apply */ }
        setStatus('Verifying...');
        return send({ type: 'qs2_verify', token: token }).then(function (verified) {
          if (!alive()) return;
          if (!verified.ok) return fail(verified.error || 'Verification failed.');
          state.pendingToken = null;
          state.connecting = false;
          state.wizardOpen = false;
          state.autoFailReason = null;
          showMsg(true, 'Connected as ' + (verified.username || username) + '. Turning on sync...');
          return send({ type: 'qs2_setSettings', patch: { storageMode: 'sync' } }).then(function (setRes) {
            if (setRes.ok && setRes.settings) state.settings = setRes.settings;
            if (!setRes.ok) {
              showMsg(false, 'Connected as ' + (verified.username || username)
                + ', but turning on sync failed: ' + (setRes.error || 'unknown error') + '.');
            }
            return loadAll().then(function () { restoreProfile(token, username); });
          });
        });
      });
    };

    showConnectStep('Connecting as ' + username + '...',
      reuseToken ? 'Reusing your pending token...' : 'Starting the challenge...');
    if (reuseToken) {
      return bind(reuseToken).catch(function () { fail('Could not connect automatically.'); });
    }
    send({ type: 'qs2_startChallenge', username: username }).then(function (response) {
      if (!alive()) return;
      if (!response.ok) {
        return fail(friendlyConnectError(response.error, response.retryAfterSeconds)
          || (response.error || 'Could not start the challenge.'));
      }
      var challenge = response.challenge || response;
      var token = challenge.token || '';
      if (!token) return fail('The server did not return a token.');
      return bind(token);
    }).catch(function () { fail('Could not connect automatically.'); });
  }

  // Fire and forget: the connect is already complete, the bio cleanup must
  // never block or undo it. Only a successful restore is reported.
  function restoreProfile(token, username) {
    if (!token) return;
    sendToBackloggdTab({ type: 'bgd_qs_autobind_restore', token: token, username: username }).then(function (res) {
      if (!res || !res.ok) return;
      // ok:true covers restored:true and restored:false (marker already
      // gone / bio changed since): either way nothing of ours is left.
      try { chrome.storage.local.remove('bgd_qs2_autobind_marker'); } catch (_) { /* best effort */ }
      if (res.restored === false) return;
      if (state.autoWroteToken === token) state.autoWroteToken = null;
      var base = els.status.textContent;
      els.status.textContent = base + ' Profile restored.';
      setTimeout(function () {
        if (els.status.textContent === base + ' Profile restored.') els.status.textContent = base;
      }, 4000);
    });
  }

  function render() {
    var mode = currentMode();
    var user = boundUser();
    // While the connect wizard is the active surface (e.g. a resumed pending
    // challenge in a reopened popup), the wizard IS the Cloud flow: highlight
    // Cloud even though storageMode stays local until verify succeeds.
    var visualMode = state.wizardOpen && !user ? 'cloud' : mode;
    els.modeLocal.classList.toggle('on', visualMode === 'local');
    els.modeCloud.classList.toggle('on', visualMode === 'cloud');
    els.modeLocal.setAttribute('aria-pressed', visualMode === 'local' ? 'true' : 'false');
    els.modeCloud.setAttribute('aria-pressed', visualMode === 'cloud' ? 'true' : 'false');

    els.share.checked = state.settings.shareEnabled !== false;
    els.showOthers.checked = state.settings.showOthers !== false;
    // Sharing writes to the server, so it only exists in Cloud mode; the row
    // is hidden rather than greyed to keep Local uncluttered. "Show others"
    // stays visible: even a Local-only install reads other users' shared
    // ratings anonymously.
    els.shareRow.classList.toggle('hidden', mode !== 'cloud');
    els.share.disabled = mode !== 'cloud';

    if (mode === 'cloud' && user) {
      els.main.classList.remove('hidden');
      els.wizard.classList.add('hidden');
      var pull = formatTime(state.status && state.status.lastPullAt);
      els.status.textContent = 'Connected as ' + user + (pull ? ' - last pull ' + pull : '');
      els.disconnect.classList.remove('hidden');
    } else if (mode === 'local' && !state.wizardOpen) {
      els.main.classList.remove('hidden');
      els.wizard.classList.add('hidden');
      els.status.textContent = user
        ? 'Connected as ' + user + ' - switch to Cloud to sync.'
        : 'Ratings stay in this browser.';
      els.disconnect.classList.add('hidden');
    } else {
      // Cloud clicked while unbound (or a resumed challenge): wizard drives.
      showWizard();
    }
  }

  function loadAll() {
    return Promise.all([send({ type: 'qs2_getSettings' }), send({ type: 'qs2_getStatus' })])
      .then(function (results) {
        if (results[0].ok) state.settings = results[0].settings || results[0];
        if (results[1].ok) {
          state.status = results[1].status || results[1];
          // Adopt a challenge that was started in a previous popup lifetime;
          // drop the in-memory copy when the service worker no longer has one.
          var pending = state.status && state.status.pending;
          if (!boundUser()) {
            state.pendingToken = pending && pending.token ? (state.pendingToken || pending.token) : null;
            if (state.pendingToken && !state.pendingUsername) state.pendingUsername = pending.username || null;
          }
          // First load only: a stored challenge means the user is mid-connect
          // (the popup was closed on them) - resume the wizard. Later loads
          // keep whatever surface the user chose.
          if (!state.loaded) {
            state.wizardOpen = !boundUser() && !!(state.status && state.status.pending);
            state.loaded = true;
          }
        }
        render();
      });
  }

  /* --------------------------------------------------------------------- mode */

  function applyMode(mode) {
    if (mode === 'sync' && !boundUser()) {
      clearMsg();
      if (!state.wizardOpen) {
        state.manualMode = false;
        state.autoAttempted = false;
        state.autoFailReason = null;
        state.wizardOpen = true;
        // A fresh Cloud click retries the automatic flow. An expired (or
        // missing) pending token must not hold the wizard on the manual
        // step, so it is discarded; a still-valid one is REUSED - the
        // server rate-limits challenge issuance per hour, and retry
        // cycles must not burn that budget. The stored challenge is read
        // fresh from the service worker: the popup's cached status can be
        // older than the last startChallenge.
        send({ type: 'qs2_getStatus' }).then(function (st) {
          if (st && st.ok) state.status = st.status || st;
          var pending = (state.status && state.status.pending) || null;
          var typed = els.username.value.trim();
          var reusable = !!(state.pendingToken && pending && pending.expiresAt
            && Date.now() < pending.expiresAt && state.pendingUsername
            && (!typed || typed === state.pendingUsername));
          if (reusable) {
            state.autoAttempted = true;
            autoConnect(state.pendingUsername, state.pendingToken);
          } else {
            state.pendingToken = null;
            state.pendingUsername = null;
            showWizard();
          }
        });
        return;
      }
      state.wizardOpen = true;
      showWizard();
      return;
    }
    if (mode === 'local') {
      state.wizardOpen = false;
      cancelAutoConnect();
      if (state.autoWroteToken) {
        restoreProfile(state.autoWroteToken, state.autoUsername);
        state.autoWroteToken = null;
      }
    }
    send({ type: 'qs2_setSettings', patch: { storageMode: mode } }).then(function (response) {
      if (!response.ok) {
        showMsg(false, response.error || 'Could not switch mode.');
        return loadAll();
      }
      if (response.settings) state.settings = response.settings;
      else state.settings.storageMode = mode;
      showMsg(true, mode === 'sync' ? 'Cloud sync is on.' : 'Local mode: ratings stay in this browser.');
      return loadAll();
    });
  }

  /* ------------------------------------------------------------------ connect */

  function startChallenge() {
    if (els.start.disabled) return; // Enter key must not bypass the in-flight guard
    var username = els.username.value.trim();
    if (!USERNAME_RE.test(username)) {
      showMsg(false, 'Enter your Backloggd username (letters, digits, _ or -, up to 32 chars).');
      return;
    }
    els.start.disabled = true;
    send({ type: 'qs2_startChallenge', username: username }).then(function (response) {
      els.start.disabled = false;
      if (!response.ok) {
        showMsg(false, friendlyConnectError(response.error, response.retryAfterSeconds)
          || (response.error || 'Could not start the challenge.'));
        return;
      }
      var challenge = response.challenge || response;
      state.pendingUsername = username;
      state.pendingToken = challenge.token || '';
      els.token.textContent = state.pendingToken;
      els.profileLink.href = 'https://backloggd.com/settings';
      els.expiry.textContent = challenge.expiresAt
        ? 'Token expires ' + formatTime(challenge.expiresAt) + ' and is single use.'
        : 'The token is single use and expires after 15 minutes.';
      els.stepUser.classList.add('hidden');
      els.stepToken.classList.remove('hidden');
      clearMsg();
    });
  }

  // Back to the username step: the popup drops its copy of the pending
  // token; the next Start overwrites the stored challenge (last writer
  // wins), so the abandoned one simply expires unused.
  function restartWizard() {
    cancelAutoConnect();
    if (state.autoWroteToken) {
      restoreProfile(state.autoWroteToken, state.autoUsername);
      state.autoWroteToken = null;
    }
    state.manualMode = true;
    state.pendingToken = null;
    state.pendingUsername = null;
    state.autoFailReason = null;
    clearMsg();
    showWizard();
  }

  function verify() {
    var token = (state.pendingToken || '').trim();
    if (!token) {
      showMsg(false, 'Start the challenge first.');
      return;
    }
    els.verify.disabled = true;
    send({ type: 'qs2_verify', token: token }).then(function (response) {
      els.verify.disabled = false;
      if (!response.ok) {
        showMsg(false, response.error || 'Verification failed. Is the token still visible on your profile?');
        // A dead challenge (expired, consumed elsewhere, replaced) must not
        // trap the wizard on the token step: reload state; the wizard re-derives
        // its step from the service worker's pending challenge.
        return loadAll();
      }
      state.pendingToken = null;
      state.wizardOpen = false;
      state.autoFailReason = null;
      showMsg(true, 'Connected as ' + (response.username || state.pendingUsername) + '. Turning on sync...');
      return send({ type: 'qs2_setSettings', patch: { storageMode: 'sync' } }).then(function (setRes) {
        if (setRes.ok && setRes.settings) state.settings = setRes.settings;
        if (!setRes.ok) {
          showMsg(false, 'Connected as ' + (response.username || state.pendingUsername)
            + ', but turning on sync failed: ' + (setRes.error || 'unknown error') + '.');
        }
        return loadAll().then(function () {
          // The token has served its purpose (single use): remove the marker
          // from the bio whether this popup wrote it automatically or the
          // user pasted it. Restore only strips an exact marker line.
          restoreProfile(token, response.username || state.pendingUsername || state.autoUsername);
          state.autoWroteToken = null;
        });
      });
    });
  }

  function copyToken() {
    var text = state.pendingToken || els.token.textContent || '';
    if (!text) return;
    var done = function () {
      showMsg(true, 'Token copied. Paste it on your public profile.');
    };
    var fail = function () {
      // Fallback for clipboard API restrictions: select the text instead.
      var range = document.createRange();
      range.selectNodeContents(els.token);
      var selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      showMsg(true, 'Copy manually: the token is selected.');
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fail);
    } else {
      fail();
    }
  }

  // Native confirm() steals focus, which destroys an action popup before the
  // dialog can answer. Two-step inline confirm instead.
  var disconnectArmed = false;
  var disarmTimer = null;
  function disarmDisconnect() {
    disconnectArmed = false;
    if (disarmTimer) { clearTimeout(disarmTimer); disarmTimer = null; }
    els.disconnect.textContent = 'Disconnect this browser';
  }
  function disconnect() {
    if (!disconnectArmed) {
      disconnectArmed = true;
      els.disconnect.textContent = 'Really disconnect? Click again to confirm';
      disarmTimer = setTimeout(disarmDisconnect, 5000);
      return;
    }
    disarmDisconnect();
    send({ type: 'qs2_disconnect' }).then(function (response) {
      if (!response.ok) {
        showMsg(false, response.error || 'Could not disconnect.');
        return;
      }
      state.status = null;
      state.wizardOpen = false;
      showMsg(true, 'Disconnected.');
      return loadAll();
    });
  }

  /* ---------------------------------------------------------------- settings */

  function saveSetting(patch, successText) {
    return send({ type: 'qs2_setSettings', patch: patch }).then(function (response) {
      if (!response.ok) {
        showMsg(false, response.error || 'Could not save.');
        return loadAll();
      }
      if (response.settings) state.settings = response.settings;
      if (successText) showMsg(true, successText);
      return loadAll();
    });
  }

  /* -------------------------------------------------------------------- init */

  function init() {
    els.version.textContent = manifestVersion();

    els.modeLocal.addEventListener('click', function () { applyMode('local'); });
    els.modeCloud.addEventListener('click', function () { applyMode('sync'); });
    els.start.addEventListener('click', startChallenge);
    els.username.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') startChallenge();
    });
    els.connectManual.addEventListener('click', function () {
      cancelAutoConnect();
      state.manualMode = true;
      showWizard();
    });
    els.openSite.addEventListener('click', function () {
      try { chrome.tabs.create({ url: 'https://backloggd.com/' }); } catch (_) { /* popup closing */ }
    });
    els.copy.addEventListener('click', copyToken);
    els.restart.addEventListener('click', restartWizard);
    els.verify.addEventListener('click', verify);
    els.disconnect.addEventListener('click', disconnect);
    els.share.addEventListener('change', function () {
      saveSetting({ shareEnabled: els.share.checked },
        els.share.checked ? 'Sharing on: others can see your ratings.' : 'Sharing off.');
    });
    els.showOthers.addEventListener('change', function () {
      saveSetting({ showOthers: els.showOthers.checked },
        els.showOthers.checked ? "Showing others' ratings." : "Hiding others' ratings.");
    });
    els.openOptions.addEventListener('click', function () {
      if (chrome.runtime.openOptionsPage) chrome.runtime.openOptionsPage();
    });

    loadAll();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
