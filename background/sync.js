// Sync engine (ARCHITECTURE.md section 8).
//
// States: disabled (local mode) -> unbound -> idle -> pulling -> merging ->
// pushing -> idle | error(backoff) | signed_out (v2.4.0 session-follow).
//
// The MV3 service worker is the single arbiter: this engine owns the queue, all
// signing and all server I/O. It is driven by chrome.storage.onChanged events
// (capture stars keys), a 2 s debounce, a dirty-flag re-drain loop after pushes,
// and a chrome.alarms periodic pull. Pull, push, merge and share errors surface
// through lastError; RETRY_ALARM durably shadows the in-memory retry timers.
//
// v2.4.0 session-follow: when a browser session was reported (content script
// -> bgd_qs2_session), it decides which device binding drives sync - only the
// signed-in username's proof-gated device pushes or pulls; signed out stops
// push/pull entirely. Pull and drain both read the same eligibleDevices() set,
// so a second account bound on this browser never rides the session's
// requests. With NO session ever reported the legacy rules apply unchanged.
//
// Plain script (no bundler): QS2Sync in the service worker, CommonJS under Node.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.QS2Sync = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Shared timing constants live in keys.js (loaded before this file by
  // importScripts, required here under Node) so the engine, the store and the
  // router cannot drift apart on the proof TTLs or the tombstone retention.
  const QS2Keys = (typeof module === 'object' && module.exports && typeof require === 'function')
    ? require('./keys.js')
    : (typeof globalThis !== 'undefined' ? globalThis.QS2Keys : null);
  const {
    TOMBSTONE_RETENTION_MS, PROOF_READ_TTL_MS, PROOF_DEVICE_TTL_MS,
    isAllowedServerUrl, normalizeServerUrl,
  } = QS2Keys;

  const DEBOUNCE_MS = 2000;
  const BACKOFF_BASE_MS = 1000;
  const BACKOFF_MAX_MS = 5 * 60 * 1000;
  const QUEUE_CAP = 5000;
  const BATCH_MAX = 500;
  // A rejected queue entry retries with exponential backoff this many times,
  // then stays queued (block-never-drop) but is no longer pushed.
  const PUSH_MAX_ATTEMPTS = 8;
  // 200 pages x 500 = the server's 100k per-user rating cap; hitting this means
  // the pull was truncated and must be surfaced, not silently accepted.
  const PULL_MAX_PAGES = 200;
  // Re-read a small window before lastPullAt so client clock skew cannot skip
  // records; the merge is idempotent (clamped LWW).
  const CLOCK_SKEW_MS = 5 * 60 * 1000;
  // The incremental since= watermark only ever re-delivers records received
  // after the previous pull, so a server record that lands behind the watermark
  // (the bulk push, a re-rating or delete committed between pulls) is skipped
  // forever until the 90-day retention full pull. A stale local capture for
  // such a game is therefore never overwritten or retired by the incremental
  // pull. A bounded full reconciliation re-fetches the whole server set on an
  // interval so the merge can overwrite divergent values and retire synced
  // captures the server no longer holds, instead of waiting 90 days. Gated on
  // a local-count ceiling so a 100k collection does not pull its whole corpus
  // into memory every interval.
  const FULL_RECONCILE_INTERVAL_MS = 30 * 60 * 1000;
  const FULL_RECONCILE_MAX_LOCAL = 5000;
  const PULL_ALARM = 'qs2-pull';
  const PULL_PERIOD_MINUTES = 1;
  // Tab-scoped polling (v2.8.44): the periodic pull alarm is armed only while at
  // least one Backloggd tab is open, disarmed when the last one closes, and a
  // pull fires immediately on the first open. These are the URL patterns that
  // count as a Backloggd tab (the same matches the content scripts use).
  const BACKLOGGD_TAB_URLS = ['https://backloggd.com/*', 'https://www.backloggd.com/*'];
  // Coalesce the burst of tabs events a single open/close fires into one reconcile.
  const TAB_RECONCILE_DEBOUNCE_MS = 400;
  // One-shot alarm shadowing the in-memory retry timers: MV3 terminates the
  // service worker and loses setTimeout, leaving durable queue retryAt
  // entries with nothing to honor them until the next pull alarm.
  const RETRY_ALARM = 'qs2-retry';
  const HTTP_TIMEOUT_MS = 15000;
  // Date is response-time and second-resolution; writing this far behind it
  // keeps the reconciled meta at or before the worker's receive-time clamp.
  const PUSH_DATE_BACKOFF_MS = 15000;
  // The share flag is server state too, but reconciling it on every 1-minute
  // pull alarm would spend ~1440 signed requests per device per day. An hour
  // bounds that while still adopting a change made on another computer.
  const SHARE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

  function parseRetryAfter(headers) {
    if (!headers) return 0;
    let value = null;
    if (typeof headers.get === 'function') value = headers.get('Retry-After') || headers.get('retry-after');
    else value = headers['Retry-After'] || headers['retry-after'];
    if (value === null || value === undefined) return 0;
    const text = String(value).trim();
    if (/^\d+$/.test(text)) return Math.min(BACKOFF_MAX_MS, Number(text) * 1000);
    const at = Date.parse(text);
    return Number.isFinite(at) ? Math.min(BACKOFF_MAX_MS, Math.max(0, at - Date.now())) : 0;
  }

  // The ONE HTTP entry point: every request in the extension goes through it,
  // which keeps tests (fake fetch) and the service worker identical.
  async function fetchJson(serverUrl, path, opts) {
    const o = opts || {};
    const fetchFn = o.fetchImpl || (typeof fetch === 'function' ? fetch : null);
    if (!fetchFn) throw new Error('fetch_unavailable');
    // The signed canonical reduces the server origin to scheme://host[:port]
    // (identity.normalizeOrigin), so the request must use that same origin: a
    // configured URL carrying a path would otherwise send /api/v1/... while
    // signing /v1/..., and the worker would never route or verify it.
    let base = String(serverUrl || '').replace(/\/+$/, '');
    try {
      const origin = new URL(base).origin;
      if (origin && origin !== 'null') base = origin;
    } catch (_) { /* not an absolute URL: keep the stripped form */ }
    const rel = String(path || '/');
    const url = base + (rel.charAt(0) === '/' ? rel : '/' + rel);
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(function () { controller.abort(); }, o.timeoutMs || HTTP_TIMEOUT_MS) : null;
    const __qsT0 = Date.now();
    try {
      const res = await fetchFn(url, {
        method: o.method || 'GET',
        headers: o.headers || {},
        credentials: 'omit',
        body: o.body === undefined || o.body === '' ? undefined : o.body,
        signal: controller ? controller.signal : undefined,
      });
      const text = typeof res.text === 'function' ? await res.text() : '';
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
      try { if (globalThis.QS2Debug) globalThis.QS2Debug.log('network', { method: o.method || 'GET', path: rel, status: res.status, ms: Date.now() - __qsT0 }); } catch (_) {}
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

  // Valid rating: 0 (tombstone) or a quarter step in [0.5, 5].
  function validStars(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    if (n === 0) return 0;
    if (n < 0.5 || n > 5) return null;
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

  // Push responses do not echo per-record stamps, but they do carry a server
  // clock: an explicit serverNow when the worker provides one, otherwise the
  // HTTP Date header. Date has one-second resolution and is stamped at
  // response time (after the worker already clamped updatedAt), so it is used
  // only to prove a pushed stamp was future; the meta is written behind that
  // estimate and the next pull adopts the server's exact stored stamp.
  function pushServerClock(res) {
    const jsonNow = res && res.json ? Number(res.json.serverNow) : NaN;
    if (Number.isFinite(jsonNow) && jsonNow > 0) {
      return { at: jsonNow, futureSlackMs: 0, writeBackoffMs: 0 };
    }
    const headers = res && res.headers;
    let raw = null;
    if (headers && typeof headers.get === 'function') {
      raw = headers.get('date') || headers.get('Date');
    } else if (headers) {
      raw = headers.date !== undefined ? headers.date : headers.Date;
    }
    const parsed = raw === null || raw === undefined ? NaN : Date.parse(String(raw));
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    return { at: parsed, futureSlackMs: 1000, writeBackoffMs: PUSH_DATE_BACKOFF_MS };
  }

  function reconciledPushUpdatedAt(updatedAt, clock) {
    if (!clock || !Number.isFinite(updatedAt) || updatedAt <= 0) return updatedAt;
    if (updatedAt <= clock.at + clock.futureSlackMs) return updatedAt;
    return Math.max(1, clock.at - clock.writeBackoffMs);
  }

  // Session identity chain (proof gate): the session name is
  // page-influenced, so it is never trusted alone. A device drives sync
  // only when a proof for that name (bind/read/device-bridge) names the
  // same userId, and any known publicId agrees on both sides. Bind proofs
  // do not expire; read proofs live PROOF_READ_TTL_MS, device proofs
  // PROOF_DEVICE_TTL_MS; a future stamp fails closed.
  function normalizeName(v) {
    return typeof v === 'string' ? v.trim().toLowerCase() : '';
  }
  function identityCompatibleIds(a, b) {
    if (!a || !b) return false;
    const au = Number(a.userId); const bu = Number(b.userId);
    if (!Number.isSafeInteger(au) || au <= 0) return false;
    if (!Number.isSafeInteger(bu) || bu <= 0) return false;
    if (au !== bu) return false;
    if (a.publicId && b.publicId && a.publicId !== b.publicId) return false;
    return true;
  }
  function sessionIdentity(session, proof, nowMs) {
    if (!session || !session.signedIn || !normalizeName(session.username)) return null;
    if (!proof || !Number.isSafeInteger(Number(proof.userId)) || Number(proof.userId) <= 0) return null;
    if (proof.username && normalizeName(proof.username) !== normalizeName(session.username)) return null;
    if (!Number.isFinite(proof.at) || proof.at <= 0) return null;
    const t = Number.isFinite(nowMs) ? nowMs : Date.now();
    const age = t - proof.at;
    if (age < 0) return null;
    if (proof.source === 'read') { if (age >= PROOF_READ_TTL_MS) return null; }
    else if (proof.source === 'device') { if (age >= PROOF_DEVICE_TTL_MS) return null; }
    else if (proof.source !== 'bind') return null;
    return { userId: Number(proof.userId), publicId: proof.publicId || null };
  }
  function deviceNameMatches(dev, username) {
    if (!dev || !username) return false;
    if (dev.username && normalizeName(dev.username) === normalizeName(username)) return true;
    // A stored session can be foreign-written; encodeURIComponent throws on a
    // lone surrogate. Treat that as "no match" instead of failing the drain.
    try { return dev.account === encodeURIComponent(username); } catch (_) { return false; }
  }
  // proof === undefined keeps the pure helper's legacy name-only behavior
  // for direct callers; every engine path passes the resolved proof (null
  // means gated out). A string session is the old two-argument form.
  function isSessionDevice(dev, session, proof, nowMs) {
    if (!dev) return false;
    if (typeof session === 'string') return deviceNameMatches(dev, session);
    if (!session || !session.signedIn) return false;
    if (proof === undefined) return deviceNameMatches(dev, session.username);
    const id = sessionIdentity(session, proof, nowMs);
    if (!id) return false;
    return identityCompatibleIds(id, dev);
  }

  // The no-proof bridge for pre-registry installs: a fresh session plus
  // exactly one name-matching device may drive sync for the device-proof TTL.
  // Shared by eligibility and the drain's in-loop re-check so the two cannot
  // disagree.
  function bridgeProof(session, devices, nowMs) {
    if (!session || !session.signedIn || !normalizeName(session.username)) return null;
    const fresh = Number.isFinite(session.at) && session.at > 0 &&
      nowMs - session.at >= 0 && nowMs - session.at < PROOF_DEVICE_TTL_MS;
    if (!fresh) return null;
    const named = devices.filter(function (d) { return deviceNameMatches(d, session.username); });
    if (named.length !== 1) return null;
    if (!Number.isSafeInteger(Number(named[0].userId)) || Number(named[0].userId) <= 0) return null;
    return {
      userId: Number(named[0].userId),
      publicId: named[0].publicId || null,
      username: named[0].username || session.username,
      at: nowMs,
      source: 'device',
    };
  }

  // State after a mode (re)arm. No session ever reported -> legacy rule.
  function syncStateFor(devices, session, proof, nowMs) {
    if (!session) return devices.length ? 'idle' : 'unbound';
    if (!session.signedIn) return 'signed_out';
    return devices.some(function (d) { return isSessionDevice(d, session, proof, nowMs); })
      ? 'idle' : 'unbound';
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
    let retryTimerPull = null;
    let retryTimerPush = null;
    // Tab-scoped polling state. lastBackloggdCount is the previous open-Backloggd
    // tab count; -1 means "unknown yet" so the first reconcile after a service
    // worker start is never mistaken for a fresh open and double-pulls.
    let lastBackloggdCount = -1;
    let tabsReconcileTimer = null;
    // Pull and push keep independent backoff counters: a successful push must
    // not reset a failing pull's backoff (or the reverse).
    const attempts = { pull: 0, push: 0 };
    let draining = false;
    let pulling = false;
    // Waiters for a pull/migration guard handoff: migrateIfNeeded waits for an
    // in-flight pull instead of racing it, and then holds the guard itself.
    let pullWaiters = [];
    function releasePull() {
      pulling = false;
      const waiters = pullWaiters;
      pullWaiters = [];
      waiters.forEach(function (fn) { fn(); });
    }
    async function acquirePull() {
      while (pulling) {
        await new Promise(function (resolve) { pullWaiters.push(resolve); });
      }
      pulling = true;
    }
    let drainRequested = false;
    let chain = Promise.resolve();
    // Public lastError remains a string for backward-compatible options
    // consumers. Track which subsystem owns it so one subsystem's success
    // cannot erase a retry-pending failure from another subsystem.
    const lastErrorRecords = {};
    // Per-account edit generation: a pull preloads merge caches before it takes
    // the account lock per record, so an edit landing in between must make the
    // merge re-read that game instead of judging it against the stale cache.
    // editedGames keeps the generation of each game's last edit, so a second
    // edit to another game during the same pull is re-read too and one re-read
    // never declares the whole preload current. markEdited runs INSIDE the
    // account lock, next to the meta write, so a merge holding the lock cannot
    // re-read the pre-edit meta and consume the generation.
    const editEpochs = {};
    const editedGames = {};
    function markEdited(account, gameId) {
      const next = (editEpochs[account] || 0) + 1;
      editEpochs[account] = next;
      const games = editedGames[account] || (editedGames[account] = {});
      games[gameId] = next;
    }
    // Per-account wall clock of the last full reconciliation (account -> ms).
    // In-memory on purpose: an MV3 suspend drops it, and the first pull after a
    // wake should reconcile anyway. It only bounds how often the bounded full
    // reconciliation re-fetches the server set while the worker stays awake.
    const fullReconcileAt = {};
    // Bumped by disableSync(): in-flight pull/drain loops capture the epoch
    // when they start and abort at their next checkpoint when it moved, so
    // switching to local mode stops not only future but also pending work
    // (architecture section 8: in local mode the engine stays disabled).
    let syncEpoch = 0;

    function setState(next) { state = next; }
    function protectedLastError(code) {
      return code === 'queue_full' || code === 'device_revoked' ||
        code === 'ratings_guard' || String(code || '').indexOf('device_revoked;') === 0;
    }
    function inferErrorSource(code) {
      const text = String(code || '');
      if (text === 'queue_full') return 'push';
      if (text === 'ratings_guard' || text.indexOf('pull') === 0) return 'pull';
      if (text.indexOf('push') === 0) return 'push';
      if (text === 'fetch_unavailable') return 'pull';
      if (text === 'storage_quota_exceeded') return 'storage';
      if (text.indexOf('alarm') === 0 || text.indexOf('ensureAlarm') === 0) return 'alarm';
      return 'unknown';
    }
    async function recordSubsystemError(code, source) {
      const text = String(code || 'sync_failed');
      const owner = source || inferErrorSource(text);
      lastErrorRecords[owner] = { code: text, at: now() };
      try { await store.setLastError(text); }
      catch (e) {
        try { if (globalThis.QS2Debug) globalThis.QS2Debug.log('sync.error_record_failed', { error: String((e && e.message) || e) }); } catch (_) {}
      }
    }
    // A success in one subsystem resolves the VISIBLE error only when that
    // subsystem owns it. Ownership is read from the surviving error record,
    // not from the caller: a queue_full recorded by the pull is still
    // resolvable by the drain that emptied the queue (resolvedCode), and an
    // http_503 recorded before an SW restart (no records survive) is treated
    // as resolved by the next success instead of sticking forever.
    async function clearSubsystemError(source, resolvedCode) {
      const prev = lastErrorRecords[source];
      delete lastErrorRecords[source];
      let settings = null;
      try { settings = await store.getSettings(); } catch (_) { settings = null; }
      const current = settings && settings.lastError;
      if (!current) return;
      const explicitlyResolved = !!(resolvedCode && current === resolvedCode);
      let owner = null;
      Object.keys(lastErrorRecords).forEach(function (key) {
        const rec = lastErrorRecords[key];
        if (rec.code !== current) return;
        if (!owner || rec.at > lastErrorRecords[owner].at) owner = key;
      });
      // The record this subsystem just dropped owns the visible error only
      // when nothing newer carries the same code: an older same-code record
      // must not pin a subsystem that has already moved on.
      if (prev && prev.code === current && (!owner || prev.at >= lastErrorRecords[owner].at)) {
        owner = source;
      }
      const known = !!owner;
      if (!owner) owner = inferErrorSource(current);
      if (protectedLastError(current) && !explicitlyResolved && owner !== source) return;
      // A known owner that is not this subsystem still has the error pending.
      if (known && owner !== source && !explicitlyResolved) return;
      if (owner !== source) delete lastErrorRecords[owner];
      await store.setLastError(null).catch(function (e) {
        try { if (globalThis.QS2Debug) globalThis.QS2Debug.log('sync.error_record_failed', { error: String((e && e.message) || e) }); } catch (_) {}
      });
      const remaining = Object.keys(lastErrorRecords).map(function (key) { return lastErrorRecords[key]; })
        .filter(function (rec) { return !explicitlyResolved || rec.code !== current; })
        .sort(function (a, b) { return b.at - a.at; });
      if (remaining.length) {
        await store.setLastError(remaining[0].code).catch(function (e) {
          try { if (globalThis.QS2Debug) globalThis.QS2Debug.log('sync.error_record_failed', { error: String((e && e.message) || e) }); } catch (_) {}
        });
      }
    }
    // Errors land in lastError (options tiles), never swallowed. Best
    // effort recording: a failed record is itself logged to debug.
    function recordError(err, label, source) {
      const msg = String((err && err.message) || err || label || 'sync_failed');
      return recordSubsystemError(msg, source || inferErrorSource(msg)).catch(function (e2) {
        try { if (globalThis.QS2Debug) globalThis.QS2Debug.log('sync.error_record_failed', { error: String((e2 && e2.message) || e2) }); } catch (_) {}
      });
    }

    // The one eligibility resolution every engine path shares. No session
    // ever reported -> legacy all-devices rule. Signed in -> the proof for
    // the session name decides; two devices claiming the session identity
    // (rowid reuse / index conflict) yield none. With no proof, a fresh
    // session plus exactly one name-matching device may bridge for the
    // device-proof TTL (pre-registry installs); it can never widen to a
    // second device.
    async function eligibleDevices() {
      const session = await store.getSession();
      const devices = await store.listDevices();
      if (!session) return { session: session, devices: devices, legacy: true, proof: null };
      if (!session.signedIn) return { session: session, devices: [], legacy: false, proof: null };
      let proof = null;
      if (typeof store.getProof === 'function' && session.username) {
        try { proof = await store.getProof(session.username); } catch (_) { proof = null; }
      }
      if (!proof) {
        proof = bridgeProof(session, devices, now());
      }
      const id = sessionIdentity(session, proof, now());
      if (!id) return { session: session, devices: [], legacy: false, proof: proof };
      // Index corroboration when the registry is present: the uid_/pub_
      // entry must not point at a different sid than the matching device.
      const matched = devices.filter(function (d) { return identityCompatibleIds(id, d); });
      if (matched.length !== 1) return { session: session, devices: [], legacy: false, proof: proof };
      return { session: session, devices: matched, legacy: false, proof: proof };
    }

    /* ---------------- timers / backoff ---------------- */

    function nextBackoff(kind) {
      const k = kind === 'push' ? 'push' : 'pull';
      const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * Math.pow(2, attempts[k]));
      attempts[k] = Math.min(attempts[k] + 1, 16);
      const jitter = base * 0.2 * (random() * 2 - 1); // +-20 %
      const delay = Math.round(base + jitter);
      return Math.max(BACKOFF_BASE_MS, Math.min(BACKOFF_MAX_MS, delay));
    }

    function scheduleRetry(delayMs, kind) {
      const slot = kind === 'push' ? 'push' : 'pull';
      const timer = slot === 'push' ? retryTimerPush : retryTimerPull;
      if (timer) clearTimer(timer);
      const scheduled = setTimer(function () {
        if (slot === 'push') retryTimerPush = null;
        else retryTimerPull = null;
        // Returning the promise is ignored by real timers but lets the unit
        // tests await the whole retry cycle. Re-arm the durable shadow after
        // the retry so a stale RETRY_ALARM cannot run the cycle a second time.
        return retry().catch(function (err) { return recordError(err, 'retry_failed'); }).then(function () {
          return ensureRetryAlarm();
        });
      }, delayMs);
      if (slot === 'push') retryTimerPush = scheduled;
      else retryTimerPull = scheduled;
    }

    // Per-entry push backoff: 1 s, 2 s, 4 s ... capped at BACKOFF_MAX_MS.
    function entryBackoffMs(n) {
      const exp = Math.min(Math.max(0, n - 1), 16);
      return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * Math.pow(2, exp));
    }

    function scheduleDrain(delayMs) {
      if (state === 'disabled') return;
      if (debounceTimer) clearTimer(debounceTimer);
      debounceTimer = setTimer(function () {
        debounceTimer = null;
        return drain().catch(function (err) { return recordError(err, 'drain_failed'); });
      }, Math.max(0, delayMs || 0));
    }

    /* ---------------- alarms ---------------- */

    function createPullAlarm() {
      try {
        const maybe = chromeApi.alarms.create(PULL_ALARM, { periodInMinutes: PULL_PERIOD_MINUTES });
        if (maybe && typeof maybe.catch === 'function') {
          maybe.catch(function (err) { return recordError(err || new Error('alarm_create_failed'), 'alarm_create_failed', 'alarm'); });
        }
      } catch (err) {
        return recordError(err || new Error('alarm_create_failed'), 'alarm_create_failed', 'alarm');
      }
    }

    function ensureAlarm() {
      if (!chromeApi || !chromeApi.alarms || typeof chromeApi.alarms.create !== 'function') return;
      // chrome.alarms.create replaces a same-named alarm and restarts its
      // period, so every SW wake would keep pushing the next fire further
      // away. Only create the alarm when it is absent.
      if (typeof chromeApi.alarms.get === 'function') {
        try {
          const maybe = chromeApi.alarms.get(PULL_ALARM);
          if (maybe && typeof maybe.then === 'function') {
            maybe.then(function (existing) {
              if (!existing) createPullAlarm();
            }, function (err) {
              return recordError(err || new Error('alarm_get_failed'), 'alarm_get_failed', 'alarm');
            });
            return;
          }
          if (typeof chromeApi.alarms.create === 'function') {
            chromeApi.alarms.get(PULL_ALARM, function (existing) {
              if (!existing) createPullAlarm();
            });
            return;
          }
        } catch (_) { /* fall through to unconditional create */ }
      }
      // Same rejection guard as createPullAlarm: an unrecorded create failure
      // would leave the periodic pull silently unarmed.
      createPullAlarm();
    }
    function clearAlarm() {
      if (!chromeApi || !chromeApi.alarms || typeof chromeApi.alarms.clear !== 'function') return;
      chromeApi.alarms.clear(PULL_ALARM);
    }

    // ---- tab-scoped polling ---------------------------------------------
    // Count the open Backloggd tabs. Returns null when the tabs API is missing
    // or the query fails, so the caller can fall back to the old always-arm
    // behavior instead of silently stopping all polling.
    async function backloggdTabCount() {
      if (!chromeApi || !chromeApi.tabs || typeof chromeApi.tabs.query !== 'function') return null;
      try {
        const tabs = await chromeApi.tabs.query({ url: BACKLOGGD_TAB_URLS });
        return Array.isArray(tabs) ? tabs.length : null;
      } catch (_) { return null; }
    }

    // Reconcile the periodic pull alarm with the tab scope. Arm it only while
    // sync is on AND a Backloggd tab is open; disarm when the last one closes.
    // On the 0 -> many transition (the alarm was not armed and a tab just
    // opened) also pull immediately, so the page that just opened shows the
    // newest values instead of waiting up to a minute. immediateOnOpen:false is
    // used by the enable/refresh/start paths, which already pull and must not
    // double it.
    async function syncPullAlarm(opts) {
      const immediateOnOpen = !opts || opts.immediateOnOpen !== false;
      let settings = null;
      try { settings = await store.getSettings(); } catch (_) { settings = null; }
      const syncOn = !!(settings && settings.storageMode === 'sync');
      if (!syncOn) { clearAlarm(); return; }
      const count = await backloggdTabCount();
      if (count === 0) { lastBackloggdCount = 0; clearAlarm(); return; }
      if (count === null) { ensureAlarm(); return; } // tabs unknown: keep old behavior
      // The initial count is -1 (a fresh worker), which is also an open
      // transition: the first reconcile after a wake must pull immediately
      // instead of waiting for the periodic alarm. A caller that will not pull
      // now (immediateOnOpen:false) leaves the transition unconsumed, so the
      // next immediate reconcile still fires it rather than the bootstrap call
      // swallowing the first open (user-reported 2026-12-17).
      const opened = lastBackloggdCount === 0 || lastBackloggdCount === -1;
      if (!(opened && !immediateOnOpen)) lastBackloggdCount = count;
      ensureAlarm();
      if (opened && immediateOnOpen) {
        await pull().catch(function (err) { return recordError(err, 'pull_failed'); });
        scheduleDrain(0);
      }
    }

    // Debounced entry point for tabs events. A single open/close fires several
    // tabs events; coalescing them into one reconcile avoids redundant queries
    // and keeps the immediate pull from firing more than once per transition.
    function handleTabsChanged() {
      if (tabsReconcileTimer) clearTimer(tabsReconcileTimer);
      tabsReconcileTimer = setTimer(function () {
        tabsReconcileTimer = null;
        syncPullAlarm({ immediateOnOpen: true }).catch(function (err) {
          try {
            if (globalThis.QS2Debug) globalThis.QS2Debug.log('sync.tabs_reconcile_failed', {
              error: String((err && err.message) || err),
            });
          } catch (_) { /* debug hook is best-effort */ }
        });
      }, TAB_RECONCILE_DEBOUNCE_MS);
    }

    /* --------------- durable retry wake-up (RETRY_ALARM) ---------------- */

    // alarms.get with both Chrome shapes (promise and callback); null when
    // absent or when the API surface is unavailable.
    function getAlarm(name) {
      return new Promise(function (resolve) {
        if (!chromeApi || !chromeApi.alarms || typeof chromeApi.alarms.get !== 'function') { resolve(null); return; }
        try {
          const maybe = chromeApi.alarms.get(name);
          if (maybe && typeof maybe.then === 'function') {
            maybe.then(function (a) { resolve(a || null); }, function () { resolve(null); });
            return;
          }
          chromeApi.alarms.get(name, function (a) { resolve(a || null); });
        } catch (_) { resolve(null); }
      });
    }

    // Earliest pending (non-dead) queue retryAt across devices; 0 when none.
    async function earliestRetryAt(passedDevices) {
      const devices = passedDevices || await store.listDevices();
      let earliest = 0;
      for (const dev of devices) {
        const q = await store.getQueue(dev.account);
        Object.keys(q).forEach(function (id) {
          const e = q[id];
          if (e && !e.dead && e.retryAt && (!earliest || e.retryAt < earliest)) earliest = e.retryAt;
        });
      }
      return earliest;
    }

    // Keep a one-shot alarm aimed at the earliest pending retry. Recreating
    // on every drain would restart the alarm and push its fire time away, so
    // only replace it when the existing fire is meaningfully LATER than the
    // new target (an earlier-or-equal alarm already honors every retryAt).
    // No target: recompute from the queues (SW restart path).
    async function ensureRetryAlarm(targetMs, passedDevices) {
      if (!chromeApi || !chromeApi.alarms || typeof chromeApi.alarms.create !== 'function') return;
      let target = targetMs;
      if (target == null) {
        target = await earliestRetryAt(passedDevices);
        if (!target) { clearRetryAlarm(); return; }
      }
      const existing = await getAlarm(RETRY_ALARM);
      if (existing && existing.scheduledTime <= target + 1000) return;
      chromeApi.alarms.create(RETRY_ALARM, { when: Math.max(target, now() + 1000) });
    }

    function clearRetryAlarm() {
      if (!chromeApi || !chromeApi.alarms || typeof chromeApi.alarms.clear !== 'function') return;
      chromeApi.alarms.clear(RETRY_ALARM);
    }

    /* ---------------- terminal auth failures ---------------- */

    // The device is gone server-side (revoked by the user elsewhere, or
    // unknown after server-side cleanup). The local binding must clear so
    // the install degrades to anonymous reads instead of retrying 401s
    // until the end of time.
    function isRevokedAuth(res) {
      return !!res && res.status === 401 && !!res.json &&
        (res.json.error === 'revoked_device' || res.json.error === 'unknown_device');
    }

    async function handleRevokedDevice(dev) {
      if (!dev || !dev.account) return;
      await store.withPendingLock(async function () {
        if (dev.username && typeof store.getProof === 'function' && typeof store.clearProof === 'function') {
          const proof = await store.getProof(dev.username);
          if (proof && Number(proof.userId) === Number(dev.userId) &&
              (!proof.publicId || !dev.publicId || proof.publicId === dev.publicId)) {
            await store.clearProof(dev.username);
          }
        }
        if (typeof store.clearBindingLocal === 'function') await store.clearBindingLocal(dev.account);
        else await store.clearDevice(dev.account);
        if ((await store.getActiveAccount()) === dev.account) await store.setActiveAccount(null);
        if (typeof store.clearPending === 'function') await store.clearPending();
      });
      await recordSubsystemError('device_revoked', 'auth');
      await refreshState();
    }

    /* ---------------- mode ---------------- */

    function disableSync() {
      syncEpoch++; // in-flight pull/drain loops see this and abort
      if (debounceTimer) { clearTimer(debounceTimer); debounceTimer = null; }
      if (retryTimerPull) { clearTimer(retryTimerPull); retryTimerPull = null; }
      if (retryTimerPush) { clearTimer(retryTimerPush); retryTimerPush = null; }
      drainRequested = false;
      attempts.pull = 0;
      attempts.push = 0;
      setState('disabled');
      clearAlarm();
      clearRetryAlarm();
    }

    // The state the stored devices + session imply right now. Both refresh
    // paths share this one derivation so they can never disagree.
    async function deriveState() {
      const e = await eligibleDevices();
      if (!e.session) return e.devices.length ? 'idle' : 'unbound';
      if (!e.session.signedIn) return 'signed_out';
      return e.devices.length ? 'idle' : 'unbound';
    }

    // MODE refresh: settings/storageMode (or a session report re-arming the
    // engine) may have changed. Only this path owns the engine lifecycle:
    // local mode disables it, sync mode re-arms the pull alarm.
    async function refreshMode() {
      const settings = await store.getSettings();
      if (settings.storageMode !== 'sync') { disableSync(); return; }
      await syncPullAlarm({ immediateOnOpen: false });
      setState(await deriveState());
    }

    // OPERATION COMPLETION: a push/pull (or the revocation inside one) just
    // finished. The operation loops already re-checked the mode, so this path
    // does not reread settings or touch the alarm - but it DOES re-derive from
    // storage: a revoked device's binding is gone by now, and that
    // re-derivation is what turns a stale idle/pushing into unbound (or
    // signed_out) instead of leaving the pre-revocation state behind.
    async function refreshState() {
      setState(await deriveState());
    }

    async function enableSync() {
      const settings = await store.getSettings();
      if (settings.storageMode !== 'sync') { disableSync(); return; }
      await syncPullAlarm({ immediateOnOpen: false });
      const elig = await eligibleDevices();
      const session = elig.session;
      if (session && !session.signedIn) { setState('signed_out'); return; }
      const devices = elig.devices;
      // The session decides which binding drives sync: its proof-gated
      // device when reported (unbound -> nothing to migrate or pull), all
      // bindings otherwise (legacy rule, unchanged).
      if (!devices.length) { setState('unbound'); return; }
      // Migrate every eligible binding, not just the legacy active pointer:
      // a fork sid lives at u:<publicId> and a second bound account has no
      // ACTIVE_KEY entry, so a single-account call skipped them (and their
      // requeue sweep). The active scope only orders the work; it never
      // widens the set.
      let active = null;
      if (typeof store.getActiveScope === 'function') {
        try { active = await store.getActiveScope(); } catch (_) { active = null; }
      }
      if (!active) active = await store.getActiveAccount();
      const ordered = devices.slice().sort(function (a, b) {
        return (b.account === active ? 1 : 0) - (a.account === active ? 1 : 0);
      });
      let migratedNow = false;
      let migrationFailed = false;
      let revokedDuringMigration = false;
      for (const dev of ordered) {
        const migration = await migrateIfNeeded(dev.account);
        if (migration && migration.ok) migratedNow = true;
        if (migration && migration.ok === false) migrationFailed = true;
        if (migration && migration.revoked) revokedDuringMigration = true;
      }
      // migrateIfNeeded already did a full pull and merged it; pulling again
      // immediately would just repeat the same request. A FAILED migration
      // already armed its backoff: an immediate pull would bypass it.
      if (!migratedNow && !migrationFailed) await pull();
      if (!revokedDuringMigration) scheduleDrain(0);
    }

    async function start() {
      const settings = await store.getSettings();
      if (settings.storageMode !== 'sync') { setState('disabled'); return; }
      await syncPullAlarm({ immediateOnOpen: false });
      const elig = await eligibleDevices();
      const devices = elig.devices;
      const session = elig.session;
      setState(await deriveState());
      if (session && !session.signedIn) return; // signed out: nothing to arm
      if (devices.length) {
        // No Backloggd tab is open: the pull alarm is disarmed and no page can
        // have changed, so every SW wake must not spend a pull. Queued edits
        // still drain (they exist independently of any open tab).
        const tabs = await backloggdTabCount();
        if (tabs !== 0) {
          await pull().catch(function (err) { return recordError(err, 'pull_failed'); });
        }
        scheduleDrain(0);
        // In-memory retry timers died with the previous SW instance; the
        // durable retryAt entries need their alarm shadow re-armed.
        await ensureRetryAlarm();
      }
    }

    /* ---------------- change detection ---------------- */

    // capture stars key events are the only source of user edits. Removals are
    // events: oldValue present + newValue absent means a clear -> tombstone.
    async function handleEdit(account, gameId, oldValue, newValue) {
      const key = store.starsKey(account, gameId);
      if (await store.isEcho(account, key, newValue)) return;
      const stars = newValue === undefined || newValue === null ? 0 : validStars(newValue);
      if (stars === null) {
        // A corrupt capture value is not a user edit: record it instead of
        // dropping the event without a trace.
        await recordSubsystemError('invalid_rating', 'storage');
        return;
      }
      // Bumped inside the account lock below, next to the meta write: a pull
      // that preloaded its caches earlier re-reads this game inside
      // mergeRecord's account lock instead of consuming the generation early.
      try { if (globalThis.QS2Debug) globalThis.QS2Debug.log('rating.captured', { account: account, gameId: gameId, from: oldValue, to: stars, at: now() }); } catch (_) {}
      const dev = account ? await store.getDevice(account) : null;
      const meta = {
        updatedAt: now(),
        deviceId: dev ? dev.deviceId : null,
        syncedAt: null,
      };
      // Provenance is stamped in EVERY mode: local-mode edits must push
      // correctly when the user later enables sync. The shared per-account
      // lock keeps this meta write + queue upsert atomic against a pull-apply.
      // In sync mode the queue upsert runs BEFORE the meta stamp, but the meta
      // stamp still lands on queue_full: the meta carries syncedAt null, which
      // is exactly the signal requeueUnpushed uses to retry the game once the
      // queue has room. Skipping the stamp there would strand an already-synced
      // game (its old meta still has syncedAt > 0) so requeueUnpushed skips it
      // forever and the older server copy wins the next pull.
      const queued = await store.withAccountLock(account, async function () {
        const settings = await store.getSettings();
        if (settings.storageMode !== 'sync') {
          await store.setMeta(account, gameId, meta);
          markEdited(account, gameId);
          return false;
        }
        const res = await store.upsertQueue(account, gameId, {
          stars: stars,
          updatedAt: meta.updatedAt,
          deviceId: meta.deviceId,
        }, QUEUE_CAP);
        if (!res.ok) {
          // Block-never-drop: the queue keeps its live entries; new edits are
          // refused until a drain succeeds. Stamp the meta anyway (syncedAt
          // null) so the re-queue sweep retries this game when room frees up.
          await store.setMeta(account, gameId, meta);
          await recordSubsystemError('queue_full', 'push');
          markEdited(account, gameId);
          return false;
        }
        await store.setMeta(account, gameId, meta);
        markEdited(account, gameId);
        return true;
      });
      if (queued) scheduleDrain(DEBOUNCE_MS);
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
        // Builds <= 1.13.35 stored stars unscoped (bgd_qs_stars_<gameId>) and then
        // migrated them to the account-scoped key, so both events can arrive.
        // The unscoped event is stamped and queued under the empty account,
        // which has no bound device: harmless bookkeeping that is never pushed.
        await handleEdit(parsed.account, parsed.gameId, change.oldValue, change.newValue);
      }
    }

    function handleStorageChanged(changes, areaName) {
      if (!changes || (areaName && areaName !== 'local')) return Promise.resolve();
      chain = chain.then(function () {
        return processChanges(changes);
      }).catch(async function (err) {
        await recordSubsystemError(String(err && err.message || err), 'storage');
        setState('error');
      });
      return chain;
    }

    /* ---------------- signed requests ---------------- */

    async function signedRequest(dev, method, path, bodyObj) {
      const settings = await store.getSettings();
      // A serverUrl stored before the allowlist required a bare origin can
      // still carry a path; reduce it to the bare origin the signed canonical
      // and the fetch both use, so the allowlist sees the same origin the
      // request actually goes to.
      const serverUrl = normalizeServerUrl(dev.serverUrl || settings.serverUrl);
      // The device record is storage, not a trust anchor: re-check the
      // allowlist here (isUsableDeviceRecord already filters reads) so a
      // corrupted or foreign-written record can never redirect signed
      // requests and rating bodies to another origin.
      if (!isAllowedServerUrl(serverUrl)) {
        await recordSubsystemError('invalid_server_url', 'auth');
        throw new Error('invalid_server_url');
      }
      const kp = await identity.getKeypair();
      const body = bodyObj === undefined ? '' : JSON.stringify(bodyObj);
      const timestamp = now();
      const nonce = identity.newNonce();
      // The origin is part of the signed canonical (with the path, body hash,
      // timestamp, nonce and device id): a signature made for one server is
      // not replayable against another.
      const built = await identity.buildSignedHeaders({
        privateKey: kp.privateKey,
        deviceId: dev.deviceId,
        method: method,
        pathAndQuery: path,
        body: body,
        timestamp: timestamp,
        nonce: nonce,
        serverOrigin: serverUrl,
      });
      const headers = Object.assign({}, built.headers);
      if (body) headers['Content-Type'] = 'application/json';
      return fetchJson(serverUrl, path, {
        method: method,
        headers: headers,
        credentials: 'omit',
        body: body,
        fetchImpl: fetchImpl,
      });
    }

    /* ---------------- pull + merge ---------------- */

    async function fetchAllRatings(dev, since, epoch) {
      const records = [];
      let cursor = null;
      let lastCursor = null;
      let more = false;
      let guard = 0;
      let serverNow = null;
      let serverClockAt = null;
      do {
        // A disable mid-pull stops further pages instead of fetching the
        // whole 100k set into memory first.
        if (epoch !== undefined && syncEpoch !== epoch) return { ok: false, reason: 'disabled' };
        const qs = [];
        if (since !== null && since !== undefined) qs.push('since=' + encodeURIComponent(String(since)));
        // 0 is a valid cursor: test for absence, not truthiness.
        if (cursor !== null && cursor !== undefined && cursor !== '') {
          qs.push('cursor=' + encodeURIComponent(String(cursor)));
        }
        const path = '/v1/ratings' + (qs.length ? '?' + qs.join('&') : '');
        const res = await signedRequest(dev, 'GET', path);
        if (!res.ok) return { ok: false, res: res };
        const page = res.json;
        // The page MUST carry a ratings array: a 200 without one (missing key,
        // wrong type, or a non-object body) is a malformed/version-skewed
        // response, not an empty page - accepting it would advance the
        // watermark past records the server never delivered.
        if (!page || typeof page !== 'object' || Array.isArray(page) ||
            !Array.isArray(page.ratings)) {
          return { ok: false, reason: 'ratings_guard' };
        }
        records.push.apply(records, page.ratings);
        // serverNow anchors the next since= on the SERVER clock; the client
        // clock must never mix in. Anchor on the FIRST page: pages are ordered
        // by game_id, so a record updated mid-pull can sit below the cursor yet
        // precede the LAST page's serverNow and would be skipped forever by a
        // last-page watermark.
        if (guard === 0) {
          const pageNow = Number(page.serverNow);
          serverNow = Number.isFinite(pageNow) && pageNow > 0 ? pageNow : null;
          // The merge clamp needs a server-frame "now" too: the worker's
          // serverNow when present, else its Date header. Without either,
          // callers keep the local-clock fallback.
          serverClockAt = serverNow;
          if (serverClockAt === null) {
            const headers = res.headers;
            let raw = null;
            if (headers && typeof headers.get === 'function') raw = headers.get('date') || headers.get('Date');
            else if (headers) raw = headers.date !== undefined ? headers.date : headers.Date;
            const parsed = raw === null || raw === undefined ? NaN : Date.parse(String(raw));
            if (Number.isFinite(parsed) && parsed > 0) serverClockAt = parsed;
          }
        }
        more = page.more === true;
        if (more && (page.cursor === undefined || page.cursor === null || page.cursor === '')) {
          // more:true without a consumable cursor would silently truncate the
          // pull and still advance the watermark; treat it like the page guard.
          return { ok: false, reason: 'ratings_guard' };
        }
        lastCursor = cursor;
        cursor = more ? page.cursor : null;
        if (more && lastCursor !== null && String(cursor) === String(lastCursor)) {
          // A non-advancing cursor would refetch the same page until the cap.
          return { ok: false, reason: 'ratings_guard' };
        }
        guard++;
      } while (more && guard < PULL_MAX_PAGES);
      // Still more at the guard means the pull was truncated (the server caps
      // one user at 100k ratings); callers must surface it.
      if (more) return { ok: false, reason: 'ratings_guard' };
      return { ok: true, records: records, serverNow: serverNow, serverClockAt: serverClockAt };
    }

    async function mergeRecord(dev, rec, ctx) {
      if (!rec || typeof rec !== 'object') return { applied: false, invalid: true };
      const gameId = String(rec.gameId === undefined || rec.gameId === null ? '' : rec.gameId);
      if (!/^\d{1,12}$/.test(gameId)) return { applied: false, invalid: true };
      const stars = validStars(rec.stars);
      if (stars === null) return { applied: false, invalid: true };
      const rawAt = Number(rec.updatedAt);
      if (!Number.isFinite(rawAt) || rawAt < 0) return { applied: false, invalid: true };
      // No server-frame conversion for LWW: the server stores the pushing
      // client's updatedAt (clamped to receive time), so both sides are
      // already comparable-ish client stamps. Clamp only against the future -
      // and in the SERVER frame when the pull knows it: Math.min(rawAt, now())
      // on a client behind the server stored a stamp below the server's, so
      // every re-read window applied the same record again. Never clamp below
      // the local clock either, so an ahead client keeps the old behavior.
      const clockCeil = ctx && Number.isFinite(ctx.serverAt) && ctx.serverAt > 0
        ? Math.max(ctx.serverAt, now())
        : now();
      const updatedAt = Math.min(rawAt, clockCeil);
      const deviceId = typeof rec.deviceId === 'string' ? rec.deviceId : '';
      // Dev-only trace: which record the merge saw and when, so a cross-device
      // conflict that lands on the wrong value can be pinned to a side.
      try {
        if (globalThis.QS2Debug) globalThis.QS2Debug.log('sync.merge.record', {
          gameId: gameId, stars: stars, updatedAt: updatedAt, deviceId: deviceId,
        });
      } catch (_) { /* debug hook is best-effort */ }
      // Shared per-account lock with handleEdit: the read-decide-write below
      // must not interleave with a user edit's meta write.
      return store.withAccountLock(dev.account, async function () {
        // A wipe landed after the pull preloaded: every cached value is gone
        // from storage, so stop here and let the caller skip the watermark.
        if (ctx && ctx.wipeGen !== undefined && typeof store.peekWipeGeneration === 'function' &&
            store.peekWipeGeneration(dev.account) !== ctx.wipeGen) {
          return { applied: false, wiped: true };
        }
        // An edit landed since the pull preloaded: the cached meta/stars/queue
        // for THIS game are stale, so re-read them under the lock before the
        // LWW decision (an older server record must not overwrite the edit).
        // Per game, not per account: another game's re-read never marks this
        // one fresh.
        if (ctx && ctx.metas) {
          const editedAt = (editedGames[dev.account] || {})[gameId] || 0;
          if (editedAt > (ctx.editEpoch || 0)) {
            ctx.metas[gameId] = await store.getMeta(dev.account, gameId);
            if (ctx.stars) ctx.stars[gameId] = await store.getStars(dev.account, gameId);
            if (ctx.queue) ctx.queue = await store.getQueue(dev.account);
          }
        }
        // Bulk ctx (pull preloads listMeta/listStars/getQueue once per
        // device): avoids one getMeta round-trip per record on a cold
        // pull. Falls back to per-record reads when no ctx is supplied
        // (migration path). Cache is updated on apply/requeue below.
        const meta = ctx && ctx.metas ? (ctx.metas[gameId] || null) : await store.getMeta(dev.account, gameId);
        let tieDiffers = false;
        if (meta && updatedAt === meta.updatedAt && deviceId === String(meta.deviceId || '')) {
          const raw = ctx && ctx.stars ? ctx.stars[gameId] : await store.getStars(dev.account, gameId);
          const localStars = raw === undefined || raw === null ? 0 : validStars(raw);
          // A tombstone (absent capture or 0) is never overwritten by an exact
          // tie: the tie-break compares two live values only, so a deleted
          // capture cannot be re-populated from the server copy it deleted.
          tieDiffers = localStars !== null && localStars > 0 && localStars !== stars;
        }
        if (isNewer({ updatedAt: updatedAt, deviceId: deviceId }, meta) || tieDiffers) {
          const appliedMeta = { updatedAt: updatedAt, deviceId: deviceId, syncedAt: now() };
          try {
            if (globalThis.QS2Debug) globalThis.QS2Debug.log('sync.merge.apply', { gameId: gameId, stars: stars, hadMeta: !!meta });
          } catch (_) { /* best-effort */ }
          await store.apply(dev.account, gameId, stars, appliedMeta);
          if (ctx && ctx.metas) ctx.metas[gameId] = appliedMeta;
          if (ctx && ctx.stars) { if (stars === 0) delete ctx.stars[gameId]; else ctx.stars[gameId] = stars; }
          return { applied: true };
        }
        if (meta && isNewer(meta, { updatedAt: updatedAt, deviceId: deviceId })) {
          // Local value is newer than the server copy: make sure it is queued.
          const q = ctx && ctx.queue ? ctx.queue : await store.getQueue(dev.account);
          // A dead entry is not "already queued": it must be replaced, or the
          // local edit for that game is never revived.
          if (!(q[gameId] && !q[gameId].dead)) {
            const raw = ctx && ctx.stars ? ctx.stars[gameId] : await store.getStars(dev.account, gameId);
            // Only a PRESENT local value can be re-queued: an absent capture key is
            // ambiguous (no rating vs a failed read) and queueing 0 would push
            // a tombstone that deletes the server copy. Tombstone edits were
            // queued when they happened.
            const localStars = raw === undefined || raw === null ? null : validStars(raw);
            // A synced identical value needs no re-push, but a meta stamp left
            // in the future by a pre-clamp push would keep outranking newer
            // honest server values. Adopt the server stamp for that synced
            // copy; an absent local rating counts as the tombstone 0.
            const sameSyncedValue = Number.isFinite(meta.syncedAt) && meta.syncedAt > 0 &&
              ((localStars !== null && localStars === stars) ||
                (localStars === null && stars === 0));
            if (sameSyncedValue) {
              const reconciledMeta = {
                updatedAt: updatedAt,
                deviceId: deviceId,
                syncedAt: meta.syncedAt,
              };
              if (stars === 0) await store.apply(dev.account, gameId, 0, reconciledMeta);
              else await store.setMeta(dev.account, gameId, reconciledMeta);
              if (ctx && ctx.metas) ctx.metas[gameId] = reconciledMeta;
              if (ctx && ctx.stars) {
                if (stars === 0) delete ctx.stars[gameId];
                else ctx.stars[gameId] = stars;
              }
              return { applied: true };
            }
            // Only re-queue when the VALUES differ: a timestamp-frame
            // mismatch alone would push an identical rating every pull.
            if (localStars !== null && localStars !== stars) {
              const queued = await store.upsertQueue(dev.account, gameId, {
                stars: localStars,
                updatedAt: meta.updatedAt,
                deviceId: meta.deviceId || null,
              }, QUEUE_CAP);
              if (!queued.ok) {
                await recordSubsystemError('queue_full', 'pull');
                return { applied: false, queueFull: true };
              }
              else if (ctx && ctx.queue) ctx.queue[gameId] = { stars: localStars, updatedAt: meta.updatedAt, deviceId: meta.deviceId || null };
            }
          }
        }
        return { applied: false };
      });
    }

    async function pull() { try { if (globalThis.QS2Debug) globalThis.QS2Debug.log('sync.pull.start', {}); } catch (_) {}
      // Claim the guard synchronously: two entry points (alarm, session
      // report, enableSync) can interleave at every await below.
      if (pulling) return { skipped: 'busy' };
      pulling = true;
      const epoch = syncEpoch;
      try {
        const settings = await store.getSettings();
        if (settings.storageMode !== 'sync') return { skipped: 'local' };
        // Session gate (v2.4.0): signed out stops pulls entirely; signed in
        // pulls only the session account's device; no session ever reported
        // keeps the legacy all-devices pull.
        const elig = await eligibleDevices();
        const session = elig.session;
        if (session && !session.signedIn) { setState('signed_out'); return { skipped: 'signed_out' }; }
        // Pull the session's proof-gated device when a session was reported,
        // every bound account only under the legacy no-session rule. Never
        // widen the signed-in case to store.listDevices(): a second account
        // bound on this browser would spend that device's request budget for
        // data the session never asked for.
        let devices = elig.session ? elig.devices : await store.listDevices();
        if (!devices.length) { setState('unbound'); return { skipped: 'unbound' }; }
        let revokedAny = false;
        let pullFailed = false;
        let pullFailure = null;
        let pullErrorRaised = false;
        for (const dev of devices) {
          if (syncEpoch !== epoch) return { ok: false, skipped: 'disabled' };
          setState('pulling');
          const startedAt = now();
          const lastPull = await store.getLastPullMeta(dev.account);
          // Captured with the watermark: the wipe generation this pull's
          // preload belongs to. A wipe during the merge changes it.
          const wipeGen = typeof store.getWipeGeneration === 'function'
            ? await store.getWipeGeneration(dev.account) : 0;
          // An empty local capture means this browser never received the
          // batch or was just wiped, so ignore the watermark and pull
          // everything the server holds; the incremental window would
          // otherwise keep returning nothing forever. The wipe clears the
          // watermark itself; this override is the safety net for a wiped or
          // never-pulled browser whose watermark predates that clearing.
          let localCount = 0;
          try {
            const st = typeof store.listStars === 'function' ? await store.listStars(dev.account) : null;
            localCount = st ? Object.keys(st).length : 0;
          } catch (_) { localCount = 0; }
          // Retention compares elapsed client wall time only. `since` anchors
          // on the SERVER clock (serverNow from the previous pull): a client
          // clock ahead of the server must not advance the watermark past
          // records the server still has to deliver (the S1 bug).
          const retentionGap = !lastPull.serverAt ||
            startedAt - lastPull.wallAt > TOMBSTONE_RETENTION_MS ||
            localCount === 0;
          // Bounded full reconciliation: the incremental watermark skips every
          // server record received before it, so a stale local capture for one
          // of those games is never corrected until the 90-day retention pull.
          // Re-fetch the whole server set on an interval (for collections under
          // the memory ceiling) so the merge overwrites divergent values and the
          // retire step below retires synced captures the server no longer holds.
          const lastFull = fullReconcileAt[dev.account] || 0;
          const fullDue = localCount < FULL_RECONCILE_MAX_LOCAL &&
            startedAt - lastFull > FULL_RECONCILE_INTERVAL_MS;
          const fullPull = retentionGap || fullDue;
          const since = fullPull ? null : Math.max(0, lastPull.serverAt - CLOCK_SKEW_MS);
          const page = await fetchAllRatings(dev, since, epoch);
          if (syncEpoch !== epoch) return { ok: false, skipped: 'disabled' };
          if (!page.ok) {
            if (page.reason === 'disabled') return { ok: false, skipped: 'disabled' };
            if (page.reason === 'ratings_guard') {
              // Truncated pull: keep the old watermark so the next pull retries
              // from a safe point, and surface the condition.
              await recordSubsystemError('ratings_guard', 'pull');
              pullErrorRaised = true;
              pullFailed = true;
              setState('error');
              const delay = nextBackoff('pull');
              scheduleRetry(delay, 'pull');
              ensureRetryAlarm(now() + delay).catch(function (err) {
                return recordError(err, 'retry_alarm_failed');
              });
            } else if (isRevokedAuth(page.res)) {
              // Dead device: clear the binding and degrade, but keep pulling
              // the remaining bound accounts in this run.
              revokedAny = true;
              await handleRevokedDevice(dev);
              continue;
            } else {
              pullFailed = true;
              if (!pullFailure) pullFailure = { res: page.res, fallback: 'pull_failed' };
              if (!elig.legacy) {
                await fail(page.res, 'pull_failed', 'pull');
                return { ok: false };
              }
              continue;
            }
            continue;
          }
          const serverNow = Number(page.serverNow);
          setState('merging');
          const serverClockAt = Number(page.serverClockAt);
          // Captured BEFORE the preload reads: an edit landing during the
          // reads must still count as newer than the snapshot.
          const editEpochAtPreload = editEpochs[dev.account] || 0;
          const mergeCtx = (typeof store.listMeta === 'function' && typeof store.listStars === 'function')
            ? {
                metas: await store.listMeta(dev.account),
                stars: await store.listStars(dev.account),
                queue: await store.getQueue(dev.account),
                // Server-frame clock for the merge clamp (0 = unknown).
                serverAt: Number.isFinite(serverClockAt) && serverClockAt > 0 ? serverClockAt : 0,
                // Edit generation at preload: mergeRecord re-reads a game when
                // that game was edited in between.
                editEpoch: editEpochAtPreload,
                wipeGen: wipeGen,
              }
            : null;
          let mergeQueueFull = false;
          let invalidRecords = 0;
          let wipeAborted = false;
          for (const rec of page.records) {
            // Re-check inside the merge: disabling sync must stop applying
            // the rest of a 100k-record pull, not just the next page.
            if (syncEpoch !== epoch) return { ok: false, skipped: 'disabled' };
            const merged = await mergeRecord(dev, rec, mergeCtx);
            if (merged && merged.wiped) { wipeAborted = true; break; }
            if (merged && merged.invalid) invalidRecords++;
            if (merged && merged.queueFull) {
              mergeQueueFull = true;
              pullErrorRaised = true;
            }
          }
          if (invalidRecords) {
            // The watermark advances past malformed records, so without this
            // they would vanish silently: surface the condition (the next
            // clean pull clears it) and keep the per-record details in debug.
            try {
              if (globalThis.QS2Debug) globalThis.QS2Debug.log('sync.pull.invalid_records', {
                account: dev.account, count: invalidRecords,
              });
            } catch (_) { /* best-effort */ }
            await recordSubsystemError('ratings_invalid_record', 'pull');
            pullErrorRaised = true;
          }
          if (syncEpoch !== epoch) return { ok: false, skipped: 'disabled' };
          // Never advance the server watermark on the client clock: a client
          // timestamp stored as serverAt re-opens the S1 bug (since= in the
          // server frame skips records, tombstones included). serverAt is
          // monotonic, so a worker-clock rollback keeps the higher anchor.
          // Without a real serverNow keep the previous server anchor (or 0,
          // forcing the next pull to be full) and only refresh the wall clock
          // used for retention/display.
          const watermark = Number.isFinite(serverNow) && serverNow > 0
            ? Math.max(lastPull.serverAt, serverNow)
            : lastPull.serverAt;
          if (!wipeAborted) {
            // Compare-and-set under the same account lock the wipe holds: a
            // wipe either finished before this write (generation changed, so
            // skip it and keep the next pull full) or runs after it and
            // removes the watermark itself.
            const wrote = await store.withAccountLock(dev.account, async function () {
              if (typeof store.peekWipeGeneration === 'function' &&
                  store.peekWipeGeneration(dev.account) !== wipeGen) return false;
              await store.setLastPullMeta(dev.account, watermark, now());
              return true;
            });
            if (!wrote) wipeAborted = true;
          }
          // Full-reconciliation retire: on a full pull the delivered records are
          // the server's complete set. A local capture the server does not hold
          // at all was either never pushed (meta.syncedAt null: kept, and
          // requeueUnpushed below queues it) or was pushed and the server then
          // dropped it (syncedAt set). The latter is a stale capture the site no
          // longer rates at that value, so retire it instead of letting it count
          // in the histogram forever. The merge above already overwrote divergent
          // values for the games the server does hold, and applied their
          // tombstones; this only retires the ones the server never had.
          if (fullPull && !wipeAborted) {
            const serverGameIds = new Set();
            for (const rec of page.records) {
              if (rec && rec.gameId !== undefined && rec.gameId !== null) serverGameIds.add(String(rec.gameId));
            }
            const localStars = mergeCtx && mergeCtx.stars ? mergeCtx.stars : await store.listStars(dev.account);
            const localMetas = mergeCtx && mergeCtx.metas ? mergeCtx.metas : await store.listMeta(dev.account);
            const localQueue = mergeCtx && mergeCtx.queue ? mergeCtx.queue : await store.getQueue(dev.account);
            const toRetire = [];
            Object.keys(localStars || {}).forEach(function (gameId) {
              if (serverGameIds.has(gameId)) return;
              if (localQueue && localQueue[gameId]) return;
              const meta = localMetas ? localMetas[gameId] : null;
              if (!meta || !Number.isFinite(meta.syncedAt) || meta.syncedAt <= 0) return;
              toRetire.push(gameId);
            });
            if (toRetire.length) {
              await store.withAccountLock(dev.account, async function () {
                if (syncEpoch !== epoch) return;
                if (typeof store.peekWipeGeneration === 'function' &&
                    store.peekWipeGeneration(dev.account) !== wipeGen) return;
                for (const gameId of toRetire) {
                  // Re-read under the lock: an edit landing since the preload
                  // reset syncedAt to null (or removed the capture) and must not
                  // be retired by a stale candidate list.
                  const meta = await store.getMeta(dev.account, gameId);
                  if (!meta || !Number.isFinite(meta.syncedAt) || meta.syncedAt <= 0) continue;
                  const cur = await store.getStars(dev.account, gameId);
                  if (cur === undefined || cur === null) continue;
                  await store.apply(dev.account, gameId, 0, {
                    updatedAt: Number.isFinite(meta.updatedAt) && meta.updatedAt > 0 ? meta.updatedAt : now(),
                    deviceId: meta.deviceId || null,
                    syncedAt: now(),
                  });
                }
              });
            }
            fullReconcileAt[dev.account] = now();
          }
          if (!wipeAborted && mergeQueueFull) await requeueUnpushed(dev.account);
          const currentError = (await store.getSettings()).lastError;
          if (!wipeAborted && !pullErrorRaised && !revokedAny && !pullFailed &&
              currentError !== 'queue_full' && currentError !== 'device_revoked') {
            await clearSubsystemError('pull');
          }
        }
        if (pullFailure) await fail(pullFailure.res, pullFailure.fallback, 'pull');
        // Reset the pull backoff only when the whole run was clean. A single
        // successful device must not wipe the counter another device's failure
        // is about to escalate: in legacy multi-device mode a failed device
        // keeps pulling instead of returning inline, so the old per-device
        // reset landed before this post-loop fail() and pinned the delay at
        // the base interval.
        if (!pullFailure && !pullFailed && !pullErrorRaised && !revokedAny) attempts.pull = 0;
        if (revokedAny) await refreshState();
        else if (pullFailed || pullErrorRaised) setState('error');
        else setState('idle');
        return { ok: !pullFailed };
      } catch (err) {
        await failError(err);
        return { ok: false };
      } finally {
        releasePull();
        if (drainRequested) { drainRequested = false; scheduleDrain(0); }
      }
    }

    /* ---------------- migration (section 6.1) ---------------- */

    // Runs once per account on first sync-mode enable, after the account is
    // resolved: pull the server first, server wins for games it knows, local
    // values without a server record are kept and queued with a real
    // timestamp. A local-mode edit also stamps meta (handleEdit does it in
    // every mode), so meta alone must never mean "already backed up": only an
    // existing QUEUE entry does.
    // Post-migration re-queue sweep (2.6.1): local-mode edits after the
    // one-shot migration stamp meta (syncedAt null) but queue nothing, and
    // the pull's since-watermark never returns the older server record, so
    // mergeRecord never re-queues them - the edit would sit forever. This
    // pure-local sweep (no fetch) queues anything not already queued whose
    // meta shows it was never pushed. A present meta is the tombstone
    // discriminator: an absent star WITH meta and syncedAt null is an
    // intentional local-mode clear; without meta it is ambiguous ("never
    // rated" vs a failed read) and must not become a tombstone. Runs in
    // migrateIfNeeded's skip branch because that already runs on every
    // refreshMode/enableSync re-enable, exactly when queued work is wanted.
    async function requeueUnpushed(account) {
      const settings = await store.getSettings();
      if (settings.storageMode !== 'sync') return { skipped: 'migrated' };
      const epoch = syncEpoch;
      let requeued = 0;
      const result = await store.withAccountLock(account, async function () {
        if (syncEpoch !== epoch) return null;
        const devRecord = await store.getDevice(account);
        if (syncEpoch !== epoch) return null;
        const local = await store.listStars(account);
        if (syncEpoch !== epoch) return null;
        const metas = await store.listMeta(account);
        if (syncEpoch !== epoch) return null;
        const queue = await store.getQueue(account);
        if (syncEpoch !== epoch) return null;
        const games = {};
        Object.keys(local).forEach(function (g) { games[g] = true; });
        Object.keys(metas).forEach(function (g) { games[g] = true; });
        for (const gameId of Object.keys(games)) {
          if (syncEpoch !== epoch) return null;
          if (queue[gameId] && !queue[gameId].dead) continue; // already queued (mergeRecord's rule)
          const meta = metas[gameId] || null;
          // Pushed already: drain stamps syncedAt on acceptance and
          // mergeRecord's apply stamps it too. Local-mode edits reset it
          // to null, which is exactly the re-queue signal.
          if (meta && Number.isFinite(meta.syncedAt) && meta.syncedAt > 0) continue;
          const hasLocal = Object.prototype.hasOwnProperty.call(local, gameId);
          let stars;
          if (hasLocal) {
            stars = validStars(local[gameId]);
            if (stars === null) continue;
          } else {
            if (!meta) continue; // absent value without meta: never queue 0
            stars = 0; // intentional local-mode clear -> tombstone
          }
          const stamp = meta && Number.isFinite(meta.updatedAt) && meta.updatedAt > 0
            ? meta.updatedAt
            : now();
          const deviceId = meta && meta.deviceId ? meta.deviceId
            : (devRecord ? devRecord.deviceId : null);
          // Upsert BEFORE any meta stamp (block-never-drop, like
          // handleEdit): on queue_full nothing is stamped, syncedAt stays
          // null, and the next pass retries this game.
          const res = await store.upsertQueue(account, gameId, {
            stars: stars,
            updatedAt: stamp,
            deviceId: deviceId,
          }, QUEUE_CAP);
          if (!res.ok) return false;
          queue[gameId] = true;
          requeued++;
          if (!meta || stamp !== meta.updatedAt) {
            await store.setMeta(account, gameId, {
              updatedAt: stamp, deviceId: deviceId, syncedAt: null,
            });
          }
          if (syncEpoch !== epoch) return null;
        }
        return true;
      });
      if (result === null) return { ok: false, skipped: 'disabled' };
      if (!result) {
        await recordSubsystemError('queue_full', 'pull');
        return { ok: false, reason: 'queue_full' };
      }
      if (requeued) scheduleDrain(0);
      return { skipped: 'migrated', requeued: requeued };
    }

    async function migrateIfNeeded(account) {
      if (!account) return { skipped: 'no_account' };
      if (await store.isMigrated(account)) return requeueUnpushed(account);
      const settings = await store.getSettings();
      if (settings.storageMode !== 'sync') return { skipped: 'local' };
      const devRecord = await store.getDevice(account);
      if (!devRecord) return { skipped: 'unbound' };
      // Serialize with pull: both merge server records through a cached merge
      // ctx, and a concurrent merge is invisible to the other's preload, so
      // they can invert LWW. Wait for an in-flight pull, then hold the same
      // guard for the whole migration.
      await acquirePull();
      try {
        // Re-check under the guard: a migration that ran while we waited may
        // have completed (and marked itself migrated).
        if (await store.isMigrated(account)) return requeueUnpushed(account);
        return await migrateLocked(account, devRecord);
      } finally {
        releasePull();
      }
    }

    async function migrateLocked(account, devRecord) {
      const dev = Object.assign({ account: account }, devRecord);
      const epoch = syncEpoch;
      const server = await fetchAllRatings(dev, null, epoch);
      if (!server.ok) {
        if (server.reason === 'disabled') return { ok: false, skipped: 'disabled' };
        if (isRevokedAuth(server.res)) {
          await handleRevokedDevice(dev);
          return { ok: false, revoked: true };
        }
        await fail(server.res, 'migration_pull_failed');
        return { ok: false };
      }
      const byGame = new Map();
      server.records.forEach(function (rec) {
        if (!rec || rec.gameId === undefined || rec.gameId === null) return;
        const gameId = String(rec.gameId);
        if (!/^\d{1,12}$/.test(gameId)) return;
        // Only records mergeRecord would actually apply belong here: a record
        // with invalid stars or a non-positive updatedAt is rejected by
        // mergeRecord, and counting it would skip the local live value that
        // should still be queued while migration marks itself complete.
        if (validStars(rec.stars) == null) return;
        const up = Number(rec.updatedAt);
        if (!Number.isFinite(up) || up <= 0) return;
        byGame.set(gameId, rec);
      });
      // mergeRecord takes the per-account lock itself; it must stay OUTSIDE
      // the lock held below (the lock is not reentrant).
      // The migration fetch carries the server clock: merging with the client
      // clock would store stamps below the server's for a behind-clock client
      // and the next pull would re-apply them.
      const mergeCtx = {
        serverAt: Number.isFinite(Number(server.serverClockAt)) && Number(server.serverClockAt) > 0
          ? Number(server.serverClockAt) : 0,
      };
      let mergeQueueFull = false;
      for (const rec of byGame.values()) {
        if (syncEpoch !== epoch) return { ok: false, skipped: 'disabled' };
        const merged = await mergeRecord(dev, rec, mergeCtx);
        if (merged && merged.queueFull) mergeQueueFull = true;
      }
      if (mergeQueueFull) {
        // Leave the migration unmarked: the next pass retries instead of
        // skipping a local-newer game whose re-queue was refused.
        await recordSubsystemError('queue_full', 'pull');
        return { ok: false, reason: 'queue_full' };
      }
      // Stamp + queue + setMigrated under the shared per-account lock so a
      // concurrent handleEdit cannot interleave its meta write between ours.
      // The queue upsert comes BEFORE the meta stamp: on queue_full nothing
      // is stamped, so the next attempt retries these games instead of
      // skipping them forever (the "never backs up" bug).
      const completed = await store.withAccountLock(account, async function () {
        if (syncEpoch !== epoch) return null;
        const local = await store.listStars(account);
        const metas = await store.listMeta(account);
        const queue = await store.getQueue(account);
        const games = {};
        Object.keys(local).forEach(function (g) { games[g] = true; });
        Object.keys(metas).forEach(function (g) { games[g] = true; });
        for (const gameId of Object.keys(games)) {
          if (syncEpoch !== epoch) return null;
          // Already queued (a prior handleEdit or a failed migration pass):
          // nothing to do. A dead entry is not queued and must be replaced.
          if (queue[gameId] && !queue[gameId].dead) continue;
          const meta = metas[gameId] || null;
          const hasLocal = Object.prototype.hasOwnProperty.call(local, gameId);
          let stars;
          if (hasLocal) {
            // Server wins for a game it knows: only queue a live local
            // capture the server never returned.
            if (byGame.has(gameId)) continue;
            stars = validStars(local[gameId]);
            if (stars === null || stars === 0) continue;
          } else {
            // No capture key: only an intentional local clear (meta with
            // syncedAt null) becomes a tombstone, even for a game the server
            // still has - otherwise the clear never leaves this browser.
            if (!meta || (Number.isFinite(meta.syncedAt) && meta.syncedAt > 0)) continue;
            stars = 0;
          }
          // A stamped meta from a local-mode edit must still be queued or the
          // value never reaches the server.
          const stamp = meta && Number.isFinite(meta.updatedAt) && meta.updatedAt > 0
            ? meta.updatedAt
            : now();
          const deviceId = meta && meta.deviceId ? meta.deviceId : dev.deviceId;
          const res = await store.upsertQueue(account, gameId, {
            stars: stars,
            updatedAt: stamp,
            deviceId: deviceId,
          }, QUEUE_CAP);
          if (!res.ok) return false;
          queue[gameId] = true;
          await store.setMeta(account, gameId, { updatedAt: stamp, deviceId: deviceId, syncedAt: null });
        }
        if (syncEpoch !== epoch) return null;
        // Record the migration pull's watermark: its results are merged but
        // without this the next pull repeats the full fetch.
        const migratedServerAt = Number(server.serverNow);
        await store.setLastPullMeta(account,
          Number.isFinite(migratedServerAt) && migratedServerAt > 0 ? migratedServerAt : 0, now());
        await store.setMigrated(account);
        return true;
      });
      if (completed === null) return { ok: false, skipped: 'disabled' };
      if (!completed) {
        await recordSubsystemError('queue_full', 'pull');
        return { ok: false, reason: 'queue_full' };
      }
      scheduleDrain(0);
      return { ok: true };
    }

    /* ---------------- push / drain ---------------- */

    async function fail(res, fallback, kind) {
      const msg = res && res.json && typeof res.json.error === 'string'
        ? res.json.error
        : (res ? 'http_' + res.status : fallback);
      await recordSubsystemError(msg, kind === 'push' ? 'push' : 'pull');
      setState('error');
      let delay = nextBackoff(kind);
      if (res && res.status === 429 && res.retryAfterMs > 0) {
        delay = Math.max(delay, Math.min(BACKOFF_MAX_MS, res.retryAfterMs));
      }
      const retryKind = kind === 'push' ? 'push' : 'pull';
      scheduleRetry(delay, retryKind);
      ensureRetryAlarm(now() + delay).catch(function (err) {
        return recordError(err, 'retry_alarm_failed');
      });
    }

    async function failError(err, kind) {
      await recordSubsystemError(String(err && err.message || err || 'sync_failed'), kind === 'push' ? 'push' : 'pull');
      setState('error');
      const retryKind = kind === 'push' ? 'push' : 'pull';
      const delay = nextBackoff(retryKind);
      scheduleRetry(delay, retryKind);
      ensureRetryAlarm(now() + delay).catch(function (alarmErr) {
        return recordError(alarmErr, 'retry_alarm_failed');
      });
    }

    async function drain() { try { if (globalThis.QS2Debug) globalThis.QS2Debug.log('sync.drain.start', {}); } catch (_) {}
      if (state === 'disabled') return { skipped: 'disabled' };
      if (draining || pulling) { drainRequested = true; return { skipped: 'busy' }; }
      draining = true;
      const epoch = syncEpoch;
      try {
        const settings = await store.getSettings();
        if (settings.storageMode !== 'sync') return { skipped: 'local' };
        // Session gate (v2.4.0): signed out stops the drain; signed in pushes
        // only the session account's device (others idle); no session ever
        // reported keeps the legacy all-devices drain.
        const elig = await eligibleDevices();
        const session = elig.session;
        if (session && !session.signedIn) { setState('signed_out'); return { skipped: 'signed_out' }; }
        let devices = elig.devices;
        if (!devices.length) { setState('unbound'); return { skipped: 'unbound' }; }
        let nextRetryAt = 0;
        const revokedAccounts = new Set();
        const rejectionReasons = new Set();
        // Whether the session had a real proof when this drain started: a
        // drain that started on the no-proof bridge may keep it, one that
        // started with a proof must stop when that proof disappears.
        let hadProof = null;
        for (;;) {
          // Mode re-checks INSIDE the loop: disableSync() while a POST is in
          // flight must stop the NEXT POST from going out (the in-flight
          // response is still processed: the server accepted those entries).
          if (syncEpoch !== epoch) return { ok: false, skipped: 'disabled' };
          if ((await store.getSettings()).storageMode !== 'sync') {
            return { ok: false, skipped: 'local' };
          }
          // Same re-check for the session: a sign-out (or an account switch
          // whose new account has no binding) must stop the next POST too.
          // Cheap recheck (M6): devices were resolved once before the loop
          // and are passed through every iteration; re-reading them here
          // cost one full-store get(null) per drain iteration. Session +
          // proof are single-key reads and still stop the next POST after
          // a sign-out / account switch.
          const sessionNow = await store.getSession();
          if (sessionNow && !sessionNow.signedIn) {
            setState('signed_out');
            return { ok: false, skipped: 'signed_out' };
          }
          if (sessionNow && sessionNow.signedIn && sessionNow.username) {
            let proofNow = null;
            try { proofNow = typeof store.getProof === 'function' ? await store.getProof(sessionNow.username) : null; } catch (_) { proofNow = null; }
            const idNow = sessionIdentity(sessionNow, proofNow, now());
            if (hadProof === null) hadProof = !!proofNow;
            // A proof that vanished or expired mid-drain stops the next POST:
            // the pre-resolved device is no longer provable. A drain that
            // started on the no-proof bridge keeps it only while the bridge
            // still holds.
            if (!idNow && (hadProof || !bridgeProof(sessionNow, devices, now()))) {
              setState('unbound');
              return { ok: false, skipped: 'unbound' };
            }
            if (idNow && !devices.some(function (d) { return identityCompatibleIds(idNow, d); })) {
              setState('unbound');
              return { ok: false, skipped: 'unbound' };
            }
          }
          let pushedAny = false;
          let iterRejections = false;
          for (const dev of devices) {
            if (revokedAccounts.has(dev.account)) continue;
            const q = await store.getQueue(dev.account);
            const nowMs = now();
            // Per-entry backoff: entries waiting for their retry are skipped,
            // but their earliest retry time is remembered for the timer.
            Object.keys(q).forEach(function (id) {
              const e = q[id];
              if (e && !e.dead && e.retryAt && (!nextRetryAt || e.retryAt < nextRetryAt)) nextRetryAt = e.retryAt;
            });
            const ids = Object.keys(q).filter(function (id) {
              const e = q[id];
              if (!e || e.dead) return false;
              return !e.retryAt || e.retryAt <= nowMs;
            });
            if (!ids.length) continue;
            const batchIds = ids.slice(0, BATCH_MAX);
            const batch = batchIds.map(function (gameId) {
              const e = q[gameId];
              return { gameId: gameId, stars: e.stars, updatedAt: e.updatedAt, deviceId: e.deviceId };
            });
            setState('pushing');
            try {
              if (globalThis.QS2Debug) globalThis.QS2Debug.log('sync.drain.batch', batch);
            } catch (_) { /* best-effort */ }
            const res = await signedRequest(dev, 'POST', '/v1/ratings', { ratings: batch });
            if (!res.ok) {
              if (isRevokedAuth(res)) {
                // Dead device: clear its binding and drop it from this run;
                // its queue entries survive (block-never-drop) until a
                // re-verify binds a live device again.
                revokedAccounts.add(dev.account);
                await handleRevokedDevice(dev);
                continue;
              }
              await fail(res, 'push_failed', 'push');
              return { ok: false };
            }
            // A 200 whose body is not the push contract ({accepted:number,
            // rejected:[...]}) must not mark entries done: treating a missing
            // rejected as [] would stamp syncedAt and drop queue entries the
            // worker never accepted. Bail like an HTTP failure - entries stay
            // queued and the whole batch retries on the push backoff.
            const pushBody = res.json;
            if (!pushBody || typeof pushBody !== 'object' || Array.isArray(pushBody) ||
                typeof pushBody.accepted !== 'number' || !Array.isArray(pushBody.rejected)) {
              await failError(new Error('push_bad_response'), 'push');
              return { ok: false };
            }
            const pushClock = pushServerClock(res);
            // The worker counts records whose guarded upsert kept an existing
            // row and, when it can, names the exact games whose apply wrote 0
            // rows. Only those tombstones lose the tie and need the bumped
            // retry stamp; an older worker without staleIds falls back to
            // retrying every tombstone of a stale batch.
            const staleCount = Number(pushBody.stale) || 0;
            const staleIds = Array.isArray(pushBody.staleIds)
              ? new Set(pushBody.staleIds.map(function (g) { return String(g); }))
              : null;
            // The server rejects with [{gameId, reason}]; key retries by the
            // actual game id, not String(object) -> "[object Object]".
            const rejectedByGame = new Map();
            const rejectedRaw = pushBody.rejected;
            rejectedRaw.forEach(function (entry) {
              if (entry && typeof entry === 'object') {
                const gameId = entry.gameId === undefined || entry.gameId === null ? '' : String(entry.gameId);
                rejectedByGame.set(gameId, String(entry.reason || 'rejected'));
              } else {
                rejectedByGame.set(String(entry), 'rejected');
              }
            });
            const done = [];
            const retries = [];
            const metaRetries = [];
            const reasons = new Set();
            batchIds.forEach(function (gameId) {
              const e = q[gameId];
              const snapshot = { stars: e.stars, updatedAt: e.updatedAt, deviceId: e.deviceId };
              const reason = rejectedByGame.get(gameId);
              if (reason === undefined) {
                // A tombstone that tied the server row loses on deviceId in
                // the guarded upsert, so it is never written and would be
                // dropped here, leaving the server rating alive forever.
                // Retry the losing tombstones with a stamp that breaks the
                // tie: the named staleIds when the worker provides them, every
                // tombstone of a stale batch otherwise.
                const tombstoneStale = staleCount > 0 && snapshot.stars === 0 &&
                  (staleIds === null || staleIds.has(gameId));
                if (tombstoneStale) {
                  // Bounded like every other retry: without a cap an
                  // already-accepted tombstone that keeps losing the guard
                  // would loop forever.
                  const attempts = (Number(e.attempts) || 0) + 1;
                  if (attempts >= PUSH_MAX_ATTEMPTS) {
                    reasons.add('stale_tombstone');
                    retries.push({ gameId: gameId, entry: snapshot, patch: { attempts: attempts, dead: true, retryAt: null, lastError: 'stale_tombstone' } });
                    return;
                  }
                  const bumped = Math.max(
                    snapshot.updatedAt,
                    now(),
                    // Server rows carry the server's receive time, so a
                    // client clock behind the server loses every guard
                    // forever. Anchor on the push response's server clock:
                    // the row was received before this response, so its
                    // stamp cannot be ahead of it.
                    pushClock && Number.isFinite(pushClock.at) ? pushClock.at : 0
                  );
                  const retryAt = now() + entryBackoffMs(attempts);
                  if (!nextRetryAt || retryAt < nextRetryAt) nextRetryAt = retryAt;
                  retries.push({
                    gameId: gameId,
                    entry: snapshot,
                    patch: { updatedAt: bumped, attempts: attempts, retryAt: retryAt, lastError: 'stale_tombstone' },
                  });
                  // Carry the same stamp into the meta below: a winning
                  // retry must still match the meta for stampSyncedAt, or it
                  // leaves syncedAt null and requeueUnpushed re-creates a
                  // losing tombstone on the next enable.
                  metaRetries.push({ gameId: gameId, entry: snapshot, updatedAt: bumped });
                  return;
                }
                done.push({
                  gameId: gameId,
                  entry: snapshot,
                  metaUpdatedAt: reconciledPushUpdatedAt(snapshot.updatedAt, pushClock),
                });
                return;
              }
              reasons.add(reason);
              rejectionReasons.add(reason);
              const attempts = (Number(e.attempts) || 0) + 1;
              if (attempts >= PUSH_MAX_ATTEMPTS) {
                // Bounded retries: keep the entry (block-never-drop) but stop
                // pushing it; its reason stays recorded on the entry.
                retries.push({ gameId: gameId, entry: snapshot, patch: { attempts: attempts, dead: true, retryAt: null, lastError: reason } });
              } else {
                const retryAt = now() + entryBackoffMs(attempts);
                if (!nextRetryAt || retryAt < nextRetryAt) nextRetryAt = retryAt;
                retries.push({ gameId: gameId, entry: snapshot, patch: { attempts: attempts, retryAt: retryAt, lastError: reason } });
              }
            });
            if (retries.length) await store.updateQueueEntries(dev.account, retries);
            // Follow the retry stamp into the meta under the account lock.
            // The queue patch is compare-and-set, so only a retry that is
            // still the current entry may move the meta, and only while the
            // meta is still the one that tombstone came from.
            if (metaRetries.length && syncEpoch === epoch) {
              await store.withAccountLock(dev.account, async function () {
                const qNow = await store.getQueue(dev.account);
                for (const item of metaRetries) {
                  const cur = qNow[item.gameId];
                  if (!cur || cur.stars !== 0 || cur.updatedAt !== item.updatedAt) continue;
                  const metaNow = await store.getMeta(dev.account, item.gameId);
                  // A newer edit or pull-apply owns the meta now; never drag
                  // it forward to a stamp it did not choose.
                  if (!metaNow || metaNow.updatedAt !== item.entry.updatedAt) continue;
                  await store.setMeta(dev.account, item.gameId, {
                    updatedAt: item.updatedAt,
                    deviceId: metaNow.deviceId || item.entry.deviceId || null,
                    syncedAt: metaNow.syncedAt || null,
                  });
                }
              });
            }
            const removed = await store.removeQueueEntries(dev.account, done);
            // Stamp syncedAt for accepted entries whose meta still matches
            // the pushed snapshot: this is the discriminator the
            // post-migration re-queue sweep (requeueUnpushed) relies on to
            // avoid re-pushing on every pass. A newer local edit (meta
            // moved on, or a fresh queue entry queued) keeps syncedAt
            // null and stays queued for the next drain. Best-effort: if
            // sync is disabled mid-stamp the next sweep re-queues once
            // (an idempotent re-push of the same value).
            if (done.length && syncEpoch === epoch) {
              if (typeof store.stampSyncedAt === 'function') {
                // M5: one lock + one queue get + one get(keys) + one set
                // for the whole accepted batch (was ~3 round-trips/item).
                await store.withAccountLock(dev.account, function () {
                  return store.stampSyncedAt(dev.account, done);
                });
              } else {
                for (const item of done) {
                  if (syncEpoch !== epoch) break;
                  const gameId = item.gameId;
                  const entry = item.entry;
                  await store.withAccountLock(dev.account, async function () {
                    const metaNow = await store.getMeta(dev.account, gameId);
                    if (!metaNow || metaNow.updatedAt !== entry.updatedAt) return;
                    const qNow = await store.getQueue(dev.account);
                    const cur = qNow[gameId];
                    if (cur && cur.updatedAt === entry.updatedAt && cur.stars === entry.stars) return;
                    const stampedAt = Number.isFinite(item.metaUpdatedAt) && item.metaUpdatedAt > 0
                      ? item.metaUpdatedAt
                      : metaNow.updatedAt;
                    await store.setMeta(dev.account, gameId, {
                      updatedAt: stampedAt, deviceId: metaNow.deviceId || null, syncedAt: now(),
                    });
                  });
                }
              }
            }
            if (reasons.size) iterRejections = true;
            if (removed.removed > 0) pushedAny = true;
          }
          // Reset the push backoff only when the whole iteration was clean. A
          // single successful device must not wipe the counter another device's
          // whole-batch failure is about to escalate (that failure returns
          // inline after fail(), so the old per-device reset landed before it
          // and pinned the delay at the base interval).
          if (!iterRejections) attempts.push = 0;
          if (!pushedAny) break;
          // Dirty-flag re-drain: edits that arrived while pushing are queued.
          let remaining = false;
          for (const dev of devices) {
            const q = await store.getQueue(dev.account);
            const has = Object.keys(q).some(function (id) {
              const e = q[id];
              return e && !e.dead && (!e.retryAt || e.retryAt <= now());
            });
            if (has) { remaining = true; break; }
          }
          if (!remaining) break;
        }
        if (nextRetryAt) {
          scheduleRetry(Math.max(0, nextRetryAt - now()), 'push');
          // Durable shadow: if MV3 kills the SW before the in-memory timer
          // runs, the alarm still fires at (about) the same moment.
          ensureRetryAlarm(nextRetryAt, devices).catch(function (err) { return recordError(err, 'retry_alarm_failed'); });
        }
        let deadReasons = new Set();
        for (const dev of devices) {
          const q = await store.getQueue(dev.account);
          Object.keys(q).forEach(function (id) {
            const entry = q[id];
            if (entry && entry.dead) deadReasons.add(String(entry.lastError || 'rejected'));
          });
        }
        const rejectionError = rejectionReasons.size
          ? 'push_rejected: ' + Array.from(rejectionReasons).join(', ')
          : (deadReasons.size ? 'push_rejected: ' + Array.from(deadReasons).join(', ') : null);
        const existingError = (await store.getSettings()).lastError;
        let queueFullRemains = false;
        if (!revokedAccounts.size && !rejectionError && existingError === 'queue_full') {
          for (const dev of devices) {
            const result = await requeueUnpushed(dev.account);
            if (result && (result.reason === 'queue_full' || result.ok === false)) queueFullRemains = true;
          }
        }
        if (revokedAccounts.size) {
          // handleRevokedDevice already recorded the auth-owned
          // device_revoked. Do not fold the push rejection into that string:
          // clearRevokedError matches exact codes, so a combined
          // 'device_revoked; push_rejected: ...' was never cleared after a
          // later reconnect. The rejection stays on the queue entries and in
          // the debug log.
          if (rejectionError) {
            try { if (globalThis.QS2Debug) globalThis.QS2Debug.log('sync.push_rejected_after_revoke', { error: rejectionError }); } catch (_) {}
          }
        } else if (rejectionError) {
          await recordSubsystemError(rejectionError, 'push');
        } else if (existingError !== 'ratings_guard' && existingError !== 'device_revoked' && !queueFullRemains) {
          // The requeue sweep above proved the queue has room again, so a
          // queue_full the PULL recorded is resolved by this push success.
          await clearSubsystemError('push', existingError === 'queue_full' ? 'queue_full' : undefined);
        }
        if (revokedAccounts.size) {
          // handleRevokedDevice + refreshState left the engine unbound; do
          // not overwrite that with idle. The drain itself succeeded in the
          // degraded sense: nothing more can be pushed for those accounts.
          await refreshState();
        } else if (await store.getSession()) {
          // Mirror the session at completion: the in-loop checks only run
          // between iterations, so a flip during the FINAL push (sign-out or
          // account switch) must not be overwritten with a stale idle.
          setState(await deriveState());
        } else {
          setState('idle');
        }
        return { ok: true, revoked: revokedAccounts.size > 0 };
      } catch (err) {
        await failError(err, 'push');
        return { ok: false };
      } finally {
        draining = false;
        if (drainRequested) { drainRequested = false; scheduleDrain(0); }
      }
    }

    async function retry() {
      const settings = await store.getSettings();
      if (settings.storageMode !== 'sync') return;
      const pulled = await pull();
      if (pulled && pulled.ok === false) return pulled;
      await drain();
    }

    // Share-flag reconciliation (GET/PATCH /v1/me): the local checkbox is the
    // user's intent. A pending push (the toggle failed while offline) is
    // retried; otherwise the server value - possibly changed on another
    // device - is adopted, at most hourly: the pull alarm runs every minute
    // and each reconciliation is a signed request against the free tier.
    async function reconcileShare(dev) {
      if (!dev) return null;
      const settings = await store.getSettings();
      try {
        if (await store.getSharePushPending()) {
          const res = await signedRequest(dev, 'PATCH', '/v1/me', { shareEnabled: settings.shareEnabled });
          if (isRevokedAuth(res)) {
            await handleRevokedDevice(dev);
            return { revoked: true };
          }
          if (res.ok) {
            await store.setSharePushPending(false);
            await clearSubsystemError('share');
            return { ok: true };
          } else {
            const error = res.json && typeof res.json.error === 'string'
              ? res.json.error : (res.status ? 'http_' + res.status : 'share_reconcile_failed');
            await recordSubsystemError(error, 'share');
            return { error: error };
          }
        }
        const checkedAt = typeof store.getShareCheckedAt === 'function'
          ? await store.getShareCheckedAt() : 0;
        const elapsed = checkedAt ? now() - checkedAt : Infinity;
        // A future stamp counts as stale, like the retention checks.
        if (elapsed >= 0 && elapsed < SHARE_CHECK_INTERVAL_MS) return { ok: true, skipped: 'throttled' };
        // Stamped before the request: a failing server must not be retried on
        // every one-minute alarm either.
        if (typeof store.setShareCheckedAt === 'function') await store.setShareCheckedAt(now());
        const res = await signedRequest(dev, 'GET', '/v1/me');
        if (isRevokedAuth(res)) {
          await handleRevokedDevice(dev);
          return { revoked: true };
        }
        if (res.ok && res.json && typeof res.json.shareEnabled === 'boolean' &&
            res.json.shareEnabled !== settings.shareEnabled) {
          await store.updateSettings({ shareEnabled: res.json.shareEnabled });
        } else if (!res.ok) {
          const error = res.json && typeof res.json.error === 'string'
            ? res.json.error : (res.status ? 'http_' + res.status : 'share_reconcile_failed');
          await recordSubsystemError(error, 'share');
          return { error: error };
        }
        if (res.ok) await clearSubsystemError('share');
        return { ok: true };
      } catch (err) {
        await recordError(err, 'share_reconcile_failed', 'share');
        return { error: String(err && err.message || err || 'share_reconcile_failed') };
      }
    }

    async function handleAlarm(alarm) {
      if (!alarm) return;
      if (alarm.name === RETRY_ALARM) {
        // The durable alarm and the in-memory timer shadow the same retry:
        // whichever fires first must cancel the other or the cycle runs twice.
        if (retryTimerPull) { clearTimer(retryTimerPull); retryTimerPull = null; }
        if (retryTimerPush) { clearTimer(retryTimerPush); retryTimerPush = null; }
        // Local mode: retry() returns immediately, but leftover queue retryAt
        // entries would make ensureRetryAlarm re-arm this one-shot alarm every
        // second forever. Clear it instead of re-arming.
        const settings = await store.getSettings();
        if (settings.storageMode !== 'sync') { clearRetryAlarm(); return; }
        await retry();
        // Re-arm from whatever retryAt entries remain (drain already armed
        // the in-memory timer; this keeps the durable shadow in step).
        await ensureRetryAlarm();
        return;
      }
      if (alarm.name !== PULL_ALARM) return;
      // Reconciliation is a signed request like any other: only the binding
      // that drives sync may spend it. No session ever reported keeps the
      // legacy devices[0] target.
      const elig = await eligibleDevices();
      const session = elig.session;
      let shareResult = null;
      if (!session || session.signedIn) {
        if (elig.devices.length) shareResult = await reconcileShare(elig.devices[0]);
      }
      await pull();
      await drain();
      if (shareResult && shareResult.error) {
        // Record the share failure alone: folding the current error into its
        // code would unprotect queue_full and skip the requeue sweep.
        await recordSubsystemError(shareResult.error, 'share');
      }
    }

    // A session report re-arms the engine: the session decides which binding
    // drives sync, so every flip must re-evaluate the mode and re-kick the
    // loop. `activated` (the (signedIn, username) pair actually changed) is
    // the only trigger for an immediate pull - an unchanged re-report (e.g.
    // the Turbo-navigation refresh) just re-checks state and drains.
    async function onSessionChanged(activated) {
      const settings = await store.getSettings();
      if (settings.storageMode !== 'sync') return; // disabled: nothing to arm
      await refreshMode();
      scheduleDrain(0);
      const session = await store.getSession();
      if (activated && session && session.signedIn) {
        await pull().catch(function (err) { return recordError(err, 'pull_failed'); });
      }
    }

    /* ---------------- status ---------------- */

    async function status() {
      const settings = await store.getSettings();
      const devices = await store.listDevices();
      // v2.4.0 session-follow: the reported browser session plus the account
      // whose binding currently drives sync (display username). No session
      // ever reported -> legacy rule: the sole device's account, else null.
      // Signed out -> null. Signed in -> the session's account only while
      // that username still has a device binding.
      const elig = await eligibleDevices();
      const session = elig.session;
      let activeAccount = null;
      if (session) {
        if (session.signedIn && session.username && elig.devices.length) {
          activeAccount = elig.devices[0].username || elig.devices[0].account;
        }
      } else if (devices.length === 1) {
        activeAccount = devices[0].username || devices[0].account;
      }
      const active = await store.getActiveAccount();
      // The session account drives sync when reported, so the device-derived
      // fields (current marker, last pull time) describe THAT binding - the
      // stored active account may still point at another remembered account.
      // With no session the legacy selection is unchanged.
      let device = null;
      if (activeAccount) {
        device = devices.find(function (d) { return (d.username || d.account) === activeAccount; }) || null;
      }
      if (!device && active) device = devices.find(function (d) { return d.account === active; }) || null;
      if (!device && devices.length) device = devices[0];
      let queued = 0;
      for (const d of devices) queued += await store.queueSize(d.account);
      const lastPullAt = device ? await store.getLastPullAt(device.account) : settings.lastPullAt;
      // A started-but-unverified challenge survives popup close (it lives in
      // storage); expose it so the popup can rehydrate the wizard instead of
      // silently invalidating the token the user already pasted.
      const storedPending = await store.getPending();
      const keyStorage = identity.getKeyStorageKind ? identity.getKeyStorageKind() : null;
      return {
        state: state,
        mode: settings.storageMode,
        session: session,
        activeAccount: activeAccount,
        lastError: settings.lastError,
        lastPullAt: lastPullAt,
        queued: queued,
        // The options page reads queueDepth/queue/pending; `queued` alone
        // left the queue counter permanently at zero in the UI.
        queueDepth: queued,
        // The device list renders from this array;
        // without it the options page always showed "No devices bound."
        devices: devices.map(function (d) {
          return {
            deviceId: d.deviceId,
            // The account scope: the popup's Remembered list and the options
            // device labels (and per-device revoke) need it, not just a name.
            account: d.account,
            // The Backloggd account name and the user-chosen computer name are
            // separate fields on the device record; the options device list and
            // the popup read them explicitly so the computer-name input can be
            // prefilled and the account label stays the account name.
            username: d.username || '',
            computerName: d.name || '',
            name: d.username,
            createdAt: d.boundAt,
            userId: Number.isSafeInteger(Number(d.userId)) ? Number(d.userId) : null,
            publicId: d.publicId || null,
            current: Boolean(device && d.deviceId === device.deviceId),
          };
        }),
        device: device ? {
          account: device.account,
          username: device.username,
          deviceId: device.deviceId,
          serverUrl: device.serverUrl,
          boundAt: device.boundAt,
        } : null,
        pending: storedPending ? {
          token: storedPending.token,
          username: storedPending.username,
          expiresAt: storedPending.expiresAt,
        } : null,
        keyStorage: keyStorage,
        // The extractable-JWK fallback lives only in the dedicated IndexedDB
        // store now (chrome.storage.local persistence hard-fails without IDB);
        // the options page surfaces this as a reduced-assurance warning.
        keyStorageFallback: keyStorage === 'indexeddb-fallback',
      };
    }

    return {
      start: start,
      enableSync: enableSync,
      disableSync: disableSync,
      refreshMode: refreshMode,
      refreshState: refreshState,
      handleStorageChanged: handleStorageChanged,
      handleAlarm: handleAlarm,
      syncPullAlarm: syncPullAlarm,
      handleTabsChanged: handleTabsChanged,
      onSessionChanged: onSessionChanged,
      pull: pull,
      drain: drain,
      migrateIfNeeded: migrateIfNeeded,
      signedRequest: signedRequest,
      scheduleDrain: scheduleDrain,
      status: status,
      isNewer: isNewer,
      markEdited: markEdited,
      eligibleDevices: eligibleDevices,
      getState: function () { return state; },
    };
  }

  return {
    DEBOUNCE_MS: DEBOUNCE_MS,
    BACKOFF_BASE_MS: BACKOFF_BASE_MS,
    BACKOFF_MAX_MS: BACKOFF_MAX_MS,
    QUEUE_CAP: QUEUE_CAP,
    BATCH_MAX: BATCH_MAX,
    PUSH_MAX_ATTEMPTS: PUSH_MAX_ATTEMPTS,
    PULL_MAX_PAGES: PULL_MAX_PAGES,
    TOMBSTONE_RETENTION_MS: TOMBSTONE_RETENTION_MS,
    CLOCK_SKEW_MS: CLOCK_SKEW_MS,
    FULL_RECONCILE_INTERVAL_MS: FULL_RECONCILE_INTERVAL_MS,
    FULL_RECONCILE_MAX_LOCAL: FULL_RECONCILE_MAX_LOCAL,
    PULL_ALARM: PULL_ALARM,
    RETRY_ALARM: RETRY_ALARM,
    PULL_PERIOD_MINUTES: PULL_PERIOD_MINUTES,
    fetchJson: fetchJson,
    validStars: validStars,
    isNewer: isNewer,
    isSessionDevice: isSessionDevice,
    syncStateFor: syncStateFor,
    normalizeName: normalizeName,
    sessionIdentity: sessionIdentity,
    identityCompatibleIds: identityCompatibleIds,
    PROOF_READ_TTL_MS: PROOF_READ_TTL_MS,
    PROOF_DEVICE_TTL_MS: PROOF_DEVICE_TTL_MS,
    parseRetryAfter: parseRetryAfter,
    createEngine: createEngine,
  };
});
