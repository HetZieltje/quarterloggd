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
    verboseDebug: false,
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
  // Allowlist: the shipped worker origin, any *.workers.dev deployment,
  // or loopback (http/https) for local dev. Any other HTTPS host is
  // rejected, so a settings-write primitive cannot silently redirect
  // ratings + signed requests to an attacker origin. The canonical 7th
  // field stays normalizeOrigin(serverOrigin) client-side and url.origin
  // server-side; this only narrows which origin may be configured.
  function isLoopbackHost(host) {
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  }
  function isAllowedServerUrl(value) {
    if (typeof value !== 'string' || !value) return false;
    let parsed = null;
    try { parsed = new URL(value); } catch (_) { return false; }
    if (isLoopbackHost(parsed.hostname)) {
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    }
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'qs-sync.qs-sync.workers.dev' || host.slice(-13) === '.workers.dev';
  }
  function serverOriginOf(value) {
    try { return new URL(value).origin; } catch (_) { return null; }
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
    if (typeof raw.verboseDebug === 'boolean') s.verboseDebug = raw.verboseDebug;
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

  /* ---------------- scope registry: pure helpers ---------------- */
  // One chrome.storage.local.set is the batch unit available; whether a kill
  // mid-write can tear a batch is unproven, so every registry write below is
  // one set batch followed by a remove batch, and repair rebuilds from the
  // device record if the pair is interrupted.

  const REGISTRY_V = 1;
  const REUSE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
  const PROOF_READ_TTL_MS = 15 * 60 * 1000;
  const PROOF_DEVICE_TTL_MS = 60 * 1000;
  const COMBINE_GC_MS = 24 * 60 * 60 * 1000;
  const ACTIVE_SCOPE_KEY = PREFIX + 'active_scope';
  const SCOPE_BOOT_KEY = PREFIX + 'scope_boot';
  const COMBINE_PLAN_KEY = PREFIX + 'combine_plan';
  const SCOPE_PREFIX = PREFIX + 'scope_';
  const UID_PREFIX = PREFIX + 'uid_';
  const PUB_PREFIX = PREFIX + 'pub_';
  const PROOF_PREFIX = PREFIX + 'proof_';
  const RETIRED_PREFIX = PREFIX + 'retired_';
  const MERGE_PREFIX = PREFIX + 'merge_';

  // The alias-key suffix. The content script's copy must match byte-for-byte.
  function nameKey(username) {
    if (typeof username !== 'string' || !username) return null;
    try { return encodeURIComponent(username.toLowerCase()); } catch (_) { return null; }
  }
  function validUserId(v) {
    if (typeof v === 'boolean' || v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  function validPublicId(v) {
    return typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null;
  }
  // A sid is a bare encoded name (never contains ':') or a fork 'u:<identity>'.
  function isValidSid(sid) {
    if (typeof sid !== 'string' || !sid || sid.length > 160) return false;
    if (sid.indexOf('/') !== -1 || /[\x00-\x1f\x7f]/.test(sid)) return false;
    return sid.indexOf(':') === -1 || /^u:[A-Za-z0-9_-]+$/.test(sid);
  }
  function forkSid(userId, publicId) {
    const p = validPublicId(publicId);
    if (p) return 'u:' + p;
    const u = validUserId(userId);
    return u ? 'u:' + u : null;
  }
  function identityOf(rec) {
    if (!rec || typeof rec !== 'object') return null;
    const userId = validUserId(rec.userId);
    if (!userId) return null;
    return { userId: userId, publicId: validPublicId(rec.publicId) };
  }
  function publicIdsCompatible(a, b) {
    const pa = validPublicId(a);
    const pb = validPublicId(b);
    return pa === null || pb === null || pa === pb;
  }
  function identityCompatible(a, b) {
    const ia = identityOf(a);
    const ib = identityOf(b);
    if (!ia || !ib) return false;
    return ia.userId === ib.userId && publicIdsCompatible(ia.publicId, ib.publicId);
  }
  function scopeKey(nk) { return SCOPE_PREFIX + nk; }
  function uidKey(userId) { return UID_PREFIX + userId; }
  function pubKey(publicId) { return PUB_PREFIX + publicId; }
  function proofKey(nk) { return PROOF_PREFIX + nk; }
  function retiredKey(deviceId) { return RETIRED_PREFIX + deviceId; }
  function mergeKey(srcSid) { return MERGE_PREFIX + srcSid; }
  function isRegistryKey(key) {
    if (typeof key !== 'string') return false;
    return key === ACTIVE_SCOPE_KEY || key === SCOPE_BOOT_KEY || key === COMBINE_PLAN_KEY ||
      key.indexOf(SCOPE_PREFIX) === 0 || key.indexOf(UID_PREFIX) === 0 ||
      key.indexOf(PUB_PREFIX) === 0 || key.indexOf(PROOF_PREFIX) === 0 ||
      key.indexOf(RETIRED_PREFIX) === 0 || key.indexOf(MERGE_PREFIX) === 0;
  }
  // Combine winner rule for one game: src wins only when stamped and strictly
  // newer under (updatedAt, deviceId); ties and stamps-less sources keep dst.
  function lwwSrcWins(srcMeta, dstMeta) {
    const stamped = function (m) {
      return !!(m && typeof m === 'object' && Number.isFinite(m.updatedAt) && m.updatedAt > 0);
    };
    if (!stamped(srcMeta)) return false;
    if (!stamped(dstMeta)) return true;
    if (srcMeta.updatedAt !== dstMeta.updatedAt) return srcMeta.updatedAt > dstMeta.updatedAt;
    return String(srcMeta.deviceId || '') > String(dstMeta.deviceId || '');
  }
  function accountGroupKey(account) {
    try { return encodeURIComponent(decodeURIComponent(String(account)).toLowerCase()); }
    catch (_) { return String(account).toLowerCase(); }
  }
  function displayNameFor(account) {
    try { return decodeURIComponent(String(account)); } catch (_) { return String(account); }
  }
  function parseLogKey(key) {
    if (typeof key !== 'string' || key.indexOf('bgd_qs_log_') !== 0) return null;
    const rest = key.slice('bgd_qs_log_'.length);
    let m = /^(.+)_(\d+)$/.exec(rest);
    if (m) return { account: m[1], gameId: m[2] };
    m = /^(\d+)$/.exec(rest);
    if (m) return { account: '', gameId: m[1] };
    return null;
  }
  // Account-bearing key -> {family, account, gameId?}. Null for globals,
  // registry keys and the unscoped '' family (content-script migration owns it).
  function parseAccountKey(key) {
    if (typeof key !== 'string' || isRegistryKey(key)) return null;
    let p = parseStarsKey(key);
    if (p) return p.account ? { family: 'stars', account: p.account, gameId: p.gameId } : null;
    p = parseLogKey(key);
    if (p) return p.account ? { family: 'log', account: p.account, gameId: p.gameId } : null;
    const restOf = function (prefix) {
      return key.indexOf(prefix) === 0 ? key.slice(prefix.length) : null;
    };
    let rest = restOf(PREFIX + 'meta_');
    if (rest !== null) {
      const m = /^(.+)_(\d+)$/.exec(rest);
      return m ? { family: 'meta', account: m[1], gameId: m[2] } : null;
    }
    const whole = [
      [PREFIX + 'queue_', 'queue'],
      [PREFIX + 'dev_', 'dev'],
      [PREFIX + 'migrated_', 'migrated'],
      [PREFIX + 'apply_', 'apply'],
      [PREFIX + 'lastpull_', 'lastpull'],
    ];
    for (let i = 0; i < whole.length; i++) {
      rest = restOf(whole[i][0]);
      if (rest !== null) return rest ? { family: whole[i][1], account: rest } : null;
    }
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
    // Cross-suspend note (C1): MV3 evaporates these chains on SW kill,
    // but Chrome runs at most one SW instance for this extension, so a
    // chain can never be held by a live rival -- a dead instance's
    // continuation never resumes. What must survive is state, not the
    // chain: every critical section re-reads storage inside the lock
    // (never acts on a pre-await snapshot), and echo markers are
    // persisted in the apply batch itself (apply/isEcho), so mutual
    // exclusion-by-re-read and echo suppression both hold after a wake.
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

    // User-facing patch: only the four user-facing options (plus serverUrl for
    // tests / deploy-time configuration). Engine bookkeeping is not user
    // writable. Dropping a key here silently discards the save: the page
    // re-renders from the returned settings, so a checkbox whose key is
    // missing from clean flips itself back off the moment it is clicked.
    function updateSettings(patch) {
      const p = patch || {};
      const clean = {};
      if (p.storageMode === 'local' || p.storageMode === 'sync') clean.storageMode = p.storageMode;
      if (typeof p.showOthers === 'boolean') clean.showOthers = p.showOthers;
      if (typeof p.shareEnabled === 'boolean') clean.shareEnabled = p.shareEnabled;
      if (typeof p.verboseDebug === 'boolean') clean.verboseDebug = p.verboseDebug;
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
    // on garbage. The widened normalizer also carries sid (an SW-resolved
    // display hint, never a gate input): a valid sid or null, garbage nulls.
    // Older readers pick known fields and ignore sid, so the write is safe
    // to roll back to.
    function normalizeSessionValue(value) {
      if (!value || typeof value !== 'object' || typeof value.signedIn !== 'boolean') return null;
      return {
        username: typeof value.username === 'string' && value.username ? value.username : null,
        signedIn: value.signedIn,
        at: Number.isFinite(value.at) && value.at > 0 ? value.at : 0,
        sid: isValidSid(value.sid) ? value.sid : null,
      };
    }
    async function getSession() {
      const items = await get(SESSION_KEY);
      return normalizeSessionValue(items[SESSION_KEY]);
    }
    function setSession(session) {
      const s = session || {};
      const record = {
        username: typeof s.username === 'string' && s.username ? s.username : null,
        signedIn: s.signedIn === true,
        at: Number.isFinite(s.at) && s.at > 0 ? s.at : now(),
        sid: isValidSid(s.sid) ? s.sid : null,
      };
      return set({ [SESSION_KEY]: record });
    }

    /* ---------------- pending challenge (no secrets) ---------------- */

    async function getPending() {
      const items = await get(PENDING_KEY);
      const pending = items[PENDING_KEY] || null;
      // The challenge token is a bearer credential in plaintext local
      // storage: enforce its server expiry (and drop long-stale records
      // past a day even if no expiry was stamped) so it cannot sit
      // usable indefinitely. clearPending() on use/verify remains the
      // caller's job; this is the bounds-it half.
      if (pending && typeof pending === 'object') {
        const exp = Number(pending.expiresAt);
        const created = Number(pending.createdAt) || Number(pending.at) || 0;
        if ((Number.isFinite(exp) && exp > 0 && now() > exp) ||
            (created > 0 && now() - created > 24 * 60 * 60 * 1000)) {
          try { await remove(PENDING_KEY); } catch (_) { await setLastError('pending_expired_clear_failed'); }
          return null;
        }
      }
      return pending;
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
    // Bulk meta read for a known id set: one get(keys) instead of one
    // round-trip per game (M5 pull/drain perf).
    async function getMetas(account, gameIds) {
      const out = {};
      const ids = (gameIds || []).map(function (g) { return String(g); });
      if (!ids.length) return out;
      const keys = ids.map(function (g) { return metaKey(account, g); });
      const items = await get(keys);
      ids.forEach(function (g) { const v = items[metaKey(account, g)]; if (v !== undefined) out[g] = v; });
      return out;
    }
    // Bulk meta write: one set() for the whole batch (M5).
    async function setMetas(account, entries) {
      const batch = {};
      (entries || []).forEach(function (e) { if (e && e.gameId !== undefined) batch[metaKey(account, e.gameId)] = e.meta; });
      if (Object.keys(batch).length) await set(batch);
    }
    // Stamp syncedAt for accepted push snapshots in ONE read-modify-write
    // under the queue lock: metas read via one get(keys), queue read once,
    // all stamps written in one set(). A snapshot is skipped when its meta
    // moved on or a newer queue entry replaced it during the flight --
    // exactly the per-item guard, without per-item round-trips.
    function stampSyncedAt(account, snapshots) {
      const list = snapshots || [];
      if (!list.length) return Promise.resolve({ stamped: 0 });
      return withLock('queue:' + account, async function () {
        const ids = list.map(function (it) { return String(it.gameId); });
        const metas = await getMetas(account, ids);
        const q = await getQueue(account);
        const batch = {};
        let stamped = 0;
        list.forEach(function (item) {
          const g = String(item.gameId);
          const e = item.entry || {};
          const metaNow = metas[g];
          if (!metaNow || metaNow.updatedAt !== e.updatedAt) return;
          const cur = q[g];
          if (cur && cur.updatedAt === e.updatedAt && cur.stars === e.stars) return;
          batch[metaKey(account, g)] = {
            updatedAt: metaNow.updatedAt,
            deviceId: metaNow.deviceId || null,
            syncedAt: now(),
          };
          stamped++;
        });
        if (stamped) await set(batch);
        return { stamped: stamped };
      });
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

    // The persisted FIFO lives inside the single apply marker value
    // (marker.recent): apply stays ONE set of {stars, meta, marker}
    // while the full recent-apply history survives SW suspend.
    async function loadApplyList(account) {
      const k = applyKey(account);
      const items = await get(k);
      const marker = items[k];
      const list = [];
      if (marker && Array.isArray(marker.recent)) {
        marker.recent.forEach(function (m) {
          if (m && typeof m.key === 'string' && Number.isFinite(m.stars) && Number.isFinite(m.at)) list.push(m);
        });
      }
      return pruneApplies(list);
    }
    async function saveApplyList(account, list) {
      pruneApplies(list);
      while (list.length > 200) list.shift();
      const k = applyKey(account);
      const items = await get(k);
      const cur = items[k];
      if (!cur || typeof cur !== 'object') { if (list.length) await set({ [k]: { key: list[list.length - 1].key, stars: list[list.length - 1].stars, at: list[list.length - 1].at, recent: list.slice() } }); return; }
      const next = Object.assign({}, cur);
      if (list.length) next.recent = list.slice(); else delete next.recent;
      await set({ [k]: next });
    }

    function apply(account, gameId, stars, meta) {
      const sk = starsKey(account, gameId);
      const marker = { key: sk, stars: stars, at: now() };
      return withLock('apply:' + account, async function () {
        // Persist the echo FIFO in the SAME batch as the write (and, for
        // tombstones, in the marker-first batch): an SW suspend between
        // apply and the change event must not lose echo suppression (C1).
        const list = await loadApplyList(account);
        // Merge any in-memory-only entries from this instance.
        const mem = recentApplies.get(sk);
        if (mem) mem.forEach(function (m) {
          if (!list.some(function (x) { return x.key === m.key && x.at === m.at && x.stars === m.stars; })) list.push(m);
        });
        list.push(marker);
        pruneApplies(list);
        // De-duplicate by (key, stars): a resumed/replayed apply of the
        // same value must not grow the persisted FIFO (idempotent dump).
        const seen = {};
        const deduped = [];
        list.forEach(function (m) {
          const kk = m.key + '|' + m.stars;
          if (seen[kk]) return;
          seen[kk] = true; deduped.push(m);
        });
        list.length = 0;
        deduped.forEach(function (m) { list.push(m); });
        while (list.length > 200) list.shift();
        rememberApply(sk, marker);
        const persistedMarker = Object.assign({}, marker, { recent: list.slice() });
        try {
          if (stars === 0) {
            await set({ [metaKey(account, gameId)]: meta, [applyKey(account)]: persistedMarker });
            await remove(sk);
          } else {
            await set({
              [sk]: stars,
              [metaKey(account, gameId)]: meta,
              [applyKey(account)]: persistedMarker,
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

    // Echo consumption across the three stores (in-memory ring,
    // persisted marker.recent FIFO, legacy top-level marker). A record
    // left in any store after its echo was consumed must never swallow
    // a later genuine edit back to the applied value:
    //  - Memory hit: splice the ring and remember a tombstone
    //    {key, stars, at} in consumedApplies. No storage write (the
    //    apply already wrote one set; a second set here would emit a
    //    spurious onChanged for the marker key).
    //  - Persisted/top hit with a matching tombstone (same key+stars,
    //    at <= tombstone.at, within TTL): the echo was already consumed
    //    in this instance -- clean the persisted stores now (one marker
    //    rewrite/removal under the apply lock) and report NOT an echo,
    //    so the genuine edit queues.
    //  - Persisted/top hit with no tombstone: a genuinely unconsumed
    //    echo (e.g. delivered after an SW restart, when consumedApplies
    //    is empty but the persisted FIFO survived): consume it from
    //    every store and report an echo.
    // Residual: an echo consumed pre-restart followed by a genuine
    // edit-back post-restart (before any new apply) sees no tombstone
    // and is suppressed once; that consumption cleans all stores, so
    // the next edit-back queues.
    const consumedApplies = [];
    function pruneConsumed() {
      const cutoff = now() - ECHO_TTL_MS;
      while (consumedApplies.length && consumedApplies[0].at < cutoff) consumedApplies.shift();
    }
    function findConsumed(key, value, at) {
      pruneConsumed();
      for (let i = consumedApplies.length - 1; i >= 0; i--) {
        const c = consumedApplies[i];
        if (c.key === key && c.stars === value && at <= c.at) return c;
      }
      return null;
    }
    // One marker rewrite/removal under the apply lock: drop one matching
    // recent entry, neuter a matching top level (at=0 is outside every
    // TTL check), remove the key when nothing remains.
    async function cleanupPersistedEcho(account, key, value) {
      const cutoff = now() - ECHO_TTL_MS;
      return withLock('apply:' + account, async function () {
        const k = applyKey(account);
        const marker = (await get(k))[k];
        if (!marker || typeof marker !== 'object') return false;
        const list = pruneApplies(Array.isArray(marker.recent) ? marker.recent.slice() : []);
        let hit = -1;
        for (let i = 0; i < list.length; i++) {
          if (list[i].key === key && list[i].stars === value && list[i].at >= cutoff) { hit = i; break; }
        }
        if (hit >= 0) list.splice(hit, 1);
        const topMatches = marker.key === key && marker.stars === value &&
          Number.isFinite(marker.at) && now() - marker.at <= ECHO_TTL_MS;
        if (hit < 0 && !topMatches) return false;
        if (!list.length && topMatches) {
          await remove(k);
        } else {
          const next = Object.assign({}, marker);
          if (topMatches) next.at = 0;
          if (list.length) next.recent = list; else delete next.recent;
          await set({ [k]: next });
        }
        return true;
      });
    }

    async function isEcho(account, key, newValue) {
      const value = normalizeStars(newValue);
      if (!Number.isFinite(value)) return false;
      const cutoff = now() - ECHO_TTL_MS;
      // 1) In-memory ring hit: consume + tombstone, no storage write.
      const mem = recentApplies.get(key);
      if (mem) {
        pruneApplies(mem);
        for (let i = 0; i < mem.length; i++) {
          if (mem[i].stars === value) {
            const consumed = mem[i];
            mem.splice(i, 1);
            if (!mem.length) recentApplies.delete(key);
            pruneConsumed();
            consumedApplies.push({ key: key, stars: value, at: consumed.at });
            return true;
          }
        }
      }
      // 2) Persisted stores.
      const k = applyKey(account);
      const marker = (await get(k))[k];
      if (!marker || typeof marker !== 'object') return false;
      const recent = Array.isArray(marker.recent) ? marker.recent : [];
      let recentHitAt = null;
      for (let i = 0; i < recent.length; i++) {
        const m = recent[i];
        if (m && m.key === key && m.stars === value && Number.isFinite(m.at) && m.at >= cutoff) { recentHitAt = m.at; break; }
      }
      const topHit = marker.key === key && marker.stars === value &&
        Number.isFinite(marker.at) && now() - marker.at <= ECHO_TTL_MS;
      if (recentHitAt === null && !topHit) return false;
      const hitAt = recentHitAt !== null ? recentHitAt : marker.at;
      if (findConsumed(key, value, hitAt)) {
        // Already consumed in this instance: clean up, not an echo.
        await cleanupPersistedEcho(account, key, value);
        return false;
      }
      await cleanupPersistedEcho(account, key, value);
      return true;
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

    /* ---------------- scope registry ---------------- */
    // Lock ownership: caller-holds methods (planBind, commitBind,
    // executeCombine) take no lock and may only run inside a registry lock the
    // caller holds. Internal-lock methods take withRegistryLock themselves and
    // share the snapshot helpers below; they must never call each other (the
    // lock chains are not reentrant, so nesting queues forever).
    function withRegistryLock(fn) {
      return withLock('registry', fn);
    }
    function invalidIdentityError() {
      return new Error('scope_invalid_identity');
    }
    function normalizeAliasEntry(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !isValidSid(raw.sid)) return null;
      return {
        sid: raw.sid,
        userId: validUserId(raw.userId),
        publicId: validPublicId(raw.publicId),
        username: typeof raw.username === 'string' ? raw.username : '',
        at: Number.isFinite(raw.at) && raw.at > 0 ? raw.at : 0,
      };
    }
    function normalizeProofEntry(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
      const userId = validUserId(raw.userId);
      if (!userId) return null;
      const source = raw.source === 'bind' || raw.source === 'read' || raw.source === 'device'
        ? raw.source : null;
      if (!source) return null;
      return {
        userId: userId,
        publicId: validPublicId(raw.publicId),
        username: typeof raw.username === 'string' && raw.username ? raw.username : '',
        at: Number.isFinite(raw.at) && raw.at > 0 ? raw.at : 0,
        source: source,
      };
    }
    function isUsableDeviceRecord(rec) {
      return !!(rec && typeof rec === 'object' && !Array.isArray(rec) &&
        validUserId(rec.userId) &&
        typeof rec.deviceId === 'string' && rec.deviceId.length > 0 &&
        typeof rec.username === 'string' && rec.username.length > 0 &&
        Number.isFinite(rec.boundAt) && rec.boundAt > 0);
    }
    function collectDevices(all) {
      const valid = [];
      const invalid = [];
      const prefix = PREFIX + 'dev_';
      Object.keys(all).sort().forEach(function (k) {
        if (k.indexOf(prefix) !== 0) return;
        const sid = k.slice(prefix.length);
        const rec = all[k];
        if (isUsableDeviceRecord(rec)) {
          valid.push({
            sid: sid, record: rec,
            userId: validUserId(rec.userId), publicId: validPublicId(rec.publicId),
          });
        } else {
          invalid.push(sid);
        }
      });
      return { valid: valid, invalid: invalid };
    }
    function candidateSidFor(devs, userId, publicId, all) {
      const sids = devs.map(function (d) { return d.sid; }).sort();
      if (sids.length === 1) return sids[0];
      const bySid = {};
      devs.forEach(function (d) { bySid[d.sid] = d; });
      const idxOk = function (raw) {
        return !!(raw && typeof raw === 'object' && sids.indexOf(raw.sid) !== -1 &&
          validUserId(raw.userId) === userId && publicIdsCompatible(raw.publicId, publicId));
      };
      if (idxOk(all[uidKey(userId)])) return all[uidKey(userId)].sid;
      if (publicId && idxOk(all[pubKey(publicId)])) return all[pubKey(publicId)].sid;
      for (let i = 0; i < sids.length; i++) {
        const nk = nameKey(bySid[sids[i]].record.username);
        const alias = nk ? all[scopeKey(nk)] : null;
        if (alias && alias.sid === sids[i]) return sids[i];
      }
      return sids[0];
    }
    // Identity groups over valid devices. A rowid-reuse userId (several distinct
    // non-null publicIds) splits into one identity per publicId; the uid_ index
    // then follows the latest boundAt device across the whole userId group.
    function identityGroupsFromValid(valid, all) {
      const byUser = {};
      valid.forEach(function (d) {
        (byUser[d.userId] = byUser[d.userId] || []).push(d);
      });
      const userGroups = [];
      const identities = [];
      const conflicts = [];
      Object.keys(byUser).sort(function (a, b) { return Number(a) - Number(b); }).forEach(function (uk) {
        const userId = Number(uk);
        const devs = byUser[uk];
        const pubs = {};
        devs.forEach(function (d) { if (d.publicId) pubs[d.publicId] = true; });
        const pubList = Object.keys(pubs).sort();
        if (pubList.length > 1) {
          let latest = devs[0];
          devs.forEach(function (d) {
            const cur = latest.record.boundAt;
            if (d.record.boundAt > cur ||
                (d.record.boundAt === cur && d.sid < latest.sid)) latest = d;
          });
          const subs = {};
          devs.forEach(function (d) {
            const key = d.publicId || '';
            (subs[key] = subs[key] || []).push(d);
          });
          const subgroups = Object.keys(subs).sort().map(function (pk) {
            const sub = subs[pk];
            const id = {
              userId: userId, publicId: pk || null, devs: sub,
              sids: sub.map(function (d) { return d.sid; }).sort(),
              candidateSid: candidateSidFor(sub, userId, pk || null, all),
              conflict: sub.length > 1, rowidReuse: true,
            };
            identities.push(id);
            if (id.conflict) conflicts.push({ userId: userId, publicId: id.publicId, sids: id.sids.slice() });
            return id;
          });
          userGroups.push({ userId: userId, devs: devs, rowidReuse: true, subgroups: subgroups, uidCandidateSid: latest.sid, uidCandidateDev: latest });
        } else {
          const pub = pubList.length ? pubList[0] : null;
          const id = {
            userId: userId, publicId: pub, devs: devs,
            sids: devs.map(function (d) { return d.sid; }).sort(),
            candidateSid: candidateSidFor(devs, userId, pub, all),
            conflict: devs.length > 1, rowidReuse: false,
          };
          identities.push(id);
          if (id.conflict) conflicts.push({ userId: userId, publicId: pub, sids: id.sids.slice() });
          const candDev = devs.filter(function (d) { return d.sid === id.candidateSid; })[0];
          userGroups.push({ userId: userId, devs: devs, rowidReuse: false, subgroups: [id], uidCandidateSid: id.candidateSid, uidCandidateDev: candDev });
        }
      });
      const conflictSids = new Set();
      conflicts.forEach(function (c) { c.sids.forEach(function (s) { conflictSids.add(s); }); });
      return { userGroups: userGroups, identities: identities, conflicts: conflicts, conflictSids: conflictSids };
    }
    function findInSnapshot(all, identity) {
      const collected = collectDevices(all);
      const matches = collected.valid.filter(function (d) {
        return identityCompatible({ userId: d.userId, publicId: d.publicId }, identity);
      });
      if (matches.length !== 1) return null;
      return { sid: matches[0].sid, record: matches[0].record };
    }
    function queuedAlias(all, setBatch, nk) {
      const key = scopeKey(nk);
      if (setBatch && setBatch[key]) return normalizeAliasEntry(setBatch[key]);
      return normalizeAliasEntry(all[key]);
    }

    /* ---------------- registry reads (internal-lock) ---------------- */

    function getScopeByName(username) {
      return withRegistryLock(async function () {
        const nk = nameKey(username);
        if (!nk) return null;
        const items = await get(scopeKey(nk));
        const entry = normalizeAliasEntry(items[scopeKey(nk)]);
        if (!entry) return null;
        if (!entry.username) entry.username = String(username);
        return entry;
      });
    }
    function getUidScope(userId) {
      return withRegistryLock(async function () {
        const uid = validUserId(userId);
        if (!uid) return null;
        const items = await get(uidKey(uid));
        return normalizeAliasEntry(items[uidKey(uid)]);
      });
    }
    function getPubScope(publicId) {
      return withRegistryLock(async function () {
        const pid = validPublicId(publicId);
        if (!pid) return null;
        const items = await get(pubKey(pid));
        return normalizeAliasEntry(items[pubKey(pid)]);
      });
    }
    function findDeviceByIdentity(identity) {
      return withRegistryLock(async function () {
        const id = identityOf(identity);
        if (!id) return null;
        const all = await get(null);
        return findInSnapshot(all, id);
      });
    }
    function resolveScope(username, opts) {
      return withRegistryLock(async function () {
        const fallback = function (sid) {
          return {
            sid: sid, userId: null, publicId: null,
            username: typeof username === 'string' ? username : '',
            at: 0, source: 'fallback',
          };
        };
        if (typeof username !== 'string' || !username) return fallback('');
        const nk = nameKey(username);
        let bare = '';
        try { bare = encodeURIComponent(username); } catch (_) { bare = username; }
        if (!nk) return fallback(bare);
        const items = await get(scopeKey(nk));
        const existing = normalizeAliasEntry(items[scopeKey(nk)]);
        if (existing) {
          return {
            sid: existing.sid, userId: existing.userId, publicId: existing.publicId,
            username: existing.username || username, at: existing.at, source: 'alias',
          };
        }
        if (opts && opts.create === false) return fallback(bare);
        const entry = { sid: bare, userId: null, publicId: null, username: username, at: now() };
        await set({ [scopeKey(nk)]: entry });
        return {
          sid: bare, userId: null, publicId: null,
          username: username, at: entry.at, source: 'fresh',
        };
      });
    }
    function getActiveScope() {
      return withRegistryLock(async function () {
        const all = await get(null);
        const direct = all[ACTIVE_SCOPE_KEY];
        if (isValidSid(direct)) return direct;
        const legacy = all[ACTIVE_KEY];
        if (typeof legacy === 'string' && legacy) {
          const nk = nameKey(displayNameFor(legacy));
          const alias = nk ? normalizeAliasEntry(all[scopeKey(nk)]) : null;
          if (alias) return alias.sid;
          if (isValidSid(legacy)) return legacy;
          if (all[devKey(legacy)]) return legacy;
        }
        return null;
      });
    }
    function setActiveScope(sid) {
      return withRegistryLock(async function () {
        if (isValidSid(sid)) await set({ [ACTIVE_SCOPE_KEY]: sid });
        else await remove(ACTIVE_SCOPE_KEY);
      });
    }
    function getProof(username) {
      return withRegistryLock(async function () {
        const nk = nameKey(username);
        if (!nk) return null;
        const items = await get(proofKey(nk));
        return normalizeProofEntry(items[proofKey(nk)]);
      });
    }
    function setProof(proof) {
      return withRegistryLock(async function () {
        const p = proof || {};
        const userId = validUserId(p.userId);
        const nk = nameKey(p.username);
        if (!userId || !nk) throw invalidIdentityError();
        const source = p.source === 'read' || p.source === 'device' ? p.source : 'bind';
        const record = {
          userId: userId,
          publicId: validPublicId(p.publicId),
          username: p.username,
          at: Number.isFinite(p.at) && p.at > 0 ? p.at : now(),
          source: source,
        };
        await set({ [proofKey(nk)]: record });
        return record;
      });
    }
    function clearProof(username) {
      return withRegistryLock(async function () {
        const nk = nameKey(username);
        if (!nk) return;
        await remove(proofKey(nk));
      });
    }
    function listParked() {
      return withRegistryLock(async function () {
        const all = await get(null);
        const out = [];
        Object.keys(all).sort().forEach(function (k) {
          if (k.indexOf(RETIRED_PREFIX) !== 0) return;
          const park = all[k];
          if (!park || typeof park !== 'object' || Array.isArray(park)) return;
          out.push({
            deviceId: k.slice(RETIRED_PREFIX.length),
            sid: typeof park.sid === 'string' ? park.sid : '',
            reason: typeof park.reason === 'string' && park.reason ? park.reason : 'superseded',
            parkedAt: Number.isFinite(park.parkedAt) ? park.parkedAt : 0,
            attempts: Number.isFinite(park.attempts) && park.attempts >= 0 ? Math.floor(park.attempts) : 0,
            lastError: typeof park.lastError === 'string' ? park.lastError : null,
            nextRetryAt: Number.isFinite(park.nextRetryAt) ? park.nextRetryAt : 0,
            record: park.record || null,
          });
        });
        return out;
      });
    }
    function listScopes() {
      return withRegistryLock(async function () {
        const all = await get(null);
        const collected = collectDevices(all);
        const groups = identityGroupsFromValid(collected.valid, all);
        const devBySid = {};
        collected.valid.forEach(function (d) { devBySid[d.sid] = d; });
        const aliasBySid = {};
        const indexBySid = {};
        const journalSids = new Set();
        Object.keys(all).sort().forEach(function (k) {
          if (k.indexOf(SCOPE_PREFIX) === 0) {
            const a = normalizeAliasEntry(all[k]);
            if (a && !aliasBySid[a.sid]) aliasBySid[a.sid] = a;
          } else if (k.indexOf(UID_PREFIX) === 0 || k.indexOf(PUB_PREFIX) === 0) {
            const e = normalizeAliasEntry(all[k]);
            if (e) indexBySid[e.sid] = e;
          } else if (k.indexOf(MERGE_PREFIX) === 0) {
            journalSids.add(k.slice(MERGE_PREFIX.length));
            const j = all[k];
            if (j && typeof j === 'object' && typeof j.dstSid === 'string') journalSids.add(j.dstSid);
          }
        });
        const sids = new Set();
        Object.keys(all).forEach(function (k) {
          const p = parseAccountKey(k);
          if (p) sids.add(p.account);
        });
        return Array.from(sids).sort().map(function (sid) {
          let stars = 0;
          let meta = 0;
          Object.keys(all).forEach(function (k) {
            const ps = parseStarsKey(k);
            if (ps && ps.account === sid) stars++;
          });
          const metaPrefix = PREFIX + 'meta_' + sid + '_';
          Object.keys(all).forEach(function (k) {
            if (k.indexOf(metaPrefix) === 0 && /^\d+$/.test(k.slice(metaPrefix.length))) meta++;
          });
          const q = all[queueKey(sid)];
          const qmap = q && typeof q === 'object' && !Array.isArray(q) ? q : {};
          let queuedLive = 0;
          let queuedDead = 0;
          Object.keys(qmap).forEach(function (g) {
            if (qmap[g] && qmap[g].dead === true) queuedDead++;
            else queuedLive++;
          });
          const lp = all[lastPullKey(sid)];
          const lastPullServerAt = lp && typeof lp === 'object' && Number.isFinite(lp.serverAt) && lp.serverAt > 0
            ? lp.serverAt : 0;
          const dev = devBySid[sid] || null;
          const orphan = !dev && !aliasBySid[sid] && !indexBySid[sid] && !journalSids.has(sid);
          return {
            sid: sid,
            usernameHint: dev ? dev.record.username : (aliasBySid[sid] ? (aliasBySid[sid].username || sid) : sid),
            userId: dev ? dev.userId : (indexBySid[sid] ? indexBySid[sid].userId : (aliasBySid[sid] ? aliasBySid[sid].userId : null)),
            publicId: dev ? dev.publicId : (indexBySid[sid] ? indexBySid[sid].publicId : (aliasBySid[sid] ? aliasBySid[sid].publicId : null)),
            deviceId: dev ? dev.record.deviceId : null,
            stars: stars,
            meta: meta,
            queuedLive: queuedLive,
            queuedDead: queuedDead,
            lastPullServerAt: lastPullServerAt,
            migrated: all[migratedKey(sid)] === true,
            orphan: orphan,
            conflict: groups.conflictSids.has(sid),
          };
        });
      });
    }

    /* ---------------- delete local rating capture ---------------- */
    // Browser-only wipe of the rating capture: stars/log keys, the
    // per-account queue and per-game meta go; bindings, registry, settings,
    // session, the pending challenge, lastError, the pull watermark and the
    // migrated flag stay. Keeping lastpull_/migrated_ is what makes the wipe
    // stick: the incremental pull keeps its since= watermark, so older
    // server ratings are not re-fetched. A full pull (after the retention
    // gap, or a cleared watermark) would restore them from the server copy -
    // the server is the backup, and re-importing an export restores too.
    // Stars removal goes through apply() tombstones so the removal event is
    // echo-suppressed instead of being read as a user clear that would
    // queue a tombstone and delete the server copy.
    function starsGamesFor(all, account) {
      const games = [];
      Object.keys(all).forEach(function (k) {
        const p = parseStarsKey(k);
        if (p && p.account === account) games.push(p.gameId);
      });
      return games.sort(function (a, b) { return Number(a) - Number(b); });
    }
    function metaKeysFor(all, account) {
      const prefix = PREFIX + 'meta_' + account + '_';
      return Object.keys(all).filter(function (k) {
        return k.indexOf(prefix) === 0 && /^\d+$/.test(k.slice(prefix.length));
      }).sort();
    }
    function logKeysFor(all, account) {
      return Object.keys(all).filter(function (k) {
        const p = parseLogKey(k);
        return !!(p && p.account === account);
      }).sort();
    }
    // Caller holds the registry lock. The meta pass includes every wiped
    // game's meta key explicitly: apply() stamps meta for games that had
    // stars without meta, and those keys are not in the snapshot.
    async function wipeCaptureForAccount(all, account) {
      const games = starsGamesFor(all, account);
      const stamp = { updatedAt: now(), deviceId: null, syncedAt: null };
      for (let i = 0; i < games.length; i++) {
        await apply(account, games[i], 0, stamp);
      }
      const seen = {};
      const removals = [];
      const add = function (k) {
        if (!seen[k]) { seen[k] = true; removals.push(k); }
      };
      metaKeysFor(all, account).forEach(add);
      games.forEach(function (g) { add(metaKey(account, g)); });
      logKeysFor(all, account).forEach(add);
      add(queueKey(account));
      for (let i = 0; i < removals.length; i += 500) {
        await remove(removals.slice(i, i + 500));
      }
      return games.length;
    }
    // Drop every local record for one account scope: capture, queue,
    // watermarks, migrated flag, device record, active pointer, pending
    // challenge, alias and registry-index entries, and parked removals naming
    // it. The server copy and every other account are untouched.
    async function forgetScope(account) {
      let wiped = 0;
      let dropped = 0;
      await withRegistryLock(async function () {
        const all = await get(null);
        wiped = await wipeCaptureForAccount(all, account);
        // The apply marker counts as an account key for scope listing, so a
        // forgotten scope must drop it too or the row never leaves the list.
        const removals = [lastPullKey(account), migratedKey(account), applyKey(account)];
        Object.keys(all).forEach(function (k) {
          if (k.indexOf(SCOPE_PREFIX) === 0) {
            const a = normalizeAliasEntry(all[k]);
            if (a && a.sid === account) removals.push(k);
          } else if (k.indexOf(UID_PREFIX) === 0 || k.indexOf(PUB_PREFIX) === 0) {
            const e = normalizeAliasEntry(all[k]);
            if (e && e.sid === account) removals.push(k);
          } else if (k.indexOf(RETIRED_PREFIX) === 0) {
            const park = all[k];
            const rec = (park && park.record) || {};
            if ((park && park.sid === account) || rec.username === account) removals.push(k);
          }
        });
        await remove(removals);
        dropped = removals.length;
      });
      const rec = await clearBindingLocal(account);
      return { wiped: wiped, dropped: dropped + (rec ? 1 : 0) };
    }
    // Every account holding local capture data - bound or local-only - with
    // a display name where resolvable (device, then alias, then index, then
    // the decoded sid) plus stars/queue counts for the options list.
    function listAccountsWithData() {
      return withRegistryLock(async function () {
        const all = await get(null);
        const devPrefix = PREFIX + 'dev_';
        const devNameBySid = {};
        const aliasNameBySid = {};
        const indexNameBySid = {};
        Object.keys(all).sort().forEach(function (k) {
          if (k.indexOf(devPrefix) === 0) {
            const rec = all[k];
            if (rec && typeof rec === 'object' && typeof rec.username === 'string' && rec.username) {
              devNameBySid[k.slice(devPrefix.length)] = rec.username;
            }
          } else if (k.indexOf(SCOPE_PREFIX) === 0) {
            const a = normalizeAliasEntry(all[k]);
            if (a && a.username && !aliasNameBySid[a.sid]) aliasNameBySid[a.sid] = a.username;
          } else if (k.indexOf(UID_PREFIX) === 0 || k.indexOf(PUB_PREFIX) === 0) {
            const e = normalizeAliasEntry(all[k]);
            if (e && e.username && !indexNameBySid[e.sid]) indexNameBySid[e.sid] = e.username;
          }
        });
        const byAccount = {};
        const ensure = function (acct) {
          return byAccount[acct] || (byAccount[acct] = { ratings: 0, queued: 0 });
        };
        Object.keys(all).forEach(function (k) {
          const ps = parseStarsKey(k);
          if (ps && ps.account) ensure(ps.account).ratings++;
        });
        Object.keys(all).forEach(function (k) {
          if (k.indexOf(PREFIX + 'queue_') !== 0) return;
          const acct = k.slice((PREFIX + 'queue_').length);
          if (!acct) return;
          const q = all[k];
          if (!q || typeof q !== 'object' || Array.isArray(q)) return;
          const n = Object.keys(q).length;
          // Queue-only accounts (pending edits, no stars left) still hold
          // local rating data the user may want gone.
          if (n || byAccount[acct]) ensure(acct).queued = n;
        });
        return Object.keys(byAccount).sort().map(function (acct) {
          return {
            account: acct,
            name: devNameBySid[acct] || aliasNameBySid[acct] ||
              indexNameBySid[acct] || displayNameFor(acct),
            ratings: byAccount[acct].ratings,
            queued: byAccount[acct].queued,
            bound: !!all[devKey(acct)],
          };
        });
      });
    }
    function deleteRatingsForAccount(account) {
      return withRegistryLock(async function () {
        if (!isValidSid(account)) throw new Error('invalid_account');
        const all = await get(null);
        return wipeCaptureForAccount(all, account);
      });
    }
    function deleteAllRatings() {
      return withRegistryLock(async function () {
        const all = await get(null);
        const accounts = new Set();
        Object.keys(all).forEach(function (k) {
          const ps = parseStarsKey(k);
          if (ps) accounts.add(ps.account);
          const pl = parseLogKey(k);
          if (pl) accounts.add(pl.account);
        });
        // Queue/meta-only scopes (no stars/log keys left) still get cleaned.
        Object.keys(all).forEach(function (k) {
          const p = parseAccountKey(k);
          if (p && (p.family === 'queue' || p.family === 'meta')) accounts.add(p.account);
        });
        let deleted = 0;
        const sorted = Array.from(accounts).sort();
        for (let i = 0; i < sorted.length; i++) {
          deleted += await wipeCaptureForAccount(all, sorted[i]);
        }
        return deleted;
      });
    }
    // Reuse is allowed only when alias, both indexes (when known), the live
    // device record, the server URL, the freshness window and the park and
    // conflict checks all agree; any disagreement mints fresh. A future stamp
    // counts as stale so a moved clock cannot extend trust.
    function pickReuseDevice(username, serverUrl) {
      return withRegistryLock(async function () {
        const deny = function (reason) { return { reuse: false, reason: reason }; };
        const nk = nameKey(username);
        if (!nk) return deny('no_alias');
        const all = await get(null);
        const alias = normalizeAliasEntry(all[scopeKey(nk)]);
        if (!alias || !alias.userId) return deny('no_alias');
        const uidIdx = normalizeAliasEntry(all[uidKey(alias.userId)]);
        if (!uidIdx || uidIdx.sid !== alias.sid) return deny('index_mismatch');
        if (alias.publicId) {
          const pubIdx = normalizeAliasEntry(all[pubKey(alias.publicId)]);
          if (!pubIdx || pubIdx.sid !== alias.sid) return deny('index_mismatch');
        }
        const devRaw = all[devKey(alias.sid)];
        if (!isUsableDeviceRecord(devRaw)) return deny('no_device');
        if (validUserId(devRaw.userId) !== alias.userId) return deny('no_device');
        if (!publicIdsCompatible(devRaw.publicId, alias.publicId)) return deny('no_device');
        if (alias.publicId && uidIdx.publicId && uidIdx.publicId !== alias.publicId) return deny('index_mismatch');
        if (devRaw.serverUrl !== serverUrl) return deny('server_mismatch');
        const stamp = Math.max(alias.at || 0, devRaw.boundAt || 0);
        const age = now() - stamp;
        if (!(age >= 0 && age <= REUSE_MAX_AGE_MS)) return deny('stale_alias');
        const park = all[retiredKey(devRaw.deviceId)];
        if (park && typeof park === 'object' &&
            (park.reason === 'superseded' || park.reason === 'combine')) return deny('parked');
        const collected = collectDevices(all);
        const others = collected.valid.filter(function (d) {
          return d.sid !== alias.sid &&
            identityCompatible({ userId: d.userId, publicId: d.publicId }, { userId: alias.userId, publicId: alias.publicId });
        });
        if (others.length) return deny('conflict');
        return {
          reuse: true, deviceId: devRaw.deviceId, sid: alias.sid,
          userId: alias.userId, reason: 'ok',
        };
      });
    }

    /* ---------------- registry writes (internal-lock) ---------------- */

    function parkDevice(sid, reason) {
      return withRegistryLock(async function () {
        if (!isValidSid(sid)) return null;
        const k = devKey(sid);
        const items = await get(k);
        const rec = items[k];
        if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
        const why = ['superseded', 'disconnect', 'combine', 'conflict'].indexOf(reason) !== -1
          ? reason : 'superseded';
        const t = now();
        const park = {
          record: JSON.parse(JSON.stringify(rec)), sid: sid, reason: why,
          parkedAt: t, attempts: 0, lastError: null, nextRetryAt: t,
        };
        await set({ [retiredKey(rec.deviceId)]: park });
        return park;
      });
    }
    function removePark(deviceId) {
      return withRegistryLock(async function () {
        if (typeof deviceId !== 'string' || !deviceId) return;
        await remove(retiredKey(deviceId));
      });
    }
    function updateParkAttempt(deviceId, patch) {
      return withRegistryLock(async function () {
        if (typeof deviceId !== 'string' || !deviceId) return null;
        const k = retiredKey(deviceId);
        const items = await get(k);
        const park = items[k];
        if (!park || typeof park !== 'object' || Array.isArray(park)) return null;
        park.attempts = (Number.isFinite(park.attempts) && park.attempts >= 0 ? Math.floor(park.attempts) : 0) + 1;
        if (patch && Object.prototype.hasOwnProperty.call(patch, 'lastError')) {
          park.lastError = patch.lastError === null || patch.lastError === undefined
            ? null : String(patch.lastError);
        }
        if (patch && Number.isFinite(patch.nextRetryAt)) park.nextRetryAt = patch.nextRetryAt;
        await set({ [k]: park });
        return park;
      });
    }
    function repointAlias(username, identity) {
      return withRegistryLock(async function () {
        const id = identityOf(identity);
        const nk = nameKey(username);
        if (!id || !nk) throw invalidIdentityError();
        const all = await get(null);
        const found = findInSnapshot(all, id);
        if (!found) throw new Error('scope_not_found');
        const t = now();
        const entry = {
          sid: found.sid, userId: id.userId, publicId: id.publicId,
          username: typeof found.record.username === 'string' && found.record.username
            ? found.record.username : username,
          at: t,
        };
        const batch = {};
        batch[scopeKey(nk)] = entry;
        batch[uidKey(id.userId)] = entry;
        if (id.publicId) batch[pubKey(id.publicId)] = entry;
        const active = all[ACTIVE_KEY];
        if (typeof active === 'string' && active) {
          const ank = nameKey(displayNameFor(active));
          const cur = ank ? normalizeAliasEntry(all[scopeKey(ank)]) : null;
          if (cur && cur.sid === found.sid) {
            batch[ACTIVE_KEY] = encodeURIComponent(username);
            batch[ACTIVE_SCOPE_KEY] = found.sid;
          }
        }
        await set(batch);
        return found.sid;
      });
    }
    // Storage steps for a finished revoke/disconnect/401: clear the session
    // sid hint when it named this sid, then remove the device slot and any
    // active pointer still naming it. Index and alias stay as sid memory.
    function clearBindingLocal(sid) {
      return withRegistryLock(async function () {
        const all = await get(null);
        const rec = all[devKey(sid)] || null;
        const sess = normalizeSessionValue(all[SESSION_KEY]);
        if (sess && sess.sid === sid) {
          await set({
            [SESSION_KEY]: {
              username: sess.username, signedIn: sess.signedIn, at: sess.at, sid: null,
            },
          });
        }
        const removals = [devKey(sid)];
        if (all[ACTIVE_SCOPE_KEY] === sid) {
          removals.push(ACTIVE_SCOPE_KEY);
          if (rec && typeof rec.username === 'string' &&
              all[ACTIVE_KEY] === encodeURIComponent(rec.username)) {
            removals.push(ACTIVE_KEY);
          }
        }
        const pending = all[PENDING_KEY];
        if (rec && pending && pending.deviceId === rec.deviceId) removals.push(PENDING_KEY);
        await remove(removals);
        return rec;
      });
    }

    /* ---------------- bind planning (caller-holds: no lock taken) ---------------- */
    // Canonical pick: a compatible index wins (rename keeps its sid); else a
    // pre-bind or same-identity alias adopts its sid; else a first bind with no
    // history adopts the bare encoded name; anything else forks. Invalid
    // identity throws scope_invalid_identity before any write.
    async function planBind(input) {
      const verified = (input && input.verified) || {};
      const device = (input && input.device) || {};
      const userId = validUserId(verified.userId);
      const pubRaw = verified.publicId;
      const publicId = pubRaw === undefined || pubRaw === null ? null : validPublicId(pubRaw);
      const username = typeof verified.username === 'string' && verified.username ? verified.username : null;
      const deviceId = typeof device.deviceId === 'string' && device.deviceId ? device.deviceId : null;
      const serverUrl = typeof device.serverUrl === 'string' && device.serverUrl ? device.serverUrl : null;
      if (!userId || (pubRaw !== undefined && pubRaw !== null && !publicId) ||
          !username || !deviceId || !serverUrl) {
        throw invalidIdentityError();
      }
      const nk = nameKey(username);
      if (!nk) throw invalidIdentityError();
      const t = now();
      const keys = [scopeKey(nk), uidKey(userId)];
      if (publicId) keys.push(pubKey(publicId));
      const items = await get(keys);
      const alias = normalizeAliasEntry(items[scopeKey(nk)]);
      const uidIdx = normalizeAliasEntry(items[uidKey(userId)]);
      const pubIdx = publicId ? normalizeAliasEntry(items[pubKey(publicId)]) : null;
      let canonicalSid = null;
      const idxEntry = pubIdx || uidIdx;
      if (idxEntry && idxEntry.sid &&
          identityCompatible(idxEntry, { userId: userId, publicId: publicId })) {
        canonicalSid = idxEntry.sid;
      } else if (alias && alias.userId === null) {
        canonicalSid = alias.sid;
      } else if (alias && alias.userId === userId && publicIdsCompatible(alias.publicId, publicId)) {
        canonicalSid = alias.sid;
      } else if (!alias && !uidIdx && !pubIdx) {
        canonicalSid = encodeURIComponent(username);
      } else {
        canonicalSid = forkSid(userId, publicId);
      }
      const isFork = canonicalSid.indexOf('u:') === 0;
      const devItems = await get(devKey(canonicalSid));
      const existingDev = devItems[devKey(canonicalSid)];
      let superseded = null;
      if (existingDev && typeof existingDev === 'object' && !Array.isArray(existingDev) &&
          typeof existingDev.deviceId === 'string' && existingDev.deviceId &&
          existingDev.deviceId !== deviceId) {
        superseded = { sid: canonicalSid, deviceId: existingDev.deviceId };
      }
      const session = await getSession();
      const sessionMatch = !!(session && session.signedIn && session.username &&
        session.username.toLowerCase() === username.toLowerCase());
      const newRecord = {
        userId: userId, publicId: publicId, username: username,
        deviceId: deviceId, serverUrl: serverUrl, boundAt: t,
      };
      const batch = {};
      batch[devKey(canonicalSid)] = newRecord;
      const idxEntryOut = {
        sid: canonicalSid, userId: userId, publicId: publicId, username: username, at: t,
      };
      batch[uidKey(userId)] = idxEntryOut;
      if (publicId) batch[pubKey(publicId)] = idxEntryOut;
      batch[scopeKey(nk)] = idxEntryOut;
      batch[proofKey(nk)] = {
        userId: userId, publicId: publicId, username: username, at: t, source: 'bind',
      };
      batch[ACTIVE_SCOPE_KEY] = canonicalSid;
      batch[ACTIVE_KEY] = encodeURIComponent(username);
      if (sessionMatch) {
        batch[SESSION_KEY] = {
          username: session.username, signedIn: true,
          at: session.at > 0 ? session.at : t, sid: canonicalSid,
        };
      }
      return {
        canonicalSid: canonicalSid, isFork: isFork, adopt: !isFork,
        superseded: superseded, newRecord: newRecord, batch: batch,
        userId: userId, publicId: publicId, username: username, nameKey: nk,
        deviceId: deviceId, serverUrl: serverUrl, sessionMatch: sessionMatch, at: t,
      };
    }
    // Caller holds pending wrapping registry and has parked any superseded
    // slot occupant; the park assert keeps that order honest.
    async function commitBind(plan) {
      if (!plan || !plan.canonicalSid || !plan.batch) throw new Error('scope_batch_failed');
      if (plan.superseded) {
        const items = await get(retiredKey(plan.superseded.deviceId));
        if (!items[retiredKey(plan.superseded.deviceId)]) throw new Error('scope_batch_failed');
      }
      await set(plan.batch);
      await remove(PENDING_KEY);
      return { sid: plan.canonicalSid, supersededParked: !!plan.superseded };
    }

    /* ---------------- combine (caller-holds phases P1-P9) ---------------- */

    function mergeQueueMaps(srcQ, dstQ) {
      const src = srcQ && typeof srcQ === 'object' && !Array.isArray(srcQ) ? srcQ : {};
      const dst = dstQ && typeof dstQ === 'object' && !Array.isArray(dstQ) ? dstQ : {};
      const num = function (v) { return Number.isFinite(v) ? v : 0; };
      const out = {};
      const games = new Set(Object.keys(src).concat(Object.keys(dst)));
      games.forEach(function (g) {
        const eS = src[g];
        const eD = dst[g];
        if (!eS) { out[g] = Object.assign({}, eD); return; }
        if (!eD) { out[g] = Object.assign({}, eS); return; }
        let winner = eD;
        let loser = eS;
        const srcNewer = num(eS.updatedAt) > num(eD.updatedAt) ||
          (num(eS.updatedAt) === num(eD.updatedAt) &&
            String(eS.deviceId || '') > String(eD.deviceId || ''));
        if (srcNewer) { winner = eS; loser = eD; }
        const merged = Object.assign({}, winner);
        if (eS.stars === eD.stars && eS.updatedAt === eD.updatedAt) {
          merged.attempts = Math.max(num(eS.attempts), num(eD.attempts));
        }
        out[g] = merged;
        void loser;
      });
      return out;
    }
    function computeCombinePreview(all, srcSid, dstSid) {
      if (!isValidSid(srcSid) || !isValidSid(dstSid)) return { error: 'combine_not_found' };
      if (srcSid === dstSid) return { error: 'combine_same_scope' };
      const exists = function (sid) {
        return Object.keys(all).some(function (k) {
          const p = parseAccountKey(k);
          return !!(p && p.account === sid);
        });
      };
      if (!exists(srcSid) || !exists(dstSid)) return { error: 'combine_not_found' };
      const srcId = identityOf(all[devKey(srcSid)]);
      const dstId = identityOf(all[devKey(dstSid)]);
      let kase = null;
      if (!srcId && dstId) kase = 'A';
      else if (srcId && dstId) {
        if (!identityCompatible(srcId, dstId)) return { error: 'combine_cross_account' };
        kase = 'B';
      } else if (srcId && !dstId) kase = 'C';
      else kase = 'E';
      let games = 0;
      let conflictsNoStamp = 0;
      Object.keys(all).forEach(function (k) {
        const ps = parseStarsKey(k);
        if (!ps || ps.account !== srcSid) return;
        const g = ps.gameId;
        const sMeta = all[metaKey(srcSid, g)] || null;
        const dMeta = all[metaKey(dstSid, g)] || null;
        const dstHas = all[starsKey(dstSid, g)] !== undefined;
        if (lwwSrcWins(sMeta, dMeta)) games++;
        else if (!(sMeta && Number.isFinite(sMeta.updatedAt) && sMeta.updatedAt > 0) && dstHas) {
          conflictsNoStamp++;
        }
      });
      const mergedQ = mergeQueueMaps(all[queueKey(srcSid)], all[queueKey(dstSid)]);
      const queueLive = Object.keys(mergedQ).filter(function (g) {
        return !(mergedQ[g] && mergedQ[g].dead === true);
      }).length;
      if (queueLive > 5000) return { error: 'combine_queue_cap' };
      return {
        case: kase,
        srcUserId: srcId ? srcId.userId : null,
        srcPublicId: srcId ? srcId.publicId : null,
        dstUserId: dstId ? dstId.userId : null,
        dstPublicId: dstId ? dstId.publicId : null,
        counts: { games: games, conflictsNoStamp: conflictsNoStamp, queueLive: queueLive },
        deviceAction: { A: 'keep_dst', B: 'park_src', C: 'move_device', E: 'none' }[kase],
      };
    }
    function previewCombine(srcSid, dstSid) {
      return withRegistryLock(async function () {
        const all = await get(null);
        const prev = computeCombinePreview(all, srcSid, dstSid);
        if (prev.error) return prev;
        const plan = {
          srcSid: srcSid, dstSid: dstSid,
          srcUserId: prev.srcUserId, srcPublicId: prev.srcPublicId,
          dstUserId: prev.dstUserId, dstPublicId: prev.dstPublicId,
          case: prev.case, counts: prev.counts, deviceAction: prev.deviceAction,
          createdAt: now(),
        };
        await set({ [COMBINE_PLAN_KEY]: plan });
        return plan;
      });
    }
    function normalizeJournal(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
      if (typeof raw.dstSid !== 'string' || !raw.dstSid) return null;
      return {
        dstSid: raw.dstSid,
        phase: typeof raw.phase === 'string' ? raw.phase : 'copying',
        switched: raw.switched === true,
        srcUserId: validUserId(raw.srcUserId),
        srcPublicId: validPublicId(raw.srcPublicId),
        dstUserId: validUserId(raw.dstUserId),
        dstPublicId: validPublicId(raw.dstPublicId),
        parkedDeviceId: typeof raw.parkedDeviceId === 'string' && raw.parkedDeviceId ? raw.parkedDeviceId : null,
        counts: raw.counts && typeof raw.counts === 'object' ? raw.counts : null,
        at: Number.isFinite(raw.at) && raw.at > 0 ? raw.at : 0,
        updatedAt: Number.isFinite(raw.updatedAt) && raw.updatedAt > 0 ? raw.updatedAt : 0,
      };
    }
    // Phases P1-P9. Caller holds the registry lock; the engine pause lives in
    // the SW wrapper (hooks), never in the store. Copying is idempotent, so a
    // crashed run resumes by re-running to completion.
    async function executeCombine(planArg, hooks) {
      hooks = hooks || {};
      if (!planArg || !isValidSid(planArg.srcSid) || !isValidSid(planArg.dstSid)) {
        throw new Error('combine_not_found');
      }
      const srcSid = planArg.srcSid;
      const dstSid = planArg.dstSid;
      if (srcSid === dstSid) throw new Error('combine_same_scope');
      if (planArg.createdAt && now() - planArg.createdAt > 10 * 60 * 1000) {
        throw new Error('combine_plan_stale');
      }
      let all = await get(null);
      const prev = computeCombinePreview(all, srcSid, dstSid);
      if (prev.error) throw new Error(prev.error);
      if (planArg.counts &&
          (planArg.counts.games !== prev.counts.games ||
           planArg.counts.conflictsNoStamp !== prev.counts.conflictsNoStamp ||
           planArg.counts.queueLive !== prev.counts.queueLive)) {
        throw new Error('combine_plan_stale');
      }
      const kase = prev.case;
      const counts = prev.counts;
      const t0 = now();
      const journal = {
        dstSid: dstSid, phase: 'copying', switched: false,
        srcUserId: prev.srcUserId, srcPublicId: prev.srcPublicId,
        dstUserId: prev.dstUserId, dstPublicId: prev.dstPublicId,
        parkedDeviceId: null, counts: counts, at: t0, updatedAt: t0,
      };
      const writeJournal = async function (phase, extra) {
        journal.phase = phase;
        journal.updatedAt = now();
        if (extra) Object.assign(journal, extra);
        await set({ [mergeKey(srcSid)]: Object.assign({}, journal) });
      };
      await writeJournal('copying');
      // P2: copy per game, winners via apply() so echo suppression works.
      const snapshot = {};
      const srcStars0 = await listStars(srcSid);
      const gameIds = Object.keys(srcStars0).sort(function (a, b) { return Number(a) - Number(b); });
      for (let i = 0; i < gameIds.length; i++) {
        const g = gameIds[i];
        const sStars = srcStars0[g];
        const sMeta = await getMeta(srcSid, g);
        const dMeta = await getMeta(dstSid, g);
        snapshot[g] = {
          stars: sStars,
          updatedAt: sMeta && Number.isFinite(sMeta.updatedAt) ? sMeta.updatedAt : 0,
        };
        if (lwwSrcWins(sMeta, dMeta)) {
          await apply(dstSid, g, sStars, {
            updatedAt: sMeta.updatedAt,
            deviceId: sMeta.deviceId || 'combine',
            syncedAt: sMeta.syncedAt !== undefined ? sMeta.syncedAt : null,
          });
        }
      }
      const srcQ0 = await getQueue(srcSid);
      const srcQKeys = Object.keys(srcQ0).sort(function (a, b) { return Number(a) - Number(b); });
      for (let i = 0; i < srcQKeys.length; i++) {
        const g = srcQKeys[i];
        const e = srcQ0[g];
        if (!e || e.stars !== 0) continue;
        const dstStars = await getStars(dstSid, g);
        if (dstStars === undefined) continue;
        const dMeta = await getMeta(dstSid, g);
        if (lwwSrcWins({ updatedAt: e.updatedAt, deviceId: e.deviceId }, dMeta)) {
          await apply(dstSid, g, 0, {
            updatedAt: e.updatedAt, deviceId: e.deviceId || 'combine', syncedAt: null,
          });
          snapshot[g] = { stars: 0, updatedAt: e.updatedAt };
        }
      }
      // Meta-only local tombstones (C2): a clear made in local mode stamps
      // meta (syncedAt:null) and may queue nothing, and a queued tombstone
      // may already have drained/evicted. Any src meta with no src stars
      // key is a delete intent: propagate it to dst under the same LWW
      // rule, even when dst has no stars key yet (so a later pull cannot
      // resurrect the server copy over an unstamped dst).
      const srcMetas = await listMeta(srcSid);
      const dstMetas0 = await listMeta(dstSid);
      const metaKeys = Object.keys(srcMetas).sort(function (a, b) { return Number(a) - Number(b); });
      for (let i = 0; i < metaKeys.length; i++) {
        const g = metaKeys[i];
        const sMeta = srcMetas[g];
        if (!sMeta || !Number.isFinite(sMeta.updatedAt) || sMeta.updatedAt <= 0) continue;
        if (srcStars0[g] !== undefined) continue; // live rating: P2 above
        if (srcQ0[g] && srcQ0[g].stars === 0) continue; // queue tombstone: above
        if (!lwwSrcWins(sMeta, dstMetas0[g] || null)) continue;
        await apply(dstSid, g, 0, {
          updatedAt: sMeta.updatedAt,
          deviceId: sMeta.deviceId || 'combine',
          syncedAt: sMeta.syncedAt !== undefined ? sMeta.syncedAt : null,
        });
        snapshot[g] = { stars: 0, updatedAt: sMeta.updatedAt };
      }
      all = await get(null);
      const logKeys = Object.keys(all).filter(function (k) {
        const p = parseLogKey(k);
        return !!(p && p.account === srcSid);
      }).sort();
      for (let i = 0; i < logKeys.length; i++) {
        const p = parseLogKey(logKeys[i]);
        const dk = logKey(dstSid, p.gameId);
        if (all[dk] === undefined) await set({ [dk]: all[logKeys[i]] });
      }
      // P3: queue union, migrated OR, lastpull pair with greater serverAt.
      const srcQ = await getQueue(srcSid);
      const dstQ = await getQueue(dstSid);
      const merged = mergeQueueMaps(srcQ, dstQ);
      await withLock('queue:' + dstSid, async function () {
        const batch = {};
        batch[queueKey(dstSid)] = merged;
        const srcMig = await isMigrated(srcSid);
        const dstMig = await isMigrated(dstSid);
        if (srcMig || dstMig) batch[migratedKey(dstSid)] = true;
        const sLp = await getLastPullMeta(srcSid);
        const dLp = await getLastPullMeta(dstSid);
        if (sLp.serverAt > dLp.serverAt) {
          batch[lastPullKey(dstSid)] = { serverAt: sLp.serverAt, wallAt: sLp.wallAt };
        }
        await set(batch);
      });
      // P4
      await writeJournal('copied');
      // P5: case B parks the source device verbatim before its slot is freed.
      let parkedDeviceId = null;
      let parkRecord = null;
      if (kase === 'B') {
        const srcDev = await getDevice(srcSid);
        if (srcDev && srcDev.deviceId) {
          parkRecord = {
            record: JSON.parse(JSON.stringify(srcDev)), sid: srcSid,
            reason: 'combine', parkedAt: now(), attempts: 0, lastError: null, nextRetryAt: now(),
          };
          await set({ [retiredKey(srcDev.deviceId)]: parkRecord });
          parkedDeviceId = srcDev.deviceId;
          await writeJournal('copied', { parkedDeviceId: parkedDeviceId });
        }
      }
      // P6: the switch is one set batch; the alias never points at a
      // half-copied scope because this runs only after copied.
      const switchAt = now();
      const moveDev = kase === 'C' ? await getDevice(srcSid) : null;
      const dstDev = kase === 'C' ? moveDev : await getDevice(dstSid);
      const dstIdentity = identityOf(dstDev);
      all = await get(null);
      const switchBatch = {};
      Object.keys(all).forEach(function (k) {
        if (k.indexOf(SCOPE_PREFIX) !== 0) return;
        const a = normalizeAliasEntry(all[k]);
        if (a && a.sid === srcSid) {
          switchBatch[k] = {
            sid: dstSid,
            userId: dstIdentity ? dstIdentity.userId : a.userId,
            publicId: dstIdentity ? dstIdentity.publicId : a.publicId,
            username: a.username, at: switchAt,
          };
        }
      });
      if (dstIdentity) {
        const idx = {
          sid: dstSid, userId: dstIdentity.userId, publicId: dstIdentity.publicId,
          username: dstDev && dstDev.username ? dstDev.username : displayNameFor(dstSid),
          at: switchAt,
        };
        switchBatch[uidKey(dstIdentity.userId)] = idx;
        if (dstIdentity.publicId) switchBatch[pubKey(dstIdentity.publicId)] = idx;
      }
      if (kase === 'C' && moveDev) {
        switchBatch[devKey(dstSid)] = moveDev;
        if (dstSid.indexOf(':') === -1 && dstIdentity) {
          const nk = nameKey(displayNameFor(dstSid));
          if (nk) {
            switchBatch[scopeKey(nk)] = {
              sid: dstSid, userId: dstIdentity.userId, publicId: dstIdentity.publicId,
              username: displayNameFor(dstSid), at: switchAt,
            };
          }
        }
      }
      if (all[ACTIVE_SCOPE_KEY] === srcSid) {
        switchBatch[ACTIVE_SCOPE_KEY] = dstSid;
        const disp = dstDev && dstDev.username ? dstDev.username : displayNameFor(dstSid);
        switchBatch[ACTIVE_KEY] = encodeURIComponent(disp);
      }
      const sessNow = normalizeSessionValue(all[SESSION_KEY]);
      if (sessNow && sessNow.sid === srcSid) {
        switchBatch[SESSION_KEY] = {
          username: sessNow.username, signedIn: sessNow.signedIn, at: sessNow.at, sid: dstSid,
        };
      }
      journal.switched = true;
      switchBatch[mergeKey(srcSid)] = Object.assign({}, journal, {
        phase: 'cleanup', switched: true, parkedDeviceId: parkedDeviceId, updatedAt: switchAt,
      });
      await set(switchBatch);
      // P7: compare-before-delete per game; a late source write inside the
      // pass is re-copied (bounded passes), never silently dropped.
      const firstRemove = [
        queueKey(srcSid), migratedKey(srcSid), lastPullKey(srcSid), applyKey(srcSid),
      ];
      if (kase === 'B' || kase === 'C') firstRemove.push(devKey(srcSid));
      await remove(firstRemove);
      let remaining = Object.keys(snapshot).sort(function (a, b) { return Number(a) - Number(b); });
      let passes = 0;
      while (remaining.length) {
        passes++;
        const changed = [];
        for (let i = 0; i < remaining.length; i++) {
          const g = remaining[i];
          const curStars = await getStars(srcSid, g);
          if (curStars === undefined) continue;
          const curMeta = await getMeta(srcSid, g);
          const curUpd = curMeta && Number.isFinite(curMeta.updatedAt) ? curMeta.updatedAt : 0;
          const snap = snapshot[g];
          if (snap && snap.stars === curStars && snap.updatedAt === curUpd) continue;
          const dMeta = await getMeta(dstSid, g);
          if (lwwSrcWins(curMeta, dMeta) && curStars !== 0) {
            await apply(dstSid, g, curStars, {
              updatedAt: curMeta.updatedAt,
              deviceId: curMeta.deviceId || 'combine', syncedAt: null,
            });
          }
          snapshot[g] = { stars: curStars, updatedAt: curUpd };
          changed.push(g);
        }
        const stable = remaining.filter(function (g) { return changed.indexOf(g) === -1; });
        if (stable.length) {
          const keys = [];
          stable.forEach(function (g) {
            keys.push(starsKey(srcSid, g));
            keys.push(metaKey(srcSid, g));
            keys.push(logKey(srcSid, g));
          });
          for (let i = 0; i < keys.length; i += 500) {
            await remove(keys.slice(i, i + 500));
          }
        }
        remaining = changed;
        if (remaining.length && passes >= 3) {
          await writeJournal('copying', { switched: true, parkedDeviceId: parkedDeviceId });
          throw new Error('combine_cleanup_failed');
        }
      }
      all = await get(null);
      const leftoverLog = Object.keys(all).filter(function (k) {
        const p = parseLogKey(k);
        return !!(p && p.account === srcSid);
      });
      for (let i = 0; i < leftoverLog.length; i += 500) {
        await remove(leftoverLog.slice(i, i + 500));
      }
      // P8: revoke the parked source device signed by the survivor.
      let revokePending = false;
      if (parkedDeviceId) {
        if (typeof hooks.revokeParked === 'function') {
          try {
            const signer = await getDevice(dstSid);
            const r = await hooks.revokeParked(parkRecord, signer);
            if (r && r.ok) await remove(retiredKey(parkedDeviceId));
            else revokePending = true;
          } catch (_) {
            revokePending = true;
          }
        } else {
          revokePending = true;
        }
      }
      // P9
      await set({
        [mergeKey(srcSid)]: Object.assign({}, journal, {
          phase: 'done', switched: true, parkedDeviceId: parkedDeviceId,
          at: now(), updatedAt: now(),
        }),
      });
      return {
        merged: counts.games, conflictsNoStamp: counts.conflictsNoStamp,
        queueLive: counts.queueLive, parkedDeviceId: parkedDeviceId,
        revokePending: revokePending, case: kase,
      };
    }
    function resumeCombine(srcSid, hooks) {
      return withRegistryLock(async function () {
        const items = await get(mergeKey(srcSid));
        const j = normalizeJournal(items[mergeKey(srcSid)]);
        if (!j) return { error: 'combine_not_found' };
        if (j.phase === 'done') {
          // A late source write inside the GC window still re-copies; after
          // the window the journal is swept and the family surfaces as an
          // orphan in listScopes instead of being deleted here.
          const all = await get(null);
          const reappeared = Object.keys(all).some(function (k) {
            const p = parseAccountKey(k);
            return !!(p && p.account === srcSid);
          });
          if (!reappeared) return { ok: true, done: true };
        }
        const plan = {
          srcSid: srcSid, dstSid: j.dstSid,
          srcUserId: j.srcUserId, srcPublicId: j.srcPublicId,
          dstUserId: j.dstUserId, dstPublicId: j.dstPublicId,
          createdAt: now(),
        };
        return executeCombine(plan, hooks || {});
      });
    }
    function discardCombine(srcSid) {
      return withRegistryLock(async function () {
        await remove(mergeKey(srcSid));
        const items = await get(COMBINE_PLAN_KEY);
        const plan = items[COMBINE_PLAN_KEY];
        if (plan && typeof plan === 'object' && plan.srcSid === srcSid) {
          await remove(COMBINE_PLAN_KEY);
        }
        return { ok: true };
      });
    }
    function getCombineJournal(srcSid) {
      return withRegistryLock(async function () {
        const items = await get(mergeKey(srcSid));
        return normalizeJournal(items[mergeKey(srcSid)]);
      });
    }
    function listCombineJournals() {
      return withRegistryLock(async function () {
        const all = await get(null);
        const out = [];
        Object.keys(all).sort().forEach(function (k) {
          if (k.indexOf(MERGE_PREFIX) !== 0) return;
          const j = normalizeJournal(all[k]);
          if (j) out.push(Object.assign({ srcSid: k.slice(MERGE_PREFIX.length) }, j));
        });
        return out;
      });
    }

    /* ---------------- adoption + repair (internal-lock) ---------------- */

    function adoptionWrites(all, setBatch, report) {
      const groups = {};
      Object.keys(all).forEach(function (k) {
        const p = parseAccountKey(k);
        if (!p) return;
        if (p.account.indexOf(':') !== -1) return; // fork sids are repair's job
        const gk = accountGroupKey(p.account);
        const g = groups[gk] = groups[gk] || {
          accounts: {}, devs: [],
        };
        if (!g.accounts[p.account]) g.accounts[p.account] = true;
        if (p.family === 'dev') {
          const rec = all[k];
          if (isUsableDeviceRecord(rec)) {
            g.devs.push({
              sid: p.account, record: rec,
              userId: validUserId(rec.userId), publicId: validPublicId(rec.publicId),
            });
          }
        }
      });
      const activeAccount = typeof all[ACTIVE_KEY] === 'string' && all[ACTIVE_KEY] ? all[ACTIVE_KEY] : null;
      Object.keys(groups).sort().forEach(function (gk) {
        const g = groups[gk];
        const accts = Object.keys(g.accounts).sort();
        const devAccts = [];
        g.devs.forEach(function (d) { if (devAccts.indexOf(d.sid) === -1) devAccts.push(d.sid); });
        devAccts.sort();
        let canonical = null;
        if (accts.length === 1) canonical = accts[0];
        else if (devAccts.length === 1) canonical = devAccts[0];
        else if (devAccts.length > 1) {
          canonical = activeAccount && devAccts.indexOf(activeAccount) !== -1 ? activeAccount : devAccts[0];
        } else {
          canonical = activeAccount && accts.indexOf(activeAccount) !== -1 ? activeAccount : accts[0];
        }
        let aliasUid = null;
        let aliasPub = null;
        if (g.devs.length) {
          const uids = {};
          const pubs = {};
          g.devs.forEach(function (d) {
            uids[d.userId] = true;
            if (d.publicId) pubs[d.publicId] = true;
          });
          if (Object.keys(uids).length === 1) {
            aliasUid = Number(Object.keys(uids)[0]);
            if (Object.keys(pubs).length === 1) aliasPub = Object.keys(pubs)[0];
          }
        }
        const canonDev = g.devs.filter(function (d) { return d.sid === canonical; })[0] || null;
        const entry = {
          sid: canonical, userId: aliasUid, publicId: aliasPub,
          username: displayNameFor(canonical),
          at: canonDev ? canonDev.record.boundAt : now(),
        };
        const existing = normalizeAliasEntry(all[scopeKey(gk)]);
        const differs = !existing || existing.sid !== entry.sid ||
          existing.userId !== entry.userId || existing.publicId !== entry.publicId ||
          existing.username !== entry.username;
        if (differs) setBatch[scopeKey(gk)] = entry;
        if (accts.length > 1) {
          let reason = 'case-variant-unbound';
          if (devAccts.length === 1) reason = 'case-variant';
          else if (devAccts.length > 1) {
            reason = aliasUid ? 'same-uid-two-scopes' : 'two-uids-one-name';
          }
          report.duplicates.push({ key: gk, accounts: accts.slice(), reason: reason });
        }
      });
    }
    function repairWrites(all, setBatch, removeList, report) {
      const collected = collectDevices(all);
      report.invalidDevices = collected.invalid.slice();
      const valid = collected.valid;
      const validBySid = {};
      valid.forEach(function (d) { validBySid[d.sid] = d; });
      const groups = identityGroupsFromValid(valid, all);
      report.conflicts = groups.conflicts;
      const queueIndex = function (key, entry) {
        const existing = normalizeAliasEntry(all[key]);
        if (existing && existing.sid === entry.sid && existing.userId === entry.userId &&
            existing.publicId === entry.publicId && existing.username === entry.username) {
          return;
        }
        setBatch[key] = entry;
        if (report.indexFixed.indexOf(key) === -1) report.indexFixed.push(key);
      };
      groups.userGroups.forEach(function (ug) {
        const cand = ug.uidCandidateDev;
        if (!cand) return;
        const entry = {
          sid: cand.sid, userId: ug.userId, publicId: cand.publicId,
          username: cand.record.username, at: cand.record.boundAt,
        };
        queueIndex(uidKey(ug.userId), entry);
        if (ug.rowidReuse) {
          ug.subgroups.forEach(function (sub) {
            if (!sub.publicId) return;
            const sd = sub.devs.filter(function (d) { return d.sid === sub.candidateSid; })[0];
            if (!sd) return;
            queueIndex(pubKey(sub.publicId), {
              sid: sd.sid, userId: ug.userId, publicId: sub.publicId,
              username: sd.record.username, at: sd.record.boundAt,
            });
          });
        } else if (cand.publicId) {
          queueIndex(pubKey(cand.publicId), entry);
        }
      });
      const ownerHasDevice = function (userId, publicId) {
        return valid.some(function (d) {
          return d.userId === userId && publicIdsCompatible(publicId, d.publicId);
        });
      };
      const queueRemove = function (key) {
        if (setBatch[key]) return;
        if (removeList.indexOf(key) === -1) removeList.push(key);
      };
      Object.keys(all).forEach(function (k) {
        if (k.indexOf(UID_PREFIX) === 0) {
          const suffix = k.slice(UID_PREFIX.length);
          const uid = /^\d+$/.test(suffix) ? validUserId(suffix) : null;
          const entry = all[k];
          const norm = normalizeAliasEntry(entry);
          if (!uid || !norm || norm.userId !== uid) { queueRemove(k); return; }
          const sidDev = validBySid[norm.sid] || null;
          const mine = sidDev && sidDev.userId === uid &&
            publicIdsCompatible(norm.publicId, sidDev.publicId);
          if (!mine && sidDev && !ownerHasDevice(uid, norm.publicId)) queueRemove(k);
        } else if (k.indexOf(PUB_PREFIX) === 0) {
          const pid = k.slice(PUB_PREFIX.length);
          const entry = all[k];
          const norm = normalizeAliasEntry(entry);
          if (!validPublicId(pid) || !norm || norm.publicId !== pid) { queueRemove(k); return; }
          const sidDev = validBySid[norm.sid] || null;
          const mine = sidDev && sidDev.publicId === pid;
          const owner = valid.some(function (d) { return d.publicId === pid; });
          if (!mine && sidDev && !owner) queueRemove(k);
        }
      });
      // Alias enforcement is narrow: only names carried by a live device.
      const byNk = {};
      valid.forEach(function (d) {
        const nk = nameKey(d.record.username);
        if (nk) (byNk[nk] = byNk[nk] || []).push(d);
      });
      const activeAccount = typeof all[ACTIVE_KEY] === 'string' && all[ACTIVE_KEY] ? all[ACTIVE_KEY] : null;
      Object.keys(byNk).sort().forEach(function (nk) {
        const devs = byNk[nk];
        let chosen = devs[0];
        let mixedIdentities = false;
        if (devs.length > 1) {
          const sameId = devs.every(function (d) {
            return identityCompatible(
              { userId: d.userId, publicId: d.publicId },
              { userId: devs[0].userId, publicId: devs[0].publicId });
          });
          if (sameId) {
            const idn = groups.identities.filter(function (i) {
              return i.userId === devs[0].userId &&
                i.sids.indexOf(devs[0].sid) !== -1;
            })[0];
            chosen = devs.filter(function (d) {
              return idn && d.sid === idn.candidateSid;
            })[0] || devs.slice().sort(function (a, b) {
              return a.sid < b.sid ? -1 : 1;
            })[0];
          } else {
            mixedIdentities = true;
            const act = devs.filter(function (d) { return d.sid === activeAccount; })[0];
            if (act) chosen = act;
            else {
              chosen = devs.slice().sort(function (a, b) {
                if (b.record.boundAt !== a.record.boundAt) return b.record.boundAt - a.record.boundAt;
                return a.sid < b.sid ? -1 : 1;
              })[0];
            }
          }
        }
        // Mixed identities under one name: the sid still resolves
        // deterministically, but no uid is asserted for the name.
        const expected = {
          sid: chosen.sid,
          userId: mixedIdentities ? null : chosen.userId,
          publicId: mixedIdentities ? null : chosen.publicId,
          username: chosen.record.username, at: chosen.record.boundAt,
        };
        const key = scopeKey(nk);
        const existing = normalizeAliasEntry(all[key]);
        const differs = !existing || existing.sid !== expected.sid ||
          existing.userId !== expected.userId || existing.publicId !== expected.publicId ||
          existing.username !== expected.username || existing.at !== expected.at;
        if (differs) {
          setBatch[key] = expected;
          if (report.aliasFixed.indexOf(key) === -1) report.aliasFixed.push(key);
        }
      });
      if (activeAccount) {
        const nk = accountGroupKey(activeAccount);
        const eff = queuedAlias(all, setBatch, nk);
        const desired = eff ? eff.sid : (isValidSid(activeAccount) ? activeAccount : null);
        if (desired && all[ACTIVE_SCOPE_KEY] !== desired) {
          setBatch[ACTIVE_SCOPE_KEY] = desired;
        }
      }
      const sess = normalizeSessionValue(all[SESSION_KEY]);
      if (sess) {
        let desiredSid = null;
        if (sess.signedIn && sess.username) {
          const nk = nameKey(sess.username);
          const eff = nk ? queuedAlias(all, setBatch, nk) : null;
          desiredSid = eff ? eff.sid : null;
        }
        if (sess.sid !== desiredSid) {
          setBatch[SESSION_KEY] = {
            username: sess.username, signedIn: sess.signedIn, at: sess.at, sid: desiredSid,
          };
        }
      }
      // Parks: a park whose device is live again at its slot is crash residue,
      // unless a combine switch consumed it (then the retry completes it).
      const journals = {};
      Object.keys(all).forEach(function (k) {
        if (k.indexOf(MERGE_PREFIX) === 0) journals[k.slice(MERGE_PREFIX.length)] = all[k];
      });
      const switchedPark = function (deviceId) {
        return Object.keys(journals).some(function (src) {
          const j = journals[src];
          return !!(j && typeof j === 'object' && j.switched === true &&
            j.parkedDeviceId === deviceId);
        });
      };
      Object.keys(all).sort().forEach(function (k) {
        if (k.indexOf(RETIRED_PREFIX) !== 0) return;
        const park = all[k];
        const deviceId = k.slice(RETIRED_PREFIX.length);
        if (!park || typeof park !== 'object' || Array.isArray(park)) return;
        if (typeof park.sid !== 'string') return;
        const live = all[devKey(park.sid)];
        if (live && typeof live === 'object' && live.deviceId === deviceId &&
            !switchedPark(deviceId)) {
          queueRemove(k);
          report.parksRemoved.push(deviceId);
        }
      });
      report.journals = [];
      Object.keys(journals).sort().forEach(function (src) {
        const j = journals[src];
        if (!j || typeof j !== 'object') return;
        if (j.phase === 'done') {
          const at = Number.isFinite(j.at) && j.at > 0 ? j.at : 0;
          const srcEmpty = !Object.keys(all).some(function (k) {
            const p = parseAccountKey(k);
            return !!(p && p.account === src);
          });
          if (now() - at > COMBINE_GC_MS && srcEmpty) queueRemove(mergeKey(src));
        } else {
          report.journals.push(src);
        }
      });
      const pending = all[PENDING_KEY];
      if (pending && typeof pending === 'object' &&
          valid.some(function (d) { return d.record.deviceId === pending.deviceId; })) {
        queueRemove(PENDING_KEY);
      }
    }
    function ensureScopeRegistry(opts) {
      const adopt = !opts || opts.adopt !== false;
      return withRegistryLock(async function () {
        const report = {
          ok: true, adopted: false, indexFixed: [], aliasFixed: [],
          conflicts: [], invalidDevices: [], parksRemoved: [],
          journals: [], duplicates: [], activeScope: null,
        };
        let all = await get(null);
        const boot = all[SCOPE_BOOT_KEY];
        const bootOk = !!(boot && typeof boot === 'object' && !Array.isArray(boot) &&
          Number(boot.v) >= REGISTRY_V);
        const setBatch = {};
        const removeList = [];
        try {
          if (!bootOk && adopt) {
            report.adopted = true;
            adoptionWrites(all, setBatch, report);
            // Repair diffs against the post-adoption snapshot, so its writes
            // join the same batch instead of rewriting adoption's keys.
            Object.assign(all, setBatch);
          }
          repairWrites(all, setBatch, removeList, report);
          const setKeys = Object.keys(setBatch);
          if (setKeys.length) {
            await set(setBatch);
            Object.assign(all, setBatch);
          }
          const removals = removeList.filter(function (k) { return all[k] !== undefined; });
          if (removals.length) await remove(removals);
          if (!bootOk && adopt) {
            await set({ [SCOPE_BOOT_KEY]: { v: REGISTRY_V, at: now() } });
          }
        } catch (err) {
          try { await setLastError('scope_repair_failed'); } catch (_) { /* best effort */ }
          throw err;
        }
        report.invalidDevices.sort();
        report.indexFixed.sort();
        report.aliasFixed.sort();
        report.activeScope = isValidSid(all[ACTIVE_SCOPE_KEY]) ? all[ACTIVE_SCOPE_KEY] : null;
        if (report.invalidDevices.length) {
          try { await setLastError('scope_repair_failed'); } catch (_) { /* best effort */ }
        }
        return report;
      });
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
    getMetas: getMetas,
    setMetas: setMetas,
    stampSyncedAt: stampSyncedAt,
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
      withRegistryLock: withRegistryLock,
      getScopeByName: getScopeByName,
      getUidScope: getUidScope,
      getPubScope: getPubScope,
      findDeviceByIdentity: findDeviceByIdentity,
      resolveScope: resolveScope,
      getActiveScope: getActiveScope,
      setActiveScope: setActiveScope,
      getProof: getProof,
      setProof: setProof,
      clearProof: clearProof,
      listParked: listParked,
      listScopes: listScopes,
      listAccountsWithData: listAccountsWithData,
      deleteRatingsForAccount: deleteRatingsForAccount,
      deleteAllRatings: deleteAllRatings,
      pickReuseDevice: pickReuseDevice,
      planBind: planBind,
      commitBind: commitBind,
      repointAlias: repointAlias,
      parkDevice: parkDevice,
      removePark: removePark,
      updateParkAttempt: updateParkAttempt,
      clearBindingLocal: clearBindingLocal,
      forgetScope: forgetScope,
      ensureScopeRegistry: ensureScopeRegistry,
      previewCombine: previewCombine,
      executeCombine: executeCombine,
      resumeCombine: resumeCombine,
      discardCombine: discardCombine,
      getCombineJournal: getCombineJournal,
      listCombineJournals: listCombineJournals,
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
    serverOriginOf: serverOriginOf,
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
    REGISTRY_V: REGISTRY_V,
    REUSE_MAX_AGE_MS: REUSE_MAX_AGE_MS,
    PROOF_READ_TTL_MS: PROOF_READ_TTL_MS,
    PROOF_DEVICE_TTL_MS: PROOF_DEVICE_TTL_MS,
    COMBINE_GC_MS: COMBINE_GC_MS,
    ACTIVE_SCOPE_KEY: ACTIVE_SCOPE_KEY,
    SCOPE_BOOT_KEY: SCOPE_BOOT_KEY,
    COMBINE_PLAN_KEY: COMBINE_PLAN_KEY,
    nameKey: nameKey,
    validUserId: validUserId,
    validPublicId: validPublicId,
    isValidSid: isValidSid,
    forkSid: forkSid,
    identityOf: identityOf,
    identityCompatible: identityCompatible,
    scopeKey: scopeKey,
    uidKey: uidKey,
    pubKey: pubKey,
    proofKey: proofKey,
    retiredKey: retiredKey,
    mergeKey: mergeKey,
    isRegistryKey: isRegistryKey,
    lwwSrcWins: lwwSrcWins,
    accountGroupKey: accountGroupKey,
    parseAccountKey: parseAccountKey,
    parseLogKey: parseLogKey,
    createStore: createStore,
  };
});
