/* Backloggd Quarter Stars V2 - options page.
 *
 * Extension messaging protocol (chrome.runtime.sendMessage). Every request is
 * { type, ...payload }; every response is { ok: true, ...data } or
 * { ok: false, error }.
 *
 * type                    request payload    response data
 * qs2_getSettings         -                  { settings }
 * qs2_setSettings         { patch }          { settings? }
 * qs2_getStatus           -                  { status }
 * qs2_startChallenge      { username }       { token, expiresAt }
 * qs2_verify              { token }          { username }
 * qs2_disconnect          -                  -
 * qs2_revokeDevice        { deviceId }       -
 * qs2_export              -                  { ratings }
 * qs2_import              { text }           { imported?, skipped? }
 * qs2_getProfileRatings   { username }       { ratings }
 *
 * Expected payload shapes:
 *   settings: { storageMode: 'local'|'sync', showOthers, shareEnabled }
 *   status:   { boundUser, lastPullAt, lastError, queueDepth, devices: [
 *               { deviceId, name?, createdAt?, lastSeenAt?, current? } ] }
 *
 * All extension communication goes through the service worker; this page
 * never talks to the API and never reads chrome.storage directly.
 */
'use strict';

(function () {
  var ExportCore = self.BGDQSExport;
  var USERNAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

  function $(id) {
    return document.getElementById(id);
  }

  var els = {
    version: $('ext-version'),
    storageMode: $('storage-mode'),
    showOthers: $('show-others'),
    shareRatings: $('share-ratings'),
    shareRow: $('share-row'),
    settingsResult: $('settings-result'),
    statusUser: $('status-user'),
    statusPull: $('status-pull'),
    statusError: $('status-error'),
    statusQueue: $('status-queue'),
    keyStorageWarning: $('key-storage-warning'),
    username: $('username-input'),
    startChallenge: $('start-challenge'),
    challengeBox: $('challenge-box'),
    challengeTokenDisplay: $('challenge-token-display'),
    challengeExpiry: $('challenge-expiry'),
    challengeToken: $('challenge-token'),
    verifyChallenge: $('verify-challenge'),
    connectResult: $('connect-result'),
    deviceList: $('device-list'),
    disconnect: $('disconnect'),
    refreshStatus: $('refresh-status'),
    exportButton: $('export-button'),
    importInput: $('import-input'),
    exportResult: $('export-result'),
    importResult: $('import-result')
  };

  var state = {
    settings: { storageMode: 'local', showOthers: true, shareEnabled: true },
    status: null
  };

  /* ---------------------------------------------------------------- messaging */

  function send(message) {
    return new Promise(function (resolve) {
      if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
        resolve({ ok: false, error: 'Extension runtime unavailable. Open this page from the installed extension.' });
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

  function showResult(element, ok, message) {
    element.textContent = message;
    element.classList.remove('hidden', 'ok', 'error');
    element.classList.add(ok ? 'ok' : 'error');
  }

  function hide(element) {
    element.textContent = '';
    element.classList.add('hidden');
    element.classList.remove('ok', 'error');
  }

  function formatTime(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 'Never';
    try {
      return new Date(value).toLocaleString();
    } catch (error) {
      return String(value);
    }
  }

  function manifestVersion() {
    try {
      return chrome.runtime.getManifest().version;
    } catch (error) {
      return 'unknown';
    }
  }

  function boundUsername() {
    var status = state.status || {};
    if (status.boundUser) return status.boundUser;
    if (status.username) return status.username;
    if (status.device && status.device.username) return status.device.username;
    return null;
  }

  function shortId(deviceId) {
    if (!deviceId) return 'unknown id';
    var text = String(deviceId);
    return text.length > 14 ? text.slice(0, 6) + '...' + text.slice(-4) : text;
  }

  /* ----------------------------------------------------------------- settings */

  function applySettings(settings) {
    settings = settings || {};
    var shareEnabled = true;
    if (settings.shareEnabled !== undefined) shareEnabled = settings.shareEnabled !== false;
    else if (settings.share !== undefined) shareEnabled = settings.share !== false;
    state.settings = {
      storageMode: settings.storageMode === 'sync' ? 'sync' : 'local',
      showOthers: settings.showOthers !== false,
      shareEnabled: shareEnabled
    };
    els.storageMode.value = state.settings.storageMode;
    els.showOthers.checked = state.settings.showOthers;
    els.shareRatings.checked = state.settings.shareEnabled;
    syncControls();
  }

  function syncControls() {
    var syncMode = els.storageMode.value === 'sync';
    // Share only exists in sync mode: hide the whole row in local mode (the
    // popup does the same). The stored preference is untouched and comes back
    // when sync is selected again.
    els.shareRow.classList.toggle('hidden', !syncMode);
    els.shareRatings.disabled = !syncMode;
    els.shareRatings.checked = syncMode ? state.settings.shareEnabled : false;
    els.shareRatings.title = syncMode ? '' : 'Share is only available in sync mode.';
  }

  function loadSettings() {
    return send({ type: 'qs2_getSettings' }).then(function (response) {
      if (!response.ok) {
        showResult(els.settingsResult, false, response.error || 'Could not load settings.');
        return;
      }
      applySettings(response.settings || response);
    });
  }

  function saveSettings(patch) {
    return send({ type: 'qs2_setSettings', patch: patch }).then(function (response) {
      if (!response.ok) {
        showResult(els.settingsResult, false, response.error || 'Could not save settings.');
        return loadSettings();
      }
      if (response.settings) {
        applySettings(response.settings);
      } else {
        applySettings(Object.assign({}, state.settings, patch));
      }
      showResult(els.settingsResult, true, 'Settings saved.');
      return loadStatus();
    });
  }

  /* ------------------------------------------------------------------- status */

  // The status/challenge responses already carry the key storage kind; this is
  // the only place it is shown to the user.
  function setKeyStorageWarning(kind) {
    if (!els.keyStorageWarning) return;
    if (kind === 'storage-fallback') {
      els.keyStorageWarning.textContent = 'Warning: this browser cannot store the sync key in secure IndexedDB, so it is kept as an extractable key in extension storage. Reconnecting on a browser with non-extractable key storage is safer.';
      els.keyStorageWarning.classList.remove('hidden');
    } else if (kind === 'error') {
      els.keyStorageWarning.textContent = 'The sync key could not be read from secure storage. Existing data was not overwritten; reconnect if sync stops working.';
      els.keyStorageWarning.classList.remove('hidden');
    } else {
      els.keyStorageWarning.classList.add('hidden');
    }
  }

  function renderStatus(status) {
    status = status || {};
    setKeyStorageWarning(status.keyStorage);
    var user = boundUsername();
    els.statusUser.textContent = user || 'Not connected';
    els.statusPull.textContent = formatTime(status.lastPullAt);
    var lastError = status.lastError ? String(status.lastError) : 'None';
    els.statusError.textContent = lastError;
    els.statusError.classList.toggle('error-text', Boolean(status.lastError));
    var depth = status.queueDepth;
    if (depth === undefined && status.queue && typeof status.queue === 'object') {
      depth = Object.keys(status.queue).length;
    }
    if (depth === undefined && typeof status.pending === 'number') depth = status.pending;
    els.statusQueue.textContent = typeof depth === 'number' ? String(depth) : '0';
    els.disconnect.classList.toggle('hidden', !user);
  }

  function renderDevices(devices) {
    els.deviceList.textContent = '';
    if (!devices.length) {
      var empty = document.createElement('li');
      empty.className = 'muted';
      empty.textContent = 'No devices bound.';
      els.deviceList.appendChild(empty);
      return;
    }
    var status = state.status || {};
    var currentId = status.deviceId || (status.device && status.device.deviceId) || null;
    devices.forEach(function (device) {
      var item = document.createElement('li');
      item.className = 'device';

      var info = document.createElement('div');
      info.className = 'device-info';
      var isCurrent = Boolean(device.current || device.currentDevice ||
        (currentId && device.deviceId === currentId));

      var name = document.createElement('span');
      name.className = 'device-name';
      name.textContent = (device.name || 'Device') + (isCurrent ? ' (this device)' : '');

      var meta = document.createElement('span');
      meta.className = 'device-meta';
      meta.textContent = [
        shortId(device.deviceId),
        device.lastSeenAt ? 'last seen ' + formatTime(device.lastSeenAt) : ''
      ].filter(Boolean).join(' - ');

      info.appendChild(name);
      info.appendChild(meta);
      item.appendChild(info);

      if (!isCurrent) {
        var revoke = document.createElement('button');
        revoke.type = 'button';
        revoke.className = 'danger small';
        revoke.textContent = 'Revoke';
        revoke.addEventListener('click', function () {
          revokeDevice(device);
        });
        item.appendChild(revoke);
      }
      els.deviceList.appendChild(item);
    });
  }

  function loadStatus() {
    return send({ type: 'qs2_getStatus' }).then(function (response) {
      if (!response.ok) {
        state.status = null;
        els.statusUser.textContent = 'Not connected';
        els.statusPull.textContent = '-';
        els.statusError.textContent = response.error || 'Unavailable';
        els.statusError.classList.add('error-text');
        els.statusQueue.textContent = '-';
        els.disconnect.classList.add('hidden');
        renderDevices([]);
        return;
      }
      var status = response.status || response;
      state.status = status;
      renderStatus(status);
      renderDevices(Array.isArray(status.devices) ? status.devices : []);
    });
  }

  /* ------------------------------------------------------------------ connect */

  function startChallenge() {
    var username = els.username.value.trim();
    if (!USERNAME_RE.test(username)) {
      showResult(els.connectResult, false,
        'Enter a Backloggd username (letters, digits, underscore or dash, up to 32 characters).');
      return;
    }
    els.startChallenge.disabled = true;
    send({ type: 'qs2_startChallenge', username: username }).then(function (response) {
      els.startChallenge.disabled = false;
      if (!response.ok) {
        showResult(els.connectResult, false, response.error || 'Could not start the challenge.');
        return;
      }
      var challenge = response.challenge || response;
      els.challengeBox.classList.remove('hidden');
      els.challengeTokenDisplay.textContent = challenge.token || '';
      els.challengeToken.value = challenge.token || '';
      els.challengeExpiry.textContent = challenge.expiresAt
        ? 'Token expires ' + formatTime(challenge.expiresAt) + ' (single use).'
        : 'Token is single use and expires after 15 minutes.';
      if (response.fallbackKey) setKeyStorageWarning('storage-fallback');
      showResult(els.connectResult, true,
        'Challenge created. Paste the token on your public profile, then verify.');
    });
  }

  function verifyChallenge() {
    var token = els.challengeToken.value.trim();
    if (!token) {
      showResult(els.connectResult, false, 'Enter the token first.');
      return;
    }
    els.verifyChallenge.disabled = true;
    send({ type: 'qs2_verify', token: token }).then(function (response) {
      els.verifyChallenge.disabled = false;
      if (!response.ok) {
        showResult(els.connectResult, false,
          response.error || 'Verification failed. Is the token still on your public profile?');
        return;
      }
      var user = response.user || response;
      var username = user.username || els.username.value.trim();
      showResult(els.connectResult, true, 'Connected as ' + username + '.');
      els.challengeBox.classList.add('hidden');
      return Promise.all([loadSettings(), loadStatus()]);
    });
  }

  function disconnect() {
    if (!window.confirm('Disconnect this browser from sync? Local ratings stay on this device.')) return;
    send({ type: 'qs2_disconnect' }).then(function (response) {
      if (!response.ok) {
        showResult(els.connectResult, false, response.error || 'Could not disconnect.');
        return;
      }
      showResult(els.connectResult, true, 'Disconnected.');
      return Promise.all([loadSettings(), loadStatus()]);
    });
  }

  function revokeDevice(device) {
    var label = device.name || shortId(device.deviceId);
    if (!window.confirm('Revoke "' + label + '"? That device will have to reconnect.')) return;
    send({ type: 'qs2_revokeDevice', deviceId: device.deviceId }).then(function (response) {
      if (!response.ok) {
        showResult(els.connectResult, false, response.error || 'Could not revoke the device.');
        return;
      }
      showResult(els.connectResult, true, 'Device revoked.');
      return loadStatus();
    });
  }

  /* --------------------------------------------------------------- export/import */

  function exportRatings() {
    els.exportButton.disabled = true;
    hide(els.exportResult);
    send({ type: 'qs2_export' }).then(function (response) {
      els.exportButton.disabled = false;
      if (!response.ok) {
        showResult(els.exportResult, false, response.error || 'Export failed.');
        return;
      }
      var text;
      try {
        if (typeof response.text === 'string') {
          text = response.text;
        } else {
          var ratings = Array.isArray(response.ratings) ? response.ratings
            : response.export && Array.isArray(response.export.ratings) ? response.export.ratings
              : null;
          if (!ratings) throw new Error('The extension returned no ratings to export.');
          var exportObject = ExportCore.createExport(ratings, {
            exportedBy: boundUsername(),
            extensionVersion: manifestVersion()
          });
          text = JSON.stringify(exportObject, null, 2);
        }
      } catch (error) {
        showResult(els.exportResult, false, error.message || String(error));
        return;
      }
      var filename = 'bgd-qs-ratings-' + new Date().toISOString().slice(0, 10) + '.json';
      var url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      var anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      showResult(els.exportResult, true, 'Exported to ' + filename + '.');
    });
  }

  function importRatings() {
    var file = els.importInput.files && els.importInput.files[0];
    if (!file) return;
    hide(els.importResult);
    file.text().then(function (text) {
      var parsed = ExportCore.parse(text);
      if (!parsed.ok) {
        showResult(els.importResult, false, 'Invalid export file: ' + parsed.error);
        els.importInput.value = '';
        return;
      }
      return send({ type: 'qs2_import', text: text }).then(function (response) {
        els.importInput.value = '';
        if (!response.ok) {
          showResult(els.importResult, false, response.error || 'Import failed.');
          return;
        }
        var count = parsed.value.ratings.length;
        var message = 'Imported ' + count + ' rating' + (count === 1 ? '' : 's') +
          ' from ' + file.name + '.';
        if (typeof response.imported === 'number') message += ' ' + response.imported + ' applied.';
        if (typeof response.skipped === 'number') message += ' ' + response.skipped + ' skipped (older).';
        showResult(els.importResult, true, message);
        return loadStatus();
      });
    }).catch(function (error) {
      els.importInput.value = '';
      showResult(els.importResult, false, 'Could not read the file: ' + (error.message || error));
    });
  }

  /* --------------------------------------------------------------------- init */

  function init() {
    els.version.textContent = manifestVersion();

    els.storageMode.addEventListener('change', function () {
      syncControls();
      saveSettings({ storageMode: els.storageMode.value });
    });
    els.showOthers.addEventListener('change', function () {
      saveSettings({ showOthers: els.showOthers.checked });
    });
    els.shareRatings.addEventListener('change', function () {
      saveSettings({ shareEnabled: els.shareRatings.checked });
    });

    els.startChallenge.addEventListener('click', startChallenge);
    els.verifyChallenge.addEventListener('click', verifyChallenge);
    els.disconnect.addEventListener('click', disconnect);
    els.refreshStatus.addEventListener('click', function () { loadStatus(); });
    els.exportButton.addEventListener('click', exportRatings);
    els.importInput.addEventListener('change', importRatings);

    els.username.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') startChallenge();
    });
    els.challengeToken.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') verifyChallenge();
    });

    if (!ExportCore) {
      els.exportButton.disabled = true;
      els.importInput.disabled = true;
      showResult(els.importResult, false, 'Export core failed to load; export/import is unavailable.');
    }

    syncControls();
    loadSettings();
    loadStatus();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
