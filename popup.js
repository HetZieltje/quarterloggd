/* Quarterloggd - toolbar action popup.
 *
 * Same message protocol as the options page (see options.js header):
 * every request is { type, ...payload }, every response { ok, ... } or
 * { ok:false, error }. All extension communication goes through the service
 * worker; this popup never talks to the API and never reads chrome.storage.
 *
 * UI: a Local/Cloud switch. Cloud connects through the one-time challenge
 * (qs2_startChallenge -> token). Release 2.3.0 carrier: the user creates a
 * PUBLIC list on Backloggd titled exactly with the token; this popup then
 * runs the two-reader verify (options/connect-flow.js + background/
 * connect.js): pre-poll the Anubis-free turbo search (qs2_pollList),
 * verify (Read A, qs2_verify with carrier 'list_title'), and - when the
 * direct read is bot-blocked - the relayed PoW read (qs2_verifyPowBegin /
 * qs2_verifyPowSolve / qs2_verifyPowComplete). Pasting the token in the bio
 * stays available as a documented fallback (qs2_verify with the default bio
 * carrier, relayed the same way when blocked).
 *
 * The stored pending challenge (service worker) is the single source of
 * truth: a reopened popup resumes the flow, and a challenge re-issued by the
 * options page replaces the popup's copy.
 */
'use strict';

(function () {
  var USERNAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

  // Backloggd surfaces used by the connect flow. The per-user lists page is
  // verified to exist (profile nav links to it) and hosts the Create List
  // button. There is no global create-list URL (list creation sits behind
  // the profile name dropdown), so when the pending username is unknown the
  // fallback is the site home page.
  var LIST_NEW_URL = 'https://backloggd.com/';
  var SETTINGS_URL = 'https://backloggd.com/settings';

  function listsPageUrl(username) {
    return username
      ? 'https://backloggd.com/u/' + encodeURIComponent(username) + '/lists'
      : LIST_NEW_URL;
  }

  // The name we can build a per-user lists URL from, in priority order: the
  // typed field, the pending challenge, then the signed-in browser session.
  function wizardUsername() {
    var typed = els.username && els.username.value ? els.username.value.trim() : '';
    return typed || state.pendingUsername || sessionUsername() || '';
  }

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
    statusSub: $('pp-status-sub'),
    actions: $('pp-actions'),
    checkStatus: $('pp-check-status'),
    lastError: $('pp-last-error'),
    session: $('pp-session'),
    sessionRemembered: $('pp-session-remembered'),
    cleanup: $('pp-cleanup'),
    cleanupText: $('pp-cleanup-text'),
    cleanupLink: $('pp-cleanup-link'),
    cleanupDelete: $('pp-cleanup-delete'),
    shareRow: $('pp-share-row'),
    share: $('pp-share'),
    showOthers: $('pp-show-others'),
    disconnect: $('pp-disconnect'),
    wizard: $('pp-wizard'),
    stepUser: $('pp-step-user'),
    stepToken: $('pp-step-token'),
    autoFail: $('pp-auto-fail'),
    liveSpinner: $('pp-live-spinner'),
    connectStatus: $('pp-connect-status'),
    username: $('pp-username'),
    start: $('pp-start'),
    openSite: $('pp-open-site'),
    newlistLink: $('pp-newlist-link'),
    token: $('pp-token'),
    codeLine: $('pp-code-line'),
    copy: $('pp-copy'),
    retry: $('pp-retry'),
    expiry: $('pp-expiry'),
    profileLink: $('pp-profile-link'),
    verifyBio: $('pp-verify-bio'),
    restart: $('pp-restart'),
    openOptions: $('pp-open-options')
  };

  var state = {
    settings: { storageMode: 'local', showOthers: true, shareEnabled: true },
    status: null,
    pendingUsername: null,
    pendingToken: null,
    // Expiry of the popup's own pending copy: startChallenge knows it before
    // any status refresh has reported the stored challenge.
    pendingExpiresAt: 0,
    // True while the user is in the connect wizard in this popup lifetime
    // (an explicit Cloud click). A stored pending challenge still reopens the
    // wizard on a reopened popup: render falls through to showWizard for a
    // signed-in unbound Cloud session, so the flow resumes where it left off
    // instead of snapping back to the storage-mode page.
    wizardOpen: false,
    // Tokens the user explicitly discarded (Use a different account): a later
    // status refresh must not adopt the stored-but-abandoned challenge back.
    discarded: {},
    // Last wizard step that was visible; focus only moves on a step CHANGE
    // so background refreshes never steal the caret mid-edit.
    lastStep: null
  };

  // The connect run for the current token: idle | running | failed | success.
  // One run per token; a re-render never restarts a finished one silently.
  var run = { phase: 'idle', token: null, gen: 0, failText: '', failCode: '' };
  // The username prefill (active-tab detection) runs at most once per popup.
  var detectAttempted = false;

  // A claim confirm is a promise the connect run waits on. Every run
  // transition must settle it, or the run's tail stays pending forever and
  // blocks later runs on the same token (and leaves the retry button dead).
  function settleClaim(decision) {
    var resolve = run.claimResolve;
    if (!resolve) return;
    run.claimResolve = null;
    resolve(decision);
    els.retry.removeAttribute('data-tip');
    els.retry.textContent = 'Check';
  }

  /* ---------------------------------------------------------------- messaging */

  // A service worker that stays alive but never answers must not leave the
  // popup's buttons disabled forever: every request settles within this
  // window (a late real answer is ignored), so callers always recover.
  var SEND_TIMEOUT_MS = 30000;

  function send(message) {
    return new Promise(function (resolve) {
      var settled = false;
      var timer = null;
      function finish(response) {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(response);
      }
      timer = setTimeout(function () {
        finish({ ok: false, error: 'worker_down' });
      }, SEND_TIMEOUT_MS);
      if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
        finish({ ok: false, error: 'worker_down' });
        return;
      }
      try {
        chrome.runtime.sendMessage(message, function (response) {
          var lastError = chrome.runtime.lastError;
          if (lastError) {
            finish({ ok: false, error: 'worker_down' });
            return;
          }
          if (!response || typeof response !== 'object') {
            finish({ ok: false, error: 'worker_down' });
            return;
          }
          finish(response);
        });
      } catch (error) {
        finish({ ok: false, error: error.message || String(error) });
      }
    });
  }

  // Fire-and-forget wrapper: a stray rejection must never surface unhandled
  // (an unhandled rejection can kill later UI updates in the popup's short
  // lifetime). Chains that only refresh state or repaint get this.
  function guard(promise) {
    return promise.catch(function () {});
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

  // Relative "2 hours ago" wording, shared with the options page so the
  // popup and settings never disagree about how old a timestamp looks.
  function timeAgo(ts) {
    if (typeof ts !== 'number' || !ts) return 'never';
    var s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (s < 60) return 'just now';
    var m = Math.floor(s / 60);
    if (m < 60) return m + (m === 1 ? ' minute ago' : ' minutes ago');
    var h = Math.floor(m / 60);
    if (h < 24) return h + (h === 1 ? ' hour ago' : ' hours ago');
    var d = Math.floor(h / 24);
    return d + (d === 1 ? ' day ago' : ' days ago');
  }

  // A device row's account name. Newer worker builds send username explicitly
  // and use name for the computer; older ones put the username in name.
  function deviceUsername(device) {
    if (!device) return null;
    if (typeof device.username === 'string' && device.username) return device.username;
    if (device.computerName === undefined && typeof device.name === 'string' && device.name) return device.name;
    return null;
  }

  // Only storage the popup renders refreshes it. Debug logging writes
  // bgd_qs2_debuglog every 250 ms while verbose debug is on; reacting to that
  // would refresh, and sign server requests, in a loop.
  var WATCHED_STORAGE_KEYS = ['bgd_qs2_settings', 'bgd_qs2_pending_challenge', 'bgd_qs2_active_account', 'bgd_qs2_active_scope', 'bgd_qs2_session'];
  function isWatchedStorageKey(key) {
    if (WATCHED_STORAGE_KEYS.indexOf(key) >= 0) return true;
    return key.indexOf('bgd_qs2_dev_') === 0;
  }
  function hasWatchedStorageChange(changes) {
    var keys = Object.keys(changes || {});
    for (var i = 0; i < keys.length; i++) if (isWatchedStorageKey(keys[i])) return true;
    return false;
  }

  function boundUser() {
    var status = state.status || {};
    if (status.device && status.device.username) return status.device.username;
    if (status.devices && status.devices.length) {
      var first = deviceUsername(status.devices[0]);
      if (first) return first;
    }
    // Legacy/hybrid worker that only reports the documented boundUser field.
    if (typeof status.boundUser === 'string' && status.boundUser) return status.boundUser;
    return null;
  }

  // Error wording lives in options/error-copy.js, shared with options.js.
  // Unknown codes fall back to a plain sentence and never print the raw code.
  function friendly(error, retryAfterSeconds, opts) {
    var copy = self.BGDQSErrors;
    return copy ? copy.friendly(error, retryAfterSeconds, opts) : null;
  }

  function isDiscarded(token) {
    return !!(token && state.discarded[token]);
  }

  /* ----------------------------------------------------------------- session */

  // Session status line (2.4.0): mirrors the browser's Backloggd session
  // against the account whose device binding currently drives sync
  // (status.session + status.activeAccount from qs2_getStatus). Unknown
  // session (never reported, or an older service worker) renders nothing:
  // the plain status line above stays exactly what it was before this
  // feature. A missing activeAccount (hybrid build) is unknown too - and a
  // signed-in session without a reported username is never guessed at.
  // Device username for an opaque scope sid: labels prefer the device
  // record's username; the sid itself is never shown as a name.
  function deviceUsernameForAccount(status, account) {
    var devices = status && Array.isArray(status.devices) ? status.devices : [];
    for (var i = 0; i < devices.length; i++) {
      var device = devices[i] || {};
      if (device.account === account) return deviceUsername(device);
    }
    return null;
  }

  function sessionLine(status) {
    if (!status || typeof status !== 'object') return null;
    var session = status.session;
    if (!session || typeof session !== 'object' ||
        typeof session.signedIn !== 'boolean') return null;
    var username = typeof session.username === 'string' ? session.username : '';
    if (session.signedIn === false) return 'Signed out of Backloggd. Sync is paused.';
    if (!username) return null;
    if (status.activeAccount === undefined) return null;
    if (status.activeAccount === username) return 'Syncing as ' + username + '.';
    if (deviceUsernameForAccount(status, status.activeAccount) === username) {
      return 'Syncing as ' + username + '.';
    }
    return 'Signed in as ' + username + '. Set up sync to start syncing.';
  }

  // The newest time the given account's ratings changed on this computer,
  // read from the status the worker already built (accountsWithData first,
  // then scopes). Matches by account scope or display name. 0 when the
  // status carries no timestamp for the account.
  function lastUpdatedForAccount(status, account, username) {
    status = status || {};
    var sources = [
      { arr: status.accountsWithData, keys: ['account', 'name'] },
      { arr: status.scopes, keys: ['sid', 'usernameHint'] },
    ];
    for (var i = 0; i < sources.length; i++) {
      var arr = Array.isArray(sources[i].arr) ? sources[i].arr : [];
      for (var j = 0; j < arr.length; j++) {
        var entry = arr[j];
        if (!entry) continue;
        for (var k = 0; k < sources[i].keys.length; k++) {
          var val = entry[sources[i].keys[k]];
          if ((account && val === account) || (username && val === username)) {
            if (Number.isFinite(entry.lastUpdated) && entry.lastUpdated > 0) return entry.lastUpdated;
          }
        }
      }
    }
    return 0;
  }

  // Accounts with a device binding remembered on this browser (bindings
  // survive sign-out). Only records carrying their account scope count;
  // duplicates collapse. The display username is shown when the record has
  // one (the scope is URI-encoded), else the scope. The account driving sync
  // now is excluded: it is the current line's subject, not a remembered one.
  // Empty list -> no line.
  function rememberedAccounts(status, exclude) {
    var devices = status && Array.isArray(status.devices) ? status.devices : [];
    var seen = {};
    var out = [];
    devices.forEach(function (device) {
      var account = device && typeof device.account === 'string' ? device.account : '';
      if (!account || seen[account]) return;
      seen[account] = true;
      var display = deviceUsername(device) || account;
      if (exclude && (display === exclude || account === exclude)) return;
      out.push({ name: display, lastUpdated: lastUpdatedForAccount(status, account, display) });
    });
    return out;
  }

  // The signed-in username the browser last reported, or null. Only a
  // positively reported name counts; a nameless or unknown session is null
  // (never guessed at).
  function sessionUsername() {
    var session = state.status && state.status.session;
    if (!session || typeof session !== 'object' || session.signedIn !== true) return null;
    var username = typeof session.username === 'string' ? session.username : '';
    return USERNAME_RE.test(username) ? username : null;
  }

  function sessionKnown() {
    var session = state.status && state.status.session;
    return !!(session && typeof session === 'object' && typeof session.signedIn === 'boolean');
  }

  function signedOutNow() {
    var session = state.status && state.status.session;
    return !!(sessionKnown() && session.signedIn === false);
  }

  function anyBinding() {
    var status = state.status || {};
    return !!(Array.isArray(status.devices) && status.devices.length);
  }

  // The account whose device binding drives sync right now. Known session:
  // the session user only while activeAccount matches it, else null (another
  // account's remembered binding must not masquerade as the session's).
  // Unknown session (never reported, or an older service worker): legacy
  // boundUser(), so every pre-2.4.0 behavior is preserved.
  function sessionConnectedUser() {
    var status = state.status || {};
    if (!sessionKnown()) return boundUser();
    if (status.session.signedIn !== true) return null;
    var username = sessionUsername();
    if (!username) return null;
    if (status.activeAccount === undefined) return boundUser(); // hybrid build
    if (status.activeAccount === username) return username;
    return deviceUsernameForAccount(status, status.activeAccount) === username ? username : null;
  }

  // The 2.4.1 scenario: the browser session names an account that has no
  // device binding (or whose binding is not driving sync). The popup must
  // offer the connect flow for THAT account instead of another account's
  // connected view.
  function namedUnboundSession() {
    return sessionKnown() && !signedOutNow() && !!sessionUsername() &&
      !sessionConnectedUser();
  }

  // Both lines live inside #pp-main, so the wizard (which hides main) hides
  // them with it; a later render() refreshes them before main shows again.
  function renderSessionLine() {
    // Every session line is sync phrasing ("Syncing as", "connect to sync",
    // "sync paused"); in Local mode nothing syncs, so the plain status line
    // ("switch to Cloud to sync") is the whole story there.
    if (currentMode() !== 'cloud') {
      els.session.classList.add('hidden');
      els.sessionRemembered.classList.add('hidden');
      return;
    }
    var line = sessionLine(state.status);
    // The main status line or the secondary line already carries the same
    // sentence in the common connected case; only add information the user
    // cannot see above, never repeat the account name a second time.
    var mainText = els.status.textContent || '';
    var subText = (els.statusSub && els.statusSub.textContent) || '';
    if (line && (mainText.indexOf(line) === 0 || subText.indexOf(line) === 0)) line = null;
    els.session.textContent = line || '';
    els.session.classList.toggle('hidden', !line);
    var signedOut = !!(line && state.status && state.status.session &&
      state.status.session.signedIn === false);
    var remembered = signedOut ? rememberedAccounts(state.status, boundUser()) : [];
    var rememberedParts = remembered.map(function (r) {
      return r.lastUpdated ? r.name + ' (' + timeAgo(r.lastUpdated) + ')' : r.name;
    });
    els.sessionRemembered.textContent =
      rememberedParts.length ? 'Also saved on this computer: ' + rememberedParts.join(', ') : '';
    els.sessionRemembered.classList.toggle('hidden', !remembered.length);
  }

  /* ------------------------------------------------------------------ render */

  function currentMode() {
    return state.settings && state.settings.storageMode === 'sync' ? 'cloud' : 'local';
  }

  // The open wizard IS the Cloud flow (storageMode stays local until verify
  // succeeds), so it highlights Cloud even when another account is bound.
  function renderModeControl() {
    var visualMode = state.wizardOpen ? 'cloud' : currentMode();
    els.modeLocal.classList.toggle('on', visualMode === 'local');
    els.modeCloud.classList.toggle('on', visualMode === 'cloud');
    els.modeLocal.setAttribute('aria-pressed', visualMode === 'local' ? 'true' : 'false');
    els.modeCloud.setAttribute('aria-pressed', visualMode === 'cloud' ? 'true' : 'false');
  }

  function setStep(name) {
    var changed = state.lastStep !== name;
    state.lastStep = name;
    els.stepToken.classList.toggle('hidden', name !== 'token');
    els.stepUser.classList.toggle('hidden', name !== 'user');
    if (!changed) return;
    if (name === 'user') {
      els.openSite.classList.toggle('hidden', !!els.username.value);
      if (els.username.value) els.start.focus();
      else els.username.focus();
      // The reported browser session prefills the wizard without a tab
      // round-trip: the service worker already knows who is signed in.
      if (!detectAttempted && !els.username.value) {
        var sessionName = sessionUsername();
        if (sessionName) {
          els.username.value = sessionName;
          els.openSite.classList.toggle('hidden', !!els.username.value);
        }
      }
      // One silent detection attempt per popup lifetime: the active Backloggd
      // tab can prefill the username (bgd_qs_get_username, content script).
      if (!detectAttempted && !els.username.value) {
        detectAttempted = true;
        prefillUsername().then(function (detected) {
          if (detected) {
            els.openSite.classList.toggle('hidden', !!els.username.value);
            if (document.activeElement === els.username) els.start.focus();
          }
        });
      }
    } else if (name === 'token') {
      // Read the code with the step change, then leave it for Copy.
      if (els.codeLine) els.codeLine.focus();
    }
  }

  // The wizard step depends on whether a challenge is pending. The pending
  // challenge lives in storage (the service worker clears it on verify,
  // disconnect, or replacement), so a reopened popup resumes exactly where
  // the user left off instead of dropping the token they already placed.
  function showWizard() {
    els.main.classList.add('hidden');
    els.wizard.classList.remove('hidden');
    els.disconnect.classList.add('hidden');
    var pending = (state.status && state.status.pending) || null;
    var mine = pending && pending.token === state.pendingToken ? pending : null;
    var expiresAt = (mine && mine.expiresAt) || state.pendingExpiresAt;
    if (state.pendingToken && expiresAt && Date.now() > expiresAt) {
      // Expired: neither carrier can use it; a fresh Start replaces it.
      state.pendingToken = null;
      state.pendingUsername = null;
      state.pendingExpiresAt = 0;
      showMsg(false, 'The code expired. Get a new code.');
    }
    if (state.pendingToken) {
      showTokenStep(pending);
      return;
    }
    showUserStep();
  }

  function setLiveStatus(text, busy) {
    els.connectStatus.textContent = text;
    els.liveSpinner.classList.toggle('hidden', !busy);
  }

  function showTokenStep(pending) {
    var token = state.pendingToken || '';
    var mine = pending && pending.token === token ? pending : null;
    els.token.textContent = token;
    // The popup's own copy of the username/expiry is authoritative right
    // after Start, before any status refresh has reported the challenge.
    els.newlistLink.href = listsPageUrl(state.pendingUsername || (mine && mine.username) || wizardUsername());
    els.profileLink.href = SETTINGS_URL;
    var expiresAt = (mine && mine.expiresAt) || state.pendingExpiresAt;
    els.expiry.textContent = expiresAt
      ? 'This code expires ' + formatTime(expiresAt) + ' (single use).'
      : 'This code works once and expires after 15 minutes.';
    els.copy.disabled = !token;
    setStep('token');
    // Resume or start the automatic list check exactly once per token:
    // re-renders (loadAll after saves) must not restart a finished or
    // in-flight run behind the user's back. The guards are token-scoped so a
    // freshly adopted token always gets its own run.
    if (run.phase === 'running' && run.token === token) return;
    if ((run.phase === 'failed' || run.phase === 'success') && run.token === token) {
      if (run.phase === 'failed') renderRunFailure();
      return;
    }
    startListRun(token);
  }

  function showUserStep() {
    setStep('user');
  }

  /* ------------------------------------------------- connect runs (2.3.0) */

  function onRunStatus(stage, info) {
    if (run.phase !== 'running') return;
    var flow = self.BGDQSConnectFlow;
    setLiveStatus(flow ? flow.statusText(stage, info) : 'Working...', true);
  }

  function beginRun(kind, token) {
    settleClaim(false); // a takeover/new run releases any old claim wait first
    run.token = token;
    run.phase = 'running';
    run.gen += 1;
    var myGen = run.gen;
    run.failText = '';
    run.failCode = '';
    els.retry.classList.add('hidden');
    if (run.controller.degraded()) {
      // Build mismatch (background/connect.js not loaded): say why the
      // automatic polling/relay is unavailable instead of failing silently.
      els.autoFail.textContent = 'Automatic checking is not available in this version. Create the list, then press Check below.';
      els.autoFail.classList.remove('hidden');
    } else {
      els.autoFail.classList.add('hidden');
    }
    setLiveStatus('Checking Backloggd...', true);
    var promise = kind === 'bio'
      ? run.controller.runBio(token)
      : run.controller.runList(token);
    promise.then(function (res) {
      if (myGen !== run.gen || run.token !== token || run.phase !== 'running') return; // superseded
      if (res && res.ok) onRunSuccess(res, kind);
      else onRunFailure(res, kind);
    }).catch(function () {
      // The controller never rejects; belt and braces so a stray throw can
      // never kill the wizard as an unhandled rejection. Same superseded
      // guard as the success path: a late rejection from an old run is not
      // this run's failure.
      if (myGen !== run.gen || run.token !== token || run.phase !== 'running') return;
      onRunFailure({ error: 'verify_failed' }, kind);
    });
  }

  function startListRun(token) {
    if (!token || (run.phase === 'running' && run.token === token)) return;
    beginRun('list', token);
  }

  function startBioRun(token) {
    if (!token) return;
    if (run.phase === 'running' && run.token === token) {
      // The user explicitly chose the bio fallback: it takes over from
      // the automatic list check instead of being silently dropped.
      run.controller.cancel();
    }
    beginRun('bio', token);
  }

  function onRunFailure(res, kind) {
    run.phase = 'failed';
    var code = res && res.error ? String(res.error) : 'verify_failed';
    run.failCode = code;
    run.failText = friendly(code, res && res.retryAfterSeconds,
      { carrier: kind === 'bio' ? 'bio' : 'list', hasToken: true })
      || 'The check could not finish. Try again, or use a different account.';
    renderRunFailure();
    // Refresh the adopted state: another surface (options page) may have
    // replaced the challenge while this run was failing.
    loadAll();
  }

  function renderRunFailure() {
    if (run.phase !== 'failed') return;
    els.autoFail.textContent = run.failText;
    els.autoFail.classList.remove('hidden');
    var flow = self.BGDQSConnectFlow;
    var retryable = !(flow && flow.isTerminalError && flow.isTerminalError(run.failCode));
    // rate_limited is terminal for issuing new codes, but the existing token
    // stays valid: keep the Check button while it is still live, as the copy
    // says, instead of hiding the only way to use that token.
    if (!retryable && run.failCode === 'rate_limited' && state.pendingToken &&
        !(state.pendingExpiresAt && Date.now() > state.pendingExpiresAt)) {
      retryable = true;
    }
    els.retry.classList.toggle('hidden', !retryable);
    els.retry.textContent = 'Check';
    setLiveStatus('The check stopped. Press Check to try again.', false);
  }

  function onRunSuccess(res, kind) {
    run.phase = 'success';
    var username = (res && res.username) || state.pendingUsername || '';
    // The challenge code doubles as the list slug; keep it for the cleanup link
    // before the pending state is cleared.
    var code = run.token || state.pendingToken || (res && res.token) || '';
    state.pendingToken = null;
    state.pendingUsername = null;
    state.pendingExpiresAt = 0;
    state.wizardOpen = false;
    setLiveStatus('', false);
    // One post-connect message, not two: the cleanup block carries the account
    // name, the deep link to the list and the delete action.
    showCleanup(kind, username, code);
    if (els.cleanupLink) els.cleanupLink.focus();
    send({ type: 'qs2_setSettings', patch: { storageMode: 'sync' } }).then(function (setRes) {
      if (!setRes.ok) {
        var text = friendly(setRes.error) || 'Sync could not be turned on. Try again.';
        showMsg(false, 'Sync is set up for ' + username + ', but sync could not be turned on. ' + text);
      }
      return loadAll();
    }).catch(function () {
      // The connect already succeeded; nothing to undo. A broken response
      // channel (a sleeping worker that never answered the settings write)
      // must not leave the popup showing the pre-connect view: refresh
      // anyway so the status line names the new account. run14 caught the
      // pre-hardening shape: the status line stayed on the local-mode text
      // for the whole 8 s window because loadAll only ran in the .then.
      loadAll();
    });
  }

  // Post-success hint: the carrier has served its purpose and can be removed
  // (deep link included). Session-scoped: it reappears only after a connect
  // in this popup lifetime.
  function showCleanup(kind, username, code) {
    var slug = (code || '').toLowerCase();
    if (kind === 'bio') {
      els.cleanupText.textContent = 'Sync is on for ' + username + '. You can remove the code from your profile now.';
      els.cleanupLink.textContent = 'Open profile settings';
      els.cleanupLink.href = SETTINGS_URL;
      els.cleanupLink.classList.remove('hidden');
      els.cleanupDelete.classList.add('hidden');
    } else {
      els.cleanupText.textContent = 'Sync is on for ' + username + '. You can delete the list now.';
      // The delete button is the only action now; the deep link is redundant.
      els.cleanupLink.classList.add('hidden');
      els.cleanupDelete.classList.toggle('hidden', !slug);
      els.cleanupDelete.dataset.slug = slug;
      els.cleanupDelete.dataset.username = username || '';
    }
    els.cleanup.classList.remove('hidden');
  }

  // Delete the code list from the signed-in Backloggd account. The content
  // script on the active Backloggd tab reads the edit page's delete form (action
  // plus CSRF token) and posts the delete, so the popup never needs cookies.
  // One delete attempt at a time: a late tab answer must not repaint over a
  // newer attempt, and the timeout only re-enables the button once.
  var deleteGen = 0;
  // Content-script codes for the delete-list action: the user gets a plain
  // sentence and the code never prints.
  function deleteListErrorText(code) {
    var c = String(code || '');
    if (c === 'form_not_found' || c === 'missing_slug') return 'The list could not be found. Delete it from its edit page.';
    return 'The list could not be deleted. Delete it on the edit page.';
  }
  function deleteCodeList(slug, username) {
    if (!slug) return;
    var my = ++deleteGen;
    var settled = false;
    els.cleanupDelete.disabled = true;
    els.cleanupDelete.textContent = 'Deleting...';
    var timer = setTimeout(function () {
      if (settled || my !== deleteGen) return;
      settled = true;
      els.cleanupDelete.disabled = false;
      els.cleanupDelete.textContent = 'Delete list';
    }, 8000);
    function finish(ok, text) {
      if (settled || my !== deleteGen) return; // late answer from a stale attempt
      settled = true;
      clearTimeout(timer);
      els.cleanupDelete.disabled = false;
      if (ok) {
        els.cleanupText.textContent = 'List deleted.';
        els.cleanupLink.classList.add('hidden');
        els.cleanupDelete.classList.add('hidden');
      } else {
        els.cleanupDelete.textContent = 'Delete list';
        els.cleanupText.textContent = text || 'The list could not be deleted. Delete it on the edit page.';
      }
    }
    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
      var tab = tabs && tabs[0];
      if (!tab || typeof tab.id !== 'number') { finish(false); return; }
      try {
        chrome.tabs.sendMessage(tab.id, { type: 'bgd_qs_delete_list', slug: slug, username: username }, function (res) {
          if (chrome.runtime.lastError) { finish(false); return; }
          finish(res && res.ok, res && res.error ? deleteListErrorText(res.error) : '');
        });
      } catch (_) { finish(false); }
    });
  }

  // Ask the active tab's content script for the signed-in username so the
  // user does not have to type it. Resolves with the username or null; the
  // field stays editable because detection is best effort and silent when the
  // active tab is not backloggd.com.
  function prefillUsername() {
    if (els.username.value) return Promise.resolve(null);
    return new Promise(function (resolve) {
      var done = false;
      // Resolves with the detected name only when it actually filled the
      // field: a late answer must not move focus while the user is typing.
      var finish = function (username) {
        if (done) return;
        done = true;
        if (username && !els.username.value) {
          els.username.value = username;
          resolve(username);
          return;
        }
        resolve(null);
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

  // Keep the switch's ARIA state in step with its checked state: a stored
  // preference can differ from the unchecked HTML default after a render.
  function syncSwitchAria(control) {
    control.setAttribute('aria-checked', control.checked ? 'true' : 'false');
  }

  function render() {
    var mode = currentMode();
    var user = boundUser();
    renderModeControl();

    els.share.checked = state.settings.shareEnabled !== false;
    els.showOthers.checked = state.settings.showOthers !== false;
    syncSwitchAria(els.share);
    syncSwitchAria(els.showOthers);
    var isConnected = mode === 'cloud' && !!(sessionConnectedUser() || (anyBinding() && !namedUnboundSession()));
    // Sharing and the sync actions only exist while sync is chosen and set up.
    els.shareRow.classList.toggle('hidden', !isConnected);
    els.share.disabled = !isConnected;
    if (els.actions) els.actions.classList.toggle('hidden', !isConnected);

    if (isConnected) {
      els.main.classList.remove('hidden');
      els.wizard.classList.add('hidden');
      var activeSid = state.status && state.status.device && state.status.device.account;
      var connected = sessionConnectedUser() || user;
      // The account's own last-change time when the worker reports one, else
      // the global last pull, shown as relative age like the options page.
      var lastUpdated = lastUpdatedForAccount(state.status, activeSid, connected) ||
        (state.status && state.status.lastPullAt) || 0;
      // One line carries the whole fact: who is syncing and when the ratings
      // last changed. The label says "ratings last changed" on purpose so it
      // never reads as a last-sync stamp; the sync time is not shown here.
      if (signedOutNow()) {
        els.status.textContent = 'Not syncing yet.';
      } else {
        var who = connected ? 'Syncing as ' + connected + '. ' : '';
        els.status.textContent = who + (lastUpdated ? 'Ratings last changed ' + timeAgo(lastUpdated) + '.' : 'Synced.');
      }
      if (els.statusSub) {
        els.statusSub.textContent = '';
        els.statusSub.classList.add('hidden');
      }
      els.disconnect.classList.remove('hidden');
    } else if (mode === 'local' && !state.wizardOpen) {
      els.main.classList.remove('hidden');
      els.wizard.classList.add('hidden');
      els.status.textContent = 'Your ratings are saved on this computer.';
      if (els.statusSub) {
        els.statusSub.textContent = user ? 'Signed up as ' + user + '. Sync is off.' : '';
        els.statusSub.classList.toggle('hidden', !user);
      }
      // Sync is off in local mode, so there is nothing to turn off here;
      // the sync actions and the remembered account are managed in settings.
      els.disconnect.classList.add('hidden');
      if (els.actions) els.actions.classList.add('hidden');
    } else {
      // Cloud mode without a connected session account: the wizard drives.
      // For a signed-in account with no binding it opens automatically (and
      // prefills that account); a signed-out or unknown session keeps the
      // legacy Cloud-click behavior.
      showWizard();
    }
    // Compact last-sync-error line: print plain sync copy, never a raw code.
    var lastError = state.status && state.status.lastError;
    if (lastError) {
      var explained = self.BGDQSErrors && self.BGDQSErrors.explainError
        ? self.BGDQSErrors.explainError(lastError)
        : null;
      els.lastError.textContent = (explained && explained[0])
        || friendly(lastError)
        || 'Sync could not finish. Press Check sync status to try again.';
    } else {
      els.lastError.textContent = '';
    }
    els.lastError.classList.toggle('hidden', !lastError || mode !== 'cloud');
    renderSessionLine();
  }

  // Loading generation: overlapping refreshes (initial load, share save, run
  // failure, disconnect) can answer out of order. Only the newest one may
  // apply - an older status response would revert a just-saved toggle or
  // re-adopt a superseded pending token.
  var loadGen = 0;

  function loadAll() {
    var gen = ++loadGen;
    return Promise.all([send({ type: 'qs2_getSettings' }), send({ type: 'qs2_getStatus' })])
      .then(function (results) {
        if (gen !== loadGen) return; // a newer refresh owns the state
        var settingsOk = !!(results[0] && results[0].ok);
        var statusOk = !!(results[1] && results[1].ok);
        if (settingsOk) state.settings = results[0].settings || results[0];
        if (statusOk) {
          state.status = results[1].status || results[1];
          adoptPending();
        } else {
          // A worker that did not answer is not a connected state: never
          // paint a stale status as current.
          state.status = null;
        }
        render();
        if (settingsOk && statusOk) {
          if (state.loadFailed) { state.loadFailed = false; clearMsg(); }
          return;
        }
        state.loadFailed = true;
        var err = settingsOk ? results[1].error : results[0].error;
        showMsg(false, friendly(err) || 'Could not check your sync status. Try again.');
      })
      .catch(function () {
        // Every caller treats this as a fire-and-forget refresh; a stray
        // throw must not surface as an unhandled rejection (which would
        // kill later UI updates in the popup's short lifetime).
      });
  }

  // The service worker's stored challenge is the single source of truth.
  // Adopt it whenever it diverges from the popup's copy and no run is in
  // flight: another surface (the options page, a newer popup) may have
  // re-issued the challenge, and verifying a token the worker no longer
  // holds would fail with no_pending_challenge. Discarded tokens are never
  // re-adopted.
  function adoptPending() {
    var pending = (state.status && state.status.pending) || null;
    if (run.controller && run.controller.isActive()) return;
    var expired = !!(pending && pending.token && pending.expiresAt &&
      Date.now() > pending.expiresAt);
    if (pending && pending.token && !isDiscarded(pending.token) && !expired) {
      if (state.pendingToken !== pending.token) {
        state.pendingToken = pending.token;
        state.pendingExpiresAt = 0; // never carry the old token's expiry over
        run.phase = 'idle';
        run.token = null;
      }
      if (!state.pendingUsername) state.pendingUsername = pending.username || null;
      if (pending.expiresAt) state.pendingExpiresAt = pending.expiresAt;
      return;
    }
    if (expired && state.pendingToken === pending.token) {
      showMsg(false, 'The code expired. Get a new code.');
    }
    if (state.pendingToken) {
      state.pendingToken = null;
      state.pendingUsername = null;
      state.pendingExpiresAt = 0;
    }
  }

  /* --------------------------------------------------------------------- mode */

  function cancelRun() {
    settleClaim(false); // unwind a claim wait before the controller is cancelled
    if (run.controller) run.controller.cancel();
    run.phase = 'idle';
    run.token = null;
  }

  function applyMode(mode) {
    // Cloud opens the connect wizard whenever no binding drives sync for the
    // reported session: a signed-in unbound account, or legacy unbound. A
    // signed-out browser with remembered bindings keeps the main view (sync
    // is merely paused); Cloud click there re-affirms the mode as before.
    if (mode === 'sync' && !sessionConnectedUser() &&
        !(signedOutNow() && anyBinding())) {
      clearMsg();
      state.wizardOpen = true;
      // Persist the Cloud choice at once. The engine stays unbound until the
      // code verifies, but the mode must survive closing and reopening the
      // popup, or the next open snaps back to Local in the middle of setup.
      state.settings.storageMode = 'sync';
      renderModeControl();
      guard(send({ type: 'qs2_setSettings', patch: { storageMode: 'sync' } }).then(function (response) {
        if (response && response.ok && response.settings) state.settings = response.settings;
        else if (response && !response.ok) {
          showMsg(false, friendly(response.error) || 'Could not change where your ratings live. Try again.');
          // The worker is still local: undo the optimistic Cloud paint and
          // reload the truth instead of leaving the wizard open in a mode the
          // worker never accepted.
          state.wizardOpen = false;
          return loadAll();
        }
      }));
      if (run.controller && run.controller.isActive()) {
        showWizard();
        return;
      }
      // Read the stored challenge fresh from the service worker: the popup's
      // cached status can be older than the last startChallenge (issued by
      // the options page). A still-valid, non-discarded token is reused - the
      // server rate-limits challenge issuance per hour - while an expired
      // (or missing) one is dropped. A failed run is NOT silently restarted:
      // the token step keeps its Try again button.
      var statusGen = ++loadGen;
      guard(send({ type: 'qs2_getStatus' }).then(function (st) {
        if (statusGen !== loadGen) return; // a newer refresh owns the state
        // The user may have clicked Local while this read was in flight: do
        // not reopen the wizard or start a verify run against that choice.
        if (state.settings.storageMode !== 'sync' || !state.wizardOpen) return;
        if (st && st.ok) state.status = st.status || st;
        adoptPending();
        showWizard();
      }));
      return;
    }
    if (mode === 'local') {
      loadGen++; // drop any in-flight Cloud continuation
      // An explicit Local click paints the Local surface before the settings
      // round-trip. It deliberately does NOT discard the stored challenge: the
      // code lives in the service worker until it verifies, expires, or is
      // replaced, so switching back to Cloud resumes the same code instead of
      // restarting the flow. Only "Use a different account" discards one.
      state.wizardOpen = false;
      state.pendingToken = null;
      state.pendingUsername = null;
      state.pendingExpiresAt = 0;
      cancelRun();
      state.settings.storageMode = 'local';
      render();
    }
    guard(send({ type: 'qs2_setSettings', patch: { storageMode: mode } }).then(function (response) {
      if (!response.ok) {
        var text = friendly(response.error) || 'Could not change where your ratings live. Try again.';
        showMsg(false, text);
        return loadAll();
      }
      if (response.settings) state.settings = response.settings;
      else state.settings.storageMode = mode;
      // The status line directly below the mode buttons already states the
      // new mode's fact, so a success banner here would only repeat it.
      clearMsg();
      return loadAll();
    }));
  }

  /* ------------------------------------------------------------------ connect */

  function startChallenge() {
    if (els.start.disabled) return; // Enter key must not bypass the in-flight guard
    var username = els.username.value.trim();
    if (!USERNAME_RE.test(username)) {
      showMsg(false, 'Type your Backloggd username. Use letters, numbers, underscore or hyphen.');
      return;
    }
    els.start.disabled = true;
    // A status refresh already in flight must not clear this fresh challenge.
    loadGen++;
    guard(send({ type: 'qs2_startChallenge', username: username }).then(function (response) {
      els.start.disabled = false;
      if (!response.ok) {
        var text = friendly(response.error, response.retryAfterSeconds)
          || 'Could not get a code. Try again.';
        showMsg(false, text);
        return;
      }
      var challenge = response.challenge || response;
      state.pendingUsername = username;
      state.pendingToken = challenge.token || '';
      state.pendingExpiresAt = Number(challenge.expiresAt) || 0;
      delete state.discarded[state.pendingToken];
      run.phase = 'idle';
      run.token = null;
      clearMsg();
      showWizard();
    }));
  }

  // Back to the username step: the popup drops its copy of the pending
  // token and records the discard so a status refresh cannot adopt the
  // abandoned challenge back; the next Start overwrites the stored one
  // (last writer wins) and the abandoned one simply expires unused.
  function restartWizard() {
    cancelRun();
    if (state.pendingToken) state.discarded[state.pendingToken] = true;
    state.pendingToken = null;
    state.pendingUsername = null;
    state.pendingExpiresAt = 0;
    clearMsg();
    showWizard();
  }

  function copyToken() {
    var text = state.pendingToken || els.token.textContent || '';
    if (!text) return;
    var done = function () {
      showMsg(true, 'Code copied. Paste it as the title of a new public list.');
    };
    var fail = function () {
      // Fallback for clipboard API restrictions: select the text and try the
      // legacy copy command once.
      try {
        var range = document.createRange();
        range.selectNodeContents(els.token);
        var selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        var copied = false;
        try { copied = !!document.execCommand('copy'); } catch (_) { copied = false; }
        showMsg(copied, copied
          ? 'Code copied.'
          : 'Copy manually: the code is selected. Press Ctrl+C.');
      } catch (_) {
        showMsg(false, 'Could not copy. Select the code and press Ctrl+C.');
      }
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
    els.disconnect.textContent = 'Turn off sync';
    els.disconnect.setAttribute('data-tip', 'Keeps the ratings saved on this computer; only stops this computer syncing.');
    if (els.msg.textContent.indexOf('Press Turn off sync again') === 0) clearMsg();
  }
  function disconnect() {
    if (!disconnectArmed) {
      disconnectArmed = true;
      els.disconnect.textContent = 'Turn off sync';
      els.disconnect.setAttribute('data-tip', 'Press Turn off sync once more to turn sync off on this computer.');
      showMsg(false, 'Press Turn off sync again to turn sync off on this computer.');
      disarmTimer = setTimeout(disarmDisconnect, 5000);
      return;
    }
    disarmDisconnect();
    guard(send({ type: 'qs2_disconnect' }).then(function (response) {
      if (!response.ok) {
        var text = friendly(response.error) || 'Sync could not be turned off. Try again.';
        showMsg(false, text);
        return;
      }
      state.settings.storageMode = 'local';
      state.status = null;
      state.wizardOpen = false;
      state.discarded = {};
      state.pendingToken = null;
      state.pendingUsername = null;
      state.pendingExpiresAt = 0;
      cancelRun();
      els.cleanup.classList.add('hidden');
      showMsg(true, 'Sync is turned off on this computer.');
      return loadAll();
    }));
  }

  /* ---------------------------------------------------------------- settings */

  function saveSetting(patch, successText, opts) {
    return guard(send({ type: 'qs2_setSettings', patch: patch }).then(function (response) {
      if (!response.ok) {
        var text = friendly(response.error) || 'Could not save. Try again.';
        showMsg(false, opts && opts.keptLocally
          ? 'Saved on this computer. The server has not accepted it yet. It will try again.'
          : text);
        return loadAll();
      }
      if (response.settings) state.settings = response.settings;
      if (successText) showMsg(true, successText);
      return loadAll();
    }));
  }

  /* -------------------------------------------------------------------- init */

  function init() {
    els.version.textContent = manifestVersion();

    // The connect run controller: QS2Connect (background/connect.js) drives
    // the two-reader verify when this build ships it; without it the controller
    // degrades to a single direct verify (the UI says so). If even the flow
    // module itself is missing, a minimal inline fallback keeps the popup
    // alive (plain verifies, no statuses, no relay).
    run.controller = self.BGDQSConnectFlow
      ? self.BGDQSConnectFlow.createController({
        send: send,
        connectApi: self.QS2Connect || null,
        onStatus: onRunStatus,
        // Inline claim confirm (native confirm would close the popup): the
        // retry button becomes the explicit "Claim as new account" choice
        // and the connect run waits for that click.
        confirmClaim: function () {
          return new Promise(function (resolve) {
            run.claimResolve = resolve;
            els.autoFail.textContent = 'That username is already linked to a different account. ' +
              'Claim it as a new account? The old account keeps its ratings. This computer starts fresh under that name.';
            els.autoFail.classList.remove('hidden');
            els.retry.textContent = 'Claim as new account';
            els.retry.setAttribute('data-tip', 'Starts fresh under this username. The old account keeps its ratings.');
            els.retry.classList.remove('hidden');
            setLiveStatus('Waiting for your claim decision...', false);
          });
        }
      })
      : (function () {
        function direct(message, via) {
          return send(message).then(function (r) {
            return r && r.ok
              ? { ok: true, username: r.username, via: via }
              : { ok: false, error: (r && r.error) || 'verify_failed' };
          });
        }
        return {
          runList: function (token) { return direct({ type: 'qs2_verify', token: token, carrier: 'list_title' }, 'read_a'); },
          runBio: function (token) { return direct({ type: 'qs2_verify', token: token }, 'bio'); },
          cancel: function () {},
          isActive: function () { return false; },
          degraded: function () { return true; }
        };
      })();

    els.modeLocal.addEventListener('click', function () { applyMode('local'); });
    els.modeCloud.addEventListener('click', function () { applyMode('sync'); });
    els.start.addEventListener('click', startChallenge);
    els.username.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') startChallenge();
    });
    els.openSite.addEventListener('click', function () {
      try { chrome.tabs.create({ url: listsPageUrl(wizardUsername()) }); } catch (_) { /* popup closing */ }
    });
    els.copy.addEventListener('click', copyToken);
    els.retry.addEventListener('click', function () {
      if (run.claimResolve) {
        var resolve = run.claimResolve;
        run.claimResolve = null;
        resolve(true);
        els.retry.setAttribute('data-tip', 'Starts fresh with this username and keeps the old account unchanged.');
        return;
      }
      if (run.phase === 'running') return;
      startListRun(state.pendingToken || '');
    });
    els.verifyBio.addEventListener('click', function () {
      startBioRun(state.pendingToken || '');
    });
    els.restart.addEventListener('click', restartWizard);
    els.disconnect.addEventListener('click', disconnect);
    els.cleanupDelete.addEventListener('click', function () {
      deleteCodeList(els.cleanupDelete.dataset.slug || '', els.cleanupDelete.dataset.username || '');
    });
    els.share.addEventListener('change', function () {
      syncSwitchAria(els.share);
      saveSetting({ shareEnabled: els.share.checked },
        els.share.checked ? 'Other players can see your ratings.' : 'Other players cannot see your ratings.',
        { keptLocally: true });
    });
    [els.share, els.showOthers].forEach(function (control) {
      control.addEventListener('keydown', function (event) {
        if (event.key === 'Enter') {
          event.preventDefault();
          control.checked = !control.checked;
          control.dispatchEvent(new Event('change'));
        }
      });
      syncSwitchAria(control);
    });
    if (els.checkStatus) els.checkStatus.addEventListener('click', function () {
      if (state.checkStatusBusy) return;
      state.checkStatusBusy = true;
      els.checkStatus.setAttribute('aria-busy', 'true');
      els.checkStatus.setAttribute('aria-disabled', 'true');
      els.checkStatus.style.minWidth = els.checkStatus.offsetWidth + 'px';
      els.checkStatus.textContent = 'Checking...';
      var beforePullAt = state.status && state.status.lastPullAt;
      var beforeError = state.status && state.status.lastError;
      guard(send({ type: 'qs2_checkSync' }).then(function (response) {
        state.checkStatusBusy = false;
        els.checkStatus.removeAttribute('aria-busy');
        els.checkStatus.removeAttribute('aria-disabled');
        els.checkStatus.textContent = 'Check sync status';
        els.checkStatus.style.minWidth = '';
        if (!response || !response.ok) {
          showMsg(false, friendly(response && response.error) || 'Could not check the server. Try again.');
          els.checkStatus.focus();
          return;
        }
        state.status = response.status || response;
        adoptPending();
        render();
        var afterStatus = state.status || {};
        var afterError = afterStatus.lastError;
        var afterPullAt = afterStatus.lastPullAt;
        if (afterError) {
          showMsg(false, 'Sync check finished, but sync still has a problem.');
        } else if (afterPullAt && afterPullAt !== beforePullAt) {
          showMsg(true, 'Sync check finished. Latest ratings are updated.');
        } else if (beforeError) {
          showMsg(true, 'Sync check finished. The earlier problem is cleared.');
        } else {
          showMsg(true, 'Sync check finished. No new ratings were found.');
        }
        els.checkStatus.focus();
      }));
    });
    els.showOthers.addEventListener('change', function () {
      syncSwitchAria(els.showOthers);
      saveSetting({ showOthers: els.showOthers.checked },
        els.showOthers.checked ? 'Showing other players ratings.' : 'Not showing other players ratings.');
    });
    els.openOptions.addEventListener('click', function () {
      if (chrome.runtime.openOptionsPage) chrome.runtime.openOptionsPage();
    });

    loadAll();
    // Live cross-surface sync: options-page changes must reach an open
    // popup without a reopen. Debounce bursts from one save into one
    // loadAll; its generation guard drops staleness.
    var pendingRefresh = null;
    if (chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener(function (changes, areaName) {
        if (areaName !== 'local' || !hasWatchedStorageChange(changes)) return;
        if (pendingRefresh) clearTimeout(pendingRefresh);
        pendingRefresh = setTimeout(function () { pendingRefresh = null; loadAll(); }, 150);
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
