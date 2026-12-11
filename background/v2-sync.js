// V2 sync engine.
//
// States: disabled (local mode) -> unbound -> idle -> pulling -> merging ->
// pushing -> idle | error(backoff).
//
// The MV3 service worker is the single arbiter: this engine owns the queue, all
// signing and all server I/O. It is driven by chrome.storage.onChanged events
// (V1 stars keys), a 2 s debounce, a dirty-flag re-drain loop after pushes, and
// a chrome.alarms periodic pull. All HTTP goes through fetchJson().
//
// Plain script (no bundler): QS2Sync in the service worker, CommonJS under Node.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.QS2Sync = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEBOUNCE_MS = 2000;
  const BACKOFF_BASE_MS = 1000;
  const BACKOFF_MAX_MS = 5 * 60 * 1000;
  const QUEUE_CAP = 5000;
  const BATCH_MAX = 500;
  // Server tombstones are retained at least 90 days; a device that has not
  // pulled since then must ignore `since=` so it cannot miss deletes.
  const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
  // Re-read a small window before lastPullAt so client clock skew cannot skip
  // records; the merge is idempotent (clamped LWW).
  const CLOCK_SKEW_MS = 5 * 60 * 1000;
  const PULL_ALARM = 'qs2-pull';
  const PULL_PERIOD_MINUTES = 5;
  const HTTP_TIMEOUT_MS = 15000;

  function parseRetryAfter(headers) {
    if (!headers) return 0;
    let value = null;
    if (typeof headers.get === 'function') value = headers.get('Retry-After') || headers.get('retry-after');
    else value = headers['Retry-After'] || headers['retry-after'];
    if (value === null || value === undefined) return 0;
    const text = String(value).trim();
    if (/^\d+$/.test(text)) return Number(text) * 1000;
    const at = Date.parse(text);
    return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
  }

  // The ONE HTTP entry point: every request in the extension goes through it,
  // which keeps tests (fake fetch) and the service worker identical.
  async function fetchJson(serverUrl, path, opts) {
    const o = opts || {};
    const fetchFn = o.fetchImpl || (typeof fetch === 'function' ? fetch : null);
    if (!fetchFn) throw new Error('fetch_unavailable');
    const base = String(serverUrl || '').replace(/\/+$/, '');
    const rel = String(path || '/');
    const url = base + (rel.charAt(0) === '/' ? rel : '/' + rel);
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(function () { controller.abort(); }, o.timeoutMs || HTTP_TIMEOUT_MS) : null;
    try {
      const res = await fetchFn(url, {
        method: o.method || 'GET',
        headers: o.headers || {},
        body: o.body === undefined || o.body === '' ? undefined : o.body,
        signal: controller ? controller.signal : undefined,
      });
      const text = typeof res.text === 'function' ? await res.text() : '';
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
      return {
        status: res.status,
        ok: !!res.ok,
        headers: res.headers || null,
        json: json,
        text: text,
        retryAfterMs: parseRetryAfter(res.headers),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // Valid rating: 0 (tombstone) or a quarter step in [0.25, 5].
  function validStars(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    if (n === 0) return 0;
    if (n < 0.25 || n > 5) return null;
    const q = n * 4;
    if (Math.abs(q - Math.round(q)) > 1e-9) return null;
    return n;
  }

  // Clamped LWW ordering on (updatedAt, deviceId) - section 7.
  function isNewer(a, b) {
    if (!b || !Number.isFinite(b.updatedAt)) return true;
    if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt;
    return String(a.deviceId || '') > String(b.deviceId || '');
  }

  function createEngine(options) {
    const opts = options || {};
    const store = opts.store;
    const identity = opts.identity;
    const chromeApi = opts.chrome || (typeof chrome !== 'undefined' ? chrome : null);
    const fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
    const now = opts.now || function () { return Date.now(); };
    const setTimer = opts.setTimeout || function (fn, ms) { return setTimeout(fn, ms); };
    const clearTimer = opts.clearTimeout || function (id) { clearTimeout(id); };
    const random = opts.random || Math.random;

    if (!store) throw new Error('store required');
    if (!identity) throw new Error('identity required');

    let state = 'disabled';
    let debounceTimer = null;
    let retryTimer = null;
    let attempt = 0;
    let draining = false;
    let pulling = false;
    let drainRequested = false;
    let chain = Promise.resolve();

    function setState(next) { state = next; }

    /* ---------------- timers / backoff ---------------- */

    function nextBackoff() {
      const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * Math.pow(2, attempt));
      attempt = Math.min(attempt + 1, 16);
      const jitter = base * 0.2 * (random() * 2 - 1); // +-20 %
      const delay = Math.round(base + jitter);
      return Math.max(BACKOFF_BASE_MS, Math.min(BACKOFF_MAX_MS, delay));
    }

    function scheduleRetry(delayMs) {
      if (retryTimer) clearTimer(retryTimer);
      retryTimer = setTimer(function () {
        retryTimer = null;
        // Returning the promise is ignored by real timers but lets the unit
        // tests await the whole retry cycle.
        return retry().catch(function () {});
      }, delayMs);
    }

    function scheduleDrain(delayMs) {
      if (state === 'disabled') return;
      if (debounceTimer) clearTimer(debounceTimer);
      debounceTimer = setTimer(function () {
        debounceTimer = null;
        return drain().catch(function () {});
      }, Math.max(0, delayMs || 0));
    }

    /* ---------------- alarms ---------------- */

    function ensureAlarm() {
      if (!chromeApi || !chromeApi.alarms || typeof chromeApi.alarms.create !== 'function') return;
      chromeApi.alarms.create(PULL_ALARM, { periodInMinutes: PULL_PERIOD_MINUTES });
    }
    function clearAlarm() {
      if (!chromeApi || !chromeApi.alarms || typeof chromeApi.alarms.clear !== 'function') return;
      chromeApi.alarms.clear(PULL_ALARM);
    }

    /* ---------------- mode ---------------- */

    function disableSync() {
      if (debounceTimer) { clearTimer(debounceTimer); debounceTimer = null; }
      if (retryTimer) { clearTimer(retryTimer); retryTimer = null; }
      drainRequested = false;
      attempt = 0;
      setState('disabled');
      clearAlarm();
    }

    async function refreshMode() {
      const settings = await store.getSettings();
      if (settings.storageMode !== 'sync') { disableSync(); return; }
      ensureAlarm();
      const devices = await store.listDevices();
      setState(devices.length ? 'idle' : 'unbound');
    }

    async function enableSync() {
      const settings = await store.getSettings();
      if (settings.storageMode !== 'sync') { disableSync(); return; }
      ensureAlarm();
      const devices = await store.listDevices();
      if (!devices.length) { setState('unbound'); return; }
      const active = await store.getActiveAccount();
      if (active) await migrateIfNeeded(active);
      await pull();
      scheduleDrain(0);
    }

    async function start() {
      const settings = await store.getSettings();
      if (settings.storageMode !== 'sync') { setState('disabled'); return; }
      ensureAlarm();
      const devices = await store.listDevices();
      setState(devices.length ? 'idle' : 'unbound');
      if (devices.length) {
        pull().catch(function () {});
        scheduleDrain(0);
      }
    }

    /* ---------------- change detection ---------------- */

    // V1 stars key events are the only source of user edits. Removals are
    // events: oldValue present + newValue absent means a clear -> tombstone.
    async function handleEdit(account, gameId, oldValue, newValue) {
      const key = store.starsKey(account, gameId);
      if (await store.isEcho(account, key, newValue)) return;
      const stars = newValue === undefined || newValue === null ? 0 : validStars(newValue);
      if (stars === null) return;
      const dev = account ? await store.getDevice(account) : null;
      const meta = {
        updatedAt: now(),
        deviceId: dev ? dev.deviceId : null,
        syncedAt: null,
      };
      // Provenance is stamped in EVERY mode: local-mode edits must push
      // correctly when the user later enables sync.
      await store.setMeta(account, gameId, meta);
      const settings = await store.getSettings();
      if (settings.storageMode !== 'sync') return;
      const res = await store.upsertQueue(account, gameId, {
        stars: stars,
        updatedAt: meta.updatedAt,
        deviceId: meta.deviceId,
      }, QUEUE_CAP);
      if (!res.ok) {
        // Block-never-drop: the queue keeps its 5000 entries; new edits are
        // refused until a drain succeeds.
        await store.setLastError('queue_full');
        return;
      }
      scheduleDrain(DEBOUNCE_MS);
    }

    async function processChanges(changes) {
      const settingsChange = changes[store.settingsKey];
      if (settingsChange) {
        const before = settingsChange.oldValue || {};
        const after = settingsChange.newValue || {};
        // Only a mode change needs the engine re-armed; re-creating the alarm
        // for every lastError/lastPullAt write would keep resetting its period.
        if (before.storageMode !== after.storageMode) await refreshMode();
      }
      const keys = Object.keys(changes);
      for (const key of keys) {
        const parsed = store.parseStarsKey(key);
        if (!parsed) continue;
        const change = changes[key];
        await handleEdit(parsed.account, parsed.gameId, change.oldValue, change.newValue);
      }
    }

    function handleStorageChanged(changes, areaName) {
      if (!changes || (areaName && areaName !== 'local')) return Promise.resolve();
      chain = chain.then(function () {
        return processChanges(changes);
      }).catch(async function (err) {
        await store.setLastError(String(err && err.message || err));
        setState('error');
      });
      return chain;
    }

    /* ---------------- signed requests ---------------- */

    async function signedRequest(dev, method, path, bodyObj) {
      const kp = await identity.getKeypair();
      const body = bodyObj === undefined ? '' : JSON.stringify(bodyObj);
      const timestamp = now();
      const nonce = identity.newNonce();
      const built = await identity.buildSignedHeaders({
        privateKey: kp.privateKey,
        deviceId: dev.deviceId,
        method: method,
        pathAndQuery: path,
        body: body,
        timestamp: timestamp,
        nonce: nonce,
      });
      const headers = Object.assign({}, built.headers);
      if (body) headers['Content-Type'] = 'application/json';
      const settings = await store.getSettings();
      const serverUrl = dev.serverUrl || settings.serverUrl;
      return fetchJson(serverUrl, path, {
        method: method,
        headers: headers,
        body: body,
        fetchImpl: fetchImpl,
      });
    }

    /* ---------------- pull + merge ---------------- */

    async function fetchAllRatings(dev, since) {
      const records = [];
      let cursor = null;
      let guard = 0;
      do {
        const qs = [];
        if (since !== null && since !== undefined) qs.push('since=' + encodeURIComponent(String(since)));
        if (cursor) qs.push('cursor=' + encodeURIComponent(String(cursor)));
        const path = '/v1/ratings' + (qs.length ? '?' + qs.join('&') : '');
        const res = await signedRequest(dev, 'GET', path);
        if (!res.ok) return { ok: false, res: res };
        const page = res.json || {};
        if (Array.isArray(page.ratings)) records.push.apply(records, page.ratings);
        cursor = page.more ? page.cursor : null;
        guard++;
      } while (cursor && guard < 200);
      return { ok: true, records: records };
    }

    async function mergeRecord(dev, rec) {
      if (!rec || typeof rec !== 'object') return { applied: false };
      const gameId = String(rec.gameId === undefined || rec.gameId === null ? '' : rec.gameId);
      if (!/^\d{1,12}$/.test(gameId)) return { applied: false };
      const stars = validStars(rec.stars);
      if (stars === null) return { applied: false };
      const rawAt = Number(rec.updatedAt);
      if (!Number.isFinite(rawAt) || rawAt < 0) return { applied: false };
      // Clamp to receive time: a skewed or malicious device cannot stamp into
      // the future and permanently override newer honest values.
      const updatedAt = Math.min(rawAt, now());
      const deviceId = typeof rec.deviceId === 'string' ? rec.deviceId : '';
      const meta = await store.getMeta(dev.account, gameId);
      if (isNewer({ updatedAt: updatedAt, deviceId: deviceId }, meta)) {
        await store.apply(dev.account, gameId, stars, {
          updatedAt: updatedAt,
          deviceId: deviceId,
          syncedAt: now(),
        });
        return { applied: true };
      }
      if (meta && isNewer(meta, { updatedAt: updatedAt, deviceId: deviceId })) {
        // Local value is newer than the server copy: make sure it is queued.
        const q = await store.getQueue(dev.account);
        if (!q[gameId]) {
          const raw = await store.getStars(dev.account, gameId);
          const localStars = raw === undefined || raw === null ? 0 : validStars(raw);
          if (localStars !== null) {
            await store.upsertQueue(dev.account, gameId, {
              stars: localStars,
              updatedAt: meta.updatedAt,
              deviceId: meta.deviceId || null,
            }, QUEUE_CAP);
          }
        }
      }
      return { applied: false };
    }

    async function pull() {
      if (pulling) return { skipped: 'busy' };
      const settings = await store.getSettings();
      if (settings.storageMode !== 'sync') return { skipped: 'local' };
      const devices = await store.listDevices();
      if (!devices.length) { setState('unbound'); return { skipped: 'unbound' }; }
      pulling = true;
      try {
        for (const dev of devices) {
          setState('pulling');
          const startedAt = now();
          const current = await store.getSettings();
          const retentionGap = !current.lastPullAt ||
            startedAt - current.lastPullAt > TOMBSTONE_RETENTION_MS;
          const since = retentionGap ? null : Math.max(0, current.lastPullAt - CLOCK_SKEW_MS);
          const page = await fetchAllRatings(dev, since);
          if (!page.ok) { await fail(page.res, 'pull_failed'); return { ok: false }; }
          setState('merging');
          for (const rec of page.records) await mergeRecord(dev, rec);
          await store.setLastPullAt(startedAt);
          await store.setLastError(null);
          attempt = 0;
        }
        setState('idle');
        return { ok: true };
      } catch (err) {
        await failError(err);
        return { ok: false };
      } finally {
        pulling = false;
        if (drainRequested) { drainRequested = false; scheduleDrain(0); }
      }
    }

    /* ---------------- migration (section 6.1) ---------------- */

    // Runs once per account on first sync-mode enable, after the V1 account is
    // resolved: pull the server first, server wins for games it knows, local
    // V1 values without a server record are kept with updatedAt = 0 and queued.
    async function migrateIfNeeded(account) {
      if (!account) return { skipped: 'no_account' };
      if (await store.isMigrated(account)) return { skipped: 'migrated' };
      const settings = await store.getSettings();
      if (settings.storageMode !== 'sync') return { skipped: 'local' };
      const devRecord = await store.getDevice(account);
      if (!devRecord) return { skipped: 'unbound' };
      const dev = Object.assign({ account: account }, devRecord);
      const server = await fetchAllRatings(dev, null);
      if (!server.ok) { await fail(server.res, 'migration_pull_failed'); return { ok: false }; }
      const byGame = new Map();
      server.records.forEach(function (rec) {
        if (!rec || rec.gameId === undefined || rec.gameId === null) return;
        const gameId = String(rec.gameId);
        if (/^\d{1,12}$/.test(gameId)) byGame.set(gameId, rec);
      });
      for (const rec of byGame.values()) await mergeRecord(dev, rec);
      const local = await store.listStars(account);
      for (const gameId of Object.keys(local)) {
        if (byGame.has(gameId)) continue;
        const stars = validStars(local[gameId]);
        if (stars === null || stars === 0) continue;
        const meta = await store.getMeta(account, gameId);
        if (meta && Number.isFinite(meta.updatedAt) && meta.updatedAt > 0) continue;
        await store.setMeta(account, gameId, { updatedAt: 0, deviceId: dev.deviceId, syncedAt: null });
        const res = await store.upsertQueue(account, gameId, {
          stars: stars,
          updatedAt: 0,
          deviceId: dev.deviceId,
        }, QUEUE_CAP);
        if (!res.ok) {
          await store.setLastError('queue_full');
          return { ok: false, reason: 'queue_full' };
        }
      }
      await store.setMigrated(account);
      scheduleDrain(0);
      return { ok: true };
    }

    /* ---------------- push / drain ---------------- */

    async function fail(res, fallback) {
      const msg = res && res.json && typeof res.json.error === 'string'
        ? res.json.error
        : (res ? 'http_' + res.status : fallback);
      await store.setLastError(msg);
      setState('error');
      let delay = nextBackoff();
      if (res && res.status === 429 && res.retryAfterMs > 0) delay = Math.max(delay, res.retryAfterMs);
      scheduleRetry(delay);
    }

    async function failError(err) {
      await store.setLastError(String(err && err.message || err || 'sync_failed'));
      setState('error');
      scheduleRetry(nextBackoff());
    }

    async function drain() {
      if (state === 'disabled') return { skipped: 'disabled' };
      if (draining || pulling) { drainRequested = true; return { skipped: 'busy' }; }
      draining = true;
      try {
        const settings = await store.getSettings();
        if (settings.storageMode !== 'sync') return { skipped: 'local' };
        const devices = await store.listDevices();
        if (!devices.length) { setState('unbound'); return { skipped: 'unbound' }; }
        for (;;) {
          let pushedAny = false;
          for (const dev of devices) {
            const q = await store.getQueue(dev.account);
            const ids = Object.keys(q);
            if (!ids.length) continue;
            const batchIds = ids.slice(0, BATCH_MAX);
            const batch = batchIds.map(function (gameId) {
              const e = q[gameId];
              return { gameId: gameId, stars: e.stars, updatedAt: e.updatedAt, deviceId: e.deviceId };
            });
            setState('pushing');
            const res = await signedRequest(dev, 'POST', '/v1/ratings', { ratings: batch });
            if (!res.ok) { await fail(res, 'push_failed'); return { ok: false }; }
            const rejected = res.json && Array.isArray(res.json.rejected)
              ? res.json.rejected.map(String)
              : [];
            const rejectedSet = new Set(rejected);
            const done = batchIds.filter(function (id) { return !rejectedSet.has(id); }).map(function (gameId) {
              const e = q[gameId];
              return {
                gameId: gameId,
                entry: { stars: e.stars, updatedAt: e.updatedAt, deviceId: e.deviceId },
              };
            });
            const removed = await store.removeQueueEntries(dev.account, done);
            attempt = 0;
            await store.setLastError(rejectedSet.size ? 'push_rejected' : null);
            if (removed.removed > 0) pushedAny = true;
          }
          if (!pushedAny) break;
          // Dirty-flag re-drain: edits that arrived while pushing are queued.
          let remaining = false;
          for (const dev of devices) {
            if (await store.queueSize(dev.account) > 0) { remaining = true; break; }
          }
          if (!remaining) break;
        }
        setState('idle');
        return { ok: true };
      } catch (err) {
        await failError(err);
        return { ok: false };
      } finally {
        draining = false;
        if (drainRequested) { drainRequested = false; scheduleDrain(0); }
      }
    }

    async function retry() {
      const settings = await store.getSettings();
      if (settings.storageMode !== 'sync') return;
      await pull();
      await drain();
    }

    async function handleAlarm(alarm) {
      if (!alarm || alarm.name !== PULL_ALARM) return;
      await pull();
      await drain();
    }

    /* ---------------- status ---------------- */

    async function status() {
      const settings = await store.getSettings();
      const devices = await store.listDevices();
      const active = await store.getActiveAccount();
      let device = null;
      if (active) device = devices.find(function (d) { return d.account === active; }) || null;
      if (!device && devices.length) device = devices[0];
      let queued = 0;
      for (const d of devices) queued += await store.queueSize(d.account);
      return {
        state: state,
        mode: settings.storageMode,
        lastError: settings.lastError,
        lastPullAt: settings.lastPullAt,
        queued: queued,
        device: device ? {
          account: device.account,
          username: device.username,
          deviceId: device.deviceId,
          serverUrl: device.serverUrl,
          boundAt: device.boundAt,
        } : null,
        keyStorage: identity.getKeyStorageKind ? identity.getKeyStorageKind() : null,
      };
    }

    return {
      start: start,
      enableSync: enableSync,
      disableSync: disableSync,
      refreshMode: refreshMode,
      handleStorageChanged: handleStorageChanged,
      handleAlarm: handleAlarm,
      pull: pull,
      drain: drain,
      migrateIfNeeded: migrateIfNeeded,
      signedRequest: signedRequest,
      scheduleDrain: scheduleDrain,
      status: status,
      isNewer: isNewer,
      getState: function () { return state; },
    };
  }

  return {
    DEBOUNCE_MS: DEBOUNCE_MS,
    BACKOFF_BASE_MS: BACKOFF_BASE_MS,
    BACKOFF_MAX_MS: BACKOFF_MAX_MS,
    QUEUE_CAP: QUEUE_CAP,
    BATCH_MAX: BATCH_MAX,
    TOMBSTONE_RETENTION_MS: TOMBSTONE_RETENTION_MS,
    CLOCK_SKEW_MS: CLOCK_SKEW_MS,
    PULL_ALARM: PULL_ALARM,
    PULL_PERIOD_MINUTES: PULL_PERIOD_MINUTES,
    fetchJson: fetchJson,
    validStars: validStars,
    isNewer: isNewer,
    parseRetryAfter: parseRetryAfter,
    createEngine: createEngine,
  };
});
