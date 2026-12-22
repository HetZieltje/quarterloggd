// Pure storage keys and key parsing (extracted verbatim from store.js).
//
// Every constant and builder/parser here is pure: no chrome.storage access,
// no closure state, no clock. store.js consumes this module (require under
// Node, root.QS2Keys in the worker, where importScripts loads this file
// BEFORE store.js) and re-exports the same names, so every storage key
// string and every store API stays byte-identical.
//
// Plain script (no bundler), following the connect.js UMD pattern.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.QS2Keys = api;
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
    // Legacy display fallback only; per-account lastpull_ keys drive sync.
    lastPullAt: 0,
    lastError: null,
    // The shipped default is the workers.dev origin; loopback is permitted for development.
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
    // A path (or query) would be prepended to every API path while the signed
    // canonical carries only the origin, so no signed request could verify.
    if (parsed.pathname !== '/' || parsed.search || parsed.hash) return false;
    if (isLoopbackHost(parsed.hostname)) {
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    }
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'qs-sync.qs-sync.workers.dev' || host.endsWith('.workers.dev');
  }
  function serverOriginOf(value) {
    try { return new URL(value).origin; } catch (_) { return null; }
  }
  function normalizeServerUrl(value) {
    const raw = String(value);
    // Keep the stored URL and the signed origin line in agreement even for a
    // value written before the allowlist required a bare origin.
    try {
      const parsed = new URL(raw);
      if (parsed.origin && parsed.origin !== 'null') return parsed.origin;
    } catch (_) { /* not an absolute URL: fall back to the trailing-slash strip */ }
    return raw.replace(/\/+$/, '');
  }

  function normalizeSettings(raw) {
    const s = Object.assign({}, DEFAULT_SETTINGS);
    if (!raw || typeof raw !== 'object') return s;
    if (raw.storageMode === 'sync' || raw.storageMode === 'local') s.storageMode = raw.storageMode;
    if (typeof raw.showOthers === 'boolean') s.showOthers = raw.showOthers;
    if (typeof raw.shareEnabled === 'boolean') s.shareEnabled = raw.shareEnabled;
    if (typeof raw.verboseDebug === 'boolean') s.verboseDebug = raw.verboseDebug;
    // Keep the legacy display fallback for rollback compatibility. Sync
    // watermarks are stored per account and never read from this setting.
    if (Number.isFinite(raw.lastPullAt) && raw.lastPullAt > 0) s.lastPullAt = raw.lastPullAt;
    if (raw.lastError === null || typeof raw.lastError === 'string') s.lastError = raw.lastError;
    if (isAllowedServerUrl(raw.serverUrl)) {
      s.serverUrl = normalizeServerUrl(raw.serverUrl);
    }
    return s;
  }

  // Capture key shapes (content/own-profile.js): the account scope is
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
  function invalidQueueKey(account) { return PREFIX + 'invalid_queue_' + account; }
  function devKey(account) { return PREFIX + 'dev_' + account; }
  function migratedKey(account) { return PREFIX + 'migrated_' + account; }
  function applyKey(account) { return PREFIX + 'apply_' + account; }
  function lastPullKey(account) { return PREFIX + 'lastpull_' + account; }
  function siteUserIdKey(account) { return PREFIX + 'siteuid_' + account; }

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
  // The server retains tombstones at least this long; a device that has not
  // pulled since then must ignore `since=` so it cannot miss deletes.
  const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
  // Reserved for tests and legacy merge cleanup; production no longer schedules combine GC.
  const COMBINE_GC_MS = 24 * 60 * 60 * 1000;
  const ACTIVE_SCOPE_KEY = PREFIX + 'active_scope';
  // Deliberately outside the scope_ namespace: inside it, a user named "boot"
  // would share a key with this marker and the two would overwrite each other.
  const SCOPE_BOOT_KEY = PREFIX + 'registry_boot';
  // Last time the share flag was reconciled with /v1/me: the pull alarm runs
  // every minute, and the reconciliation must not spend a signed request on
  // every fire.
  const SHARE_CHECK_KEY = PREFIX + 'share_checked';
  const SCOPE_PREFIX = PREFIX + 'scope_';
  const UID_PREFIX = PREFIX + 'uid_';
  const PUB_PREFIX = PREFIX + 'pub_';
  const PROOF_PREFIX = PREFIX + 'proof_';
  /* ---------------- legacy cleanup keys; repair may delete, never write ---------------- */
  const COMBINE_PLAN_KEY = PREFIX + 'combine_plan';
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
  // A sid is a bare encoded name (never contains ':') or a fork:
  // 'u:<identity>' (legacy, still accepted so stored keys keep parsing),
  // 'u:pub:<publicId>' or 'u:uid:<userId>'. The namespaced forms keep a
  // numeric publicId from colliding with another user's userId.
  function isValidSid(sid) {
    if (typeof sid !== 'string' || !sid || sid.length > 160) return false;
    if (sid.indexOf('/') !== -1 || /[\x00-\x1f\x7f]/.test(sid)) return false;
    return sid.indexOf(':') === -1 ||
      /^u:(?:[A-Za-z0-9_-]+|pub:[A-Za-z0-9_-]{1,64}|uid:\d+)$/.test(sid);
  }
  function forkSid(userId, publicId) {
    const p = validPublicId(publicId);
    if (p) return 'u:pub:' + p;
    const u = validUserId(userId);
    return u ? 'u:uid:' + u : null;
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
  // Legacy cleanup builders only; current registry code never creates these.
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
    // Always return an encoded lowercase key, even for a malformed percent
    // sequence (treated as already-bare), so it stays consistent with the
    // nameKey() keys the rest of the registry uses.
    return encodeURIComponent(displayNameFor(account).toLowerCase());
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
      [PREFIX + 'invalid_queue_', 'invalid_queue'],
      [PREFIX + 'dev_', 'dev'],
      [PREFIX + 'migrated_', 'migrated'],
      [PREFIX + 'apply_', 'apply'],
      [PREFIX + 'lastpull_', 'lastpull'],
      [PREFIX + 'siteuid_', 'siteuid'],
    ];
    for (let i = 0; i < whole.length; i++) {
      rest = restOf(whole[i][0]);
      if (rest !== null) return rest ? { family: whole[i][1], account: rest } : null;
    }
    return null;
  }


  return {
    PREFIX: PREFIX,
    SETTINGS_KEY: SETTINGS_KEY,
    PENDING_KEY: PENDING_KEY,
    ACTIVE_KEY: ACTIVE_KEY,
    SESSION_KEY: SESSION_KEY,
    SHARE_PUSH_PENDING_KEY: SHARE_PUSH_PENDING_KEY,
    LEGACY_BIO_MARKER_KEY: LEGACY_BIO_MARKER_KEY,
    DEFAULT_SERVER_URL: DEFAULT_SERVER_URL,
    ECHO_TTL_MS: ECHO_TTL_MS,
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    isLoopbackHost: isLoopbackHost,
    isAllowedServerUrl: isAllowedServerUrl,
    serverOriginOf: serverOriginOf,
    normalizeServerUrl: normalizeServerUrl,
    normalizeSettings: normalizeSettings,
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
    TOMBSTONE_RETENTION_MS: TOMBSTONE_RETENTION_MS,
    COMBINE_GC_MS: COMBINE_GC_MS,
    ACTIVE_SCOPE_KEY: ACTIVE_SCOPE_KEY,
    SCOPE_BOOT_KEY: SCOPE_BOOT_KEY,
    SHARE_CHECK_KEY: SHARE_CHECK_KEY,
    COMBINE_PLAN_KEY: COMBINE_PLAN_KEY,
    SCOPE_PREFIX: SCOPE_PREFIX,
    UID_PREFIX: UID_PREFIX,
    PUB_PREFIX: PUB_PREFIX,
    PROOF_PREFIX: PROOF_PREFIX,
    RETIRED_PREFIX: RETIRED_PREFIX,
    MERGE_PREFIX: MERGE_PREFIX,
    nameKey: nameKey,
    validUserId: validUserId,
    validPublicId: validPublicId,
    isValidSid: isValidSid,
    forkSid: forkSid,
    identityOf: identityOf,
    publicIdsCompatible: publicIdsCompatible,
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
    displayNameFor: displayNameFor,
    parseLogKey: parseLogKey,
    parseAccountKey: parseAccountKey,
  };
});
