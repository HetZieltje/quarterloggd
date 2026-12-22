// Storage layer (ARCHITECTURE.md sections 6.1 and 8).
//
// capture stars keys (`bgd_qs_stars_<acct>_<gameId>`) stay the display source of
// truth so the capture surface is untouched. This module owns every sync-namespaced key and
// the ONE apply() helper through which all sync-originated writes to capture stars
// keys go: a single chrome.storage.local.set of {starsKey, metaKey, applyMarker}
// (a tombstone writes null for the stars row in the same batch, so it cannot
// leave a live rating behind if the worker stops mid-apply).
//
// No bundler: the file is a plain script that also works under Node's CommonJS
// require for the unit tests (ARCHITECTURE.md section 11).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.QS2Store = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Pure key constants, builders and parsers live in keys.js: loaded
  // before this file by importScripts in the worker (root.QS2Keys) and
  // required here under Node. The destructured names below are exactly the
  // ones this module used when they were defined inline.
  const QS2Keys = (typeof module === 'object' && module.exports && typeof require === 'function')
    ? require('./keys.js')
    : (typeof globalThis !== 'undefined' ? globalThis.QS2Keys : null);
  const {
    PREFIX, SETTINGS_KEY, PENDING_KEY, ACTIVE_KEY,
    SESSION_KEY, SHARE_PUSH_PENDING_KEY, SHARE_CHECK_KEY, LEGACY_BIO_MARKER_KEY, DEFAULT_SERVER_URL,
    ECHO_TTL_MS, DEFAULT_SETTINGS, isLoopbackHost, isAllowedServerUrl,
    serverOriginOf, normalizeServerUrl, normalizeSettings, starsKey,
    logKey, metaKey, queueKey, invalidQueueKey, devKey,
    migratedKey, applyKey, lastPullKey, siteUserIdKey, parseStarsKey,
    REGISTRY_V, REUSE_MAX_AGE_MS, PROOF_READ_TTL_MS, PROOF_DEVICE_TTL_MS,
    COMBINE_GC_MS, ACTIVE_SCOPE_KEY, SCOPE_BOOT_KEY, COMBINE_PLAN_KEY,
    SCOPE_PREFIX, UID_PREFIX, PUB_PREFIX, PROOF_PREFIX,
    RETIRED_PREFIX, MERGE_PREFIX, nameKey, validUserId,
    validPublicId, isValidSid, forkSid, identityOf,
    publicIdsCompatible, identityCompatible, scopeKey, uidKey,
    pubKey, proofKey, retiredKey, mergeKey,
    isRegistryKey, lwwSrcWins, accountGroupKey, displayNameFor,
    parseLogKey, parseAccountKey
  } = QS2Keys;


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
          if (err && /quota|MAX_WRITE_OPERATIONS/i.test(String(err.message || err))) {
            persistQuotaError().then(function () {
              reject(new Error('storage_quota_exceeded'));
            });
          } else if (err) reject(new Error(err.message));
          else resolve();
        });
      });
    }
    // Keep a stable error visible even when the failed write was essential.
    // This small settings write is best-effort because the same quota may
    // prevent it; callers still receive storage_quota_exceeded either way.
    function persistQuotaError() {
      return new Promise(function (resolve) {
        try {
          local.get(SETTINGS_KEY, function (items) {
            if (runtimeError()) { resolve(false); return; }
            const settings = normalizeSettings((items || {})[SETTINGS_KEY]);
            settings.lastError = 'storage_quota_exceeded';
            try {
              local.set({ [SETTINGS_KEY]: settings }, function () {
                resolve(!runtimeError());
              });
            } catch (_) {
              resolve(false);
            }
          });
        } catch (_) {
          resolve(false);
        }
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

    /* ---------------- locks ---------------- */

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
      // Run fn only after a successful predecessor: passing fn as the
      // rejection handler would feed a prior error in as its argument and
      // turn a synchronous throw (or that error) into a resolved value.
      const next = prev.then(function () { return fn(); });
      const tail = next.then(function () {}, function () {});
      locks.set(name, tail);
      tail.then(function () {
        if (locks.get(name) === tail) locks.delete(name);
      });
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
      // The server anchor is monotonic: a worker-clock rollback or a
      // mixed-origin response must not move since= backwards and re-download
      // the same window. wallAt still advances because it is client-clock
      // bookkeeping for retention/display, not the pull watermark.
      return withLock('lastpull:' + account, async function () {
        const k = lastPullKey(account);
        const current = (await get(k))[k];
        let currentServerAt = 0;
        if (current && typeof current === 'object' && !Array.isArray(current)) {
          const n = Number(current.serverAt);
          currentServerAt = Number.isFinite(n) && n > 0 ? n : 0;
        }
        const nextServerAt = Math.max(currentServerAt, safeServerAt);
        await set({ [k]: { serverAt: nextServerAt, wallAt: wallAt } });
        return nextServerAt;
      });
    }
    async function getLastPullAt(account) {
      const meta = await getLastPullMeta(account);
      return meta.wallAt;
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
    // Client wall-clock stamp of the last /v1/me share reconciliation. A
    // restarted worker reads it back instead of re-spending a signed request.
    async function getShareCheckedAt() {
      const items = await get(SHARE_CHECK_KEY);
      const at = Number(items[SHARE_CHECK_KEY]);
      return Number.isFinite(at) && at > 0 ? at : 0;
    }
    function setShareCheckedAt(at) {
      if (!Number.isFinite(at) || at <= 0) return Promise.resolve();
      return set({ [SHARE_CHECK_KEY]: at });
    }

    /* ---------------- registry / device records ---------------- */

    async function getDevice(account) {
      if (!account) return null;
      const k = devKey(account);
      const items = await get(k);
      return isUsableDeviceRecord(items[k]) ? items[k] : null;
    }
    async function setDevice(account, record) {
      await set({ [devKey(account)]: record });
      return record;
    }
    // Per-account Backloggd numeric site user id: scraped from the signed-in
    // homepage's widget-bar button (plain public DOM id, never session
    // material). Stored beside the other per-account identity fields; it
    // survives rating wipes so a later verify can resend the anchor.
    async function getSiteUserId(account) {
      if (!account) return null;
      const k = siteUserIdKey(account);
      const items = await get(k);
      return validUserId(items[k]);
    }
    async function setSiteUserId(account, value) {
      if (!account) return null;
      const v = validUserId(value);
      if (!v) return null;
      await set({ [siteUserIdKey(account)]: v });
      return v;
    }
    function clearSiteUserId(account) {
      if (!account) return Promise.resolve();
      return remove(siteUserIdKey(account));
    }

    // User-chosen name for the current computer's device record. Empty clears
    // it so display falls back to the account name. Current account resolves
    // via the active scope, falling back to the legacy active account. The
    // result is structured so the router can tell "cleared" from "no device":
    // {ok:true, name} or {ok:false, error:'not_bound'}.
    async function setDeviceName(name) {
      const clean = typeof name === 'string' ? name.trim().slice(0, 48) : '';
      let account = null;
      try { account = await getActiveScope(); } catch (_) { account = null; }
      if (!account) account = await getActiveAccount();
      if (!account) return { ok: false, error: 'not_bound' };
      const rec = await getDevice(account);
      if (!rec) return { ok: false, error: 'not_bound' };
      const next = Object.assign({}, rec);
      if (clean) next.name = clean; else delete next.name;
      await setDevice(account, next);
      return { ok: true, name: next.name || '' };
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
        if (!isUsableDeviceRecord(rec)) return;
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

    /* ---------------- pending challenge (short-lived bearer token) ---------------- */

    const PENDING_MAX_TTL_MS = 15 * 60 * 1000;
    function normalizePending(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
          typeof value.token !== 'string' || !value.token || value.token.length > 2048 ||
          typeof value.username !== 'string' || !value.username ||
          typeof value.deviceId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(value.deviceId) ||
          !isAllowedServerUrl(value.serverUrl)) return null;
      const createdAt = Number.isFinite(value.createdAt) && value.createdAt > 0
        ? value.createdAt : (Number.isFinite(value.at) && value.at > 0 ? value.at : 0);
      const expiresAt = value.expiresAt;
      if (!createdAt || !Number.isFinite(expiresAt) || expiresAt <= createdAt) return null;
      const record = {
        token: value.token,
        username: value.username,
        deviceId: value.deviceId,
        serverUrl: normalizeServerUrl(value.serverUrl),
        createdAt: createdAt,
        expiresAt: Math.min(expiresAt, createdAt + PENDING_MAX_TTL_MS),
      };
      if (value.deviceSource === 'fresh' || value.deviceSource === 'reuse') record.deviceSource = value.deviceSource;
      if (isValidSid(value.reuseSid)) record.reuseSid = value.reuseSid;
      const reuseUserId = validUserId(value.reuseUserId);
      if (reuseUserId) record.reuseUserId = reuseUserId;
      if (typeof value.reuseReason === 'string') record.reuseReason = value.reuseReason.slice(0, 64);
      return record;
    }

    async function getPending() {
      const items = await get(PENDING_KEY);
      const pending = normalizePending(items[PENDING_KEY]);
      // The challenge token is the sole plaintext bearer credential stored
      // here; it is bounded by server expiry and a 15-minute maximum.
      if (!pending) {
        if (items[PENDING_KEY] !== undefined) await remove(PENDING_KEY);
        return null;
      }
      if (now() > pending.expiresAt || now() - pending.createdAt > PENDING_MAX_TTL_MS) {
        // Compare-and-set: a concurrent startChallenge may have written a fresh
        // challenge between this read and the cleanup; only remove the stale
        // one, never the replacement.
        try {
          const re = await get(PENDING_KEY);
          const cur = normalizePending(re[PENDING_KEY]);
          if (!cur || (cur.token === pending.token && cur.createdAt === pending.createdAt)) {
            await remove(PENDING_KEY);
          }
        } catch (_) { await setLastError('pending_expired_clear_failed'); }
        return null;
      }
      return pending;
    }
    async function setPending(pending) {
      const normalized = normalizePending(pending);
      if (!normalized || normalized.expiresAt <= now()) throw new Error('invalid_pending_challenge');
      await set({ [PENDING_KEY]: normalized });
    }
    async function clearPending() {
      await remove(PENDING_KEY);
    }

    /* ---------------- per-game meta ---------------- */

    async function getMeta(account, gameId) {
      const k = metaKey(account, gameId);
      const items = await get(k);
      return normalizeMeta(items[k]);
    }
    async function setMeta(account, gameId, meta) {
      await set({ [metaKey(account, gameId)]: normalizeMetaForWrite(meta) });
    }
    function normalizeMetaForWrite(value) {
      return normalizeMeta(value) || { updatedAt: 0, deviceId: null, syncedAt: null };
    }
    function normalizeMeta(value) {
      if (value === undefined || value === null) return null;
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { updatedAt: 0, deviceId: null, syncedAt: null };
      }
      return {
        updatedAt: Number.isFinite(value.updatedAt) && value.updatedAt > 0 ? value.updatedAt : 0,
        deviceId: typeof value.deviceId === 'string' && value.deviceId ? value.deviceId : null,
        syncedAt: Number.isFinite(value.syncedAt) && value.syncedAt > 0 ? value.syncedAt : null,
      };
    }
    // Bulk meta read for a known id set: one get(keys) instead of one
    // round-trip per game (M5 pull/drain perf).
    async function getMetas(account, gameIds) {
      const out = {};
      const ids = (gameIds || []).map(function (g) { return String(g); });
      if (!ids.length) return out;
      const keys = ids.map(function (g) { return metaKey(account, g); });
      const items = await get(keys);
      ids.forEach(function (g) {
        const v = normalizeMeta(items[metaKey(account, g)]);
        if (v !== null) out[g] = v;
      });
      return out;
    }
    // Bulk meta write: one set() for the whole batch (M5).
    async function setMetas(account, entries) {
      const batch = {};
      (entries || []).forEach(function (e) {
        if (e && e.gameId !== undefined) batch[metaKey(account, e.gameId)] = normalizeMetaForWrite(e.meta);
      });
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
        const q = await readQueueLocked(account);
        const batch = {};
        let stamped = 0;
        list.forEach(function (item) {
          const g = String(item.gameId);
          const e = item.entry || {};
          const metaNow = metas[g];
          if (!metaNow || metaNow.updatedAt !== e.updatedAt) return;
          const cur = q[g];
          if (cur && cur.updatedAt === e.updatedAt && cur.stars === e.stars) return;
          // A future client stamp is clamped by the worker on receipt; stamp
          // the meta with the reconciled server-side stamp when the push
          // response carried one so the local copy cannot outrank newer
          // honest values on the next pull.
          const stampedAt = Number.isFinite(item.metaUpdatedAt) && item.metaUpdatedAt > 0
            ? item.metaUpdatedAt
            : metaNow.updatedAt;
          batch[metaKey(account, g)] = {
            updatedAt: stampedAt,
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
        out[gameId] = normalizeMeta(all[k]);
      });
      return out;
    }

    /* ---------------- queue (one entry per game) ---------------- */

    async function getQueue(account) {
      return withLock('queue:' + account, function () {
        return readQueueLocked(account);
      });
    }
    async function readQueueLocked(account) {
      const k = queueKey(account);
      const quarantineKey = invalidQueueKey(account);
      const items = await get([k, quarantineKey]);
      const raw = items[k];
      const q = {};
      const invalid = {};
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        Object.keys(raw).forEach(function (gameId) {
          const entry = normalizeQueueEntry(gameId, raw[gameId]);
          if (entry) q[gameId] = entry;
          else invalid[gameId] = raw[gameId];
        });
      } else if (raw !== undefined) {
        invalid.__container__ = raw;
      }
      if (Object.keys(invalid).length) {
        const archive = items[quarantineKey] && typeof items[quarantineKey] === 'object' &&
          !Array.isArray(items[quarantineKey]) ? Object.assign({}, items[quarantineKey]) : {};
        Object.keys(invalid).forEach(function (gameId) {
          let value = invalid[gameId];
          try {
            if (JSON.stringify(value).length > 4096) value = { discarded: 'oversized' };
          } catch (_) {
            value = { discarded: 'unserializable' };
          }
          archive[gameId] = { at: now(), value: value };
        });
        const keys = Object.keys(archive).sort(function (a, b) {
          return Number(archive[a] && archive[a].at || 0) - Number(archive[b] && archive[b].at || 0);
        });
        keys.slice(0, Math.max(0, keys.length - 20)).forEach(function (gameId) {
          delete archive[gameId];
        });
        await set({ [k]: q });
        try {
          await set({ [quarantineKey]: archive });
        } catch (err) {
          if (!err || err.message !== 'storage_quota_exceeded') throw err;
        }
      }
      return q;
    }
    function normalizeQueueEntry(gameId, value) {
      if (!/^\d{1,12}$/.test(String(gameId)) || !value || typeof value !== 'object' ||
          Array.isArray(value)) return null;
      const stars = value.stars;
      const quarter = stars * 4;
      if (!Number.isFinite(stars) || !(stars === 0 || (stars >= 0.5 && stars <= 5 &&
          Math.abs(quarter - Math.round(quarter)) <= 1e-9)) ||
          !Number.isFinite(value.updatedAt) || value.updatedAt <= 0 ||
          !(value.deviceId === null || value.deviceId === undefined ||
            (typeof value.deviceId === 'string' && value.deviceId))) return null;
      if (value.dead !== undefined && typeof value.dead !== 'boolean') return null;
      if (value.attempts !== undefined && (!Number.isSafeInteger(value.attempts) || value.attempts < 0)) return null;
      if (value.retryAt !== undefined && value.retryAt !== null &&
          (!Number.isFinite(value.retryAt) || value.retryAt <= 0)) return null;
      if (value.lastError !== undefined && typeof value.lastError !== 'string') return null;
      const entry = { stars: stars, updatedAt: value.updatedAt, deviceId: value.deviceId || null };
      if (value.dead === true) entry.dead = true;
      if (value.attempts !== undefined) entry.attempts = value.attempts;
      if (value.retryAt !== undefined) entry.retryAt = value.retryAt;
      if (value.lastError !== undefined) entry.lastError = value.lastError;
      return entry;
    }
    function isDeadEntry(entry) {
      return !!(entry && entry.dead === true);
    }
    function upsertQueue(account, gameId, entry, cap) {
      return withLock('queue:' + account, async function () {
        const q = await readQueueLocked(account);
        const exists = Object.prototype.hasOwnProperty.call(q, gameId);
        const ids = Object.keys(q);
        if (!exists) {
          // Dead entries can never be pushed again (bounded attempts), so they
          // must not count against the cap or wedge it forever. Evict them
          // first when room is needed: their reason already lives in
          // lastError, and block-never-drop still protects every live entry.
          const live = ids.filter(function (id) { return !isDeadEntry(q[id]); }).length;
          if (live >= cap) {
            const dead = ids.filter(function (id) { return isDeadEntry(q[id]); });
            dead.forEach(function (id) { delete q[id]; });
            if (dead.length) await set({ [queueKey(account)]: q });
            const liveAfterEviction = Object.keys(q).filter(function (id) {
              return !isDeadEntry(q[id]);
            }).length;
            if (liveAfterEviction >= cap) {
              return { ok: false, reason: 'queue_full', size: liveAfterEviction };
            }
          }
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
        const q = await readQueueLocked(account);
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
        const q = await readQueueLocked(account);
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
      const value = items[migratedKey(account)];
      return value === true || !!(value && typeof value === 'object' && value.v === 1);
    }
    async function setMigrated(account) {
      await set({ [migratedKey(account)]: { v: 1, at: now() } });
    }

    /* ---------------- capture / apply + echo markers ---------------- */

    // Per-key FIFO of recent applies: chrome.storage.onChanged may deliver a
    // change event after a newer apply for the same key has replaced the
    // marker. With one slot per key the older event looks like a user edit,
    // gets stamped with now() and clobbers the newer value on every device.
    const recentApplies = new Map();
    // Persisted markers live until consumed or TTL-expired: a global count
    // cap evicted unconsumed markers for OTHER keys, so a delayed echo of an
    // evicted key lost suppression and was stamped as a user edit.
    // pruneApplies bounds the list by ECHO_TTL_MS only.

    function pruneApplies(list) {
      const cutoff = now() - ECHO_TTL_MS;
      const fresh = list.filter(function (item) { return item.at >= cutoff; });
      list.splice(0, list.length);
      Array.prototype.push.apply(list, fresh);
      return list;
    }
    function rememberApply(key, marker) {
      recentApplies.forEach(function (items, applyKey) {
        pruneApplies(items);
        if (!items.length) recentApplies.delete(applyKey);
      });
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

    function apply(account, gameId, stars, meta) {
      const sk = starsKey(account, gameId);
      const marker = { key: sk, stars: stars, at: now() };
      const normalizedMeta = normalizeMetaForWrite(meta);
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
        // Newest first, so the surviving marker is the freshest apply:
        // keeping an older occurrence would make the replay's own echo
        // disappear first.
        const seen = {};
        const deduped = [];
        for (let i = list.length - 1; i >= 0; i--) {
          const m = list[i];
          const kk = m.key + '|' + m.stars;
          if (seen[kk]) continue;
          seen[kk] = true; deduped.push(m);
        }
        deduped.reverse();
        list.length = 0;
        deduped.forEach(function (m) { list.push(m); });
        rememberApply(sk, marker);
        const persistedMarker = Object.assign({}, marker, { recent: list.slice() });
        try {
          if (stars === 0) {
            await set({
              [sk]: null,
              [metaKey(account, gameId)]: normalizedMeta,
              [applyKey(account)]: persistedMarker,
            });
          } else {
            await set({
              [sk]: stars,
              [metaKey(account, gameId)]: normalizedMeta,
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
    // Lock-free consume: the caller holds the 'apply:'+account lock and has
    // just read `marker` fresh, so the match and the rewrite cannot be
    // interleaved by a concurrent apply(). Drop one matching recent entry,
    // neuter a matching top level (at=0 is outside every TTL check), remove
    // the key when nothing remains.
    async function consumePersistedEcho(k, marker, key, value, cutoff) {
      const list = pruneApplies(Array.isArray(marker.recent) ? marker.recent.slice() : []);
      // Newest first: apply() dedupes by (key, stars) keeping the newest, so
      // consuming the oldest match would retire a marker a later edit still
      // needs.
      let hit = -1;
      for (let i = list.length - 1; i >= 0; i--) {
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
    }
    // Standalone consume under the apply lock: re-reads the marker, then
    // delegates to the lock-free helper above.
    async function cleanupPersistedEcho(account, key, value) {
      const cutoff = now() - ECHO_TTL_MS;
      return withLock('apply:' + account, async function () {
        const k = applyKey(account);
        const marker = (await get(k))[k];
        if (!marker || typeof marker !== 'object') return false;
        return consumePersistedEcho(k, marker, key, value, cutoff);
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
        // Newest first, matching apply()'s newest-wins dedupe.
        for (let i = mem.length - 1; i >= 0; i--) {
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
      // 2) Persisted stores: match AND consume under ONE apply-lock
      // acquisition. Reading the marker outside the lock let a concurrent
      // apply() replace the matched entry before cleanupPersistedEcho
      // re-locked, so the cleanup could delete the NEW marker and leave the
      // delayed echo unsuppressed.
      return withLock('apply:' + account, async function () {
        const k = applyKey(account);
        const marker = (await get(k))[k];
        if (!marker || typeof marker !== 'object') return false;
        const recent = Array.isArray(marker.recent) ? marker.recent : [];
        let recentHitAt = null;
        // Newest first, matching apply()'s newest-wins dedupe and the
        // consume order in consumePersistedEcho().
        for (let i = recent.length - 1; i >= 0; i--) {
          const m = recent[i];
          if (m && m.key === key && m.stars === value && Number.isFinite(m.at) && m.at >= cutoff) { recentHitAt = m.at; break; }
        }
        const topHit = marker.key === key && marker.stars === value &&
          Number.isFinite(marker.at) && now() - marker.at <= ECHO_TTL_MS;
        if (recentHitAt === null && !topHit) return false;
        const hitAt = recentHitAt !== null ? recentHitAt : marker.at;
        if (findConsumed(key, value, hitAt)) {
          // Already consumed in this instance: clean up, not an echo.
          await consumePersistedEcho(k, marker, key, value, cutoff);
          return false;
        }
        await consumePersistedEcho(k, marker, key, value, cutoff);
        return true;
      });
    }

    /* ---------------- capture stars keys ---------------- */

    function normalizeStoredStars(value) {
      if (!Number.isFinite(value) || value < 0.5 || value > 5) return null;
      const quarter = value * 4;
      return Math.abs(quarter - Math.round(quarter)) <= 1e-9 ? value : null;
    }
    async function getStars(account, gameId) {
      const k = starsKey(account, gameId);
      const items = await get(k);
      const value = normalizeStoredStars(items[k]);
      return value === null ? undefined : value;
    }
    async function listStars(account) {
      const all = await get(null);
      const prefix = 'bgd_qs_stars_' + (account ? account + '_' : '');
      const out = {};
      Object.keys(all).forEach(function (k) {
        if (k.indexOf(prefix) !== 0) return;
        const gameId = k.slice(prefix.length);
        if (!/^\d+$/.test(gameId)) return;
        const value = normalizeStoredStars(all[k]);
        if (value !== null) out[gameId] = value;
      });
      return out;
    }

    /* ---------------- scope registry ---------------- */
    // Lock ownership: caller-holds methods (planBind, commitBind)
    // take no lock and may only run inside a registry lock the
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
      // serverUrl is part of usability, not just decoration: signedRequest
      // posts to it, so a corrupted or foreign-written record must not be
      // able to redirect ratings and signatures outside the allowlist.
      return !!(rec && typeof rec === 'object' && !Array.isArray(rec) &&
        validUserId(rec.userId) &&
        typeof rec.deviceId === 'string' && rec.deviceId.length > 0 &&
        typeof rec.username === 'string' && rec.username.length > 0 &&
        isAllowedServerUrl(rec.serverUrl) &&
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
    // The newest time this account's ratings changed on this computer: the
    // latest updatedAt across its per-game meta and pending queue entries.
    // Falls back to the last pull's wall clock when the account holds no
    // rated games yet, so the row still shows when this computer last saw
    // the account. 0 when there is no signal at all.
    function accountLastUpdated(all, acct) {
      let latest = 0;
      const metaPrefix = PREFIX + 'meta_' + acct + '_';
      Object.keys(all).forEach(function (k) {
        if (k.indexOf(metaPrefix) !== 0 || k.length === metaPrefix.length) return;
        const m = all[k];
        if (m && typeof m === 'object' && Number.isFinite(m.updatedAt) && m.updatedAt > latest) latest = m.updatedAt;
      });
      const q = all[queueKey(acct)];
      if (q && typeof q === 'object' && !Array.isArray(q)) {
        Object.keys(q).forEach(function (g) {
          const e = normalizeQueueEntry(g, q[g]);
          if (e && Number.isFinite(e.updatedAt) && e.updatedAt > latest) latest = e.updatedAt;
        });
      }
      if (latest > 0) return latest;
      const lp = all[lastPullKey(acct)];
      if (lp && typeof lp === 'object') {
        const wallAt = Number(lp.wallAt);
        if (Number.isFinite(wallAt) && wallAt > 0) return wallAt;
      } else if (Number.isFinite(lp) && lp > 0) {
        return lp;
      }
      return 0;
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
        Object.keys(all).sort().forEach(function (k) {
          if (k.indexOf(SCOPE_PREFIX) === 0) {
            const a = normalizeAliasEntry(all[k]);
            if (a && !aliasBySid[a.sid]) aliasBySid[a.sid] = a;
          } else if (k.indexOf(UID_PREFIX) === 0 || k.indexOf(PUB_PREFIX) === 0) {
            const e = normalizeAliasEntry(all[k]);
            if (e) indexBySid[e.sid] = e;
          }
        });
        const sids = new Set();
        Object.keys(all).forEach(function (k) {
          const p = parseAccountKey(k);
          if (!p || p.family === 'invalid_queue') return;
          // A tombstoned capture key (apply(0) stores null) is not local
          // data: an account whose only traces are tombstones must not keep a
          // scope row, matching listAccountsWithData which counts only
          // non-null stars. Without this a forgotten scope whose stars keys
          // were tombstoned but not deleted still lists.
          const ps = parseStarsKey(k);
          if (ps && normalizeStoredStars(all[k]) === null) return;
          sids.add(p.account);
        });
        return Array.from(sids).sort().map(function (sid) {
          let stars = 0;
          let meta = 0;
          Object.keys(all).forEach(function (k) {
            const ps = parseStarsKey(k);
            if (ps && ps.account === sid && normalizeStoredStars(all[k]) !== null) stars++;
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
            const entry = normalizeQueueEntry(g, qmap[g]);
            if (!entry) return;
            if (entry.dead === true) queuedDead++;
            else queuedLive++;
          });
          const lp = all[lastPullKey(sid)];
          const lastPullServerAt = lp && typeof lp === 'object' && Number.isFinite(lp.serverAt) && lp.serverAt > 0
            ? lp.serverAt : 0;
          const dev = devBySid[sid] || null;
          // Orphan scopes intentionally retain alias/index identity for
          // recovery; deviceId distinguishes that memory from a live binding.
          const orphan = !dev && !aliasBySid[sid] && !indexBySid[sid];
          return {
            sid: sid,
            usernameHint: dev ? dev.record.username : (aliasBySid[sid] ? (aliasBySid[sid].username || sid) : sid),
            userId: dev ? dev.userId : (indexBySid[sid] ? indexBySid[sid].userId : (aliasBySid[sid] ? aliasBySid[sid].userId : null)),
            publicId: dev ? dev.publicId : (indexBySid[sid] ? indexBySid[sid].publicId : (aliasBySid[sid] ? aliasBySid[sid].publicId : null)),
            deviceId: dev ? dev.record.deviceId : null,
            deviceName: dev ? (dev.record.name || null) : null,
            stars: stars,
            meta: meta,
            queuedLive: queuedLive,
            queuedDead: queuedDead,
            lastPullServerAt: lastPullServerAt,
            lastUpdated: accountLastUpdated(all, sid),
            migrated: all[migratedKey(sid)] === true ||
              !!(all[migratedKey(sid)] && all[migratedKey(sid)].v === 1),
            orphan: orphan,
            conflict: groups.conflictSids.has(sid),
          };
        });
      });
    }

    /* ---------------- delete local rating capture ---------------- */
    // Browser-only wipe of the rating capture: stars/log keys, the
    // per-account queue, per-game meta and the pull watermark go; bindings,
    // registry, settings, session, the pending challenge, lastError and the
    // migrated flag stay. Clearing lastpull_ makes the next pull a full
    // re-sync: the wiped browser re-downloads the server's whole batch
    // instead of keeping the incremental window, so a local wipe is followed
    // by a re-sync from the server copy (the server is the backup, and
    // re-importing an export restores too). The empty-capture override in
    // sync.js is the safety net for a wipe whose watermark predates this
    // clearing. Stars removal goes through apply() tombstones so the removal
    // event is echo-suppressed instead of being read as a user clear that
    // would queue a tombstone and delete the server copy.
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
    // Per-account wipe generation, persisted with the wipe and mirrored in
    // memory for the rest of this worker's life. A pull captures it before
    // preloading its merge caches and compares it again under the account
    // lock: a wipe landing between two merges aborts the rest instead of
    // merging pre-wipe caches back in and restoring the watermark.
    const wipeGenerations = new Map();
    function wipeGenerationKey(account) { return PREFIX + 'wipegen_' + account; }
    async function getWipeGeneration(account) {
      const k = wipeGenerationKey(account);
      const value = Number((await get(k))[k]);
      const gen = Number.isFinite(value) && value > 0 ? value : 0;
      wipeGenerations.set(account, gen);
      return gen;
    }
    function peekWipeGeneration(account) {
      return wipeGenerations.get(account) || 0;
    }
    // Caller holds the registry lock and the account lock (the pull-apply
    // holds the same account lock, so a wipe cannot interleave with it). The
    // meta pass includes every wiped game's meta key explicitly: apply()
    // stamps meta for games that had stars without meta, and those keys are
    // not in the snapshot.
    async function wipeCaptureForAccount(all, account) {
      // Bump before removing anything: a pull already in flight sees the new
      // generation under this same account lock and drops its stale caches.
      const genKey = wipeGenerationKey(account);
      const storedGen = Number(all[genKey]);
      const gen = Math.max(Number.isFinite(storedGen) ? storedGen : 0,
        wipeGenerations.get(account) || 0) + 1;
      wipeGenerations.set(account, gen);
      await set({ [genKey]: gen });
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
      add(invalidQueueKey(account));
      // Clear the pull watermark so the next pull is a full re-sync of the
      // server's batch (see the block comment above).
      add(lastPullKey(account));
      for (let i = 0; i < removals.length; i += 500) {
        await remove(removals.slice(i, i + 500));
      }
      return games.length;
    }
    // Drop every local record for one account scope: capture, queue,
    // watermarks, migrated flag, device record, active pointer, pending
    // challenge and alias/index entries. The server copy and every other account are untouched.
    async function forgetScope(account) {
      let wiped = 0;
      let dropped = 0;
      let rec = null;
      // One registry section, one account lock: the wipe cannot interleave
      // with an in-flight pull-apply for the same account, and the binding
      // cleanup runs under this same registry lock instead of re-acquiring it
      // (withLock chains are not reentrant).
      await withRegistryLock(async function () {
        const all = await withAccountLock(account, async function () {
          const snapshot = await get(null);
          wiped = await wipeCaptureForAccount(snapshot, account);
          return snapshot;
        });
        // The apply marker counts as an account key for scope listing, so a
        // forgotten scope must drop it too or the row never leaves the list.
        const removals = [lastPullKey(account), migratedKey(account), applyKey(account), siteUserIdKey(account), wipeGenerationKey(account)];
        // Proof records are not an account-key family, so nothing else would
        // remove them: the non-expiring bind proof would outlive the scope.
        const proofNameKeys = new Set();
        const addProofName = function (name) {
          const nk = nameKey(name);
          if (nk) proofNameKeys.add(nk);
        };
        addProofName(displayNameFor(account));
        const dev = all[devKey(account)];
        if (dev && typeof dev.username === 'string') addProofName(dev.username);
        Object.keys(all).forEach(function (k) {
          if (k.indexOf(SCOPE_PREFIX) === 0) {
            const a = normalizeAliasEntry(all[k]);
            if (a && a.sid === account) { removals.push(k); addProofName(a.username); }
          } else if (k.indexOf(UID_PREFIX) === 0 || k.indexOf(PUB_PREFIX) === 0) {
            const e = normalizeAliasEntry(all[k]);
            if (e && e.sid === account) { removals.push(k); addProofName(e.username); }
          }
        });
        proofNameKeys.forEach(function (nk) { removals.push(proofKey(nk)); });
        await remove(removals);
        dropped = removals.length;
        rec = await clearBindingLocalLocked(account);
      });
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
              devNameBySid[k.slice(devPrefix.length)] = rec.name || rec.username;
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
          if (ps && ps.account && normalizeStoredStars(all[k]) !== null) ensure(ps.account).ratings++;
        });
        Object.keys(all).forEach(function (k) {
          if (k.indexOf(PREFIX + 'queue_') !== 0) return;
          const acct = k.slice((PREFIX + 'queue_').length);
          if (!acct) return;
          const q = all[k];
          if (!q || typeof q !== 'object' || Array.isArray(q)) return;
          const n = Object.keys(q).filter(function (gameId) {
            return !!normalizeQueueEntry(gameId, q[gameId]);
          }).length;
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
            bound: isUsableDeviceRecord(all[devKey(acct)]),
            lastUpdated: accountLastUpdated(all, acct),
          };
        });
      });
    }
    function deleteRatingsForAccount(account) {
      return withRegistryLock(async function () {
        if (!isValidSid(account)) throw new Error('invalid_account');
        // Same account lock as the pull-apply: the wipe snapshots and removes
        // only after an in-flight merge for this account has finished.
        return withAccountLock(account, async function () {
          const all = await get(null);
          return wipeCaptureForAccount(all, account);
        });
      });
    }
    function deleteAllRatings() {
      return withRegistryLock(async function () {
        const all = await get(null);
        const accounts = new Set();
        Object.keys(all).forEach(function (k) {
          const ps = parseStarsKey(k);
          // A tombstoned capture key (null) is not local data, so an account
          // whose only stars trace is a tombstone is not a wiped scope here;
          // its queue/meta leftovers are still cleaned by the family sweep.
          if (ps && normalizeStoredStars(all[k]) !== null) accounts.add(ps.account);
          const pl = parseLogKey(k);
          if (pl) accounts.add(pl.account);
        });
        // Queue/meta-only scopes (no stars/log keys left) still get cleaned.
        Object.keys(all).forEach(function (k) {
          const p = parseAccountKey(k);
          if (p && (p.family === 'queue' || p.family === 'invalid_queue' || p.family === 'meta')) accounts.add(p.account);
        });
        let deleted = 0;
        const sorted = Array.from(accounts).sort();
        for (let i = 0; i < sorted.length; i++) {
          // Re-read inside the account lock: a pull that finished while the
          // previous account was wiped may have written new keys meanwhile.
          deleted += await withAccountLock(sorted[i], async function () {
            const snapshot = await get(null);
            return wipeCaptureForAccount(snapshot, sorted[i]);
          });
        }
        return deleted;
      });
    }
    // Reuse is allowed only when alias, both indexes (when known), the live
    // device record, the server URL, the freshness window and the conflict
    // check agrees; any disagreement mints fresh. A future stamp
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
      return withRegistryLock(function () { return clearBindingLocalLocked(sid); });
    }
    // Caller holds the registry lock (forgetScope runs it inside its own
    // section; a nested withRegistryLock would deadlock on the non-reentrant
    // lock chain).
    async function clearBindingLocalLocked(sid) {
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
      // Prefer the first COMPATIBLE index entry, uid_ before pub_: a pub_ entry
      // pointing at a stale or forked sid must not shadow a compatible uid_
      // entry, or the bind forks to a new scope instead of adopting the live
      // sid and strands its local ratings.
      const idxEntry = [uidIdx, pubIdx].find(function (e) {
        return e && e.sid && identityCompatible(e, { userId: userId, publicId: publicId });
      }) || null;
      if (idxEntry) {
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
      const freshBinding = !isUsableDeviceRecord(existingDev);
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
      if (freshBinding) {
        // A deleted/revoked binding may leave local ratings stamped as
        // already synced. Force the next migration to revisit them.
        batch[migratedKey(canonicalSid)] = false;
        batch[lastPullKey(canonicalSid)] = 0;
      }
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
    // Caller holds the pending lock wrapping the registry section.
    async function commitBind(plan) {
      if (!plan || !plan.canonicalSid || !plan.batch) throw new Error('scope_batch_failed');
      await set(plan.batch);
      await remove(PENDING_KEY);
      return { sid: plan.canonicalSid };
    }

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
        const sameStamp = num(eS.updatedAt) === num(eD.updatedAt);
        let srcNewer = num(eS.updatedAt) > num(eD.updatedAt) ||
          (sameStamp && String(eS.deviceId || '') > String(eD.deviceId || ''));
        // A dead entry can never be pushed again; on an equal stamp it must
        // not beat the destination's still-wanted live entry.
        if (sameStamp && eD.dead === true && eS.dead !== true) srcNewer = true;
        let winner = eD;
        let loser = eS;
        if (srcNewer) { winner = eS; loser = eD; }
        const merged = Object.assign({}, winner);
        if (winner.dead === true && loser.dead !== true) {
          // Keep the winning value but not its terminal bookkeeping: the
          // destination entry was still pending, so the merged copy stays
          // pushable (a fresh attempt) instead of inheriting dead/lastError.
          delete merged.dead;
          delete merged.lastError;
          delete merged.attempts;
          delete merged.retryAt;
        }
        if (eS.stars === eD.stars && eS.updatedAt === eD.updatedAt) {
          merged.attempts = Math.max(num(eS.attempts), num(eD.attempts));
        }
        out[g] = merged;
        void loser;
      });
      return out;
    }
    // Auto-join: two local scopes resolving to the same server user_id are
    // merged with newer-rating-wins. Runs on every boot inside the registry
    // lock, so an interrupted join resumes silently: copies are idempotent
    // and the source scope is deleted only after its copy finished.
    // Caller holds the registry lock.
    async function autoJoinSameIdentityLocked() {
      var all = await get(null);
      var groups = identityGroupsFromValid(collectDevices(all).valid, all);
      for (var gi = 0; gi < groups.identities.length; gi++) {
        var id = groups.identities[gi];
        if (id.rowidReuse || id.sids.length < 2) continue;
        var dstSid = id.candidateSid;
        for (var si = 0; si < id.sids.length; si++) {
          var srcSid = id.sids[si];
          if (srcSid === dstSid) continue;
          // Destination writes run under its account lock: a pull-apply for
          // dst must not interleave between the reads and the batch write.
          await withAccountLock(dstSid, function () { return copyScopeForJoinLocked(dstSid, srcSid); });
        }
      }
    }
    // Caller holds the registry lock AND dstSid's account lock.
    async function copyScopeForJoinLocked(dstSid, srcSid) {
      var srcStars = await listStars(srcSid);
      var dstStars = await listStars(dstSid);
      var games = Object.keys(srcStars).sort(function (a, b) { return Number(a) - Number(b); });
      for (var i = 0; i < games.length; i++) {
        var g = games[i];
        var sMeta = await getMeta(srcSid, g);
        var dMeta = await getMeta(dstSid, g);
        var unstampedSrcHasNoDestination =
          (!dMeta || !Number.isFinite(dMeta.updatedAt) || dMeta.updatedAt <= 0) &&
          dstStars[g] === undefined;
        if (lwwSrcWins(sMeta, dMeta) || unstampedSrcHasNoDestination) {
          await apply(dstSid, g, srcStars[g], {
            updatedAt: sMeta && Number.isFinite(sMeta.updatedAt) ? sMeta.updatedAt : now(),
            deviceId: (sMeta && sMeta.deviceId) || 'autojoin',
            syncedAt: sMeta && sMeta.syncedAt !== undefined ? sMeta.syncedAt : null,
          });
        }
      }
      // Tombstones: src meta/queue entries with no live star.
      var srcMetas = await listMeta(srcSid);
      var dstMetas = await listMeta(dstSid);
      var srcQ = await getQueue(srcSid);
      var tombGames = {};
      Object.keys(srcMetas).forEach(function (g) { if (srcStars[g] === undefined) tombGames[g] = srcMetas[g]; });
      Object.keys(srcQ).forEach(function (g) { if (srcQ[g] && srcQ[g].stars === 0 && srcStars[g] === undefined) tombGames[g] = { updatedAt: srcQ[g].updatedAt, deviceId: srcQ[g].deviceId }; });
      var tKeys = Object.keys(tombGames);
      for (var ti = 0; ti < tKeys.length; ti++) {
        var tg = tKeys[ti]; var tm = tombGames[tg];
        if (!tm || !Number.isFinite(tm.updatedAt) || tm.updatedAt <= 0) continue;
        if (lwwSrcWins(tm, dstMetas[tg] || null)) {
          await apply(dstSid, tg, 0, { updatedAt: tm.updatedAt, deviceId: tm.deviceId || 'autojoin', syncedAt: null });
          // apply(0) leaves a null tombstone; a merged-away destination
          // rating should leave no key at all, matching the wipe path.
          await remove(starsKey(dstSid, tg));
        }
      }
      var dstQNow = await getQueue(dstSid);
      var mergedQ = mergeQueueMaps(srcQ, dstQNow);
      var batch = {};
      batch[queueKey(dstSid)] = mergedQ;
      if ((await isMigrated(srcSid)) || (await isMigrated(dstSid))) {
        batch[migratedKey(dstSid)] = { v: 1, at: now() };
      }
      var sLp = await getLastPullMeta(srcSid); var dLp = await getLastPullMeta(dstSid);
      batch[lastPullKey(dstSid)] = sLp.serverAt > dLp.serverAt ? { serverAt: sLp.serverAt, wallAt: sLp.wallAt } : { serverAt: dLp.serverAt, wallAt: dLp.wallAt };
      // Repoint alias/index entries that named the source scope.
      var fresh = await get(null);
      Object.keys(fresh).forEach(function (k) {
        if (k.indexOf(SCOPE_PREFIX) === 0 || k.indexOf(UID_PREFIX) === 0 || k.indexOf(PUB_PREFIX) === 0) {
          var e = normalizeAliasEntry(fresh[k]);
          if (e && e.sid === srcSid) batch[k] = Object.assign({}, e, { sid: dstSid, at: now() });
        }
      });
      if (fresh[ACTIVE_SCOPE_KEY] === srcSid) batch[ACTIVE_SCOPE_KEY] = dstSid;
      var srcSiteUserId = validUserId(fresh[siteUserIdKey(srcSid)]);
      if (srcSiteUserId && !validUserId(fresh[siteUserIdKey(dstSid)])) {
        batch[siteUserIdKey(dstSid)] = srcSiteUserId;
      }
      await set(batch);
      // Copy finished: drop the source scope (re-run safe if interrupted before this).
      // wipegen_ is not part of the parseAccountKey families, so the source
      // scope's wipe-generation key must be named explicitly or it survives
      // the auto-join removal.
      var removals = [queueKey(srcSid), migratedKey(srcSid), lastPullKey(srcSid), applyKey(srcSid), devKey(srcSid), wipeGenerationKey(srcSid)];
      Object.keys(fresh).forEach(function (k) {
        var p = parseAccountKey(k);
        if (p && p.account === srcSid) removals.push(k);
      });
      for (var ri = 0; ri < removals.length; ri += 500) await remove(removals.slice(ri, ri + 500));
    }
    function autoJoinSameIdentity() {
      return withRegistryLock(function () { return autoJoinSameIdentityLocked(); });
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
      // Legacy park/journal slots have no reader any more: drop them.
      Object.keys(all).sort().forEach(function (k) {
        if (k.indexOf(RETIRED_PREFIX) === 0 || k.indexOf(MERGE_PREFIX) === 0 ||
            k === COMBINE_PLAN_KEY) queueRemove(k);
      });
      const pending = all[PENDING_KEY];
      if (pending && typeof pending === 'object' &&
          valid.some(function (d) { return d.record.deviceId === pending.deviceId; })) {
        queueRemove(PENDING_KEY);
      }
    }
    function ensureScopeRegistry(opts) {
      const adopt = !opts || opts.adopt !== false;
      // v1 is the only supported completed schema. Missing/v0 markers rerun
      // idempotent adoption and repair; a higher version belongs to a newer
      // extension and must not be rewritten by this one.
      const supportedVersions = [REGISTRY_V];
      return withRegistryLock(async function () {
        const report = {
          ok: true, adopted: false, indexFixed: [], aliasFixed: [],
          conflicts: [], invalidDevices: [], duplicates: [], activeScope: null,
        };
        let all = await get(null);
        const boot = all[SCOPE_BOOT_KEY];
        const hasBootVersion = !!(boot && typeof boot === 'object' && !Array.isArray(boot) &&
          Object.prototype.hasOwnProperty.call(boot, 'v'));
        const bootVersion = hasBootVersion && Number.isSafeInteger(boot.v) ? boot.v : NaN;
        if (hasBootVersion && !Number.isSafeInteger(boot.v)) {
          throw new Error('scope_registry_version_unsupported');
        }
        if (Number.isFinite(bootVersion) && bootVersion > REGISTRY_V) {
          throw new Error('scope_registry_version_unsupported');
        }
        const bootOk = supportedVersions.indexOf(bootVersion) !== -1;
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
          // Auto-join same-identity scopes (resumes silently if a previous
          // boot was interrupted mid-copy: the source keys still exist then).
          await autoJoinSameIdentityLocked();
          if (!bootOk && adopt) {
            // Registry migrations must remain idempotent and resumable: this
            // marker is written last, after adoption, repair and auto-join.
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
      setLastError: setLastError,
      getSharePushPending: getSharePushPending,
      setSharePushPending: setSharePushPending,
      getShareCheckedAt: getShareCheckedAt,
      setShareCheckedAt: setShareCheckedAt,
      getDevice: getDevice,
      setDevice: setDevice,
      getSiteUserId: getSiteUserId,
      setSiteUserId: setSiteUserId,
      clearSiteUserId: clearSiteUserId,
      setDeviceName: setDeviceName,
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
      getWipeGeneration: getWipeGeneration,
      peekWipeGeneration: peekWipeGeneration,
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
      listScopes: listScopes,
      listAccountsWithData: listAccountsWithData,
      deleteRatingsForAccount: deleteRatingsForAccount,
      deleteAllRatings: deleteAllRatings,
      pickReuseDevice: pickReuseDevice,
      planBind: planBind,
      commitBind: commitBind,
      repointAlias: repointAlias,
      clearBindingLocal: clearBindingLocal,
      forgetScope: forgetScope,
      ensureScopeRegistry: ensureScopeRegistry,
      autoJoinSameIdentity: autoJoinSameIdentity,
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
    invalidQueueKey: invalidQueueKey,
    devKey: devKey,
    migratedKey: migratedKey,
    applyKey: applyKey,
    lastPullKey: lastPullKey,
    siteUserIdKey: siteUserIdKey,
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
