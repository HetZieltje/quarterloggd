/* Backloggd Quarter Stars V2 - toolbar action popup.
 *
 * Same message protocol as the options page (see options.js header):
 * every request is { type, ...payload }, every response { ok, ... } or
 * { ok:false, error }. All extension communication goes through the service
 * worker; this popup never talks to the API and never reads chrome.storage
 * directly.
 *
 * UI: a Local/Cloud switch. Cloud connects through the one-time profile
 * challenge (qs2_startChallenge -> paste token on the public profile ->
 * qs2_verify); the mode flips to 'sync' only after a successful verify.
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
    stepToken: $('pp-step-token'),
    username: $('pp-username'),
    start: $('pp-start'),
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
      var exp = pending && pending.expiresAt;
      els.token.textContent = state.pendingToken;
      els.profileLink.href = 'https://backloggd.com/u/' + encodeURIComponent(state.pendingUsername || '') + '/settings';
      els.expiry.textContent = exp
        ? 'Token expires ' + formatTime(exp) + ' and is single use.'
        : 'The token is single use and expires after 15 minutes.';
      els.stepUser.classList.add('hidden');
      els.stepToken.classList.remove('hidden');
    } else {
      els.stepUser.classList.remove('hidden');
      els.stepToken.classList.add('hidden');
      prefillUsername();
    }
  }

  // Ask the active tab's content script for the signed-in username so the
  // user does not have to type it. The field stays editable: detection is
  // best effort and silent when the active tab is not backloggd.com.
  function prefillUsername() {
    if (els.username.value) return;
    var done = false;
    var finish = function (username) {
      if (done) return;
      done = true;
      if (username && !els.username.value) {
        els.username.value = username;
        els.start.focus();
      }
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
  }

  function render() {
    var mode = currentMode();
    var user = boundUser();
    els.modeLocal.classList.toggle('on', mode === 'local');
    els.modeCloud.classList.toggle('on', mode === 'cloud');
    els.modeLocal.setAttribute('aria-pressed', mode === 'local' ? 'true' : 'false');
    els.modeCloud.setAttribute('aria-pressed', mode === 'cloud' ? 'true' : 'false');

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
      state.wizardOpen = true;
      showWizard();
      if (!els.stepUser.classList.contains('hidden')) els.username.focus();
      return;
    }
    if (mode === 'local') state.wizardOpen = false;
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
        showMsg(false, response.error || 'Could not start the challenge.');
        return;
      }
      var challenge = response.challenge || response;
      state.pendingUsername = username;
      state.pendingToken = challenge.token || '';
      els.token.textContent = state.pendingToken;
      els.profileLink.href = 'https://backloggd.com/u/' + encodeURIComponent(username) + '/settings';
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
    state.pendingToken = null;
    state.pendingUsername = null;
    clearMsg();
    showWizard();
    if (!els.stepUser.classList.contains('hidden')) els.username.focus();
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
      showMsg(true, 'Connected as ' + (response.username || state.pendingUsername) + '. Turning on sync...');
      return send({ type: 'qs2_setSettings', patch: { storageMode: 'sync' } }).then(function (setRes) {
        if (setRes.ok && setRes.settings) state.settings = setRes.settings;
        if (!setRes.ok) {
          showMsg(false, 'Connected as ' + (response.username || state.pendingUsername)
            + ', but turning on sync failed: ' + (setRes.error || 'unknown error') + '.');
        }
        return loadAll();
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
