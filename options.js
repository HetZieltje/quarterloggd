/* Quarterloggd V2 - options page.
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
 * qs2_verify              { token, carrier?} { username }  (carrier 'list_title' = Read A; default bio)
 * qs2_disconnect          -                  -
 * qs2_revokeDevice        { deviceId, account? } -
 * qs2_deleteAllRatings    -                  { deleted }   (browser-only wipe)
 * qs2_deleteAccountRatings { account }      { deleted }
 * qs2_export              -                  { ratings }
 * qs2_import              { text }           { imported?, skipped? }
 * qs2_getProfileRatings   { username }       { ratings, cached?, disabled?, notShared? }
 * qs2_pollList            { token }          { visible }        (2.3.0 pre-poll; popup-driven)
 * qs2_verifyPowBegin      { token, carrier?} { challenge }      (2.3.0 relayed Read B)
 * qs2_verifyPowSolve      { randomData, difficulty } { nonce, response }
 * qs2_verifyPowComplete   { token, carrier?, pow } { username }
 *
 * Expected payload shapes:
 *   settings: { storageMode: 'local'|'sync', showOthers, shareEnabled }
 *   status:   { boundUser, lastPullAt, lastError, queueDepth, devices: [
 *               { deviceId, account?, name?, createdAt?, lastSeenAt?, current? } ],
 *               pending: { token, username, expiresAt } | null,
 *               session: { username, signedIn, at } | null,   (2.4.0)
 *               activeAccount: string | null,                 (2.4.0)
 *               accountsWithData: [{ account, name, ratings, queued, bound }] } (2.5.17)
 *
 * All extension communication goes through the service worker; this page
 * never talks to the API and never reads chrome.storage directly. The
 * automatic connect (list-title carrier with pre-poll and PoW relay) lives
 * in the popup; this page verifies manually, list carrier first with the
 * bio carrier as a second read.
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
    verboseDebug: $('verbose-debug'),
    statusConnected: $('status-connected'),
    statusSynced: $('status-synced'),
    statusAttention: $('status-attention'),
    copyDebug: $('copy-debug'),
    copyDebugResult: $('copy-debug-result'),
    statusUser: $('status-user'),
    statusPull: $('status-pull'),
    statusError: $('status-error'),
    statusQueue: $('status-queue'),
    keyStorageWarning: $('key-storage-warning'),
    username: $('username-input'),
    startChallenge: $('start-challenge'),
    connectBox: $('connect-box'),
    connectHeading: $('connect-heading'),
    connectExtra: $('connect-extra'),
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
    importResult: $('import-result'),
    accountDataList: $('account-data-list'),
    deleteAllData: $('delete-all-data'),
    deleteResult: $('delete-result'),
    scopeList: $('scope-list'),
    combineSrc: $('combine-src'),
    combineDst: $('combine-dst'),
    combinePreview: $('combine-preview'),
    combinePanel: $('combine-panel'),
    combineSummary: $('combine-summary'),
    combineUnderstand: $('combine-understand'),
    combineConfirm: $('combine-confirm'),
    combineResult: $('combine-result'),
    parksBox: $('parks-box'),
    parkList: $('park-list'),
    journalsBox: $('journals-box'),
    journalList: $('journal-list'),
    claimBox: $('claim-box'),
    claimCheckbox: $('claim-new-account'),
    claimConfirm: $('claim-confirm'),
    exportAccounts: $('export-accounts'),
    importAccounts: $('import-accounts'),
    importAccountsRows: $('import-accounts-rows'),
    importConfirm: $('import-confirm')
  };

  var state = {
    settings: { storageMode: 'local', showOthers: true, shareEnabled: true, verboseDebug: false },
    status: null
  };
  // Previewed combine pair pins the confirmation to the displayed plan;
  // any later select change must reset the panel (Major 2).
  var previewPair = null;
  var lastAdoptedToken = '';
  var staleNoticeToken = '';

  // In-flight guards: a local verify owns the challenge box until its answer,
  // and load/import generations keep an older slower response from
  // overwriting newer UI state.
  var verifyInFlight = false;
  var settingsGen = 0;
  var statusGen = 0;
  var importGen = 0;
  var exportScopesGen = 0;
  var pendingImport = null; // { text, parsed, fileName, gen }
  var pendingClaimToken = null;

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

  // Pending feedback: disable + relabel a button while its action runs.
  function setBusy(button, label) {
    if (!button) return function () {};
    var original = button.textContent;
    button.disabled = true;
    if (label) button.textContent = label;
    return function () { button.disabled = false; button.textContent = original; };
  }
  function plainError(error, fallback) {
    var ex = explainError(error);
    if (ex) return ex[1] ? ex[0] + ' ' + ex[1] : ex[0];
    return error || fallback || 'Something went wrong.';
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

  // Session-aware identity for the Sync account tile (2.4.0). The browser's
  // Backloggd session (status.session) decides what the tile says now:
  // signed out pauses sync even with remembered bindings, and a signed-in
  // user without a binding for that account is not connected yet. Unknown
  // session (never reported, or an older service worker) and a missing
  // activeAccount (hybrid build) keep the previous rendering - never guess;
  // nor for a signed-in session that reports no username.
  function sessionIdentity(status) {
    var session = status && status.session;
    if (!session || typeof session !== 'object' ||
        typeof session.signedIn !== 'boolean') return null;
    if (session.signedIn === false) return 'Signed out (sync paused)';
    var username = typeof session.username === 'string' ? session.username : '';
    if (!username) return null;
    if (status.activeAccount === undefined) return null;
    if (status.activeAccount === username) return username;
    return username + ' (not connected)';
  }

  function shortId(deviceId) {
    if (!deviceId) return 'unknown id';
    var text = String(deviceId);
    return text.length > 14 ? text.slice(0, 6) + '...' + text.slice(-4) : text;
  }

  // Raw server error codes read like log lines; translate the ones a user
  // can act on (shared wording with the popup via options/connect-flow.js).
  function friendly(error, retryAfterSeconds, opts) {
    var flow = self.BGDQSConnectFlow;
    if (flow && flow.friendlyError) return flow.friendlyError(error, retryAfterSeconds, opts);
    return null;
  }

  // Plain-language map for sync/status errors: {what happened, what to do next}.
  // The raw code is never the headline; it stays only in the Advanced tile
  // fallback for unrecognised codes and in the diagnostic log.
  var ERROR_MESSAGES = {
    invalid_signature: ['The server did not recognise this browser\'s signature. Either the extension and the sync server have drifted apart, or this browser\'s signing key no longer matches the server\'s copy of this device record.', 'Reload the extension at chrome://extensions, or reconnect this browser below to register a fresh key.'],
    device_revoked: ['This browser has been removed from the sync account, so it can no longer sync.', 'Reconnect this browser below if you still want to use it.'],
    revoked_device: ['This browser has been removed from the sync account, so it can no longer sync.', 'Reconnect this browser below if you still want to use it.'],
    unknown_device: ['The server does not know this browser, so it refused the request.', 'Reconnect this browser below.'],
    save_boom: ['Your settings could not be saved.', 'Change the setting again. If it keeps failing, reload the extension at chrome://extensions.'],
    invalid_verbose_debug: ['The diagnostic setting could not be saved.', 'Turn it off and on again, or reload the extension at chrome://extensions.'],
    queue_full: ['Too many changes are waiting to be sent.', 'Your ratings stay saved on this browser. Leave sync on and they will send when the backlog clears.'],
    ratings_guard: ['The server sent more ratings than expected, so this fetch stopped safely.', 'Choose "Check sync status again" above. If it keeps happening, reload the extension at chrome://extensions.'],
    rate_limited: ['The server is asking us to slow down for a moment.', 'Wait a minute, then choose "Check sync status again" above.'],
    http_503: ['The sync server is temporarily unavailable.', 'Wait a moment, then choose "Check sync status again" above.'],
    not_bound: ['This browser is not connected to a sync account yet.', 'Connect this browser above.'],
    worker_down: ['Quarterloggd could not finish checking your sync status.', 'Choose "Check sync status again" above. If it keeps failing, reload the extension at chrome://extensions.'],
    fetch_unavailable: ['This browser could not reach the sync server.', 'Check your internet connection, then choose "Check sync status again" above.'],
    pull_failed: ['Your latest ratings could not be fetched.', 'Check your internet connection, then choose "Check sync status again" above.'],
    push_failed: ['Your latest changes could not be sent.', 'Your ratings stay saved on this browser. Check your connection, then choose "Check sync status again" above.'],
    drain_failed: ['Waiting changes could not be sent.', 'Your ratings stay saved on this browser. Check your connection, then choose "Check sync status again" above.'],
    retry_failed: ['Sync could not be retried.', 'Check your internet connection, then choose "Check sync status again" above.'],
    sync_failed: ['Sync ran into a problem.', 'Choose "Check sync status again" above. If it keeps happening, reload the extension at chrome://extensions.'],
    revoke_failed: ['That browser could not be removed.', 'Check your connection and try again.'],
    disconnect_revoke_failed: ['This browser could not be removed from the sync account on the server.', 'The removal is parked; you can finish or forget it under Advanced, or reconnect this browser for the account so the removal finishes signed by the fresh key.']
  };
  function explainError(error) {
    var code = String(error || '');
    if (ERROR_MESSAGES[code]) return ERROR_MESSAGES[code];
    var flowText = friendly(code);
    if (flowText) return [flowText, ''];
    if (/failed to fetch|network error|fetch/i.test(code)) return ['Could not reach the sync server.', 'Check your internet connection, then choose "Check sync status again" above.'];
    if (code.indexOf('http_') === 0) return ['The sync server returned an error.', 'Wait a moment, then choose "Check sync status again" above.'];
    return null;
  }

  // Result lines for service-worker failures: a known code reads as its plain
  // headline, and only an unknown code ever prints bare.
  function codeText(code, fallback) {
    var ex = explainError(code);
    if (ex) return ex[0];
    return code || fallback || 'Something went wrong.';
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
      shareEnabled: shareEnabled,
      verboseDebug: settings.verboseDebug === true
    };
    els.storageMode.value = state.settings.storageMode;
    els.showOthers.checked = state.settings.showOthers;
    els.shareRatings.checked = state.settings.shareEnabled;
    if (els.verboseDebug) els.verboseDebug.checked = state.settings.verboseDebug;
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
    var gen = ++settingsGen;
    return send({ type: 'qs2_getSettings' }).then(function (response) {
      if (gen !== settingsGen) return; // a newer load/save owns the controls
      if (!response.ok) {
        showResult(els.settingsResult, false, codeText(response.error, 'Could not load settings.'));
        return;
      }
      applySettings(response.settings || response);
    });
  }

  function saveSettings(patch) {
    return send({ type: 'qs2_setSettings', patch: patch }).then(function (response) {
      if (!response.ok) {
        showResult(els.settingsResult, false, plainError(response.error, 'Your settings could not be saved. Try again.')); 
        return loadSettings();
      }
      // The save answer is newer than any load started before it.
      settingsGen++;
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
  // the only place it is shown to the user. Both fallbacks mean an extractable
  // JWK had to be persisted; only the destination differs.
  function setKeyStorageWarning(kind) {
    if (!els.keyStorageWarning) return;
    if (kind === 'storage-fallback') {
      els.keyStorageWarning.textContent = 'This browser could not protect its connection as strongly as usual, so please take extra care with this browser profile. Reconnecting in a browser that supports stronger protection is safer.';
      els.keyStorageWarning.classList.remove('hidden');
    } else if (kind === 'indexeddb-fallback') {
      els.keyStorageWarning.textContent = 'This browser could not protect its connection as strongly as usual, so please take extra care with this browser profile. Reconnecting in a browser that supports stronger protection is safer.';
      els.keyStorageWarning.classList.remove('hidden');
    } else if (kind === 'error') {
      els.keyStorageWarning.textContent = 'This browser’s connection could not be read back. Nothing was overwritten — reconnect below if sync stops working.';
      els.keyStorageWarning.classList.remove('hidden');
    } else {
      els.keyStorageWarning.classList.add('hidden');
    }
  }


  function timeAgo(ts) {
    if (typeof ts !== 'number' || !ts) return 'never';
    var secs = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (secs < 60) return 'just now';
    var mins = Math.floor(secs / 60);
    if (mins < 60) return mins + (mins === 1 ? ' minute ago' : ' minutes ago');
    var hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + (hrs === 1 ? ' hour ago' : ' hours ago');
    var days = Math.floor(hrs / 24);
    return days + (days === 1 ? ' day ago' : ' days ago');
  }

  function renderHumanStatus(status, user, identity) {
    if (!els.statusConnected) return;
    var who = user || (identity && identity !== 'Signed out (sync paused)' ? identity : null);
    els.statusConnected.textContent = who ? ('Connected as ' + who) : 'Not connected';
    els.statusSynced.textContent = status.lastPullAt
      ? ('Last synced: ' + timeAgo(status.lastPullAt))
      : (who ? 'Not synced yet' : '');
    if (status.lastError) {
      var ex = explainError(status.lastError);
      els.statusAttention.textContent = '';
      var head = document.createElement('span');
      head.textContent = ex ? ('Needs attention: ' + ex[0]) : ('Needs attention: ' + String(status.lastError));
      els.statusAttention.appendChild(head);
      if (ex && ex[1]) {
        var next = document.createElement('span');
        next.className = 'next-step';
        next.textContent = 'Next step: ' + ex[1];
        els.statusAttention.appendChild(next);
      }
      els.statusAttention.classList.remove('hidden');
    } else {
      els.statusAttention.textContent = '';
      els.statusAttention.classList.add('hidden');
    }
  }

  // Copy-debug choice: ask the service worker (qs2_getDebugLog) so the text
  // includes current state; fall back to the stored ring buffer when the
  // worker does not answer. The stored array is whichever context (page or
  // worker) persisted last, so the worker path is preferred.
  function copyText(text, done) {
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', '');
      ta.style.position = 'absolute'; ta.style.left = '-9999px';
      document.body.appendChild(ta); ta.select();
      var okCopy = false;
      try { okCopy = document.execCommand('copy'); } catch (e) { okCopy = false; }
      document.body.removeChild(ta); done(okCopy);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, fallback);
    } else fallback();
  }

  function copyDebugLog() {
    function fromStored() {
      return new Promise(function (resolve) {
        try {
          chrome.storage.local.get(['bgd_qs2_debuglog'], function (items) {
            var ev = (items && items.bgd_qs2_debuglog) || [];
            var lines = ['Quarterloggd debug log', 'Copied from options page', 'Events: ' + ev.length, '---'];
            ev.forEach(function (e) { lines.push((e.t || '') + ' [' + (e.ev || 'event') + '] ' + (e.data ? JSON.stringify(e.data) : '')); });
            resolve(lines.join('\n'));
          });
        } catch (e) { resolve('Quarterloggd debug log (unavailable)'); }
      });
    }
    send({ type: 'qs2_getDebugLog' }).then(function (res) {
      if (res && res.ok && typeof res.text === 'string' && res.text) return res.text;
      return fromStored();
    }).then(function (text) {
      copyText(text, function (okCopy) {
        if (okCopy) showResult(els.copyDebugResult, true, 'Debug log copied. Paste it to whoever is helping you.');
        else showResult(els.copyDebugResult, false, 'Could not copy automatically. Turn on Verbose debugging and try again.');
      });
    });
  }

  function renderStatus(status) {
    status = status || {};
    setKeyStorageWarning(status.keyStorage || (status.keyStorageFallback ? 'storage-fallback' : null));
    var user = boundUsername();
    var identity = sessionIdentity(status);
    var session = status.session;
    var hasActiveAccount = typeof status.activeAccount === 'string' && status.activeAccount !== '';
    // A bound browser whose Backloggd session names a different account keeps
    // the connect block: it becomes a second sync account, and the hint says
    // the existing binding is not removed. The block must stay visible in that
    // state even though another account is active - otherwise the second-account
    // heading never reaches the user (the live audit caught the hidden box).
    var sessionUser = session && typeof session.username === 'string' ? session.username : '';
    var secondAccount = Boolean(user) && identity !== null &&
      session.signedIn === true && sessionUser && sessionUser !== user;
    // The connect block (heading, explainer, username row) only makes sense
    // when this browser is not bound yet; once it is, disconnecting is the
    // way back to it. 2.4.0: with a reported session, a signed-in account
    // without a binding can connect even while another account stays
    // remembered (the tile says "<user> (not connected)"), so the block stays
    // visible for it. 2.5.8: also visible when the session names a second
    // account. Unknown session keeps the previous rule.
    var connectHidden = Boolean(user) &&
      !(identity !== null && session.signedIn === true && (!hasActiveAccount || secondAccount));
    els.connectBox.classList.toggle('hidden', connectHidden);
    els.connectHeading.textContent = secondAccount
      ? 'Connect ' + sessionUser + ' as a second sync account'
      : 'Connect this browser';
    els.connectExtra.textContent = secondAccount
      ? ' This browser already syncs as ' + user + '; connecting adds ' + sessionUser + ' without removing it.'
      : '';
    els.statusUser.textContent = identity !== null ? identity : (user || 'Not connected');
    els.statusPull.textContent = formatTime(status.lastPullAt);
    var ex3 = status.lastError ? explainError(status.lastError) : null;
    var lastError = status.lastError
      ? (ex3 ? ex3[0] : String(status.lastError))
      : 'None';
    els.statusError.textContent = lastError;
    els.statusError.classList.toggle('error-text', Boolean(status.lastError));
    var depth = status.queueDepth;
    if (depth === undefined && status.queue && typeof status.queue === 'object') {
      depth = Object.keys(status.queue).length;
    }
    if (depth === undefined && typeof status.pending === 'number') depth = status.pending;
    els.statusQueue.textContent = typeof depth === 'number' ? String(depth) : '0';
    renderHumanStatus(status, user, identity);
    // Disconnect removes the binding that drives sync for the current
    // session, so it only applies while one is active (activeAccount set);
    // signed out, the remembered bindings stay listed and Revoke in the
    // device list is the way to drop them. Unknown session or missing
    // activeAccount: the previous rule (any binding).
    var showDisconnect = identity !== null
      ? typeof status.activeAccount === 'string' && status.activeAccount !== ''
      : Boolean(user);
    els.disconnect.classList.toggle('hidden', !showDisconnect);
  }

  function renderDevices(devices) {
    els.deviceList.textContent = '';
    if (!devices.length) {
      var empty = document.createElement('li');
      empty.className = 'muted';
      empty.textContent = 'No browsers connected yet.';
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

      var accountName = device.username || device.name || device.account || 'An account';
      var name = document.createElement('span');
      name.className = 'device-name';
      name.textContent = accountName;
      if (isCurrent) {
        var badge = document.createElement('span');
        badge.className = 'device-badge';
        badge.textContent = 'This browser';
        name.appendChild(badge);
      }

      var meta = document.createElement('span');
      meta.className = 'device-meta';
      // Human meaning only: which browser this is, and when it last synced.
      // Internal ids (user numbers, key hashes, device ids) are never shown.
      var deviceBits = [isCurrent ? 'the browser you are using now' : 'connected from another browser'];
      if (device.parkedRevokePending) deviceBits.push('removal still to finish');
      if (device.lastSeenAt) deviceBits.push('last synced ' + timeAgo(device.lastSeenAt));
      else if (device.createdAt) deviceBits.push('connected ' + timeAgo(device.createdAt));
      meta.textContent = deviceBits.join(' · ');

      info.appendChild(name);
      info.appendChild(meta);
      item.appendChild(info);

      var revoke = document.createElement('button');
      revoke.type = 'button';
      revoke.className = 'danger small';
      revoke.textContent = 'Remove this browser';
      revoke.setAttribute('aria-label',
        'Remove the browser connected as ' + accountName + ' from sync');
      revoke.addEventListener('click', function () {
        revokeDevice(device, isCurrent);
      });
      item.appendChild(revoke);
      els.deviceList.appendChild(item);
    });
  }

  // Per-account local capture rows (2.5.17): every account holding saved
  // ratings on this device, bound or local-only, each with its own Delete.
  function renderAccountsWithData(accounts) {
    els.accountDataList.textContent = '';
    if (!Array.isArray(accounts) || !accounts.length) {
      var empty = document.createElement('li');
      empty.className = 'muted';
      empty.textContent = 'No saved ratings on this device.';
      els.accountDataList.appendChild(empty);
      return;
    }
    accounts.forEach(function (entry) {
      var item = document.createElement('li');
      item.className = 'device';

      var info = document.createElement('div');
      info.className = 'device-info';
      var name = document.createElement('span');
      name.className = 'device-name';
      name.textContent = entry.name || entry.account;
      var meta = document.createElement('span');
      meta.className = 'device-meta';
      var parts = [entry.ratings + ' saved rating' + (entry.ratings === 1 ? '' : 's')];
      if (entry.queued) parts.push(entry.queued + ' pending sync');
      if (entry.bound) parts.push('connected');
      meta.textContent = parts.join(' - ');
      info.appendChild(name);
      info.appendChild(meta);
      item.appendChild(info);

      var del = document.createElement('button');
      del.type = 'button';
      del.className = 'danger small';
      del.textContent = 'Delete';
      del.setAttribute('aria-label',
        'Delete local ratings for ' + (entry.name || entry.account));
      del.addEventListener('click', function () {
        deleteAccountRatings(entry);
      });
      item.appendChild(del);
      els.accountDataList.appendChild(item);
    });
  }

  function scopeLabel(scope) {
    if (!scope || typeof scope !== 'object') return '';
    return scope.username || scope.usernameHint || scope.name || scope.sid || '';
  }

  function renderScopes(scopes) {
    scopes = Array.isArray(scopes) ? scopes : [];
    var prevSrc = els.combineSrc.value, prevDst = els.combineDst.value;
    els.scopeList.textContent = '';
    els.combineSrc.textContent = '';
    els.combineDst.textContent = '';
    if (!scopes.length) {
      var empty = document.createElement('li');
      empty.className = 'muted';
      empty.textContent = 'No accounts kept on this browser yet.';
      els.scopeList.appendChild(empty);
      return;
    }
    scopes.forEach(function (scope) {
      var sid = scope.sid || scope.account || '';
      var item = document.createElement('li');
      item.className = 'device';
      var info = document.createElement('div');
      info.className = 'device-info';
      var name = document.createElement('span');
      name.className = 'device-name';
      name.textContent = scopeLabel(scope) || 'Ratings with no account name yet';
      var meta = document.createElement('span');
      meta.className = 'device-meta';
      var parts = [];
      var nRatings = typeof scope.stars === 'number' ? scope.stars
        : (typeof scope.count === 'number' ? scope.count : null);
      if (nRatings !== null) parts.push(nRatings + ' rating' + (nRatings === 1 ? '' : 's') + ' saved on this device');
      var nQueued = typeof scope.queue === 'number' ? scope.queue
        : (typeof scope.queued === 'number' ? scope.queued : null);
      if (nQueued) parts.push(nQueued + ' waiting to be sent');
      if (scope.bound || scope.hasDevice || scope.deviceId) parts.push('connected for backup');
      meta.textContent = parts.join(' - ');
      info.appendChild(name);
      info.appendChild(meta);
      item.appendChild(info);
      // A connected scope can be unlinked from this browser without touching
      // its ratings: its device record for this account scope goes, so this
      // browser stops syncing that account while the account stays connected
      // on every other browser.
      if (scope.deviceId) {
        var unlink = document.createElement('button');
        unlink.type = 'button';
        unlink.className = 'secondary small';
        unlink.textContent = 'Unlink from this browser';
        unlink.setAttribute('aria-label',
          'Unlink ' + (scopeLabel(scope) || 'this account') + ' from this browser without deleting its ratings');
        unlink.addEventListener('click', function () {
          unlinkScope(scope);
        });
        item.appendChild(unlink);
      }
      // Every scope row can be forgotten on this browser entirely: capture,
      // queue, watermarks, device record, registry entries and parked removals
      // for that account go; the server copy is untouched.
      var forget = document.createElement('button');
      forget.type = 'button';
      forget.className = 'danger small';
      forget.textContent = 'Forget this account here';
      forget.setAttribute('aria-label',
        'Forget ' + (scopeLabel(scope) || 'this account') + ' on this browser');
      forget.addEventListener('click', function () {
        forgetScope(scope);
      });
      item.appendChild(forget);
      els.scopeList.appendChild(item);
      [els.combineSrc, els.combineDst].forEach(function (select) {
        var opt = document.createElement('option');
        opt.value = sid;
        var optLabel = scopeLabel(scope) || 'Ratings with no account name yet';
        var optCount = typeof scope.stars === 'number' ? scope.stars : scope.count;
        opt.textContent = optLabel + (typeof optCount === 'number'
          ? ' (' + optCount + ' rating' + (optCount === 1 ? '' : 's') + ' on this device)' : '');
        select.appendChild(opt);
      });
    });
    // Default destination: the first scope that is not the source.
    if (els.combineSrc.options.length > 1) {
      els.combineDst.selectedIndex = els.combineDst.selectedIndex === 0 ? 1 : els.combineDst.selectedIndex;
    }
    // Restore prior selection when still present; if rebuilt pair differs
    // from the previewed pair, the checked confirmation is stale.
    function restore(sel, val) {
      for (var i = 0; i < sel.options.length; i++) if (sel.options[i].value === val) { sel.selectedIndex = i; return; }
    }
    restore(els.combineSrc, prevSrc); restore(els.combineDst, prevDst);
    if (previewPair && (els.combineSrc.value !== previewPair.srcSid || els.combineDst.value !== previewPair.dstSid)) {
      resetCombinePanel();
    }
  }

  function parkLabel(park) {
    var rec = (park && park.record) || {};
    return rec.username || park.username || 'A browser connected as another account';
  }

  function renderParks(parks) {
    parks = Array.isArray(parks) ? parks : [];
    els.parksBox.classList.toggle('hidden', !parks.length);
    els.parkList.textContent = '';
    parks.forEach(function (park) {
      var deviceId = park.deviceId || (park.record && park.record.deviceId) || '';
      var item = document.createElement('li');
      item.className = 'device';
      var info = document.createElement('div');
      info.className = 'device-info';
      var name = document.createElement('span');
      name.className = 'device-name';
      name.textContent = parkLabel(park);
      var meta = document.createElement('span');
      meta.className = 'device-meta';
      var parkEx = park.lastError ? explainError(park.lastError) : null;
      // invalid_signature on a parked removal means key drift, not extension
      // drift: the server holds a public key for this device id that this
      // browser's signing key no longer matches, so retrying cannot finish it.
      var drifted = park.lastError === 'invalid_signature';
      meta.textContent = [
        'removing this browser did not finish',
        park.attempts ? 'tried ' + park.attempts + ' time' + (park.attempts === 1 ? '' : 's') : '',
        drifted
          ? "this browser's signing key no longer matches the server's copy of this device record, so retrying cannot finish it"
          : (parkEx ? parkEx[0] : '')
      ].filter(Boolean).join(' · ');
      info.appendChild(name);
      info.appendChild(meta);
      if (drifted) {
        var drift = document.createElement('span');
        drift.className = 'device-meta';
        drift.textContent = 'Reconnect this browser for the account to register a fresh key and the removal finishes; Forget drops the local record now.';
        info.appendChild(drift);
      }
      item.appendChild(info);
      [['Retry', 'qs2_retryParkedRevoke'], ['Forget', 'qs2_forgetParked']].forEach(function (pair) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = (pair[0] === 'Forget' ? 'danger small' : 'secondary small');
        btn.textContent = pair[0];
        btn.disabled = !deviceId;
        btn.addEventListener('click', function () {
          if (pair[0] === 'Forget' && !window.confirm('Forget this parked device? Its local record is dropped without revoking it on the server.')) return;
          btn.disabled = true;
          send({ type: pair[1], deviceId: deviceId }).then(function (response) {
            if (!response.ok) {
              showResult(els.combineResult, false, codeText(response.error, 'Could not ' + pair[0].toLowerCase() + ' the parked device.'));
              return;
            }
            showResult(els.combineResult, true, 'Parked device ' + (pair[0] === 'Retry' ? 'retried.' : 'forgotten.'));
            loadStatus();
          });
        });
        item.appendChild(btn);
      });
      els.parkList.appendChild(item);
    });
  }

  function renderJournals(journals) {
    journals = Array.isArray(journals) ? journals : [];
    els.journalsBox.classList.toggle('hidden', !journals.length);
    els.journalList.textContent = '';
    journals.forEach(function (journal) {
      var srcSid = journal.srcSid || journal.sid || '';
      var item = document.createElement('li');
      item.className = 'device';
      var info = document.createElement('div');
      info.className = 'device-info';
      var name = document.createElement('span');
      name.className = 'device-name';
      name.textContent = 'An unfinished combine' + (journal.dstSid ? ' into another account kept here' : '');
      var meta = document.createElement('span');
      meta.className = 'device-meta';
      meta.textContent = 'It stopped partway through. Resume to finish it, or discard to leave things as they are.';
      info.appendChild(name);
      info.appendChild(meta);
      item.appendChild(info);
      [['Resume', true], ['Discard', false]].forEach(function (pair) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = (pair[0] === 'Discard' ? 'danger small' : 'secondary small');
        btn.textContent = pair[0];
        btn.addEventListener('click', function () {
          if (!pair[1] && !window.confirm('Discard this unfinished combine journal? Ratings already copied stay in the destination scope.')) return;
          btn.disabled = true;
          send({
            type: 'qs2_combineScopes', srcSid: srcSid, dstSid: journal.dstSid || '',
            resume: pair[1], discard: !pair[1]
          }).then(function (response) {
            if (!response.ok) {
              showResult(els.combineResult, false, codeText(response.error, 'Could not ' + pair[0].toLowerCase() + ' the combine.'));
              return;
            }
            showResult(els.combineResult, true, 'Combine journal ' + (pair[0] === 'Resume' ? 'resumed.' : 'discarded.'));
            loadStatus();
          });
        });
        item.appendChild(btn);
      });
      els.journalList.appendChild(item);
    });
  }

  function resetCombinePanel() {
    previewPair = null;
    els.combinePanel.classList.add('hidden');
    els.combineUnderstand.checked = false;
    els.combineConfirm.disabled = true;
  }

  function previewCombine() {
    var srcSid = els.combineSrc.value;
    var dstSid = els.combineDst.value;
    if (!srcSid || !dstSid) return;
    hide(els.combineResult);
    resetCombinePanel();
    send({ type: 'qs2_previewCombine', srcSid: srcSid, dstSid: dstSid }).then(function (response) {
      if (!response.ok) {
        resetCombinePanel();
        showResult(els.combineResult, false, codeText(response.error, 'Combine preview failed.'));
        return;
      }
      var plan = response.plan || response.preview || response;
      var counts = plan.counts || plan;
      var bits = [];
      if (typeof counts.games === 'number') bits.push(counts.games + ' games');
      if (typeof counts.conflictsNoStamp === 'number') bits.push(counts.conflictsNoStamp + ' with no save date');
      if (typeof counts.queueLive === 'number') bits.push(counts.queueLive + ' waiting to be sent');
      function sidLabel(sid) {
        var opts = els.combineSrc.options;
        for (var i = 0; i < opts.length; i++) if (opts[i].value === sid) return opts[i].textContent;
        return sid;
      }
      els.combineSummary.textContent = 'Preview: ratings move from ' + sidLabel(srcSid) + ' into ' + sidLabel(dstSid) +
        (bits.length ? ' (' + bits.join(', ') + ')' : '') +
        '. Download a backup first if you want one.';
      previewPair = { srcSid: srcSid, dstSid: dstSid };
      els.combinePanel.classList.remove('hidden');
      els.combineUnderstand.checked = false;
      els.combineConfirm.disabled = true;
    });
  }

  function confirmCombine() {
    if (!els.combineUnderstand.checked || !previewPair) return;
    els.combineConfirm.disabled = true;
    send({ type: 'qs2_combineScopes', srcSid: previewPair.srcSid, dstSid: previewPair.dstSid, confirm: true }).then(function (response) {
      if (!response.ok) {
        showResult(els.combineResult, false, codeText(response.error, 'Combine failed.'));
        els.combineConfirm.disabled = !els.combineUnderstand.checked;
        return;
      }
      resetCombinePanel();
      showResult(els.combineResult, true, 'Combined. The ratings now live under the second account on this browser.');
      return loadStatus();
    });
  }

  function loadStatus(msgType) {
    var gen = ++statusGen;
    return send({ type: msgType || 'qs2_getStatus' }).then(function (response) {
      if (gen !== statusGen) return; // a newer refresh owns the page
      if (!response.ok) {
        state.status = null;
        els.statusUser.textContent = 'Not connected';
        els.statusPull.textContent = '-';
        els.statusError.textContent = explainError(response.error) ? explainError(response.error)[0] : (response.error || 'Unavailable');
        els.statusError.classList.add('error-text');
        els.statusQueue.textContent = '-';
        els.disconnect.classList.add('hidden');
        els.connectBox.classList.remove('hidden');
        // Derived connect text and the challenge box describe the status we
        // just lost - reset them instead of showing a stale account.
        els.connectHeading.textContent = 'Connect this browser';
        els.connectExtra.textContent = '';
        retractPendingChallenge();
        renderDevices([]);
        renderAccountsWithData([]);
        renderScopes([]);
        renderParks([]);
        renderJournals([]);
        return;
      }
      var status = response.status || response;
      state.status = status;
      renderStatus(status);
      renderDevices(Array.isArray(status.devices) ? status.devices : []);
      renderAccountsWithData(
        Array.isArray(status.accountsWithData) ? status.accountsWithData : []);
      renderScopes(Array.isArray(status.scopes) ? status.scopes : []);
      renderParks(Array.isArray(status.parks) ? status.parks : []);
      renderJournals(Array.isArray(status.combineJournals) ? status.combineJournals : []);
      loadExportScopes();
      if (status.pending && status.pending.token) adoptPendingChallenge(status);
      else retractPendingChallenge();
    });
  }

  // "Check sync status again" runs a real server check, so the button must show
  // it is working: disable + relabel while the pull runs, restore when it ends.
  var REFRESH_LABEL = 'Check sync status again';
  function setRefreshBusy(busy) {
    els.refreshStatus.disabled = busy;
    els.refreshStatus.textContent = busy ? 'Checking…' : REFRESH_LABEL;
  }

  // Drop a dead challenge from the page: no stored pending challenge (verified
  // elsewhere, expired or disconnected) and no local verify running means the
  // displayed token can never succeed. A token the user edited by hand is
  // theirs and is left alone.
  function retractPendingChallenge() {
    if (verifyInFlight) return;
    var typed = els.challengeToken.value.trim();
    if (typed && typed !== els.challengeTokenDisplay.textContent) return;
    els.challengeBox.classList.add('hidden');
    els.challengeToken.value = '';
    els.challengeTokenDisplay.textContent = '';
    els.challengeExpiry.textContent = '';
    lastAdoptedToken = '';
  }

  // A challenge started in the popup survives it (it lives in the service
  // worker); surface it here so the user can finish from either surface.
  // Never clobbers an in-progress local flow: only adopts when the box is
  // hidden or its input is empty.
  function adoptPendingChallenge(status) {
    var pending = status && status.pending;
    if (!pending || !pending.token) return;
    // The connect block is the challenge's home; when it is hidden the box
    // would orphan under the device list.
    if (els.connectBox.classList.contains('hidden')) {
      retractPendingChallenge();
      return;
    }
    // A pending challenge for the account already bound is stale (its token
    // was consumed by that binding). One for a DIFFERENT account is
    // legitimate: the second-account flow deliberately connects X while Y
    // stays bound.
    var user = boundUsername();
    if (user && pending.username === user) {
      retractPendingChallenge();
      return;
    }
    var boxVisible = !els.challengeBox.classList.contains('hidden');
    var current = els.challengeToken.value.trim();
    // A leftover of the previously adopted token is stale, not user typing:
    // replace it. A divergent value is a manual entry - never clobber it,
    // but say a newer challenge exists (once per token).
    var isStaleLeftover = !!current && (current === lastAdoptedToken || current === els.challengeTokenDisplay.textContent.trim());
    if (boxVisible && current && !isStaleLeftover && current !== pending.token) {
      if (staleNoticeToken !== pending.token) {
        staleNoticeToken = pending.token;
        showResult(els.connectResult, false, 'A newer connect challenge is pending. Clear the token box to adopt it (the displayed token is stale).');
      }
      return;
    }
    els.challengeBox.classList.remove('hidden');
    if (els.challengeTokenDisplay.textContent !== pending.token || els.challengeToken.value !== pending.token) {
      els.challengeTokenDisplay.textContent = pending.token;
      els.challengeToken.value = pending.token;
      lastAdoptedToken = pending.token;
      staleNoticeToken = '';
    }
    if (!els.username.value && pending.username) els.username.value = pending.username;
    els.challengeExpiry.textContent = pending.expiresAt
      ? 'Token expires ' + formatTime(pending.expiresAt) + ' (single use).'
      : 'Token is single use and expires after 15 minutes.';
    showResult(els.connectResult, true,
      'A connect challenge is already pending (started in the popup). Verify here or continue there.');
  }

  /* ------------------------------------------------------------------ connect */

  function startChallenge() {
    if (els.startChallenge.disabled) return; // Enter key must not bypass the in-flight guard
    var username = els.username.value.trim();
    if (!USERNAME_RE.test(username)) {
      showResult(els.connectResult, false, friendly('invalid_username')
        || 'Enter a Backloggd username (letters, digits, underscore or dash, up to 32 characters).');
      return;
    }
    var doneStart = setBusy(els.startChallenge, 'Starting…');
    send({ type: 'qs2_startChallenge', username: username }).then(function (response) {
      doneStart();
      if (!response.ok) {
        var exStart = explainError(response.error);
        showResult(els.connectResult, false, exStart ? exStart[0]
          : (friendly(response.error, response.retryAfterSeconds) || (response.error || 'Could not start the challenge.')));
        return;
      }
      var challenge = response.challenge || response;
      els.challengeBox.classList.remove('hidden');
      els.challengeTokenDisplay.textContent = challenge.token || '';
      els.challengeToken.value = challenge.token || '';
      lastAdoptedToken = challenge.token || '';
      els.challengeExpiry.textContent = challenge.expiresAt
        ? 'Token expires ' + formatTime(challenge.expiresAt) + ' (single use).'
        : 'Token is single use and expires after 15 minutes.';
      if (response.keyStorage) setKeyStorageWarning(response.keyStorage);
      else if (response.fallbackKey) setKeyStorageWarning('storage-fallback');
      showResult(els.connectResult, true,
        'Challenge created. Create a public list titled with the token (or paste it in your bio), then verify. The popup checks automatically.');
    });
  }

  function handleVerifyResponse(response) {
    verifyInFlight = false;
    els.verifyChallenge.disabled = false;
    els.verifyChallenge.textContent = 'Verify';
    if (!response.ok) {
      var code = response.error || 'verify_failed';
      var text = friendly(code, response.retryAfterSeconds, { carrier: 'bio', hasToken: true })
        || 'Verification failed (' + code + '). Is the token still on your public profile?';
      showResult(els.connectResult, false, text);
      if (code === 'pubkey_mismatch') {
        pendingClaimToken = els.challengeToken.value.trim();
        els.claimCheckbox.checked = false;
        els.claimConfirm.disabled = true;
        els.claimBox.classList.remove('hidden');
      }
      // The server may have bound the account even though this answer was
      // lost (or another surface finished it): re-read, then reconcile -
      // a now-bound browser replaces the failure text with success.
      return loadStatus().then(function () {
        if (boundUsername()) {
          pendingClaimToken = null;
          els.claimBox.classList.add('hidden');
          els.challengeBox.classList.add('hidden');
          els.challengeToken.value = '';
          els.challengeTokenDisplay.textContent = '';
          lastAdoptedToken = '';
          showResult(els.connectResult, true,
            'Sync account connected: ' + boundUsername() + '. You can delete the test list (or the bio token) now.');
        }
      });
    }
    var username = response.username || els.username.value.trim();
    pendingClaimToken = null;
    els.claimBox.classList.add('hidden');
    showResult(els.connectResult, true,
      'Sync account connected: ' + username + '. You can delete the test list (or the bio token) now.');
    els.challengeBox.classList.add('hidden');
    els.challengeToken.value = '';
    els.challengeTokenDisplay.textContent = '';
    return Promise.all([loadSettings(), loadStatus()]);
  }

  // Explicit claim retry: one more verify (list carrier, bio fallback) with
  // claimNewAccount, only after the checkbox is ticked.
  function claimAsNewAccount() {
    var token = pendingClaimToken || els.challengeToken.value.trim();
    if (!token || !els.claimCheckbox.checked) return;
    pendingClaimToken = null;
    els.claimBox.classList.add('hidden');
    verifyInFlight = true;
    els.verifyChallenge.disabled = true;
    els.claimConfirm.disabled = true;
    send({ type: 'qs2_verify', token: token, carrier: 'list_title', claimNewAccount: true }).then(function (response) {
      if (response.ok) return handleVerifyResponse(response);
      var code = response.error || 'verify_failed';
      if (code === 'token_not_found' || code === 'verify_failed') {
        return send({ type: 'qs2_verify', token: token, claimNewAccount: true }).then(handleVerifyResponse);
      }
      handleVerifyResponse(response);
    });
  }

  function verifyChallenge() {
    if (els.verifyChallenge.disabled) return; // Enter key must not bypass the in-flight guard
    var token = els.challengeToken.value.trim();
    if (!token) {
      showResult(els.connectResult, false, 'Enter the token first.');
      return;
    }
    verifyInFlight = true;
    setBusy(els.verifyChallenge, 'Checking…');
    // 2.3.0 primary carrier is the list title (Read A); the bio paste stays a
    // documented fallback. A not-visible answer may just mean the user used
    // the other carrier, so the bio read gets one chance before reporting.
    send({ type: 'qs2_verify', token: token, carrier: 'list_title' }).then(function (response) {
      if (response.ok) return handleVerifyResponse(response);
      var code = response.error || 'verify_failed';
      if (code === 'token_not_found' || code === 'verify_failed') {
        return send({ type: 'qs2_verify', token: token }).then(function (bioRes) {
          handleVerifyResponse(bioRes);
        });
      }
      handleVerifyResponse(response);
    });
  }

  function disconnect() {
    if (!window.confirm('Disconnect this browser from sync? Local ratings stay on this device.')) return;
    send({ type: 'qs2_disconnect' }).then(function (response) {
      if (!response.ok) {
        showResult(els.connectResult, false, codeText(response.error, 'Could not disconnect.'));
        return;
      }
      showResult(els.connectResult, true, 'Disconnected.');
      retractPendingChallenge();
      return Promise.all([loadSettings(), loadStatus()]);
    });
  }

  function revokeDevice(device, isCurrent) {
    var label = device.name || shortId(device.deviceId);
    var confirmation = isCurrent
      ? 'Stop this browser syncing? Sync pauses here until you reconnect. Ratings saved on this browser stay here.'
      : 'Remove the browser connected as ' + label + '? That browser will stop syncing and would need to reconnect.';
    if (!window.confirm(confirmation)) return;
    send({ type: 'qs2_revokeDevice', deviceId: device.deviceId, account: device.account }).then(function (response) {
      if (!response.ok) {
        showResult(els.connectResult, false,
          codeText(response.error, 'Could not revoke the device.'));
        return;
      }
      showResult(els.connectResult, true, 'That browser has been removed from sync.');
      return loadStatus();
    });
  }

  // Unlink an account from this browser without deleting anything: the device
  // record for that account scope goes, so this browser stops pushing and
  // pulling it. The saved ratings stay here and the account stays connected
  // on every other browser. Works for accounts this browser is not signed
  // in as, because the binding is a device record, not a session.
  function unlinkScope(scope) {
    var label = scopeLabel(scope) || 'This account';
    var confirmation = 'Unlink ' + label + ' from this browser? This browser stops syncing ' + label +
      '; its saved ratings stay here and the account stays connected on your other browsers. ' +
      'Reconnect this browser for it later if you change your mind.';
    if (!window.confirm(confirmation)) return;
    send({ type: 'qs2_revokeDevice', deviceId: scope.deviceId, account: scope.sid }).then(function (response) {
      if (!response.ok) {
        showResult(els.connectResult, false,
          codeText(response.error, 'Could not unlink this browser.'));
        return;
      }
      showResult(els.connectResult, true, label + ' has been unlinked from this browser.');
      return loadStatus();
    });
  }

  // Drop an account from this browser entirely: capture, queue, watermarks,
  // device record, registry entries and parked removals for that scope go;
  // the server copy and every other account are untouched.
  function forgetScope(scope) {
    var label = scopeLabel(scope) || 'This account';
    var confirmation = 'Forget ' + label + ' on this browser? Its saved ratings, waiting changes, device record and registry entries for this account are dropped from this browser. ' +
      label + "'s account stays untouched on the server and on every other browser, and nothing here can be undone without an export file.";
    if (!window.confirm(confirmation)) return;
    send({ type: 'qs2_forgetScope', account: scope.sid }).then(function (response) {
      if (!response.ok) {
        showResult(els.connectResult, false, codeText(response.error, 'Could not forget this account.'));
        return;
      }
      showResult(els.connectResult, true, label + ' has been forgotten on this browser.');
      return loadStatus();
    });
  }

  /* ------------------------------------------------------------ delete local data */

  function deleteAccountRatings(entry) {
    var label = entry.name || entry.account;
    var message = 'Delete ' + label + "'s saved ratings from this browser? This removes the rating capture, its pending sync queue and rating timestamps on this device only. " +
      label + "'s account stays connected - the device binding, registry, settings and the server copy are untouched, and nothing is deleted server-side. Export first if you want a backup file. This cannot be undone on this browser.";
    if (!window.confirm(message)) return;
    hide(els.deleteResult);
    send({ type: 'qs2_deleteAccountRatings', account: entry.account }).then(function (response) {
      if (!response.ok) {
        showResult(els.deleteResult, false, plainError(response.error, 'Those ratings could not be removed from this browser.')); 
        return;
      }
      var deleted = typeof response.deleted === 'number' ? response.deleted : 0;
      showResult(els.deleteResult, true,
        'Deleted ' + deleted + ' saved rating' + (deleted === 1 ? '' : 's') +
        ' for ' + label + ' from this browser.');
      return loadStatus();
    });
  }

  function deleteAllRatings() {
    var message = 'Delete ALL saved ratings from this browser for every account? This removes the rating capture, its pending sync queue and rating timestamps on this device only. Your accounts stay connected - device bindings, registry and settings are untouched, and the server keeps its copy: nothing is deleted server-side. Export first if you want a backup file. Restoring later means importing an export or a full re-sync. This cannot be undone on this browser.';
    if (!window.confirm(message)) return;
    hide(els.deleteResult);
    send({ type: 'qs2_deleteAllRatings' }).then(function (response) {
      if (!response.ok) {
        showResult(els.deleteResult, false, plainError(response.error, 'Those ratings could not be removed from this browser.')); 
        return;
      }
      var deleted = typeof response.deleted === 'number' ? response.deleted : 0;
      showResult(els.deleteResult, true,
        'Deleted ' + deleted + ' saved rating' + (deleted === 1 ? '' : 's') +
        ' from this browser. Your accounts stay connected.');
      return loadStatus();
    });
  }

  /* --------------------------------------------------------------- export/import */

  function pickerRow(container, idPrefix, index, label, hint) {
    var row = document.createElement('div');
    row.className = 'field check';
    var input = document.createElement('input');
    input.type = 'checkbox';
    input.id = idPrefix + index;
    input.checked = true; // all checked by default: never silently narrow a backup
    input.dataset.index = String(index);
    var text = document.createElement('div');
    var lab = document.createElement('label');
    lab.setAttribute('for', input.id);
    lab.textContent = label;
    text.appendChild(lab);
    if (hint) {
      var p = document.createElement('p');
      p.className = 'hint';
      p.textContent = hint;
      text.appendChild(p);
    }
    row.appendChild(input);
    row.appendChild(text);
    container.appendChild(row);
    return input;
  }

  function checkedPickerIndexes(container) {
    var out = [];
    var boxes = container.querySelectorAll('input[type="checkbox"]');
    for (var i = 0; i < boxes.length; i++) {
      if (boxes[i].checked) out.push(Number(boxes[i].dataset.index));
    }
    return out;
  }

  function renderExportScopes(scopes) {
    scopes = Array.isArray(scopes) ? scopes : [];
    els.exportAccounts.textContent = '';
    var legend = document.createElement('legend');
    legend.textContent = 'Accounts to export (all checked = everything, as before)';
    els.exportAccounts.appendChild(legend);
    if (!scopes.length) {
      els.exportAccounts.classList.add('hidden');
      return;
    }
    scopes.forEach(function (scope, i) {
      var account = scope.account !== undefined ? scope.account : (scope.sid || '');
      var count = typeof scope.count === 'number' ? scope.count
        : (typeof scope.stars === 'number' ? scope.stars : 0);
      var label = (scope.usernameHint || scope.username || scope.name || (account ? account : '(local, no account)')) +
        ' — ' + count + ' ratings';
      var hint = (scope.hasDevice || scope.bound) ? '' : '(not linked on this device)';
      var input = pickerRow(els.exportAccounts, 'exp-acct-', i, label, hint);
      input.value = account;
      input.dataset.account = account;
    });
    els.exportAccounts.classList.remove('hidden');
  }

  function loadExportScopes() {
    var gen = ++exportScopesGen;
    return send({ type: 'qs2_listExportScopes' }).then(function (response) {
      if (gen !== exportScopesGen) return;
      if (response.ok) {
        renderExportScopes(response.scopes || response.accounts || response.exportScopes || []);
        return;
      }
      // Older worker without the listing message: fall back to status scopes.
      var status = state.status || {};
      var scopes = (status.scopes || []).map(function (s) {
        return {
          account: s.sid || s.account || '', count: s.stars || s.count || 0,
          hasDevice: !!(s.bound || s.hasDevice),
          usernameHint: s.username || s.usernameHint || s.name || ''
        };
      });
      if (!scopes.length && Array.isArray(status.accountsWithData)) {
        scopes = status.accountsWithData.map(function (a) {
          return {
            account: a.account || '', count: a.ratings || 0,
            hasDevice: !!a.bound, usernameHint: a.name || ''
          };
        });
      }
      renderExportScopes(scopes);
    });
  }

  function checkedExportAccounts() {
    if (els.exportAccounts.classList.contains('hidden')) return null;
    var out = [];
    var boxes = els.exportAccounts.querySelectorAll('input[type="checkbox"]');
    for (var i = 0; i < boxes.length; i++) {
      if (boxes[i].checked) out.push(boxes[i].dataset.account || '');
    }
    return out;
  }

  function exportRatings() {
    var selected = checkedExportAccounts();
    if (selected && !selected.length) {
      showResult(els.exportResult, false, 'Select at least one account to export.');
      return;
    }
    var doneExport = setBusy(els.exportButton, 'Preparing your file…');
    hide(els.exportResult);
    var message = { type: 'qs2_export' };
    if (selected) message.accounts = selected;
    send(message).then(function (response) {
      doneExport();
      if (!response.ok) {
        showResult(els.exportResult, false, plainError(response.error, 'Your ratings could not be exported.')); 
        return;
      }
      var text;
      try {
        if (typeof response.text === 'string') {
          text = response.text;
        } else if (response.data && typeof response.data === 'object') {
          text = JSON.stringify(response.data, null, 2);
        } else if (Array.isArray(response.accounts)) {
          text = JSON.stringify(response, null, 2);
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
      var skipped = typeof response.skippedNoTimestamp === 'number' ? response.skippedNoTimestamp : 0;
      if (skipped > 0) {
        // A backup that silently leaves ratings out is worse than a loud one.
        showResult(els.exportResult, false,
          'Exported to ' + filename + ', but ' + skipped + ' rating' + (skipped === 1 ? '' : 's') +
          ' without a timestamp were left out. Open Backloggd once so they get stamped, then export again.');
      } else {
        showResult(els.exportResult, true, 'Exported to ' + filename + '.');
      }
    });
  }

  function hideImportPicker() {
    pendingImport = null;
    els.importAccounts.classList.add('hidden');
    els.importAccountsRows.textContent = '';
  }

  function sendImport(gen, text, parsed, fileName, indexes) {
    els.importConfirm.disabled = true;
    return send({ type: 'qs2_import', text: text, accounts: indexes }).then(function (response) {
      if (gen !== importGen) return;
      els.importConfirm.disabled = false;
      els.importInput.value = '';
      hideImportPicker();
      if (!response.ok) {
        showResult(els.importResult, false, plainError(response.error, 'That file could not be imported.')); 
        return;
      }
      var groups = Array.isArray(parsed.value.accounts) ? parsed.value.accounts : [];
      var count = 0;
      (indexes || []).forEach(function (idx) {
        if (groups[idx]) count += groups[idx].ratings.length;
      });
      var message;
      if (typeof response.imported === 'number') {
        // Lead with what the worker actually applied: every record in the
        // file may have been skipped as older or invalid.
        message = 'Import finished: ' + response.imported + ' applied';
        if (typeof response.skipped === 'number' && response.skipped > 0) {
          message += ', ' + response.skipped + ' skipped (older or invalid)';
        }
        message += '. ' + count + ' record' + (count === 1 ? '' : 's') + ' in ' + fileName + '.';
      } else {
        message = 'Imported ' + count + ' rating' + (count === 1 ? '' : 's') + ' from ' + fileName + '.';
      }
      // Per-account outcomes are informational (warn-only): an unlinked
      // account is stored locally and syncs once connected.
      if (Array.isArray(response.groups)) {
        response.groups.forEach(function (group) {
          var label = group.account || '(local, no account)';
          message += ' ' + label + ' → ' + (group.linked ? 'linked (syncs)' : 'stored locally (connect to sync)') + '.';
        });
      }
      // Soft pre-check notes (loose envelope, tombstones): the import went
      // through, but the user should know what the worker will do with it.
      var preWarnings = parsed.warnings || [];
      if (preWarnings.length) message += ' Warnings: ' + preWarnings.join('; ') + '.';
      showResult(els.importResult, true, message);
      return loadStatus();
    });
  }

  function confirmImport() {
    if (!pendingImport) return;
    var indexes = checkedPickerIndexes(els.importAccountsRows);
    if (!indexes.length) {
      showResult(els.importResult, false, 'Select at least one account to import.');
      return;
    }
    sendImport(pendingImport.gen, pendingImport.text, pendingImport.parsed, pendingImport.fileName, indexes);
  }

  function importRatings() {
    var file = els.importInput.files && els.importInput.files[0];
    if (!file) return;
    // Generation guard: choosing file B while A is still importing (or while
    // A's picker is open) must not let A's late answer clobber B.
    var gen = ++importGen;
    hideImportPicker();
    hide(els.importResult);
    file.text().then(function (text) {
      if (gen !== importGen) return;
      var parsed = ExportCore.parse(text);
      if (!parsed.ok) {
        showResult(els.importResult, false, 'Invalid export file: ' + parsed.error);
        els.importInput.value = '';
        return;
      }
      var groups = Array.isArray(parsed.value.accounts) ? parsed.value.accounts : [];
      if (groups.length >= 2) {
        pendingImport = { gen: gen, text: text, parsed: parsed, fileName: file.name };
        els.importAccountsRows.textContent = '';
        groups.forEach(function (group, i) {
          var label = (group.account || '(local, no account)') + ' — ' + group.ratings.length + ' ratings';
          pickerRow(els.importAccountsRows, 'imp-acct-', i, label, '');
        });
        els.importAccounts.classList.remove('hidden');
        showResult(els.importResult, true, 'Choose which accounts in ' + file.name + ' to import.');
        return;
      }
      // One group (incl. every v1 file): import automatically, no picker.
      return sendImport(gen, text, parsed, file.name, [0]);
    }).catch(function (error) {
      if (gen !== importGen) return;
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
    if (els.verboseDebug) els.verboseDebug.addEventListener('change', function () {
      saveSettings({ verboseDebug: els.verboseDebug.checked });
    });
    if (els.copyDebug) els.copyDebug.addEventListener('click', copyDebugLog);
    els.shareRatings.addEventListener('change', function () {
      saveSettings({ shareEnabled: els.shareRatings.checked });
    });

    els.startChallenge.addEventListener('click', startChallenge);
    els.verifyChallenge.addEventListener('click', verifyChallenge);
    els.disconnect.addEventListener('click', disconnect);
    els.refreshStatus.addEventListener('click', function () {
      setRefreshBusy(true);
      var done = function () { setRefreshBusy(false); };
      loadStatus('qs2_checkSync').then(done, done);
    });
    els.exportButton.addEventListener('click', exportRatings);
    els.importInput.addEventListener('change', importRatings);
    els.importConfirm.addEventListener('click', confirmImport);
    [els.combineSrc, els.combineDst].forEach(function (sel) {
      sel.addEventListener('change', function () {
        if (previewPair && (els.combineSrc.value !== previewPair.srcSid || els.combineDst.value !== previewPair.dstSid)) {
          resetCombinePanel();
        }
      });
    });
    els.combinePreview.addEventListener('click', previewCombine);
    els.combineConfirm.addEventListener('click', confirmCombine);
    els.combineUnderstand.addEventListener('change', function () {
      els.combineConfirm.disabled = !els.combineUnderstand.checked;
    });
    els.claimCheckbox.addEventListener('change', function () {
      els.claimConfirm.disabled = !els.claimCheckbox.checked;
    });
    els.claimConfirm.addEventListener('click', claimAsNewAccount);
    els.deleteAllData.addEventListener('click', deleteAllRatings);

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
    // Live cross-surface sync: popup/worker writes must reach this open
    // page. Debounce bursts (one save writes several keys) into one reload
    // of the existing renderers.
    var pendingRefresh = null;
    if (chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener(function (changes, areaName) {
        if (areaName !== 'local' || !changes || !Object.keys(changes).length) return;
        if (pendingRefresh) clearTimeout(pendingRefresh);
        pendingRefresh = setTimeout(function () {
          pendingRefresh = null;
          loadSettings();
          loadStatus();
        }, 150);
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
