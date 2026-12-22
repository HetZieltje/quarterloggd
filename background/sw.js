// Service worker: top-level listeners and the options/status message
// router (ARCHITECTURE.md sections 4, 5.1 and 8).
//
// The router protocol is binding for the options page (built by another agent):
//   qs2_getSettings, qs2_setSettings {patch}, qs2_getStatus,
//   qs2_startChallenge {username}, qs2_verify {token, carrier?},
//   qs2_disconnect, qs2_revokeDevice {deviceId}, qs2_export {accounts?},
//   qs2_import {text, accounts?}, qs2_listExportScopes,
//   qs2_deleteAllRatings, qs2_deleteAccountRatings {account},
//   qs2_forgetScope {account},
//   qs2_getProfileRatings {username},
//   qs2_pollList {token}, qs2_verifyPowBegin {token, carrier?},
//   qs2_verifyPowSolve {randomData, difficulty},
//   qs2_verifyPowComplete {token, carrier?, pow},
//   qs2_checkSync, qs2_deleteCloudAccount, qs2_getDebugLog,
//   claimNewAccount (optional flag on bind-capable verify requests)
// Every response is {ok, error?}; an unknown type is
// {ok:false, error:'unknown_type'}. qs2_getProfileRatings answers
// {ok:true, ratings, cached?, disabled?, notShared?}.
//
// Content-script-only message (v2.4.0 session-follow):
//   bgd_qs2_session {signedIn, username} - the Backloggd page's sign-in state
// after a scan. Only senders with sender.tab are accepted; the username is
// normalized to /^[A-Za-z0-9_-]{1,32}$/ (anything else -> null). Stored via
// store.setSession and re-arms the sync engine. Response {ok:true}.
//
// Plain script (no bundler): the factory below is exported to Node for unit
// tests; the bootstrap at the bottom only runs inside the real service worker.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory; return; }
  root.__QS2CreateRouter = factory;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createRouterFactory(deps) {
  'use strict';

  const store = deps.store;
  const identity = deps.identity;
  const engine = deps.engine;
  const chromeApi = deps.chrome;
  const fetchJson = deps.fetchJson;
  const fetchImpl = deps.fetchImpl;
  // Release 2.3.0: the PoW solver and the connect state machine are injected
  // (the bootstrap passes the importScripts globals; tests pass the modules).
  const powApi = deps.pow || globalThis.QS2Pow || null;
  const connectApi = deps.connect || globalThis.QS2Connect || null;
  // Device disconnect/revoke live in
  // devices.js, built by createDevices(deps) with this router's own
  // store/engine references (the same injection shape as QS2Connect above):
  // the bootstrap passes the importScripts handler set as deps.devices,
  // and under Node the module is reached through require.
  const devices = (function () {
    if (deps.devices && typeof deps.devices.disconnect === 'function') return deps.devices;
    const mod = deps.devicesModule || globalThis.QS2Devices ||
      (typeof require === 'function' ? require('./devices.js') : null);
    return mod && typeof mod.createDevices === 'function'
      ? mod.createDevices({ store: store, engine: engine, apiError: apiError })
      : null;
  })();
  const now = deps.now || function () { return Date.now(); };

  // Router catch pass-through: a thrown error may carry a structured code the
  // options pages already explain (identity/indexeddb storage failures, the
  // fetchJson network classes, quota exhaustion). Only those codes reach the
  // caller and lastError; everything else stays internal_error so arbitrary
  // exception text never crosses the message boundary. Codes are taken from
  // err.code, or from the message's "code: detail" / bare-code head - never
  // the detail tail.
  const SAFE_ERROR_PREFIXES = ['identity_', 'indexeddb_', 'fetch_'];
  const SAFE_ERROR_CODES = {
    storage_quota_exceeded: true,
    scope_invalid_identity: true,
    invalid_account: true,
    fetch_unavailable: true,
  };
  // fetchJson surfaces raw fetch rejections (TypeError), abort/timeout
  // DOMExceptions and unexpected throws; tag its failures so the catch can
  // classify them without mislabeling a TypeError thrown elsewhere.
  const rawFetchJson = fetchJson;
  const taggedFetchJson = rawFetchJson
    ? function (serverUrl, path, opts) {
        return Promise.resolve()
          .then(function () { return rawFetchJson(serverUrl, path, opts); })
          .catch(function (err) {
            if (err && typeof err === 'object') {
              try { err.qsFetchError = true; } catch (_) {}
            }
            throw err;
          });
      }
    : rawFetchJson;
  function fetchErrorCode(err) {
    const name = String(err && err.name || '');
    if (name === 'AbortError' || name === 'TimeoutError') return 'fetch_timeout';
    if (err instanceof TypeError) return 'fetch_rejected';
    return 'fetch_failed';
  }
  // engine.signedRequest reaches fetchJson through the engine's own reference,
  // so its fetch failures arrive untagged; mark them the same way for the
  // router's own signed calls (the share push and bind housekeeping).
  const rawSignedRequest = engine && typeof engine.signedRequest === 'function'
    ? engine.signedRequest.bind(engine)
    : null;
  function signedRequestTagged() {
    const args = arguments;
    return Promise.resolve()
      .then(function () { return rawSignedRequest.apply(null, args); })
      .catch(function (err) {
        if (err && typeof err === 'object') {
          try { err.qsFetchError = true; } catch (_) {}
        }
        throw err;
      });
  }
  function safeErrorCode(err) {
    if (!err) return null;
    let code = typeof err.code === 'string' && err.code ? err.code : null;
    if (!code) {
      const msg = String(err.message || '');
      const head = msg.split(':', 1)[0].trim();
      code = head || null;
    }
    if (!code) return null;
    for (const p of SAFE_ERROR_PREFIXES) {
      if (code.indexOf(p) === 0) return code;
    }
    if (SAFE_ERROR_CODES[code]) return code;
    if (err.qsFetchError) return fetchErrorCode(err);
    return null;
  }

  // Registry bootstrap gate: a promise (or thunk returning one) settling once
  // adoption/repair finishes. The router awaits it before dispatch so a
  // message can never observe a half-built registry; unit rigs omit it.
  const registryReadyDep = deps.registryReady;
  function whenRegistryReady() {
    let p = null;
    try {
      p = typeof registryReadyDep === 'function' ? registryReadyDep() : registryReadyDep;
    } catch (_) { return Promise.resolve(); }
    return Promise.resolve(p).catch(function () { return null; });
  }

  // The Backloggd origin used by the verify homepage scrape and the pre-poll
  // reads. The pre-poll stays anonymous; the verify scrape sends the browser's
  // backloggd.com cookies to the site itself (host_permissions) and only the
  // page's public numeric user id is ever parsed out and sent to the sync server.
  const BACKLOGGD_ORIGIN = 'https://backloggd.com';
  const TOKEN_RE = /^BQDQS-[0-9A-HJKMNP-TV-Z]{8}$/;

  const PROFILE_CACHE_POSITIVE_MS = 5 * 60 * 1000;
  const PROFILE_CACHE_NEGATIVE_MS = 60 * 1000;
  // Bounded in-memory caches, mirrored into chrome.storage.session below so a
  // killed MV3 worker restarts warm instead of re-reading every page username.
  const PROFILE_CACHE_MAX = 200;
  const QUEUE_CAP = 5000;
  const profileCache = new Map();

  // chrome.storage.session mirror. MV3 workers are killed and restarted often
  // and the in-memory Maps above die with each restart; without a mirror every
  // restart forces a full network re-read of every username on the page, which
  // is what burned the anonymous read budget in under a minute. Session storage
  // is cleared when the browser closes (the right lifetime for a cache) and the
  // FIFO caps bound what is mirrored.
  const PROFILE_SESSION_PREFIX = 'qs2_pcache_';
  const PROFILE_IDS_SESSION_PREFIX = 'qs2_pids_';
  let profileCacheHydrated = null;
  let profileIdsHydrated = null;

  function sessionAvailable() {
    return typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session;
  }

  function sessionSet(prefix, key, value) {
    if (!sessionAvailable()) return;
    try {
      const obj = {};
      obj[prefix + key] = value;
      const p = chrome.storage.session.set(obj);
      if (p && p.catch) p.catch(function () {});
    } catch (_) { /* best-effort mirror */ }
  }

  function sessionRemove(prefix, key) {
    if (!sessionAvailable()) return;
    try {
      const p = chrome.storage.session.remove(prefix + key);
      if (p && p.catch) p.catch(function () {});
    } catch (_) { /* best-effort mirror */ }
  }

  // Read the mirrored ratings cache back into the in-memory Map once per worker
  // lifetime. Expired entries are dropped; a key a live read already populated
  // this lifetime is left untouched so the fresher value wins. Oldest-first so
  // the FIFO cap evicts the oldest.
  function hydrateProfileCache() {
    if (profileCacheHydrated) return profileCacheHydrated;
    profileCacheHydrated = (async function () {
      if (!sessionAvailable()) return;
      try {
        const all = await chrome.storage.session.get(null);
        const t = now();
        const entries = [];
        for (const k in all) {
          if (k.indexOf(PROFILE_SESSION_PREFIX) !== 0) continue;
          const v = all[k];
          if (!v || typeof v !== 'object') continue;
          if (!(t - v.at < v.ttl)) continue;
          entries.push([k.slice(PROFILE_SESSION_PREFIX.length), v]);
        }
        entries.sort(function (a, b) { return a[1].at - b[1].at; });
        for (let i = 0; i < entries.length; i++) {
          const key = entries[i][0];
          if (profileCache.has(key)) continue;
          profileCache.set(key, entries[i][1]);
          if (profileCache.size > PROFILE_CACHE_MAX) {
            profileCache.delete(profileCache.keys().next().value);
          }
        }
      } catch (_) { /* best-effort hydrate */ }
    })();
    return profileCacheHydrated;
  }

  // FIFO-capped insert: Map iteration is insertion order, so the oldest
  // entry (cached or touched earliest) is evicted first. Re-setting an
  // existing key keeps its position - acceptable for a 5-minute TTL cache.
  // Every insert is mirrored to session storage and every eviction un-mirrors,
  // so a restarted worker finds the cache instead of re-reading the page.
  function cachePut(key, value) {
    profileCache.set(key, value);
    sessionSet(PROFILE_SESSION_PREFIX, key, value);
    if (profileCache.size > PROFILE_CACHE_MAX) {
      const oldest = profileCache.keys().next().value;
      profileCache.delete(oldest);
      sessionRemove(PROFILE_SESSION_PREFIX, oldest);
    }
  }
  // Username-to-ID hints are revalidated by a real request and mirrored to
  // session storage so a restarted worker keeps resolving a known username to
  // its user id (the ratings cache is keyed on that id, so losing the hint
  // would miss the cache and force a re-read). Capped and short-lived: a
  // renamed user frees the name for a new owner, so the mapping is only
  // trusted briefly before it is revalidated by a real request.
  const PROFILE_IDS_MAX = PROFILE_CACHE_MAX;
  const PROFILE_ID_TTL_MS = 60 * 1000;
  const profileIds = new Map();
  function rememberProfileId(key, id) {
    const entry = { id: id, at: now() };
    profileIds.set(key, entry);
    sessionSet(PROFILE_IDS_SESSION_PREFIX, key, entry);
    if (profileIds.size > PROFILE_IDS_MAX) {
      const oldest = profileIds.keys().next().value;
      profileIds.delete(oldest);
      sessionRemove(PROFILE_IDS_SESSION_PREFIX, oldest);
    }
  }
  function trustedProfileId(key) {
    const entry = profileIds.get(key);
    if (!entry || now() - entry.at >= PROFILE_ID_TTL_MS) return null;
    return entry.id;
  }

  // Read the mirrored username-to-id hints back into the in-memory Map once per
  // worker lifetime, dropping expired hints.
  function hydrateProfileIds() {
    if (profileIdsHydrated) return profileIdsHydrated;
    profileIdsHydrated = (async function () {
      if (!sessionAvailable()) return;
      try {
        const all = await chrome.storage.session.get(null);
        const t = now();
        for (const k in all) {
          if (k.indexOf(PROFILE_IDS_SESSION_PREFIX) !== 0) continue;
          const v = all[k];
          if (!v || typeof v !== 'object') continue;
          if (!(t - v.at < PROFILE_ID_TTL_MS)) continue;
          const key = k.slice(PROFILE_IDS_SESSION_PREFIX.length);
          if (profileIds.has(key)) continue;
          profileIds.set(key, { id: v.id, at: v.at });
          if (profileIds.size > PROFILE_IDS_MAX) {
            profileIds.delete(profileIds.keys().next().value);
          }
        }
      } catch (_) { /* best-effort hydrate */ }
    })();
    return profileIdsHydrated;
  }

  // Kick both hydrations off as early as the worker wake allows; the profile
  // read awaits the same memoized promises before consulting the cache.
  hydrateProfileCache();
  hydrateProfileIds();

  function http(serverUrl, path, opts) {
    return taggedFetchJson(serverUrl, path, Object.assign({ fetchImpl: fetchImpl }, opts || {}));
  }

  function apiError(res, fallback) {
    if (res && res.json && typeof res.json.error === 'string') return res.json.error;
    if (res && res.status) return 'http_' + res.status;
    return fallback;
  }

  // The share toggle and the signed profile read must address the SAME
  // device the drain pushes with: the canonical scope id (getActiveScope,
  // falling back to the legacy active-account pointer), never the legacy
  // pointer alone - a renamed account or a forked u:<id> sid stores its
  // device under devKey(sid), which the encoded-username pointer misses.
  async function getActiveBoundTarget() {
    let account = null;
    if (typeof store.getActiveScope === 'function') {
      try { account = await store.getActiveScope(); } catch (_) { account = null; }
    }
    if (!account) account = await store.getActiveAccount();
    if (!account) return { account: null, device: null };
    let device = await store.getDevice(account);
    if (!device && typeof store.listDevices === 'function') {
      const devices = await store.listDevices();
      const matches = devices.filter(function (d) {
        return d.account === account || d.username === account || d.username === decodeScopeLabel(account);
      });
      if (matches.length === 1) device = matches[0];
    }
    return { account: account, device: device };
  }
  async function getActiveBoundDevice() {
    return (await getActiveBoundTarget()).device;
  }

  // The share toggle mutates server state, so it must address the SAME device
  // the sync engine would push with: the session-eligible device whenever a
  // session is reported, the active-scope pointer only in legacy mode. The
  // active pointer alone can name another account's device in a
  // session-follow/multi-account install, patching the wrong share flag.
  async function resolveShareDevice() {
    try {
      if (engine && typeof engine.eligibleDevices === 'function') {
        const resolved = await engine.eligibleDevices();
        if (resolved && resolved.legacy) return getActiveBoundDevice();
        if (resolved && Array.isArray(resolved.devices) && resolved.devices.length === 1) return resolved.devices[0];
        return null; // session mode without exactly one eligible device
      }
    } catch (_) { /* fall through to the legacy pointer */ }
    return getActiveBoundDevice();
  }

  async function getSettings() {
    return { ok: true, settings: await store.getSettings() };
  }

  async function setSettings(msg) {
    const patch = msg && msg.patch;
    if (!patch || typeof patch !== 'object') return { ok: false, error: 'invalid_patch' };
    if (patch.storageMode !== undefined && patch.storageMode !== 'local' && patch.storageMode !== 'sync') {
      return { ok: false, error: 'invalid_storage_mode' };
    }
    if (patch.showOthers !== undefined && typeof patch.showOthers !== 'boolean') {
      return { ok: false, error: 'invalid_show_others' };
    }
    if (patch.shareEnabled !== undefined && typeof patch.shareEnabled !== 'boolean') {
      return { ok: false, error: 'invalid_share_enabled' };
    }
    if (patch.verboseDebug !== undefined && typeof patch.verboseDebug !== 'boolean') {
      return { ok: false, error: 'invalid_verbose_debug' };
    }
    const before = await store.getSettings();
    const settings = await store.updateSettings(patch);
    if (before.storageMode !== settings.storageMode) {
      if (settings.storageMode === 'sync') await engine.enableSync();
      else engine.disableSync();
    }
    // Sharing is server state too: push it when this install is bound.
    if (patch.shareEnabled !== undefined && patch.shareEnabled !== before.shareEnabled) {
      if (settings.storageMode !== 'sync') {
        await store.setSharePushPending(true);
      } else {
        const device = await resolveShareDevice();
        if (!device) {
          await store.setSharePushPending(true);
          return { ok: true, settings: settings };
        }
        let res;
        try {
          res = await signedRequestTagged(device, 'PATCH', '/v1/me', { shareEnabled: settings.shareEnabled });
        } catch (err) {
          // A thrown network error or timeout is a failed push too: without
          // the pending flag the next reconcile adopts the server's old value.
          const error = safeErrorCode(err) || 'share_push_failed';
          await store.setSharePushPending(true);
          await store.setLastError(error);
          return { ok: false, error: error };
        }
        if (!res.ok) {
          // Remember the failed push: the next pull alarm re-pushes the
          // local value instead of adopting the server's stale one.
          const error = apiError(res, 'share_push_failed');
          await store.setSharePushPending(true);
          await store.setLastError(error);
          return { ok: false, error: error };
        }
        await store.setSharePushPending(false);
      }
    }
    return { ok: true, settings: settings };
  }

  async function getStatus(msg) {
    const status = await engine.status();
    // The options page can ride the status call for the server device list so
    // the Computers list never depends on a second round trip that can fail
    // silently. Off by default; only the options page asks for it.
    if (msg && msg.withServerDevices) {
      try {
        const sr = await listServerDevices();
        status.serverDevices = sr && sr.ok ? sr.devices : [];
        status.serverLookup = sr && sr.ok ? 'ok' : ((sr && sr.error) || 'failed');
        status.serverLookupErrors = sr && sr.ok ? (sr.errors || []) : [];
      } catch (_) {
        status.serverDevices = [];
        status.serverLookup = 'failed';
        status.serverLookupErrors = [];
      }
    }
    // Accounts holding local rating capture (bound or local-only) for the
    // options delete list; additive, so older pages ignore it. A storage read
    // failure is recorded on the status instead of being swallowed into an
    // empty list that reads as "no devices bound".
    let storageError = null;
    try {
      status.accountsWithData = await store.listAccountsWithData();
    } catch (err) {
      status.accountsWithData = [];
      storageError = 'listAccountsWithData: ' + (err && err.message || err);
    }
    try { status.scopes = typeof store.listScopes === 'function' ? await store.listScopes() : []; }
    catch (err) {
      status.scopes = [];
      storageError = 'listScopes: ' + (err && err.message || err);
    }
    if (storageError) status.storageError = storageError;
    return { ok: true, status: status };
  }

  async function checkSync() {
    // "Check sync status again": a real read-side check. engine.pull() fetches
    // the latest server state and self-guards (local mode, signed out, or
    // unbound all skip safely), so "Last synced" and the ratings reflect the
    // server; then return the fresh status exactly like qs2_getStatus does.
    try { await engine.pull(); } catch (_) { /* pull failures surface via status.lastError */ }
    // The pull can re-queue local-newer edits without scheduling a push
    // (mergeRecord queues them under the account lock only); kick the drain so
    // those edits actually go out, matching what bgd_qs2_pullnow does.
    engine.scheduleDrain(0);
    return await getStatus();
  }

  async function startChallenge(msg) { dbg('connect.start', { username: msg && msg.username });
    await powStateReady;
    const username = msg && msg.username;
    if (!identity.validateUsername(username)) return { ok: false, error: 'invalid_username' };
    const settings = await store.getSettings();
    const serverUrl = settings.serverUrl;
    const kp = await identity.getKeypair();
    // Reuse the existing device credential only when the registry guards
    // (alias + indexes + live device + freshness + conflict check) all
    // agree; otherwise mint fresh. The decision is recorded on the pending
    // record so a later audit can see why this deviceId was chosen.
    let reuseDecision = null;
    if (typeof store.pickReuseDevice === 'function') {
      try { reuseDecision = await store.pickReuseDevice(username, serverUrl); } catch (_) { reuseDecision = null; }
    }
    const deviceId = reuseDecision && reuseDecision.reuse && reuseDecision.deviceId
      ? reuseDecision.deviceId : identity.newDeviceId();
    const res = await http(serverUrl, '/v1/challenge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: username, pubkeyJwk: kp.publicJwk }),
    });
    if (!res.ok) {
      return {
        ok: false,
        error: apiError(res, 'challenge_failed'),
        retryAfterSeconds: res.json && typeof res.json.retryAfterSeconds === 'number'
          ? res.json.retryAfterSeconds
          : undefined,
      };
    }
    const token = res.json && res.json.token;
    if (typeof token !== 'string' || !token) return { ok: false, error: 'invalid_challenge_response' };
    const createdAt = now();
    const serverExpiry = Number(res.json && res.json.expiresAt);
    const expiresAt = Number.isFinite(serverExpiry) && serverExpiry > 0
      ? serverExpiry : createdAt + 15 * 60 * 1000;
    // Under the pending lock: a concurrent bind/unbind must not interleave
    // with storing the new challenge (an old verify could clear it otherwise).
    await store.withPendingLock(async function () {
      // This bearer token is single-use and bounded by the challenge TTL.
      await store.setPending({
        token: token,
        username: username,
        deviceId: deviceId,
        serverUrl: serverUrl,
        expiresAt: expiresAt,
        createdAt: createdAt,
        deviceSource: reuseDecision && reuseDecision.reuse ? 'reuse' : 'fresh',
        reuseSid: reuseDecision && reuseDecision.reuse ? (reuseDecision.sid || null) : null,
        reuseUserId: reuseDecision && reuseDecision.reuse ? (reuseDecision.userId || null) : null,
        reuseReason: reuseDecision ? reuseDecision.reason : 'no_alias',
      });
      await store.remove('bgd_qs2_issued_pow');
      issuedPow = null;
    });
    return {
      ok: true,
      token: token,
      expiresAt: expiresAt,
      fallbackKey: !!kp.fallback,
      keyStorage: identity.getKeyStorageKind ? identity.getKeyStorageKind() : null,
    };
  }

  // Shared gate for the verify-shaped calls: the pending challenge must be
  // present, match the token and be unexpired.
  async function loadPendingForVerify(token) {
    if (!token || token.length > 64) return { error: 'invalid_token' };
    const pending = await store.getPending();
    if (!pending || pending.token !== token) return { error: 'no_pending_challenge' };
    if (pending.expiresAt && now() > pending.expiresAt) return { error: 'challenge_expired' };
    return { pending: pending };
  }

  // Backloggd homepage scrape (verify flow): while signed in, the widget-bar
  // button #quick-access-toggle carries the account's numeric site user id in
  // a plain HTML user_id attribute (e.g. user_id="1121379"). The fetch runs in
  // the worker with the browser's backloggd.com cookies (host_permissions) and
  // only the numeric public id is ever sent to the sync server - never a cookie
  // or session value. Signed out or button missing -> null, never a guess.
  function validSiteUserId(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
      ? value : null;
  }
  function parseSiteUserIdFromHome(html) {
    if (typeof html !== 'string' || !html) return null;
    const tags = html.match(/<[a-z][^>]*>/gi) || [];
    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i];
      if (!/(?:^|\s)id\s*=\s*(?:"quick-access-toggle"|'quick-access-toggle'|quick-access-toggle(?=[\s/>]))/i.test(tag)) {
        continue;
      }
      const m = /(?:^|\s)user_id\s*=\s*(?:"([^"]*)"|'([^']*)'|([0-9]+))/i.exec(tag);
      if (!m) continue;
      const raw = m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : m[3]);
      if (!/^[1-9]\d{0,15}$/.test(raw)) continue;
      const n = Number(raw);
      if (Number.isSafeInteger(n)) return n;
    }
    return null;
  }
  // The signed-in account's own name, from the nav "My Profile" link
  // (/u/<name>) in the same homepage HTML. The widget id above belongs to
  // whoever is signed in, which is not necessarily the username typed into
  // the wizard, so the two are resolved together.
  function parseSignedInUsernameFromHome(html) {
    if (typeof html !== 'string' || !html) return null;
    const anchors = html.match(/<a\b[^>]*>[\s\S]*?<\/a>/gi) || [];
    for (let i = 0; i < anchors.length; i++) {
      const anchor = anchors[i];
      const open = /^<a\b[^>]*>/i.exec(anchor);
      if (!open) continue;
      const label = anchor.slice(open[0].length)
        .replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
      if (label !== 'My Profile') continue;
      const href = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(open[0]);
      if (!href) continue;
      const raw = href[1] !== undefined ? href[1] : (href[2] !== undefined ? href[2] : href[3]);
      const m = /\/u\/([^/?#]+)/.exec(raw || '');
      if (!m) continue;
      try { return decodeURIComponent(m[1]); } catch (_) { return m[1]; }
    }
    return null;
  }
  // Returns {value, username, unavailable}: unavailable distinguishes a
  // fetch/HTTP failure (an existing account may reuse its persisted id) from a
  // loaded homepage whose button is absent (signed out -> field omitted).
  async function scrapeSiteUserId() {
    if (!fetchImpl) return { value: null, username: null, unavailable: true };
    try {
      const res = await fetchImpl(BACKLOGGD_ORIGIN + '/', {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
        headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
      });
      if (!res || !res.ok) return { value: null, username: null, unavailable: true };
      const html = await res.text();
      return {
        value: parseSiteUserIdFromHome(html),
        username: parseSignedInUsernameFromHome(html),
        unavailable: false,
      };
    } catch (_) {
      return { value: null, username: null, unavailable: true };
    }
  }
  async function accountForUsername(username) {
    if (!username || !store.getScopeByName) return null;
    try {
      const entry = await store.getScopeByName(username);
      return entry && typeof entry.sid === 'string' && entry.sid ? entry.sid : null;
    } catch (_) {
      return null;
    }
  }
  // The numeric Backloggd site user id for a verify-shaped call: the
  // signed-in homepage scrape, but only when the nav says the signed-in
  // account is the one being verified (the wizard username is free text, so
  // otherwise a challenge for B would be signed with A's id). Only when the
  // fetch/HTTP read failed may the id stored for pending.username's own scope
  // stand in; a loaded signed-out page never reuses a stale id. /v1/verify and
  // the relayed PoW pair must resolve it identically or the server sees a null
  // anchor on one of them.
  async function resolveVerifySiteUserId(pending) {
    const pendingName = pending && typeof pending.username === 'string' ? pending.username : '';
    const knownAccount = await accountForUsername(pendingName);
    const scrape = await scrapeSiteUserId();
    const sameAccount = !!pendingName && !!scrape.username &&
      scrape.username.toLowerCase() === pendingName.toLowerCase();
    let siteUserId = sameAccount ? scrape.value : null;
    if (siteUserId === null && scrape.unavailable && knownAccount) {
      try { siteUserId = await store.getSiteUserId(knownAccount); } catch (_) { siteUserId = null; }
    }
    return validSiteUserId(siteUserId);
  }

  // The verify canonical is signed with the CHALLENGE keypair - the same
  // proof for /v1/verify and the /v1/verify-pow pair (release 2.3.0). The
  // optional siteUserId line is included only when the resolved scrape
  // supplied one, so every verify-shaped caller passes the same resolution
  // and the PoW pair cannot drift from /v1/verify.
  async function signVerifyBody(token, pending, siteUserId, carrier, claimNewAccount) {
    const kp = await identity.getKeypair();
    const settings = await store.getSettings();
    const serverUrl = pending.serverUrl || settings.serverUrl;
    const normalizedSiteUserId = validSiteUserId(siteUserId);
    // The bound canonical covers carrier and claimNewAccount, the two
    // destructive body fields, so the signature the server rebuilds matches
    // for every carrier and claim shape. carrier defaults to 'bio' exactly as
    // the server's gateVerify defaults an omitted body carrier.
    const canonical = identity.canonicalVerify(Object.assign({
      token: token,
      deviceId: pending.deviceId,
      serverOrigin: serverUrl,
      carrier: carrier === undefined || carrier === null ? 'bio' : carrier,
      claimNewAccount: claimNewAccount === true,
    }, normalizedSiteUserId !== null ? { siteUserId: normalizedSiteUserId } : {}));
    const signature = await identity.signCanonical(kp.privateKey, canonical);
    const base = { token: token, deviceId: pending.deviceId, signature: signature };
    if (normalizedSiteUserId !== null) base.siteUserId = normalizedSiteUserId;
    return {
      base: base,
      serverUrl: serverUrl,
      settings: settings,
    };
  }

  // Post-bind housekeeping shared by every successful verify path: commit the
  // registry bind batch, apply the sharing preference, and arm sync.
  async function adoptBinding(verified, pending, settings, siteUserId) {
    const username = verified.username;
    const userId = verified.userId;
    const publicId = verified.publicId === undefined ? null : verified.publicId;
    const device = { deviceId: pending.deviceId, serverUrl: pending.serverUrl };
    const verifiedInput = { userId: userId, publicId: publicId, username: username };
    // The verify round-trip is long: a newer challenge or a disconnect may
    // have replaced/cleared the pending record meanwhile. Claim the binding
    // under the pending lock, re-checking that THIS challenge is still the
    // stored one, so an old verify can neither consume a newer challenge nor
    // resurrect a disconnected device. Lock order is pending > registry:
    // planBind/commitBind take no lock and run inside this section, so the
    // registry lock is never nested.
    const claimed = await store.withPendingLock(async function () {
      const current = await store.getPending();
      if (!current || current.token !== pending.token || current.deviceId !== pending.deviceId) {
        return { error: 'challenge_superseded' };
      }
      let peek = null;
      try {
        peek = await store.planBind({ verified: verifiedInput, device: device });
      } catch (err) {
        if (err && err.message === 'scope_invalid_identity') {
          return { error: 'scope_invalid_identity' };
        }
        throw err;
      }
      const committed = await store.withRegistryLock(async function () {
        const again = await store.getPending();
        if (!again || again.token !== pending.token || again.deviceId !== pending.deviceId) {
          return null;
        }
        const fresh = await store.planBind({ verified: verifiedInput, device: device });
        return store.commitBind(fresh);
      });
      if (!committed) return { error: 'challenge_superseded' };
      return { sid: committed.sid };
    });
    if (claimed.error) return { ok: false, error: claimed.error };
    const account = claimed.sid;
    const normalizedSiteUserId = validSiteUserId(siteUserId);
    if (normalizedSiteUserId !== null) {
      // Per-account anchor metadata: best-effort so a storage hiccup can never
      // turn a consumed one-time verify into an apparent failure.
      try { await store.setSiteUserId(account, normalizedSiteUserId); } catch (_) {}
    }
    // Apply this install's sharing preference at bind time: the server
    // defaults to shared, and a user who turned sharing off before
    // connecting must not be shared until they say so. Best-effort - a
    // failed push is retried by the alarm reconciliation (pending flag).
    // Re-read the settings: the verify round trip is long, and a toggle that
    // flipped meanwhile must not be overwritten with the pre-verify snapshot.
    let freshSettings = settings;
    try { freshSettings = await store.getSettings(); } catch (_) { freshSettings = settings; }
    try {
      // A pending push already carries the user's newer intent (the toggle
      // wrote it): leave the flag alone and let the alarm reconciliation push
      // the fresh value instead of clearing it with an old one.
      const sharePending = typeof store.getSharePushPending === 'function'
        ? await store.getSharePushPending() : false;
      if (!sharePending) {
        const shareRes = await signedRequestTagged(
          { account: account, deviceId: pending.deviceId, serverUrl: pending.serverUrl },
          'PATCH',
          '/v1/me',
          { shareEnabled: freshSettings.shareEnabled },
        );
        await store.setSharePushPending(!shareRes.ok);
      }
    } catch (_) {
      await store.setSharePushPending(true);
    }
    if (freshSettings.storageMode === 'sync') await engine.enableSync();
    return { ok: true, username: username, userId: userId, account: account };
  }

  async function verify(msg) { dbg('connect.verify', {});
    const token = msg && typeof msg.token === 'string' ? msg.token.trim() : '';
    const gated = await loadPendingForVerify(token);
    if (gated.error) return { ok: false, error: gated.error };
    const pending = gated.pending;
    // carrier: 'bio' (default) or 'list_title' (release 2.3.0 Read A).
    const carrier = msg && msg.carrier === 'list_title' ? 'list_title' : undefined;
    // Scrape the signed-in homepage for the numeric Backloggd site user id
    // before signing. A loaded page without the button (signed out) omits the
    // field; only a failed fetch/HTTP read reuses an existing account's stored
    // id, never a guess.
    const normalizedSiteUserId = await resolveVerifySiteUserId(pending);
    const signed = await signVerifyBody(token, pending, normalizedSiteUserId,
      carrier, msg && msg.claimNewAccount === true);
    // claimNewAccount forks a genuinely fresh account server-side; forward the
    // explicit flag on every carrier that can bind so the claim retry works.
    const body = Object.assign({}, signed.base,
      carrier ? { carrier: carrier } : {},
      msg && msg.claimNewAccount === true ? { claimNewAccount: true } : {});
    const res = await http(signed.serverUrl, '/v1/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) return {
      ok: false,
      error: res.status === 0 ? 'fetch_unavailable' : apiError(res, 'verify_failed'),
      retryAfterSeconds: res.json && typeof res.json.retryAfterSeconds === 'number'
        ? res.json.retryAfterSeconds
        : (res.retryAfterMs > 0 ? res.retryAfterMs / 1000 : undefined),
    };
    const username = res.json && res.json.username;
    if (!identity.validateUsername(username)) return { ok: false, error: 'invalid_verify_response' };
    return adoptBinding(res.json, pending, signed.settings, normalizedSiteUserId);
  }

  // Relayed Read B, step 1 (release 2.3.0): fetch the pinned target page,
  // receive the worker-issued Anubis challenge for the extension to solve.
  // The issued challenge is remembered so a solve cannot be driven with
  // arbitrary caller-chosen work, and only one solve runs at a time.
  const ISSUED_POW_KEY = 'bgd_qs2_issued_pow';
  let issuedPow = null;
  let powSolving = false;
  const POW_BINDING_TTL_MS = 5 * 60 * 1000;
  const powStateReady = (async function () {
    const items = await store.get(ISSUED_POW_KEY);
    const saved = items && items[ISSUED_POW_KEY];
    // An issued challenge is usable across a worker restart even before it is
    // solved (no nonce/response yet); the solution fields are checked when a
    // completion is redeemed, never here.
    if (saved && typeof saved.id === 'string' && typeof saved.randomData === 'string' &&
        Number.isFinite(saved.difficulty) && typeof saved.token === 'string' &&
        Number.isFinite(saved.at)) {
      issuedPow = saved;
    }
  })().catch(function () {
    // A failed read means "no issued challenge": one storage error must not
    // reject this memoized promise for the rest of the worker's life.
  });
  async function saveIssuedPow(record) {
    if (record) await store.set({ [ISSUED_POW_KEY]: record });
    else await store.remove(ISSUED_POW_KEY);
    issuedPow = record;
  }

  async function verifyPowBegin(msg) {
    await powStateReady;
    if (powSolving) return { ok: false, error: 'pow_busy' };
    const token = msg && typeof msg.token === 'string' ? msg.token.trim() : '';
    const gated = await loadPendingForVerify(token);
    if (gated.error) return { ok: false, error: gated.error };
    const carrier = msg && msg.carrier === 'list_title' ? 'list_title' : 'bio';
    // Same anchor resolution as /v1/verify and verifyPowComplete: the begin
    // and complete halves of the relayed pair must sign the same canonical.
    const siteUserId = await resolveVerifySiteUserId(gated.pending);
    const signed = await signVerifyBody(token, gated.pending, siteUserId,
      carrier, msg && msg.claimNewAccount === true);
    const res = await http(signed.serverUrl, '/v1/verify-pow/begin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({}, signed.base, { carrier: carrier },
        msg && msg.claimNewAccount === true ? { claimNewAccount: true } : {})),
    });
    if (!res.ok) return { ok: false, error: apiError(res, 'pow_begin_failed'), retryAfterMs: res.retryAfterMs || 0 };
    const challenge = res.json && res.json.challenge;
    if (!challenge || typeof challenge.id !== 'string' || typeof challenge.randomData !== 'string') {
      return { ok: false, error: 'invalid_pow_challenge' };
    }
    const difficulty = Number(challenge.difficulty) || 0;
    const maxRandomDataLength = powApi && powApi.MAX_RANDOM_DATA_LENGTH
      ? powApi.MAX_RANDOM_DATA_LENGTH : 512;
    const maxDifficulty = powApi && powApi.MAX_DIFFICULTY ? powApi.MAX_DIFFICULTY : 5;
    if (challenge.randomData.length > maxRandomDataLength || difficulty < 1) {
      return { ok: false, error: 'invalid_pow_challenge' };
    }
    if (difficulty > maxDifficulty) {
      // The worker can still issue one difficulty above this client's cap.
      // Report it as the retryable blocked case so the connect flow re-begins
      // instead of ending the run on a terminal error.
      return { ok: false, error: 'anubis_blocked', retryAfterMs: 0 };
    }
    const nextPow = {
      id: challenge.id,
      randomData: challenge.randomData,
      difficulty: difficulty,
      token: token,
      at: now(),
      solvedAt: 0,
      elapsedMs: 0,
    };
    const saved = await store.withPendingLock(async function () {
      const current = await store.getPending();
      if (!current || current.token !== token) return false;
      await store.set({ [ISSUED_POW_KEY]: nextPow });
      return true;
    });
    if (!saved) return { ok: false, error: 'challenge_superseded' };
    issuedPow = nextPow;
    return {
      ok: true,
      challenge: {
        id: challenge.id,
        randomData: challenge.randomData,
        difficulty: difficulty,
      },
      anubisVersion: res.json.anubisVersion || null,
    };
  }

  // Relayed Read B, step 2: solve the PoW locally. The chunked pure-JS
  // sha256 yields between batches, so the worker keeps serving messages.
  async function verifyPowSolve(msg) {
    await powStateReady;
    if (!powApi) return { ok: false, error: 'pow_unavailable' };
    if (powSolving) return { ok: false, error: 'pow_busy' };
    const randomData = msg && typeof msg.randomData === 'string' ? msg.randomData : '';
    const difficulty = msg && Number(msg.difficulty);
    const maxRandomDataLength = powApi.MAX_RANDOM_DATA_LENGTH || 512;
    const maxDifficulty = powApi.MAX_DIFFICULTY || 5;
    if (!randomData || randomData.length > maxRandomDataLength) return { ok: false, error: 'invalid_pow_challenge' };
    if (!Number.isFinite(difficulty) || difficulty < 1 || difficulty > maxDifficulty) {
      return { ok: false, error: 'invalid_pow_challenge' };
    }
    // Only solve a challenge persisted by verifyPowBegin; a missing or stale
    // record must never turn caller-provided work into a trusted solution.
    if (!issuedPow) return { ok: false, error: 'invalid_pow_challenge' };
    if (now() - issuedPow.at > POW_BINDING_TTL_MS) {
      await saveIssuedPow(null);
      return { ok: false, error: 'invalid_pow_challenge' };
    }
    if (issuedPow.randomData !== randomData || issuedPow.difficulty !== difficulty) {
      return { ok: false, error: 'invalid_pow_challenge' };
    }
    const solvingId = issuedPow.id;
    powSolving = true;
    try {
      const solved = await powApi.solve(randomData, difficulty);
      if (!issuedPow || issuedPow.id !== solvingId) return { ok: false, error: 'invalid_pow_challenge' };
      const solvedAt = now();
      const updated = Object.assign({}, issuedPow, {
        nonce: solved.nonce,
        response: solved.response,
        solvedAt: solvedAt,
        elapsedMs: Math.max(1, solvedAt - issuedPow.at),
      });
      const saved = await store.withPendingLock(async function () {
        const current = await store.getPending();
        const record = await store.get(ISSUED_POW_KEY);
        const persisted = record && record[ISSUED_POW_KEY];
        if (!current || current.token !== updated.token || !persisted || persisted.id !== solvingId) {
          return false;
        }
        await store.set({ [ISSUED_POW_KEY]: updated });
        return true;
      });
      if (!saved) return { ok: false, error: 'invalid_pow_challenge' };
      issuedPow = updated;
      return { ok: true, nonce: solved.nonce, response: solved.response, hashes: solved.hashes };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) === 'pow_timeout' ? 'pow_timeout' : 'pow_failed' };
    } finally {
      powSolving = false;
    }
  }

  // Relayed Read B, step 3: redeem the solution server-side and bind.
  async function verifyPowComplete(msg) {
    await powStateReady;
    const token = msg && typeof msg.token === 'string' ? msg.token.trim() : '';
    const gated = await loadPendingForVerify(token);
    if (gated.error) return { ok: false, error: gated.error };
    const pow = msg && msg.pow && typeof msg.pow === 'object' ? msg.pow : null;
    if (!pow || typeof pow.id !== 'string' || typeof pow.nonce !== 'string' || typeof pow.response !== 'string') {
      return { ok: false, error: 'invalid_pow' };
    }
    // Unbounded caller fields would let the worker build a huge signed body.
    if (pow.id.length > 128 || pow.nonce.length > 64 || pow.response.length > 128) {
      return { ok: false, error: 'invalid_pow' };
    }
    // Completion is bound to the persisted, worker-measured solve; caller
    // elapsedTimeMs is never trusted, including after a worker restart.
    if (!issuedPow) return { ok: false, error: 'invalid_pow_challenge' };
    if (now() - issuedPow.at > POW_BINDING_TTL_MS) {
      await saveIssuedPow(null);
      return { ok: false, error: 'invalid_pow_challenge' };
    }
    if (issuedPow.token !== token || pow.id !== issuedPow.id || !issuedPow.solvedAt) {
      return { ok: false, error: 'invalid_pow_challenge' };
    }
    // The solution must be exactly the one this worker measured: a caller
    // cannot make the worker sign and burn a nonce/rate-limit slot on work it
    // never performed.
    if (pow.nonce !== issuedPow.nonce || pow.response !== issuedPow.response) {
      return { ok: false, error: 'invalid_pow_challenge' };
    }
    const elapsedTimeMs = Math.max(1, issuedPow.elapsedMs);
    const carrier = msg && msg.carrier === 'list_title' ? 'list_title' : 'bio';
    // Same anchor resolution as /v1/verify: the PoW pair must not send a
    // four-line canonical while the plain verify sends five.
    const siteUserId = await resolveVerifySiteUserId(gated.pending);
    const signed = await signVerifyBody(token, gated.pending, siteUserId,
      carrier, msg && msg.claimNewAccount === true);
    const res = await http(signed.serverUrl, '/v1/verify-pow/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({}, signed.base, {
        carrier: carrier,
        pow: {
          id: pow.id,
          nonce: pow.nonce,
          response: pow.response,
          elapsedTimeMs: elapsedTimeMs,
        },
      }, msg && msg.claimNewAccount === true ? { claimNewAccount: true } : {})),
    });
    if (!res.ok) return { ok: false, error: apiError(res, 'pow_complete_failed'), retryAfterMs: res.retryAfterMs || 0 };
    const username = res.json && res.json.username;
    if (!identity.validateUsername(username)) return { ok: false, error: 'invalid_verify_response' };
    if (issuedPow && issuedPow.id === pow.id) await saveIssuedPow(null);
    return adoptBinding(res.json, gated.pending, signed.settings, siteUserId);
  }

  // One pre-poll fetch of the Anubis-free turbo list search, straight from
  // the browser with credentials omitted: no cookies leave the browser, and
  // the response only answers "is a list titled <token> visible yet?".
  async function pollList(msg) {
    const token = msg && typeof msg.token === 'string' ? msg.token.trim() : '';
    if (!TOKEN_RE.test(token)) return { ok: false, error: 'invalid_token' };
    if (!connectApi) return { ok: false, error: 'connect_unavailable' };
    const url = BACKLOGGD_ORIGIN + '/search/results.turbo_stream?query='
      + encodeURIComponent(token.toLowerCase()) + '&type=lists';
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        credentials: 'omit',
        cache: 'no-store',
        headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
      });
      if (!res.ok) {
        if (res.status === 404) return { ok: true, visible: false, httpStatus: res.status };
        return { ok: false, error: 'http_' + res.status };
      }
      const html = await res.text();
      return { ok: true, visible: connectApi.listVisible(connectApi.parseTurboListMatches(html), token) };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  }

  // disconnect/revokeDevice delegate to devices.js (see the wiring at
  // the top of this factory); the wrappers keep the message switch and the
  // bind path calling the same names they always did.
  async function setDeviceName(msg) {
    return devices && devices.setDeviceName ? devices.setDeviceName(msg) : { ok: false, error: 'not_bound' };
  }
  async function disconnect() {
    return devices ? devices.disconnect() : { ok: false, error: 'not_bound' };
  }

  async function revokeDevice(msg) {
    return devices ? devices.revokeDevice(msg) : { ok: false, error: 'not_bound' };
  }

  // Browser-only wipe of the local rating capture: no server call, no
  // revoke, no disconnect - the account stays connected and keeps syncing.
  // The wipe clears the account's pull watermark, so the next pull is a full
  // re-sync that re-downloads the server's batch: the local copy is reset to
  // the server state, not deleted for good.
  async function deleteAllRatings() {
    const deleted = await store.deleteAllRatings();
    return { ok: true, deleted: deleted };
  }

  async function deleteAccountRatings(msg) {
    const account = msg && msg.account;
    if (typeof account !== 'string' || !account || account.length > 160) {
      return { ok: false, error: 'invalid_account' };
    }
    const deleted = await store.deleteRatingsForAccount(account);
    return { ok: true, deleted: deleted };
  }

  async function forgetScope(msg) {
    const account = msg && msg.account;
    if (typeof account !== 'string' || !account || account.length > 160) {
      return { ok: false, error: 'invalid_account' };
    }
    const result = await store.forgetScope(account);
    return { ok: true, wiped: result.wiped, dropped: result.dropped };
  }

  function validExportUserId(v) {
    if (typeof v === 'boolean' || v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  function validExportPublicId(v) {
    return typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null;
  }
  function decodeScopeLabel(acct) {
    try { return decodeURIComponent(acct); } catch (_) { return acct; }
  }
  function encScope(name) {
    try { return encodeURIComponent(name); } catch (_) { return name; }
  }
  function accountLabelFor(acct, dev) {
    if (!acct) return null;
    if (dev && typeof dev.username === 'string' && dev.username) return dev.username;
    return decodeScopeLabel(acct);
  }

  async function listExportScopes() {
    const accounts = [];
    const all = await store.get(null);
    Object.keys(all).forEach(function (k) {
      const parsed = store.parseStarsKey(k);
      if (!parsed) return;
      if (accounts.indexOf(parsed.account) === -1) accounts.push(parsed.account);
    });
    const scopes = [];
    for (const acct of accounts) {
      const stars = await store.listStars(acct);
      const dev = acct ? await store.getDevice(acct) : null;
      scopes.push({
        account: acct,
        count: Object.keys(stars).length,
        hasDevice: !!dev,
        usernameHint: acct ? accountLabelFor(acct, dev) : '',
        userId: dev ? validExportUserId(dev.userId) : null,
        publicId: dev ? validExportPublicId(dev.publicId) : null,
      });
    }
    return { ok: true, scopes: scopes };
  }

  async function exportRatings(msg) {
    const requested = (msg && Array.isArray(msg.accounts) && msg.accounts.length)
      ? msg.accounts.filter(function (a) { return typeof a === 'string'; })
      : null;
    let account = null;
    if (typeof store.getActiveScope === 'function') {
      try { account = await store.getActiveScope(); } catch (_) { account = null; }
    }
    if (!account) account = await store.getActiveAccount();
    const accounts = [];
    const all = await store.get(null);
    Object.keys(all).forEach(function (k) {
      const parsed = store.parseStarsKey(k);
      if (!parsed) return;
      if (accounts.indexOf(parsed.account) === -1) accounts.push(parsed.account);
    });
    const groups = [];
    const flat = [];
    let skippedNoTimestamp = 0;
    for (const acct of (requested || accounts)) {
      if (requested && accounts.indexOf(acct) === -1) continue;
      const stars = await store.listStars(acct);
      const seen = new Map();
      for (const gameId of Object.keys(stars)) {
        const value = Number(stars[gameId]);
        if (!Number.isFinite(value) || value <= 0 || value > 5) continue;
        const meta = await store.getMeta(acct, gameId);
        const updatedAt = meta && Number.isFinite(meta.updatedAt) && meta.updatedAt > 0 ? meta.updatedAt : 0;
        if (updatedAt <= 0) { skippedNoTimestamp++; continue; }
        const prev = seen.get(gameId);
        if (!prev || updatedAt > prev.updatedAt) seen.set(gameId, { gameId: gameId, stars: value, updatedAt: updatedAt });
      }
      if (!seen.size) continue;
      const dev = acct ? await store.getDevice(acct) : null;
      const ratings = Array.from(seen.values());
      flat.push.apply(flat, ratings);
      groups.push({
        account: acct ? accountLabelFor(acct, dev) : null,
        userId: dev ? validExportUserId(dev.userId) : null,
        publicId: dev ? validExportPublicId(dev.publicId) : null,
        ratings: ratings,
      });
    }
    let device = account ? await store.getDevice(account) : null;
    if (!device && account && typeof store.listDevices === 'function') {
      // Fork-sid devices: active_account may still name the bare username
      // while the device lives at u:<id>; match by device username.
      const devices = await store.listDevices();
      device = devices.find(function (d) { return d.username === account || d.username === decodeScopeLabel(account); }) || null;
    }
    const extensionVersion = chromeApi && chromeApi.runtime && chromeApi.runtime.getManifest
      ? chromeApi.runtime.getManifest().version : null;
    const data = {
      format: 'bgd-qs-ratings', version: 2, exportedAt: now(),
      exportedBy: device ? device.username : null,
      extensionVersion: extensionVersion, accounts: groups,
    };
    const json = JSON.stringify(data, null, 2);
    dbg('export.done', { ratings: flat ? flat.length : 0 });
    return { ok: true, data: data, json: json, text: json, ratings: flat, accounts: groups, skippedNoTimestamp: skippedNoTimestamp };
  }

  function validImportStars(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    if (n === 0) return 0;
    if (n < 0.5 || n > 5) return null;
    const q = n * 4;
    if (Math.abs(q - Math.round(q)) > 1e-9) return null;
    return n;
  }

  function hintsConflict(aUser, aPub, bUser, bPub) {
    if (aUser !== null && bUser !== null && aUser !== bUser) return true;
    if (aPub !== null && bPub !== null && aPub !== bPub) return true;
    return false;
  }
  function pubsCompatible(a, b) { return a === null || b === null || a === b; }

  async function resolveLegacyTarget() {
    let account = '';
    if (typeof store.getActiveScope === 'function') {
      try { account = (await store.getActiveScope()) || ''; } catch (_) { account = ''; }
    }
    if (!account) account = (await store.getActiveAccount()) || '';
    if (!account && typeof store.resolveScope === 'function') {
      const session = await store.getSession();
      if (session && session.signedIn && session.username) {
        try {
          const resolved = await store.resolveScope(session.username, { create: false });
          if (resolved && resolved.sid) account = resolved.sid;
        } catch (_) { /* fall through */ }
      }
    }
    return account;
  }

  // Fork scope id for an identity with no canonical alias. Keys' forkSid
  // namespaces the identity ('u:pub:<publicId>' / 'u:uid:<userId>') so a
  // numeric publicId cannot collide with another user's userId; the legacy
  // bare 'u:<x>' is kept only as the fallback for a store without the helper.
  function forkTarget(gUser, gPub) {
    if (typeof store.forkSid === 'function') {
      const sid = store.forkSid(gUser, gPub);
      if (sid) return sid;
    }
    return 'u:' + (gPub || String(gUser));
  }

  async function resolveImportTarget(group) {
    const gUser = validExportUserId(group.userId);
    const gPub = validExportPublicId(group.publicId);
    const label = typeof group.account === 'string' && group.account ? group.account : null;
    if (!label && !gUser && !gPub) return { target: await resolveLegacyTarget(), reason: 'local' };
    let conflict = false;
    if (gPub && typeof store.getPubScope === 'function') {
      let e = null; try { e = await store.getPubScope(gPub); } catch (_) { e = null; }
      if (e && e.sid) {
        const dev = await store.getDevice(e.sid);
        if (!dev || !hintsConflict(gUser, gPub, validExportUserId(dev.userId), validExportPublicId(dev.publicId))) {
          return { target: e.sid, reason: 'publicId', entry: e };
        }
        conflict = true;
      }
    }
    if (gUser && typeof store.getUidScope === 'function') {
      let e = null; try { e = await store.getUidScope(gUser); } catch (_) { e = null; }
      if (e && e.sid) {
        const dev = await store.getDevice(e.sid);
        if (pubsCompatible(validExportPublicId(e.publicId), gPub) &&
            (!dev || !hintsConflict(gUser, gPub, validExportUserId(dev.userId), validExportPublicId(dev.publicId)))) {
          return { target: e.sid, reason: 'userId', entry: e };
        }
        conflict = true;
      }
    }
    let alias = null;
    if (label && typeof store.getScopeByName === 'function') {
      try { alias = await store.getScopeByName(label); } catch (_) { alias = null; }
    }
    if (alias && alias.sid && !hintsConflict(gUser, gPub, validExportUserId(alias.userId), validExportPublicId(alias.publicId))) {
      return { target: alias.sid, reason: 'alias', entry: alias };
    }
    if (alias && alias.sid && hintsConflict(gUser, gPub, validExportUserId(alias.userId), validExportPublicId(alias.publicId))) conflict = true;
    if (!alias && !conflict && label) return { target: encScope(label), reason: (gUser || gPub) ? 'local' : 'name-fallback' };
    if (conflict && (gUser || gPub)) {
      return { target: forkTarget(gUser, gPub), reason: 'fork' };
    }
    if (!alias && !label && (gUser || gPub)) return { target: forkTarget(gUser, gPub), reason: 'fork' };
    if (alias && alias.sid) return { target: alias.sid, reason: 'local', entry: alias, conflict: true };
    if (label) return { target: encScope(label), reason: 'name-fallback' };
    return { target: await resolveLegacyTarget(), reason: 'local' };
  }

  async function writeAliasHintIfNew(group, target, entry) {
    if (!target || entry) return;
    const label = typeof group.account === 'string' && group.account ? group.account : null;
    if (!label || typeof store.set !== 'function') return;
    let nk = null;
    try { nk = encodeURIComponent(label.toLowerCase()); } catch (_) { return; }
    const aliasKey = typeof store.scopeKey === 'function' ? store.scopeKey(nk) : 'bgd_qs2_scope_' + nk;
    const write = async function () {
      // Raw read inside the registry lock: store.getScopeByName takes the
      // lock itself, so calling it here would deadlock. A concurrent
      // bind/commitBind may have created the canonical alias since the
      // resolver looked; never replace it with this (possibly fork) target.
      let existing = null;
      try {
        const items = await store.get(aliasKey);
        existing = items ? items[aliasKey] : null;
      } catch (_) { existing = null; }
      if (existing && existing.sid) return;
      const batch = {};
      batch[aliasKey] = {
        sid: target, userId: validExportUserId(group.userId),
        publicId: validExportPublicId(group.publicId), username: label, at: now(),
      };
      await store.set(batch);
    };
    // Registry keys are written under withRegistryLock everywhere else; the
    // check-then-write must be one critical section or it is a TOCTOU.
    if (typeof store.withRegistryLock === 'function') await store.withRegistryLock(write);
    else await write();
  }

  function groupStructurallyValid(g) {
    if (!g || typeof g !== 'object' || Array.isArray(g)) return false;
    if (!(g.account === null || g.account === undefined || typeof g.account === 'string')) return false;
    if (!(g.userId === null || g.userId === undefined || validExportUserId(g.userId) !== null)) return false;
    if (!(g.publicId === null || g.publicId === undefined || validExportPublicId(g.publicId) !== null)) return false;
    return Array.isArray(g.ratings);
  }

  async function importRatings(msg) {
    const text = msg && msg.text;
    if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'invalid_import' };
    let data = null;
    try { data = JSON.parse(text); } catch (_) { return { ok: false, error: 'invalid_json' }; }
    if (!data || data.format !== 'bgd-qs-ratings') return { ok: false, error: 'invalid_format' };
    let groups = null;
    if (data.version === 1) {
      if (!Array.isArray(data.ratings)) return { ok: false, error: 'invalid_format' };
      groups = [{ account: null, userId: null, publicId: null, ratings: data.ratings }];
    } else if (data.version === 2) {
      if (!Array.isArray(data.accounts) || !data.accounts.length) return { ok: false, error: 'invalid_format' };
      groups = data.accounts;
    } else return { ok: false, error: 'invalid_format' };
    let selected = null;
    if (msg && Array.isArray(msg.accounts) && msg.accounts.length) {
      selected = [];
      msg.accounts.forEach(function (i) {
        if (typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < groups.length && selected.indexOf(i) === -1) selected.push(i);
      });
    } else selected = groups.map(function (_, i) { return i; });
    for (const idx of selected) {
      if (!groupStructurallyValid(groups[idx])) return { ok: false, error: 'invalid_format' };
    }
    const settings = await store.getSettings();
    let totalImported = 0; let totalSkipped = 0;
    const outGroups = [];
    for (const idx of selected) {
      const group = groups[idx];
      const resolved = await resolveImportTarget(group);
      const target = resolved.target;
      const device = target ? await store.getDevice(target) : null;
      const linked = !!device;
      const deviceId = device ? device.deviceId : 'import';
      await writeAliasHintIfNew(group, target, resolved.entry);
      let imported = 0; let skipped = 0;
      for (const rec of group.ratings) {
        const gameId = rec && rec.gameId !== undefined && rec.gameId !== null ? String(rec.gameId) : '';
        const stars = rec ? validImportStars(rec.stars) : null;
        const rawAt = rec ? Number(rec.updatedAt) : NaN;
        if (!/^\d{1,12}$/.test(gameId) || stars === null || !Number.isFinite(rawAt) || rawAt <= 0) { skipped++; continue; }
        const updatedAt = Math.min(rawAt, now());
        const meta = { updatedAt: updatedAt, deviceId: deviceId, syncedAt: null };
        // The meta read and the write must be atomic against a concurrent
        // handleEdit or pull merge, and the write must bump the engine edit
        // generation so an in-flight pull re-reads this game instead of
        // overwriting the imported value (or a newer local edit).
        const applied = await store.withAccountLock(target, async function () {
          const local = await store.getMeta(target, gameId);
          if (!engine.isNewer(meta, local)) return false;
          await store.apply(target, gameId, stars, meta);
          if (settings.storageMode === 'sync' && linked) {
            const queued = await store.upsertQueue(target, gameId, { stars: stars, updatedAt: updatedAt, deviceId: deviceId }, QUEUE_CAP);
            if (!queued.ok) await store.setLastError('queue_full');
          }
          // Inside the same critical section as the write: a pull merge
          // acquiring the lock after us must see the bumped generation, not
          // the pre-import caches and old epoch.
          engine.markEdited(target, gameId);
          return true;
        });
        if (!applied) { skipped++; continue; }
        imported++;
      }
      totalImported += imported; totalSkipped += skipped;
      outGroups.push({
        account: (typeof group.account === 'string' && group.account) ? group.account : null,
        target: target, linked: linked, reason: resolved.reason,
        imported: imported, skipped: skipped,
      });
    }
    if (totalImported) engine.scheduleDrain(0);
    return { ok: true, groups: outGroups, imported: totalImported, skipped: totalSkipped };
  }

  function sanitizeProfileRating(rec) {
    if (!rec || typeof rec !== 'object') return null;
    const gameId = String(rec.gameId === undefined || rec.gameId === null ? '' : rec.gameId);
    if (!/^\d{1,12}$/.test(gameId)) return null;
    const stars = validImportStars(rec.stars);
    // Fetched values are clamped to valid quarters before rendering.
    if (stars === null || stars === 0) return null;
    return { gameId: gameId, stars: stars };
  }

  async function getProfileRatings(msg) {
    const username = msg && msg.username;
    if (!identity.validateUsername(username)) return { ok: false, error: 'invalid_username' };
    const settings = await store.getSettings();
    if (!settings.showOthers) return { ok: true, ratings: [], disabled: true };
    const usernameKey = username.toLowerCase();
    // Fast path: once a lookup resolved a user id, key the cache on it so a
    // renamed/reused username cannot inherit somebody else's cached ratings.
    // The id mapping is only trusted briefly (PROFILE_ID_TTL_MS) because a
    // rename can hand the name to a new owner.
    // A restarted worker hydrates its caches from session storage first, so a
    // read answers from the cache instead of re-issuing a network round trip.
    await hydrateProfileIds();
    await hydrateProfileCache();
    const knownId = trustedProfileId(usernameKey);
    const lookupKey = knownId ? 'user:' + knownId : 'username:' + usernameKey;
    const cached = profileCache.get(lookupKey);
    if (cached && now() - cached.at < cached.ttl) {
      return { ok: true, ratings: cached.ratings, cached: true };
    }
    const bound = await getActiveBoundTarget();
    let device = bound.device;
    const account = bound.account;
    const path = '/v1/users/' + encodeURIComponent(username) + '/ratings';
    // Bound installs use the signed read tier (higher server limits); only an
    // unbound install falls back to the anonymous lookup.
    let res;
    if (!device) {
      res = await http(settings.serverUrl, path, { method: 'GET' });
    } else {
      try {
        res = await signedRequestTagged(device, 'GET', path);
      } catch (_) {
        // A dead server URL or an unreadable keypair must not blank the page:
        // fall through to the anonymous lookup like an unbound install.
        res = { ok: false, status: 0 };
      }
    }
    if (device && res.status === 401 && res.json &&
        (res.json.error === 'revoked_device' || res.json.error === 'unknown_device')) {
      // The device died server-side (revoked elsewhere, cleaned up).
      // Degrade to the anonymous lookup instead of failing hard, and clear
      // the stale binding so the engine stops retrying 401s. Same cleanup
      // the drain's revoked-device path runs (clearBindingLocal also drops
      // the active-scope pointer and session sid hint).
      // The cleanup is best-effort: the anonymous read is the promise of this
      // branch, so a storage failure must never turn it into an error.
      try {
        if (account && typeof store.clearBindingLocal === 'function') await store.clearBindingLocal(account);
        else if (account) await store.clearDevice(account);
        const activeNow = await store.getActiveAccount();
        if (account && activeNow === account) await store.setActiveAccount(null);
        await engine.refreshMode();
      } catch (_) {}
      // The binding is gone: stop signing with the dead device for the rest of
      // this read (the cursor loop below would otherwise keep signing with it).
      device = null;
      res = await http(settings.serverUrl, path, { method: 'GET' });
    } else if (device && (res.status === 401 || res.status === 429 || res.status === 0)) {
      // Signed-tier failures that say nothing about the binding (bad
      // signature, clock skew, rate limit, network error) keep the stored
      // device: a transient failure must never force a reconnect. Read
      // anonymously once so the page still shows what the public tier has,
      // and stop signing the cursor pages with the device that just failed
      // (the binding itself is untouched).
      res = await http(settings.serverUrl, path, { method: 'GET' });
      device = null;
    }
    if (res.status === 429) {
      // The read tier is throttled for this key. Negative-cache for the
      // server's retry-after window so repeated reads inside the window are
      // answered from cache instead of re-issuing a network round trip that
      // would immediately 429 again (the throttle that made throttled pages
      // slow and spam the error list). After the window the next read re-hits
      // the server and recovers on its own.
      const ra = res.json && Number(res.json.retryAfterSeconds) > 0
        ? Number(res.json.retryAfterSeconds) : 60;
      const ttl = Math.min(Math.max(ra * 1000, 30 * 1000), 10 * 60 * 1000);
      cachePut(lookupKey, { at: now(), ttl: ttl, ratings: [] });
      return { ok: true, ratings: [], cached: true, throttled: true };
    }
    if (res.status === 404) {
      cachePut(lookupKey, { at: now(), ttl: PROFILE_CACHE_NEGATIVE_MS, ratings: [] });
      return { ok: true, ratings: [], cached: false, notShared: true };
    }
    if (!res.ok) return { ok: false, error: apiError(res, 'profile_lookup_failed') };
    const userId = res.json && res.json.userId;
    const hasUserId = userId !== undefined && userId !== null && String(userId) !== '';
    if (hasUserId) rememberProfileId(usernameKey, String(userId));
    // Key on the resolved user id when the read-tier response provides one;
    // otherwise fall back to the lowercased username.
    const cacheKey = hasUserId ? 'user:' + String(userId) : 'username:' + usernameKey;
    const resolved = profileCache.get(cacheKey);
    if (resolved && now() - resolved.at < resolved.ttl) {
      return { ok: true, ratings: resolved.ratings, cached: true };
    }
    const raw = res.json && Array.isArray(res.json.ratings) ? res.json.ratings : [];
    const ratings = raw.map(sanitizeProfileRating).filter(function (r) { return !!r; });
    // The read tier pages at PAGE_CAP and reports more + cursor; a single GET
    // truncates accounts above the cap (lexicographic ids drop low-prefix ones).
    // Walk the cursor until the server says the list is exhausted, with a safety
    // page cap so a misbehaving cursor cannot loop forever.
    let cursor = res.json && res.json.cursor;
    let more = !!(res.json && res.json.more);
    let pages = 0;
    let truncated = false;
    while (more && cursor && pages < 20) {
      const p = path + (path.indexOf('?') === -1 ? '?' : '&') + 'cursor=' + encodeURIComponent(cursor);
      let r2;
      if (!device) r2 = await http(settings.serverUrl, p, { method: 'GET' });
      else {
        try { r2 = await signedRequestTagged(device, 'GET', p); }
        catch (_) { r2 = { ok: false, status: 0 }; }
      }
      if (!r2.ok) { truncated = true; break; }
      const raw2 = r2.json && Array.isArray(r2.json.ratings) ? r2.json.ratings : [];
      raw2.map(sanitizeProfileRating).filter(function (r) { return !!r; }).forEach(function (r) { ratings.push(r); });
      cursor = r2.json && r2.json.cursor;
      more = !!(r2.json && r2.json.more);
      pages++;
    }
    // Only cache a complete read: a truncated page list would pin a partial
    // histogram for the whole positive-cache window.
    if (!truncated && more) truncated = true; // page cap reached with pages left
    if (!truncated) cachePut(cacheKey, { at: now(), ttl: PROFILE_CACHE_POSITIVE_MS, ratings: ratings });
    return { ok: true, ratings: ratings, cached: false, truncated: truncated };
  }

  // v2.4.0 session-follow: a content script's report of the Backloggd page's
  // sign-in state. Only content scripts may report (sender.tab required), so
  // a page, popup or options origin cannot forge the browser's session. The
  // username is normalized to the site's username charset; a signed-out
  // report (or anything not matching) stores null - never a guess. The pair
  // change (not the message count) decides whether the re-arm also pulls:
  // Turbo navigations re-report the unchanged pair and must stay cheap.
  const SESSION_USERNAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

  const PROOF_READ_TTL_MS = 15 * 60 * 1000;
  // Anonymous read-tier refresh of the proof for the signed-in name only
  // (username leaves the browser, never a cookie). A positive uid writes
  // source:'read'; a 404 or failure never clears an existing bind proof.
  async function refreshSessionProof(username) {
    if (!username || !SESSION_USERNAME_RE.test(username)) return;
    try {
      const settings = await store.getSettings();
      // The proof refresh is the same anonymous profile read getProfileRatings
      // issues, so it obeys the same consent gate: with showOthers off the
      // username must not leave the browser here either.
      if (!settings.showOthers) return;
      const res = await http(settings.serverUrl, '/v1/users/' + encodeURIComponent(username) + '/ratings', { method: 'GET' });
      if (!res || res.status === 404 || !res.ok) return;
      const userId = res.json && Number(res.json.userId);
      if (!Number.isSafeInteger(userId) || userId <= 0) return;
      const publicId = res.json && typeof res.json.publicId === 'string' && res.json.publicId ? res.json.publicId : null;
      if (typeof store.setProof !== 'function') return;
      // A read proof expires after PROOF_READ_TTL_MS; a bind proof never
      // expires. Same identity means keep the bind record, or one failed
      // refresh later would leave an expired proof gating the device bridge.
      // A changed publicId still overwrites so a rename/squat stays visible.
      if (typeof store.getProof === 'function') {
        const existing = await store.getProof(username);
        if (existing && existing.source === 'bind' && existing.userId === userId &&
            (existing.publicId || null) === (publicId || null)) return;
      }
      await store.setProof({
        userId: userId, publicId: publicId, username: username, at: now(), source: 'read',
      });
    } catch (_) { /* proof refresh is best-effort */ }
  }

  async function sessionReport(msg, sender) {
    if (!sender || !sender.tab) return { ok: false, error: 'invalid_sender' };
    const signedIn = !!(msg && msg.signedIn === true);
    const raw = msg && typeof msg.username === 'string' ? msg.username : '';
    const username = signedIn && SESSION_USERNAME_RE.test(raw) ? raw : null;
    const prev = await store.getSession();
    // sid is an SW-resolved display hint only (never a gate input): resolve
    // the session name through the alias without creating one.
    let sidHint = null;
    if (username && typeof store.resolveScope === 'function') {
      try {
        const resolved = await store.resolveScope(username, { create: false });
        sidHint = resolved && resolved.source === 'alias' && resolved.sid ? resolved.sid : null;
      } catch (_) { sidHint = null; }
    }
    await store.setSession({ username: username, signedIn: signedIn, at: now(), sid: sidHint });
    const changed = !prev || prev.signedIn !== signedIn ||
      (prev.username || null) !== (username || null);
    // Refresh the proof on a pair change, a missing/expired proof, or a
    // signed-in activation whose proof is older than the read TTL (even a
    // bind proof) so a rename/squat is detected promptly. 404-safe inside.
    if (signedIn && username) {
      let needRefresh = changed;
      if (!needRefresh && typeof store.getProof === 'function') {
        try {
          const proof = await store.getProof(username);
          if (!proof) needRefresh = true;
          else if (now() - proof.at >= PROOF_READ_TTL_MS) needRefresh = true;
        } catch (_) { needRefresh = true; }
      } else if (!needRefresh) {
        needRefresh = true;
      }
      if (needRefresh) refreshSessionProof(username).catch(function () {});
    }
    await engine.onSessionChanged(changed);
    return { ok: true };
  }

  // Message types a content script may send. Everything else is an
  // extension-page operation (popup/options) and must not be reachable from a
  // compromised page through the isolated world's runtime bridge.
  const CONTENT_SCRIPT_TYPES = {
    bgd_qs2_session: true,
    qs2_getProfileRatings: true,
    bgd_qs2_pullnow: true,
  };

  // Missing sender is accepted only for internal calls and unit-test rigs;
  // runtime messages always include a sender.
  function isExtensionSender(sender) {
    if (!sender) return true;
    const runtimeId = chromeApi && chromeApi.runtime && chromeApi.runtime.id;
    if (runtimeId && sender.id !== runtimeId) return false;
    const url = typeof sender.url === 'string' ? sender.url : '';
    if (url) return /^chrome-extension:\/\//.test(url);
    // Extension pages without a URL must still identify this extension and
    // have no tab; a missing URL alone is not an extension marker.
    return !!runtimeId && sender.id === runtimeId && !sender.tab;
  }

  // The options Computers list only ever showed the device bindings that live
  // on THIS browser, so a second computer synced to the same account never
  // appeared. This signs GET /v1/me with each locally bound account and
  // returns every non-revoked device the server knows for those accounts, so
  // the list can show all synced computers, not just the local ones.
  async function listServerDevices() {
    const devices = await store.listDevices();
    const byAccount = {};
    devices.forEach(function (d) { const k = d.account || d.username; if (k && !byAccount[k]) byAccount[k] = d; });
    const out = [];
    const seen = {};
    const errors = [];
    const accounts = Object.keys(byAccount);
    for (let i = 0; i < accounts.length; i++) {
      const acct = accounts[i];
      let res = null;
      try { res = await engine.signedRequest(byAccount[acct], 'GET', '/v1/me'); } catch (_) { res = null; }
      if (!(res && res.ok && res.json && Array.isArray(res.json.devices))) {
        errors.push(acct + ': ' + ((res && res.json && res.json.error) || (res && res.status) || 'no_response'));
        continue;
      }
      // The worker returns camelCase device rows (see server/src/handlers/me.js):
      // deviceId, name, createdAt, lastSeenAt, revokedAt.
      res.json.devices.forEach(function (sd) {
        if (!sd || !sd.deviceId || seen[sd.deviceId]) return;
        seen[sd.deviceId] = true;
        if (sd.revokedAt) return;
        out.push({
          deviceId: sd.deviceId,
          account: acct,
          name: sd.name || null,
          createdAt: sd.createdAt || 0,
          lastSeenAt: sd.lastSeenAt || 0,
          current: devices.some(function (ld) { return ld.deviceId === sd.deviceId; })
        });
      });
    }
    return { ok: true, devices: out, accounts: accounts, errors: errors };
  }
  async function deleteCloudAccount(msg) {
    return devices && devices.deleteCloudAccount ? devices.deleteCloudAccount(msg) : { ok: false, error: 'not_bound' };
  }

  function dbg(event, data) {
    try { if (globalThis.QS2Debug) globalThis.QS2Debug.log(event, data); } catch (_) {}
  }
  async function getDebugLog() {
    const settings = await store.getSettings().catch(function () { return {}; });
    if (settings.verboseDebug !== true) return { ok: true, text: '' };
    const status = await engine.status().catch(function () { return {}; });
    let events = [];
    try {
      const dbgApi = globalThis.QS2Debug;
      if (dbgApi && dbgApi.events) events = dbgApi.events();
      if (!events.length && chromeApi && chromeApi.storage && chromeApi.storage.local) {
        const items = await new Promise(function (res) {
          chromeApi.storage.local.get(['bgd_qs2_debuglog'], function (it) { res(it || {}); });
        });
        if (Array.isArray(items.bgd_qs2_debuglog)) events = items.bgd_qs2_debuglog;
      }
    } catch (_) {}
    const lines = [
      'Quarterloggd debug log',
      'Version: ' + ((chromeApi && chromeApi.runtime && chromeApi.runtime.getManifest) ? (function(){try{return chromeApi.runtime.getManifest().version;}catch(_){return '?';}})() : '?'),
      'Storage mode: ' + (settings.storageMode || '?'),
      'Verbose debugging: ' + (settings.verboseDebug ? 'on' : 'off'),
      'Account: ' + (status.boundUser || status.activeAccount || 'not connected'),
      'Last synced: ' + (status.lastPullAt ? new Date(status.lastPullAt).toISOString() : 'never'),
      'Last error: ' + (status.lastError || 'none'),
      'Queue depth: ' + (typeof status.queueDepth === 'number' ? status.queueDepth : '?'),
      '--- Events (last ' + events.length + ') ---'
    ];
    events.forEach(function (e) {
      lines.push((e.t || '') + ' [' + (e.ev || 'event') + '] ' + (e.data ? JSON.stringify(e.data) : ''));
    });
    dbg('debug.copy', { events: events.length });
    return { ok: true, text: lines.join('\n') };
  }

  async function handle(msg, sender) {
    const type = msg && msg.type;
    if (!isExtensionSender(sender) && !Object.prototype.hasOwnProperty.call(CONTENT_SCRIPT_TYPES, type)) {
      return { ok: false, error: 'invalid_sender' };
    }
    // Never dispatch against a half-built registry: adoption/repair settles
    // first (fail-open - a failed repair still dispatches on legacy keys).
    await whenRegistryReady();
    dbg('sw.message', { type: type });
    try {
      switch (type) {
        case 'qs2_getSettings': return await getSettings();
        case 'qs2_setSettings': return await setSettings(msg);
        case 'qs2_getStatus': return await getStatus(msg);
        case 'qs2_checkSync': return await checkSync();
        case 'bgd_qs2_session': return await sessionReport(msg, sender);
        // v2.8.51: a Backloggd page just loaded (or refreshed) and wants the
        // newest values now. Kick a pull+drain without awaiting it: the page
        // repaints through storage.onChanged when the merge lands.
        case 'bgd_qs2_pullnow':
          engine.pull().catch(function () {});
          engine.scheduleDrain(0);
          return { ok: true };
        case 'qs2_startChallenge': return await startChallenge(msg);
        case 'qs2_verify': return await verify(msg);
        case 'qs2_setDeviceName': return await setDeviceName(msg);
        case 'qs2_disconnect': return await disconnect();
        case 'qs2_revokeDevice': return await revokeDevice(msg);
        case 'qs2_deleteAllRatings': return await deleteAllRatings();
        case 'qs2_deleteAccountRatings': return await deleteAccountRatings(msg);
        case 'qs2_forgetScope': return await forgetScope(msg);
        case 'qs2_export': return await exportRatings(msg);
        case 'qs2_listExportScopes': return await listExportScopes();
        case 'qs2_import': return await importRatings(msg);
        case 'qs2_getProfileRatings': return await getProfileRatings(msg);
        case 'qs2_pollList': return await pollList(msg);
        case 'qs2_verifyPowBegin': return await verifyPowBegin(msg);
        case 'qs2_verifyPowSolve': return await verifyPowSolve(msg);
        case 'qs2_verifyPowComplete': return await verifyPowComplete(msg);
        case 'qs2_deleteCloudAccount': return await deleteCloudAccount(msg);
        case 'qs2_getDebugLog': return await getDebugLog();
        default: return { ok: false, error: 'unknown_type' };
      }
    } catch (err) {
      dbg('sw.error', { message: String(err && err.message || err) });
      // A structured, allowlisted code (identity/indexeddb storage, the
      // fetchJson network classes, quota) keeps its meaning for the caller
      // and the options tiles; record it like the engine's own failures.
      // Anything else stays internal_error and is never written to lastError.
      const code = safeErrorCode(err);
      if (code) {
        if (store && typeof store.setLastError === 'function') {
          try { await store.setLastError(code); } catch (_) { /* best effort */ }
        }
        return { ok: false, error: code };
      }
      return { ok: false, error: 'internal_error' };
    }
  }

  return {
    handle: handle,
    PROFILE_CACHE_POSITIVE_MS: PROFILE_CACHE_POSITIVE_MS,
    PROFILE_CACHE_NEGATIVE_MS: PROFILE_CACHE_NEGATIVE_MS,
    PROFILE_CACHE_MAX: PROFILE_CACHE_MAX,
    profileCacheSize: function () { return profileCache.size; },
  };
});

/* ---------------- service worker bootstrap ---------------- */
// Registered synchronously at the top level so MV3 can wake the worker for
// storage and alarm events. Never executes under Node (unit tests require the
// factory above instead).
if (typeof importScripts === 'function' && typeof chrome !== 'undefined' &&
    chrome.runtime && chrome.runtime.onMessage) {
  importScripts('debug.js', 'keys.js', 'store.js', 'identity.js', 'sync.js',
    'pow.js', 'connect.js', 'devices.js');
  const store = QS2Store.createStore({ chrome: chrome });
  const identity = QS2Identity.createIdentity({ chrome: chrome });
  const engine = QS2Sync.createEngine({ store: store, identity: identity, chrome: chrome });
  let registryReady = Promise.resolve();
  const devices = QS2Devices.createDevices({ store: store, engine: engine });
  let engineStartPromise = null;
  const router = __QS2CreateRouter({
    store: store,
    identity: identity,
    engine: engine,
    chrome: chrome,
    fetchJson: QS2Sync.fetchJson,
    fetchImpl: (typeof fetch === 'function') ? fetch.bind(globalThis) : null,
    pow: QS2Pow,
    connect: QS2Connect,
    devices: devices,
    registryReady: function () { return registryReady; },
  });

  chrome.storage.onChanged.addListener(function (changes, areaName) {
    registryReady.then(function () { return engine.handleStorageChanged(changes, areaName); })
      .catch(function (err) { dbg('sw.storage_error', { message: String(err && err.message || err) }); });
  });
  chrome.alarms.onAlarm.addListener(function (alarm) {
    registryReady.then(function () { return engine.handleAlarm(alarm); })
      .catch(function (err) { dbg('sw.alarm_error', { message: String(err && err.message || err) }); });
  });
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    router.handle(msg, sender).then(sendResponse, function (err) {
      dbg('sw.message_error', { message: String(err && err.message || err) });
      sendResponse({ ok: false, error: 'internal_error' });
    });
    return true; // async response
  });

  // After an extension update the content scripts in already-open tabs are
  // orphaned, so nothing re-reports the sign-in state until a page loads.
  // Re-inject the report into every open Backloggd tab when the worker starts
  // so the popup and options keep the stored session instead of asking to log
  // in again. Reads only the public DOM (the signed-out attribute and the nav
  // My Profile link), never session material.
  function reportSessionFromPage() {
    try {
      const body = document.body;
      const signedOut = !!(body && body.getAttribute('data-authenticated') === 'false');
      const links = Array.prototype.slice.call(document.querySelectorAll('a'));
      const mine = links.filter(function (x) {
        return (x.textContent || '').trim() === 'My Profile';
      })[0] || null;
      let name = null;
      if (mine) {
        const m = String(mine.getAttribute('href') || '').match(/\/u\/([^/?#]+)/);
        if (m) name = decodeURIComponent(m[1]);
      }
      const signedIn = !signedOut && !!name;
      const sent = chrome.runtime.sendMessage({
        type: 'bgd_qs2_session',
        signedIn: signedIn,
        username: signedIn ? name : null,
      });
      // MV3 returns a promise: an orphaned/dead extension context rejects it,
      // and the surrounding try/catch only covers synchronous throws.
      if (sent && typeof sent.catch === 'function') sent.catch(function () {});
    } catch (_) { /* page not injectable */ }
  }
  async function refreshSessionFromOpenTabs() {
    if (!chrome.tabs || !chrome.scripting) return;
    let tabs = [];
    // Both apex and www serve the site; querying only the apex would miss a
    // www tab's orphaned content script after an extension update.
    try { tabs = await chrome.tabs.query({ url: ['https://backloggd.com/*', 'https://www.backloggd.com/*'] }); }
    catch (_) { return; }
    for (const tab of tabs) {
      if (typeof tab.id !== 'number') continue;
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id }, func: reportSessionFromPage,
        });
      } catch (_) { /* tab not injectable yet */ }
    }
  }
  refreshSessionFromOpenTabs();

  // Tab-scoped polling (2.8.44): the periodic pull alarm lives only while a
  // Backloggd tab is open. Every tabs event funnels into the engine's
  // debounced reconcile, and the wake re-check below re-establishes the tab
  // count so the first open after a worker wake still pulls immediately.
  if (chrome.tabs) {
    if (chrome.tabs.onCreated) {
      chrome.tabs.onCreated.addListener(function () { engine.handleTabsChanged(); });
    }
    if (chrome.tabs.onRemoved) {
      chrome.tabs.onRemoved.addListener(function () { engine.handleTabsChanged(); });
    }
    if (chrome.tabs.onReplaced) {
      chrome.tabs.onReplaced.addListener(function () { engine.handleTabsChanged(); });
    }
    if (chrome.tabs.onUpdated) {
      chrome.tabs.onUpdated.addListener(function (tabId, changeInfo) {
        // Only a navigation can move a tab into or out of the Backloggd
        // scope; progress and status churn must not wake the reconcile.
        if (changeInfo && changeInfo.url) engine.handleTabsChanged();
      });
    }
  }
  engine.syncPullAlarm({ immediateOnOpen: false }).catch(function () {});

  // The 2.1-2.2 bio verify marker has no reader since autobind was deleted
  // (2.5.13): delete any lingering copy at startup so it is never carried
  // forward. remove() is a no-op when the key is absent.
  store.removeLegacyBioMarker().catch(function () {});
  // Registry first: adoption/repair settles before the engine's first pull,
  // and the router awaits the same promise before dispatching. A failure is
  // fail-open on legacy keys (the pre-registry behavior), recorded once.
  registryReady = store.ensureScopeRegistry().catch(function (err) {
    return store.setLastError('scope_registry_failed');
  });
  function startEngine() {
    if (engineStartPromise) return;
    engineStartPromise = registryReady.then(function () { return engine.start(); })
      .catch(function (err) {
        dbg('sw.start_error', { message: String(err && err.message || err) });
      });
  }
  // v2.8.51: run the engine's first pull on EVERY worker wake, not only on
  // browser start / extension install. A wake caused by a message, an alarm or
  // a tabs event used to skip engine.start(), so the first pull waited for the
  // periodic alarm and a freshly opened page showed stale values. startEngine
  // is guarded by engineStartPromise, so the onStartup/onInstalled listeners
  // below stay harmless duplicates within one worker lifetime.
  startEngine();
  chrome.runtime.onStartup.addListener(startEngine);
  chrome.runtime.onInstalled.addListener(startEngine);
}
