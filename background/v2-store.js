// V2 storage layer.
//
// V1 stars keys (`bgd_qs_stars_<acct>_<gameId>`) stay the display source of
// truth so V1 code is untouched. This module owns every V2-namespaced key and
// the ONE apply() helper through which all v2-originated writes to V1 stars
// keys go: a single chrome.storage.local.set of {starsKey, metaKey, applyMarker}
// (a tombstone writes the marker first, then removes the stars key, so the
// change event always finds a marker).
//
// No bundler: the file is a plain script that also works under Node's CommonJS
// require for the unit tests.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.QS2Store = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PREFIX = 'bgd_qs2_';
  const SETTINGS_KEY = PREFIX + 'settings';
  const PENDING_KEY = PREFIX + 'pending_challenge';
  const ACTIVE_KEY = PREFIX + 'active_account';
  // v2.4.0 session-follow: the Backloggd page's sign-in state as reported by
  // the content script (a username + boolean read from the public DOM - never
  // session material). Null until the first report: the engine then keeps
  // legacy behavior.
  const SESSION_KEY = PREFIX + 'session';
  const SHARE_PUSH_PENDING_KEY = PREFIX + 'share_push_pending';
  // The 2.1-2.2 bio flow wrote a verify marker here and autobind stripped it
  // after a successful restore. Autobind was deleted in 2.5.13, so nothing
  // reads or writes the key now; it is named once so startup can delete a
  // lingering copy.
  const LEGACY_BIO_MARKER_KEY = PREFIX + 'autobind_marker';
  const DEFAULT_SERVER_URL = 'https://qs-sync.qs-sync.workers.dev';
  // Apply markers are short-lived: a storage event is delivered promptly after
  // the write, so anything older than this is stale bookkeeping, not an echo.
  const ECHO_TTL_MS = 30000;

  const DEFAULT_SETTINGS = Object.freeze({
    storageMode: 'local', // 'local' | 'sync'
    showOthers: true,
    shareEnabled: true,
    lastPullAt: 0,
    lastError: null,
    // The API origin is deploy-time configuration; localhost is the dev default
    // (manifest host_permissions documents the same value).
    serverUrl: DEFAULT_SERVER_URL,
  });

  // The API origin is deploy-time configuration. Only TLS origins are
  // accepted; plaintext HTTP survives solely for loopback development (the
  // manifest's localhost dev permission). Signed headers and rating bodies
  // must never travel cleartext to an arbitrary host, and an attacker-chosen
  // origin is what makes a signed request replayable elsewhere.
  function isAllowedServerUrl(value) {
    if (typeof value !== 'string' || !value) return false;
    let parsed = null;
    try { parsed = new URL(value); } catch (_) { return false; }
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol !== 'http:') return false;
    const host = parsed.hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  }
  function normalizeServerUrl(value) {
    return String(value).replace(/\/+$/, '');
  }

  function normalizeSettings(raw) {
    const s = Object.assign({}, DEFAULT_SETTINGS);
    if (!raw || typeof raw !== 'object') return s;
    if (raw.storageMode === 'sync' || raw.storageMode === 'local') s.storageMode = raw.storageMode;
    if (typeof raw.showOthers === 'boolean') s.showOthers = raw.showOthers;
    if (typeof raw.shareEnabled === 'boolean') s.shareEnabled = raw.shareEnabled;
    if (Number.isFinite(raw.lastPullAt) && raw.lastPullAt > 0) s.lastPullAt = raw.lastPullAt;
    if (raw.lastError === null || typeof raw.lastError === 'string') s.lastError = raw.lastError;
    if (isAllowedServerUrl(raw.serverUrl)) {
      s.serverUrl = normalizeServerUrl(raw.serverUrl);
    }
    return s;
  }

  // V1 key shapes (content/quarter-stars.js): the account scope is
  // encodeURIComponent(username) and is empty before identity resolution /
  // in the harness. The game id is always numeric, so splitting at the LAST
  // underscore is unambiguous even when the username contains '_'.
  function starsKey(account, gameId) {
    return 'bgd_qs_stars_' + (account ? account + '_' : '') + gameId;
  }
  function logKey(account, gameId) {
    return 'bgd_qs_log_' + (account ? account + '_' : '') + gameId;
  }
  function metaKey(account, gameId) { return PREFIX + 'meta_' + account + '_' + gameId; }
  function queueKey(account) { return PREFIX + 'queue_' + account; }
  function devKey(account) { return PREFIX + 'dev_' + account; }
  function migratedKey(account) { return PREFIX + 'migrated_' + account; }
  function applyKey(account) { return PREFIX + 'apply_' + account; }
  function lastPullKey(account) { return PREFIX + 'lastpull_' + account; }

  function parseStarsKey(key) {
    if (typeof key !== 'string' || key.indexOf('bgd_qs_stars_') !== 0) return null;
    const rest = key.slice('bgd_qs_stars_'.length);
    let m = /^(.+)_(\d+)$/.exec(rest);
    if (m) return { account: m[1], gameId: m[2] };
    m = /^(\d+)$/.exec(rest);
    if (m) return { account: '', gameId: m[1] };
    return null;
  }

  function createStore(options) {
    const opts = options || {};
    const chromeApi = opts.chrome || (typeof chrome !== 'undefined' ? chrome : null);
    const now = opts.now || function () { return Date.now(); };
    if (!chromeApi || !chromeApi.storage || !chromeApi.storage.local) {
      throw new Error('chrome.storage.local unavailable');
    }
    const local = chromeApi.storage.local;
    const runtimeError = function () {
      return chromeApi.runtime && chromeApi.runtime.lastError ? chromeApi.runtime.lastError : null;
    };

    function get(keys) {
      return new Promise(function (resolve, reject) {
        local.get(keys, function (items) {
          const err = runtimeError();
          if (err) reject(new Error(err.message));
          else resolve(items || {});
        });
      });
    }
    function set(items) {
      return new Promise(function (resolve, reject) {
        local.set(items, function () {
          const err = runtimeError();
          if (err) reject(new Error(err.message));
          else resolve();
        });
      });
    }
    function remove(keys) {
      return new Promise(function (resolve, reject) {
        local.remove(keys, function () {
          const err = runtimeError();
          if (err) reject(new Error(err.message));
          else resolve();
        });
      });
    }

    // Storage read-modify-write operations from different events can interleave
    // at await points inside one service worker; a per-key promise chain keeps
    // each logical update atomic.
    const locks = new Map();
    function withLock(name, fn) {
      const prev = locks.get(name) || Promise.resolve();
      const next = prev.then(fn, fn);
      locks.set(name, next.then(function () {}, function () {}));
      return next;
    }
    // Shared per-account lock: the sync engine holds it around a pull-apply
    // and around a user edit's meta write + queue upsert, so the two cannot
    // interleave and clobber each other's LWW decision.
    function withAccountLock(account, fn) {
      return withLock('account:' + account, fn);
    }
    // Serializes pending-challenge writes against bind/unbind: a verify that
    // spent network time must not clear a newer challenge or resurrect a
    // binding after a disconnect.
    function withPendingLock(fn) {
      return withLock('pending', fn);
    }

    /* ---------------- settings ---------------- */

    async function getSettings() {
      const items = await get(SETTINGS_KEY);
      return normalizeSettings(items[SETTINGS_KEY]);
    }

    function patchSettings(fields) {
      return withLock('settings', async function () {
        const cur = await getSettings();
        const next = normalizeSettings(Object.assign(cur, fields || {}));
        await set({ [SETTINGS_KEY]: next });
        return next;
      });
    }

    // User-facing patch: only the three options (plus serverUrl for tests /
    // deploy-time configuration). Engine bookkeeping is not user writable.
    function updateSettings(patch) {
      const p = patch || {};
      const clean = {};
      if (p.storageMode === 'local' || p.storageMode === 'sync') clean.storageMode = p.storageMode;
      if (typeof p.showOthers === 'boolean') clean.showOthers = p.showOthers;
      if (typeof p.shareEnabled === 'boolean') clean.shareEnabled = p.shareEnabled;
      if (typeof p.serverUrl === 'string' && isAllowedServerUrl(p.serverUrl)) {
        clean.serverUrl = normalizeServerUrl(p.serverUrl);
      }
      return patchSettings(clean);
    }
    // Pull watermarks are per account: one bound account's pull must not hide
    // another account's tombstones from a later pull. Two anchors are stored:
    // serverAt (the server clock's serverNow at pull time - `since=` filters
    // on received_at in the server frame) and wallAt (the client clock at the
    // same pull - only ever used for elapsed-time retention checks and
    // display, never compared against a server timestamp).
    async function getLastPullMeta(account) {
      const k = lastPullKey(account);
      const items = await get(k);
      const value = items[k];
      if (value && typeof value === 'object') {
        const serverAt = Number(value.serverAt);
        const wallAt = Number(value.wallAt);
        return {
          serverAt: Number.isFinite(serverAt) && serverAt > 0 ? serverAt : 0,
          wallAt: Number.isFinite(wallAt) && wallAt > 0 ? wallAt : 0,
        };
      }
      // Legacy shape (a plain client-clock stamp): usable as wallAt only; the
      // missing server anchor makes the next pull a safe full pull.
      const n = Number(value);
      return { serverAt: 0, wallAt: Number.isFinite(n) && n > 0 ? n : 0 };
    }
    function setLastPullMeta(account, serverAt, wallAt) {
      // serverAt 0 is a valid "no server anchor" state (client knows only the
      // wall clock): the next pull then runs without since= instead of
      // trusting a client timestamp in the server frame.
      if (!account || !Number.isFinite(wallAt) || wallAt <= 0) return Promise.resolve();
      const safeServerAt = Number.isFinite(serverAt) && serverAt > 0 ? serverAt : 0;
      return set({ [lastPullKey(account)]: { serverAt: safeServerAt, wallAt: wallAt } });
    }
    async function getLastPullAt(account) {
      const meta = await getLastPullMeta(account);
      return meta.wallAt;
    }
    function setLastPullAt(account, at) {
      if (!account || !Number.isFinite(at) || at <= 0) return Promise.resolve();
      return set({ [lastPullKey(account)]: at });
    }
    function setLastError(error) {
      const value = error === null || error === undefined ? null : String(error);
      return patchSettings({ lastError: value });
    }

    // Set when a shareEnabled PATCH to /v1/me failed (offline, server down):
    // the next pull alarm re-pushes the local value instead of adopting the
    // server's stale one, and the flag clears on success.
    async function getSharePushPending() {
      const items = await get(SHARE_PUSH_PENDING_KEY);
      return items[SHARE_PUSH_PENDING_KEY] === true;
    }
    function setSharePushPending(value) {
      if (value) return set({ [SHARE_PUSH_PENDING_KEY]: true });
      return remove(SHARE_PUSH_PENDING_KEY);
    }

    /* ---------------- device records ---------------- */

    async function getDevice(account) {
      if (!account) return null;
      const k = devKey(account);
      const items = await get(k);
      return items[k] || null;
    }
    async function setDevice(account, record) {
      await set({ [devKey(account)]: record });
      return record;
    }
    async function clearDevice(account) {
      if (!account) return;
      await remove(devKey(account));
    }
    async function listDevices() {
      const all = await get(null);
      const prefix = PREFIX + 'dev_';
      const out = [];
      Object.keys(all).forEach(function (k) {
        if (k.indexOf(prefix) !== 0) return;
        const rec = all[k];
        if (!rec || typeof rec !== 'object') return;
        out.push(Object.assign({ account: k.slice(prefix.length) }, rec));
      });
      return out;
    }

    // One-time cleanup of the dead bio verify marker: remove is a no-op when
    // the key is absent, and the key is never written again.
    function removeLegacyBioMarker() {
      return remove(LEGACY_BIO_MARKER_KEY);
    }

    async function getActiveAccount() {
      const items = await get(ACTIVE_KEY);
      return items[ACTIVE_KEY] || null;
    }
    async function setActiveAccount(account) {
      if (account) await set({ [ACTIVE_KEY]: account });
      else await remove(ACTIVE_KEY);
    }

    /* ---------------- browser session (content-script reports) ---------------- */

    // getSession() returns null when no session was ever reported. A stored
    // record that lost its shape (foreign writer, partial write) also reads
    // as null so the engine falls back to legacy behavior instead of gating
    // on garbage.
    async function getSession() {
      const items = await get(SESSION_KEY);
      const value = items[SESSION_KEY];
      if (!value || typeof value !== 'object' || typeof value.signedIn !== 'boolean') return null;
      return {
        username: typeof value.username === 'string' && value.username ? value.username : null,
        signedIn: value.signedIn,
        at: Number.isFinite(value.at) && value.at > 0 ? value.at : 0,
      };
    }
    function setSession(session) {
      const s = session || {};
      const record = {
        username: typeof s.username === 'string' && s.username ? s.username : null,
        signedIn: s.signedIn === true,
        at: Number.isFinite(s.at) && s.at > 0 ? s.at : now(),
      };
      return set({ [SESSION_KEY]: record });
    }

    /* ---------------- pending challenge (no secrets) ---------------- */

    async function getPending() {
      const items = await get(PENDING_KEY);
      return items[PENDING_KEY] || null;
    }
    async function setPending(pending) {
      await set({ [PENDING_KEY]: pending });
    }
    async function clearPending() {
      await remove(PENDING_KEY);
    }

    /* ---------------- per-game meta ---------------- */

    async function getMeta(account, gameId) {
      const k = metaKey(account, gameId);
      const items = await get(k);
      return items[k] || null;
    }
    async function setMeta(account, gameId, meta) {
      await set({ [metaKey(account, gameId)]: meta });
    }
    async function listMeta(account) {
      const all = await get(null);
      const prefix = PREFIX + 'meta_' + account + '_';
      const out = {};
      Object.keys(all).forEach(function (k) {
        if (k.indexOf(prefix) !== 0) return;
        // Accounts may share a prefix ("a" vs "a_b") and usernames may contain
        // '_': only a numeric remainder is this account's game id.
        const gameId = k.slice(prefix.length);
        if (!/^\d+$/.test(gameId)) return;
        out[gameId] = all[k];
      });
      return out;
    }

    /* ---------------- queue (one entry per game) ---------------- */

    async function getQueue(account) {
      const k = queueKey(account);
      const items = await get(k);
      const q = items[k];
      return q && typeof q === 'object' ? q : {};
    }
    function isDeadEntry(entry) {
      return !!(entry && entry.dead === true);
    }
    function upsertQueue(account, gameId, entry, cap) {
      return withLock('queue:' + account, async function () {
        const q = await getQueue(account);
        const exists = Object.prototype.hasOwnProperty.call(q, gameId);
        const ids = Object.keys(q);
        if (!exists) {
          // Dead entries can never be pushed again (bounded attempts), so they
          // must not count against the cap or wedge it forever. Evict them
          // first when room is needed: their reason already lives in
          // lastError, and block-never-drop still protects every live entry.
          const live = ids.filter(function (id) { return !isDeadEntry(q[id]); }).length;
          if (live >= cap) return { ok: false, reason: 'queue_full', size: ids.length };
          let need = ids.length - cap + 1;
          for (const id of ids) {
            if (need <= 0) break;
            if (isDeadEntry(q[id])) { delete q[id]; need--; }
          }
        }
        q[gameId] = entry;
        await set({ [queueKey(account)]: q });
        return { ok: true, size: Object.keys(q).length };
      });
    }
    // Removes only entries that are still exactly the pushed snapshot (a newer
    // edit to the same game during an in-flight push must survive).
    function removeQueueEntries(account, entries) {
      return withLock('queue:' + account, async function () {
        const q = await getQueue(account);
        let removed = 0;
        (entries || []).forEach(function (item) {
          const cur = q[item.gameId];
          const e = item.entry;
          if (cur && e && cur.stars === e.stars && cur.updatedAt === e.updatedAt &&
              (cur.deviceId || null) === (e.deviceId || null)) {
            delete q[item.gameId];
            removed++;
          }
        });
        if (removed) await set({ [queueKey(account)]: q });
        return { removed: removed, size: Object.keys(q).length };
      });
    }
    // Patches queue entries in place, but only while they still match the
    // pushed snapshot: a rejected push must not overwrite a newer user edit.
    function updateQueueEntries(account, updates) {
      return withLock('queue:' + account, async function () {
        const q = await getQueue(account);
        let updated = 0;
        (updates || []).forEach(function (item) {
          const cur = q[item.gameId];
          const e = item.entry;
          if (cur && e && cur.stars === e.stars && cur.updatedAt === e.updatedAt &&
              (cur.deviceId || null) === (e.deviceId || null)) {
            Object.assign(cur, item.patch || {});
            updated++;
          }
        });
        if (updated) await set({ [queueKey(account)]: q });
        return { updated: updated, size: Object.keys(q).length };
      });
    }
    async function queueSize(account) {
      // Dead entries are not pending work: counting them made the options
      // tile show a queue that can never drain.
      const q = await getQueue(account);
      return Object.keys(q).filter(function (id) { return !isDeadEntry(q[id]); }).length;
    }

    /* ---------------- migration flag ---------------- */

    async function isMigrated(account) {
      const items = await get(migratedKey(account));
      return items[migratedKey(account)] === true;
    }
    async function setMigrated(account) {
      await set({ [migratedKey(account)]: true });
    }

    /* ---------------- apply + echo markers ---------------- */

    // Per-key FIFO of recent applies: chrome.storage.onChanged may deliver a
    // change event after a newer apply for the same key has replaced the
    // marker. With one slot per key the older event looks like a user edit,
    // gets stamped with now() and clobbers the newer value on every device.
    const recentApplies = new Map();

    function pruneApplies(list) {
      const cutoff = now() - ECHO_TTL_MS;
      while (list.length && list[0].at < cutoff) list.shift();
      return list;
    }
    function rememberApply(key, marker) {
      let list = recentApplies.get(key);
      if (!list) { list = []; recentApplies.set(key, list); }
      list.push(marker);
      pruneApplies(list);
      if (!list.length) recentApplies.delete(key);
    }
    function forgetApply(key, marker) {
      const list = recentApplies.get(key);
      if (!list) return;
      const idx = list.indexOf(marker);
      if (idx >= 0) list.splice(idx, 1);
      if (!list.length) recentApplies.delete(key);
    }

    function apply(account, gameId, stars, meta) {
      const sk = starsKey(account, gameId);
      const marker = { key: sk, stars: stars, at: now() };
      return withLock('apply:' + account, async function () {
        // Remember before the write: the change event can be delivered before
        // the write callback resolves. A failed write forgets it again so it
        // cannot suppress a later real edit.
        rememberApply(sk, marker);
        try {
          if (stars === 0) {
            // Tombstone: marker first so the removal event can never arrive
            // before its marker; V1 treats an absent key as "no rating".
            await set({ [metaKey(account, gameId)]: meta, [applyKey(account)]: marker });
            await remove(sk);
          } else {
            await set({
              [sk]: stars,
              [metaKey(account, gameId)]: meta,
              [applyKey(account)]: marker,
            });
          }
        } catch (err) {
          forgetApply(sk, marker);
          throw err;
        }
      });
    }

    function normalizeStars(value) {
      if (value === undefined || value === null) return 0;
      const n = Number(value);
      return Number.isFinite(n) ? n : NaN;
    }

    async function isEcho(account, key, newValue) {
      const value = normalizeStars(newValue);
      if (!Number.isFinite(value)) return false;
      const list = recentApplies.get(key);
      if (list) {
        pruneApplies(list);
        for (let i = 0; i < list.length; i++) {
          if (list[i].stars === value) {
            list.splice(i, 1);
            if (!list.length) recentApplies.delete(key);
            return true;
          }
        }
      }
      const k = applyKey(account);
      const items = await get(k);
      const marker = items[k];
      if (marker && marker.key === key && marker.stars === value &&
          now() - marker.at <= ECHO_TTL_MS) {
        // Consume the persisted marker: a later event with the same value is a
        // real edit, not a replay of this apply.
        await withLock('apply:' + account, async function () {
          const cur = (await get(k))[k];
          if (cur && cur.key === marker.key && cur.stars === marker.stars && cur.at === marker.at) {
            await remove(k);
          }
        });
        return true;
      }
      return false;
    }

    /* ---------------- V1 stars keys ---------------- */

    async function getStars(account, gameId) {
      const k = starsKey(account, gameId);
      const items = await get(k);
      return items[k];
    }
    async function listStars(account) {
      const all = await get(null);
      const prefix = 'bgd_qs_stars_' + (account ? account + '_' : '');
      const out = {};
      Object.keys(all).forEach(function (k) {
        if (k.indexOf(prefix) !== 0) return;
        const gameId = k.slice(prefix.length);
        if (!/^\d+$/.test(gameId)) return;
        out[gameId] = all[k];
      });
      return out;
    }

    return {
      chrome: chromeApi,
      settingsKey: SETTINGS_KEY,
      starsKey: starsKey,
      parseStarsKey: parseStarsKey,
      get: get,
      set: set,
      remove: remove,
      getSettings: getSettings,
      updateSettings: updateSettings,
      getLastPullMeta: getLastPullMeta,
      setLastPullMeta: setLastPullMeta,
      getLastPullAt: getLastPullAt,
      setLastPullAt: setLastPullAt,
      setLastError: setLastError,
      getSharePushPending: getSharePushPending,
      setSharePushPending: setSharePushPending,
      getDevice: getDevice,
      setDevice: setDevice,
      clearDevice: clearDevice,
      listDevices: listDevices,
      getActiveAccount: getActiveAccount,
      setActiveAccount: setActiveAccount,
      removeLegacyBioMarker: removeLegacyBioMarker,
      getSession: getSession,
      setSession: setSession,
      getPending: getPending,
      setPending: setPending,
      clearPending: clearPending,
      getMeta: getMeta,
      setMeta: setMeta,
      listMeta: listMeta,
      getQueue: getQueue,
      upsertQueue: upsertQueue,
      removeQueueEntries: removeQueueEntries,
      updateQueueEntries: updateQueueEntries,
      queueSize: queueSize,
      isMigrated: isMigrated,
      setMigrated: setMigrated,
      apply: apply,
      isEcho: isEcho,
      getStars: getStars,
      listStars: listStars,
      withAccountLock: withAccountLock,
      withPendingLock: withPendingLock,
    };
  }

  return {
    PREFIX: PREFIX,
    SETTINGS_KEY: SETTINGS_KEY,
    PENDING_KEY: PENDING_KEY,
    ACTIVE_KEY: ACTIVE_KEY,
    SESSION_KEY: SESSION_KEY,
    LEGACY_BIO_MARKER_KEY: LEGACY_BIO_MARKER_KEY,
    DEFAULT_SERVER_URL: DEFAULT_SERVER_URL,
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    ECHO_TTL_MS: ECHO_TTL_MS,
    normalizeSettings: normalizeSettings,
    isAllowedServerUrl: isAllowedServerUrl,
    normalizeServerUrl: normalizeServerUrl,
    starsKey: starsKey,
    logKey: logKey,
    metaKey: metaKey,
    queueKey: queueKey,
    devKey: devKey,
    migratedKey: migratedKey,
    applyKey: applyKey,
    lastPullKey: lastPullKey,
    parseStarsKey: parseStarsKey,
    createStore: createStore,
  };
});
