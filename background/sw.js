// V2 service worker: top-level listeners and the options/status message
// router.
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
//   qs2_verifyPowComplete {token, carrier?, pow}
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
  const now = deps.now || function () { return Date.now(); };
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

  // The Backloggd origin the pre-poll reads. Anubis-free surface, no
  // credentials: the browser cookie jar is never involved.
  const BACKLOGGD_ORIGIN = 'https://backloggd.com';
  const TOKEN_RE = /^BQDQS-[0-9A-HJKMNP-TV-Z]{8}$/;

  const PROFILE_CACHE_POSITIVE_MS = 5 * 60 * 1000;
  const PROFILE_CACHE_NEGATIVE_MS = 60 * 1000;
  // A long-lived service worker could otherwise grow the cache without
  // bound while the user browses many profiles in one session.
  const PROFILE_CACHE_MAX = 200;
  const QUEUE_CAP = 5000;
  const profileCache = new Map();

  // FIFO-capped insert: Map iteration is insertion order, so the oldest
  // entry (cached or touched earliest) is evicted first. Re-setting an
  // existing key keeps its position - acceptable for a 5-minute TTL cache.
  function cachePut(key, value) {
    profileCache.set(key, value);
    if (profileCache.size > PROFILE_CACHE_MAX) {
      const oldest = profileCache.keys().next().value;
      profileCache.delete(oldest);
    }
  }
  // username (lowercased) -> { id, at } so a later lookup can use the
  // id-keyed cache entry before the request is made. Capped and short-lived:
  // a renamed user frees the name for a new owner, so the mapping is only
  // trusted briefly before it is revalidated by a real request.
  const PROFILE_IDS_MAX = PROFILE_CACHE_MAX;
  const PROFILE_ID_TTL_MS = 60 * 1000;
  const profileIds = new Map();
  function rememberProfileId(key, id) {
    profileIds.set(key, { id: id, at: now() });
    if (profileIds.size > PROFILE_IDS_MAX) {
      profileIds.delete(profileIds.keys().next().value);
    }
  }
  function trustedProfileId(key) {
    const entry = profileIds.get(key);
    if (!entry || now() - entry.at >= PROFILE_ID_TTL_MS) return null;
    return entry.id;
  }

  function http(serverUrl, path, opts) {
    return fetchJson(serverUrl, path, Object.assign({ fetchImpl: fetchImpl }, opts || {}));
  }

  function apiError(res, fallback) {
    if (res && res.json && typeof res.json.error === 'string') return res.json.error;
    if (res && res.status) return 'http_' + res.status;
    return fallback;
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
      const account = await store.getActiveAccount();
      const device = account ? await store.getDevice(account) : null;
      if (device) {
        const res = await engine.signedRequest(device, 'PATCH', '/v1/me', { shareEnabled: settings.shareEnabled });
        if (!res.ok) {
          // Remember the failed push: the next pull alarm re-pushes the
          // local value instead of adopting the server's stale one.
          await store.setSharePushPending(true);
          return { ok: false, error: apiError(res, 'share_push_failed') };
        }
        await store.setSharePushPending(false);
      }
    }
    return { ok: true, settings: settings };
  }

  async function getStatus() {
    const status = await engine.status();
    // Accounts holding local rating capture (bound or local-only) for the
    // options delete list; additive, so older pages ignore it.
    try {
      status.accountsWithData = await store.listAccountsWithData();
    } catch (_) {
      status.accountsWithData = [];
    }
    try { status.scopes = typeof store.listScopes === 'function' ? await store.listScopes() : []; }
    catch (_) { status.scopes = []; }
    try { status.parks = typeof store.listParked === 'function' ? await store.listParked() : []; }
    catch (_) { status.parks = []; }
    try { status.combineJournals = typeof store.listCombineJournals === 'function' ? await store.listCombineJournals() : []; }
    catch (_) { status.combineJournals = []; }
    return { ok: true, status: status };
  }

  async function checkSync() {
    // "Check sync status again": a real read-side check. engine.pull() fetches
    // the latest server state and self-guards (local mode, signed out, or
    // unbound all skip safely), so "Last synced" and the ratings reflect the
    // server; then return the fresh status exactly like qs2_getStatus does.
    try { await engine.pull(); } catch (_) { /* pull failures surface via status.lastError */ }
    return await getStatus();
  }

  async function startChallenge(msg) { dbg('connect.start', { username: msg && msg.username });
    const username = msg && msg.username;
    if (!identity.validateUsername(username)) return { ok: false, error: 'invalid_username' };
    const settings = await store.getSettings();
    const serverUrl = settings.serverUrl;
    const kp = await identity.getKeypair();
    // Reuse the existing device credential only when the registry guards
    // (alias + indexes + live device + freshness + no park/conflict) all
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
    const expiresAt = Number(res.json && res.json.expiresAt) || 0;
    // Under the pending lock: a concurrent bind/unbind must not interleave
    // with storing the new challenge (an old verify could clear it otherwise).
    await store.withPendingLock(function () {
      return store.setPending({
        token: token,
        username: username,
        deviceId: deviceId,
        serverUrl: serverUrl,
        expiresAt: expiresAt,
        createdAt: now(),
        deviceSource: reuseDecision && reuseDecision.reuse ? 'reuse' : 'fresh',
        reuseSid: reuseDecision && reuseDecision.reuse ? (reuseDecision.sid || null) : null,
        reuseUserId: reuseDecision && reuseDecision.reuse ? (reuseDecision.userId || null) : null,
        reuseReason: reuseDecision ? reuseDecision.reason : 'no_alias',
      });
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

  // The verify canonical is signed with the CHALLENGE keypair - the same
  // proof for /v1/verify and the /v1/verify-pow pair (release 2.3.0).
  async function signVerifyBody(token, pending) {
    const kp = await identity.getKeypair();
    const settings = await store.getSettings();
    const serverUrl = pending.serverUrl || settings.serverUrl;
    const canonical = identity.canonicalVerify({
      token: token,
      deviceId: pending.deviceId,
      serverOrigin: serverUrl,
    });
    const signature = await identity.signCanonical(kp.privateKey, canonical);
    return {
      base: { token: token, deviceId: pending.deviceId, signature: signature },
      serverUrl: serverUrl,
      settings: settings,
    };
  }

  // Post-bind housekeeping shared by every successful verify path: commit the
  // registry bind batch, apply the sharing preference, and arm sync.
  async function adoptBinding(verified, pending, settings) {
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
    // planBind/commitBind run inside the registry section (they take no lock),
    // while the park (which takes the registry lock itself) runs with only
    // the pending lock held, so the registry lock is never nested.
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
      let supersededParkedId = null;
      if (peek.superseded && peek.superseded.deviceId !== pending.deviceId) {
        // Park the slot occupant verbatim before its slot is reused; a failed
        // park aborts with no batch writes and keeps the pending challenge.
        let parked = null;
        try {
          parked = await store.parkDevice(peek.canonicalSid, 'superseded');
        } catch (_) {
          return { error: 'scope_batch_failed' };
        }
        if (!parked) return { error: 'scope_batch_failed' };
        supersededParkedId = peek.superseded.deviceId;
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
      return { sid: committed.sid, supersededParkedId: supersededParkedId };
    });
    if (claimed.error) return { ok: false, error: claimed.error };
    const account = claimed.sid;
    // Apply this install's sharing preference at bind time: the server
    // defaults to shared, and a user who turned sharing off before
    // connecting must not be shared until they say so. Best-effort - a
    // failed push is retried by the alarm reconciliation (pending flag).
    try {
      const shareRes = await engine.signedRequest(
        { account: account, deviceId: pending.deviceId, serverUrl: pending.serverUrl },
        'PATCH',
        '/v1/me',
        { shareEnabled: settings.shareEnabled },
      );
      await store.setSharePushPending(!shareRes.ok);
    } catch (_) {
      await store.setSharePushPending(true);
    }
    // Revoke a superseded slot occupant signed by the new device. Failure
    // keeps the park for boot/manual retry; the bind is already committed.
    if (claimed.supersededParkedId) {
      try {
        const res = await engine.signedRequest(
          { account: account, deviceId: pending.deviceId, serverUrl: pending.serverUrl },
          'DELETE',
          '/v1/devices/' + encodeURIComponent(claimed.supersededParkedId),
        );
        const alreadyDead = res && res.status === 401 && res.json &&
          (res.json.error === 'revoked_device' || res.json.error === 'unknown_device');
        if ((res && res.ok) || alreadyDead) {
          try { await store.removePark(claimed.supersededParkedId); } catch (_) { /* park stays */ }
        }
      } catch (_) { /* park stays for retry */ }
    }
    // A reconnect registers a fresh key under a new device id, and the server
    // lets any bound device of a user revoke another, so removals parked for
    // this identity - including the one whose signing key was lost - can now
    // be finished signed by the new device.
    await finishParksForIdentity(userId, pending.serverUrl,
      { account: account, deviceId: pending.deviceId, serverUrl: pending.serverUrl },
      claimed.supersededParkedId);
    // The disconnect banner describes the finished disconnect event; a fresh
    // bind supersedes it, so clear the stale failure and let the parks box
    // carry any removal that is still unfinished.
    const boundSettings = await store.getSettings();
    if (boundSettings && boundSettings.lastError === 'disconnect_revoke_failed') {
      await store.setLastError(null);
    }
    if (settings.storageMode === 'sync') await engine.enableSync();
    return { ok: true, username: username, userId: userId, account: account };
  }

  async function verify(msg) { dbg('connect.verify', {});
    const token = msg && typeof msg.token === 'string' ? msg.token.trim() : '';
    const gated = await loadPendingForVerify(token);
    if (gated.error) return { ok: false, error: gated.error };
    const pending = gated.pending;
    // carrier: 'bio' (default) or 'list_title' (release 2.3.0 Read A).
    const carrier = msg && msg.carrier === 'list_title' ? 'list_title' : undefined;
    const signed = await signVerifyBody(token, pending);
    const body = carrier
      ? Object.assign({}, signed.base, { carrier: carrier })
      : signed.base;
    const res = await http(signed.serverUrl, '/v1/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) return { ok: false, error: apiError(res, 'verify_failed') };
    const username = res.json && res.json.username;
    if (!identity.validateUsername(username)) return { ok: false, error: 'invalid_verify_response' };
    return adoptBinding(res.json, pending, signed.settings);
  }

  // Relayed Read B, step 1 (release 2.3.0): fetch the pinned target page,
  // receive the worker-issued Anubis challenge for the extension to solve.
  // The issued challenge is remembered so a solve cannot be driven with
  // arbitrary caller-chosen work, and only one solve runs at a time.
  let issuedPow = null;
  let powSolving = false;
  const POW_BINDING_TTL_MS = 5 * 60 * 1000;

  async function verifyPowBegin(msg) {
    const token = msg && typeof msg.token === 'string' ? msg.token.trim() : '';
    const gated = await loadPendingForVerify(token);
    if (gated.error) return { ok: false, error: gated.error };
    const carrier = msg && msg.carrier === 'list_title' ? 'list_title' : 'bio';
    const signed = await signVerifyBody(token, gated.pending);
    const res = await http(signed.serverUrl, '/v1/verify-pow/begin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({}, signed.base, { carrier: carrier })),
    });
    if (!res.ok) return { ok: false, error: apiError(res, 'pow_begin_failed'), retryAfterMs: res.retryAfterMs || 0 };
    const challenge = res.json && res.json.challenge;
    if (!challenge || typeof challenge.id !== 'string' || typeof challenge.randomData !== 'string') {
      return { ok: false, error: 'invalid_pow_challenge' };
    }
    const difficulty = Number(challenge.difficulty) || 0;
    issuedPow = {
      id: challenge.id,
      randomData: challenge.randomData,
      difficulty: difficulty,
      token: token,
      at: now(),
      solvedAt: 0,
      elapsedMs: 0,
    };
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
    if (!powApi) return { ok: false, error: 'pow_unavailable' };
    if (powSolving) return { ok: false, error: 'pow_busy' };
    const randomData = msg && typeof msg.randomData === 'string' ? msg.randomData : '';
    const difficulty = msg && Number(msg.difficulty);
    if (!randomData || randomData.length > 4096) return { ok: false, error: 'invalid_pow_challenge' };
    if (!Number.isFinite(difficulty) || difficulty < 1 || difficulty > 32) {
      return { ok: false, error: 'invalid_pow_challenge' };
    }
    // When a challenge was issued by verifyPowBegin, solve exactly that one:
    // the caller cannot pick an easier/harder input or burn CPU on arbitrary
    // data. A stale issue expires like the server-side challenge does.
    if (issuedPow) {
      if (now() - issuedPow.at > POW_BINDING_TTL_MS) {
        issuedPow = null;
      } else if (issuedPow.randomData !== randomData || issuedPow.difficulty !== difficulty) {
        return { ok: false, error: 'invalid_pow_challenge' };
      }
    }
    powSolving = true;
    try {
      const solved = await powApi.solve(randomData, difficulty);
      if (issuedPow && issuedPow.randomData === randomData) {
        issuedPow.solvedAt = now();
        issuedPow.elapsedMs = Math.max(1, issuedPow.solvedAt - issuedPow.at);
      }
      return { ok: true, nonce: solved.nonce, response: solved.response, hashes: solved.hashes };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) === 'pow_timeout' ? 'pow_timeout' : 'pow_failed' };
    } finally {
      powSolving = false;
    }
  }

  // Relayed Read B, step 3: redeem the solution server-side and bind.
  async function verifyPowComplete(msg) {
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
    // When this SW issued the challenge, only a solved one may be redeemed and
    // the elapsed time is the SW's measurement, not the caller's claim.
    let elapsedTimeMs = Number(pow.elapsedTimeMs) > 0 ? Math.floor(Number(pow.elapsedTimeMs)) : 1;
    if (issuedPow) {
      if (pow.id !== issuedPow.id) return { ok: false, error: 'invalid_pow' };
      if (!issuedPow.solvedAt) return { ok: false, error: 'invalid_pow' };
      elapsedTimeMs = Math.max(1, issuedPow.elapsedMs);
    }
    const carrier = msg && msg.carrier === 'list_title' ? 'list_title' : 'bio';
    const signed = await signVerifyBody(token, gated.pending);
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
      })),
    });
    if (!res.ok) return { ok: false, error: apiError(res, 'pow_complete_failed'), retryAfterMs: res.retryAfterMs || 0 };
    const username = res.json && res.json.username;
    if (!identity.validateUsername(username)) return { ok: false, error: 'invalid_verify_response' };
    if (issuedPow && issuedPow.id === pow.id) issuedPow = null;
    return adoptBinding(res.json, gated.pending, signed.settings);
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
      if (!res.ok) return { ok: true, visible: false, httpStatus: res.status };
      const html = await res.text();
      return { ok: true, visible: connectApi.listVisible(connectApi.parseTurboListMatches(html), token) };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  }

  // Target resolution for disconnect/revoke: proof (for the signed-in
  // session name) -> active_scope -> legacy active_account -> surfaced
  // error. The session NAME alone never selects a device.
  async function resolveProofTarget() {
    const session = await store.getSession();
    if (session && session.signedIn && session.username && typeof store.getProof === 'function') {
      let proof = null;
      try { proof = await store.getProof(session.username); } catch (_) { proof = null; }
      if (proof && Number.isSafeInteger(Number(proof.userId)) && Number(proof.userId) > 0) {
        if (typeof store.findDeviceByIdentity === 'function') {
          let found = null;
          try { found = await store.findDeviceByIdentity(proof); } catch (_) { found = null; }
          if (found && found.sid) return { account: found.sid, proof: proof };
        }
        const devices = await store.listDevices();
        const match = devices.filter(function (d) {
          return Number(d.userId) === Number(proof.userId) &&
            (!proof.publicId || !d.publicId || d.publicId === proof.publicId);
        })[0];
        if (match) return { account: match.account, proof: proof };
      }
    }
    if (typeof store.getActiveScope === 'function') {
      let sid = null;
      try { sid = await store.getActiveScope(); } catch (_) { sid = null; }
      if (sid) return { account: sid, proof: null };
    }
    const legacy = await store.getActiveAccount();
    if (legacy) return { account: legacy, proof: null };
    return { account: null, proof: null };
  }

  async function disconnect() {
    const resolved = await resolveProofTarget();
    let account = resolved.account;
    if (!account) return { ok: false, error: 'not_bound' };
    const device = await store.getDevice(account);
    let revokeFailed = false;
    let parkedId = null;
    if (device) {
      // Park verbatim BEFORE the slot is cleared: the park is the only
      // revocable handle if the revoke below fails or the SW dies.
      if (typeof store.parkDevice === 'function') {
        try {
          const park = await store.parkDevice(account, 'disconnect');
          if (park && device.deviceId) parkedId = device.deviceId;
        } catch (_) { /* clear+revoke proceeds; surfaced below if revoke fails */ }
      }
      try {
        const res = await engine.signedRequest(device, 'DELETE', '/v1/devices/' + encodeURIComponent(device.deviceId));
        const alreadyDead = res && res.status === 401 && res.json &&
          (res.json.error === 'revoked_device' || res.json.error === 'unknown_device');
        revokeFailed = !(res && res.ok) && !alreadyDead;
        if (!revokeFailed && parkedId && typeof store.removePark === 'function') {
          await store.removePark(parkedId).catch(function () {});
        }
      } catch (_) {
        revokeFailed = true;
      }
    }
    // Under the pending lock so an in-flight verify cannot adopt this binding
    // (or clear a newer challenge) after the disconnect clears it.
    await store.withPendingLock(async function () {
      if (typeof store.clearBindingLocal === 'function') {
        await store.clearBindingLocal(account);
      } else {
        if (account) await store.clearDevice(account);
      }
      // Legacy installs carry no active_scope, so clearBindingLocal leaves
      // the legacy pointer behind; clear it when it named this account.
      if ((await store.getActiveAccount()) === account) await store.setActiveAccount(null);
      await store.clearPending();
    });
    if (device && resolved.proof && typeof store.clearProof === 'function') {
      const uname = resolved.proof.username || device.username;
      if (uname) await store.clearProof(uname).catch(function () {});
    }
    if (revokeFailed) {
      await store.setLastError('disconnect_revoke_failed');
    }
    await engine.refreshMode();
    return { ok: true };
  }

  async function revokeDevice(msg) {
    const deviceId = msg && msg.deviceId;
    if (typeof deviceId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(deviceId)) {
      return { ok: false, error: 'invalid_device_id' };
    }
    // Resolve the signing device from the DEVICE ID being revoked, never from
    // a caller-supplied account: otherwise a compromised caller could ask
    // device A to revoke device B (and the local cleanup would target A).
    const devices = await store.listDevices();
    let device = devices.find(function (d) { return d.deviceId === deviceId; }) || null;
    let parked = null;
    if (!device && typeof store.listParked === 'function') {
      const parks = await store.listParked();
      parked = parks.find(function (pk) { return pk.deviceId === deviceId; }) || null;
      if (parked && parked.record) device = Object.assign({ account: parked.sid }, parked.record);
    }
    if (!device) return { ok: false, error: 'not_bound' };
    const account = device.account;
    // A parked device can only be revoked by a surviving same-identity
    // device on the same server (the parked keypair may be gone); a live
    // device signs its own revocation.
    let signer = device;
    if (parked) {
      signer = devices.filter(function (d) {
        return d.deviceId !== deviceId && Number(d.userId) === Number(device.userId) &&
          d.serverUrl === device.serverUrl;
      })[0] || null;
      if (!signer) return { ok: false, error: 'not_bound' };
    }
    const res = await engine.signedRequest(signer, 'DELETE', '/v1/devices/' + encodeURIComponent(deviceId));
    if (!res.ok) return { ok: false, error: apiError(res, 'revoke_failed') };
    if (parked) {
      await store.removePark(deviceId).catch(function () {});
    } else if (typeof store.clearBindingLocal === 'function') {
      await store.clearBindingLocal(account);
    } else {
      await store.clearDevice(account);
      if ((await store.getActiveAccount()) === account) await store.setActiveAccount(null);
    }
    // Clear the proof that matched this device's identity, if any name has one.
    if (device.username && typeof store.clearProof === 'function') {
      let proof = null;
      try { proof = await store.getProof(device.username); } catch (_) { proof = null; }
      if (proof && Number(proof.userId) === Number(device.userId) &&
          (!proof.publicId || !device.publicId || proof.publicId === device.publicId)) {
        await store.clearProof(device.username).catch(function () {});
      }
    }
    await engine.refreshMode();
    return { ok: true };
  }

  // Browser-only wipe of the local rating capture: no server call, no
  // revoke, no disconnect - the account stays connected and keeps syncing.
  // The store keeps the pull watermark, so deleted older ratings are not
  // re-fetched by the next incremental pull.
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
      return { target: 'u:' + (gPub || String(gUser)), reason: 'fork' };
    }
    if (!alias && !label && (gUser || gPub)) return { target: 'u:' + (gPub || String(gUser)), reason: 'fork' };
    if (alias && alias.sid) return { target: alias.sid, reason: 'local', entry: alias, conflict: true };
    if (label) return { target: encScope(label), reason: 'name-fallback' };
    return { target: await resolveLegacyTarget(), reason: 'local' };
  }

  async function writeAliasHintIfNew(group, target, entry) {
    if (!target || entry) return;
    const label = typeof group.account === 'string' && group.account ? group.account : null;
    if (!label || typeof store.getScopeByName !== 'function' || typeof store.set !== 'function') return;
    let existing = null;
    try { existing = await store.getScopeByName(label); } catch (_) { existing = null; }
    if (existing) return;
    let nk = null;
    try { nk = encodeURIComponent(label.toLowerCase()); } catch (_) { return; }
    const batch = {};
    batch['bgd_qs2_scope_' + nk] = {
      sid: target, userId: validExportUserId(group.userId),
      publicId: validExportPublicId(group.publicId), username: label, at: now(),
    };
    await store.set(batch);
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
        const local = await store.getMeta(target, gameId);
        if (!engine.isNewer(meta, local)) { skipped++; continue; }
        await store.apply(target, gameId, stars, meta);
        if (settings.storageMode === 'sync' && linked) {
          const queued = await store.upsertQueue(target, gameId, { stars: stars, updatedAt: updatedAt, deviceId: deviceId }, QUEUE_CAP);
          if (!queued.ok) await store.setLastError('queue_full');
        }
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
    const knownId = trustedProfileId(usernameKey);
    const lookupKey = knownId ? 'user:' + knownId : 'username:' + usernameKey;
    const cached = profileCache.get(lookupKey);
    if (cached && now() - cached.at < cached.ttl) {
      return { ok: true, ratings: cached.ratings, cached: true };
    }
    const account = await store.getActiveAccount();
    const device = account ? await store.getDevice(account) : null;
    const path = '/v1/users/' + encodeURIComponent(username) + '/ratings';
    // Bound installs use the signed read tier (higher server limits); only an
    // unbound install falls back to the anonymous lookup.
    let res;
    if (!device) {
      res = await http(settings.serverUrl, path, { method: 'GET' });
    } else {
      try {
        res = await engine.signedRequest(device, 'GET', path);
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
      // the stale binding so the engine stops retrying 401s.
      await store.clearDevice(account);
      const activeNow = await store.getActiveAccount();
      if (activeNow === account) await store.setActiveAccount(null);
      await engine.refreshMode();
      res = await http(settings.serverUrl, path, { method: 'GET' });
    } else if (device && (res.status === 401 || res.status === 429 || res.status === 0)) {
      // Signed-tier failures that say nothing about the binding (bad
      // signature, clock skew, rate limit, network error) keep the device:
      // a transient failure must never force a reconnect. Read anonymously
      // once so the page still shows what the public tier has.
      res = await http(settings.serverUrl, path, { method: 'GET' });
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
    cachePut(cacheKey, { at: now(), ttl: PROFILE_CACHE_POSITIVE_MS, ratings: ratings });
    return { ok: true, ratings: ratings, cached: false };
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
      const res = await http(settings.serverUrl, '/v1/users/' + encodeURIComponent(username) + '/ratings', { method: 'GET' });
      if (!res || res.status === 404 || !res.ok) return;
      const userId = res.json && Number(res.json.userId);
      if (!Number.isSafeInteger(userId) || userId <= 0) return;
      const publicId = res.json && typeof res.json.publicId === 'string' && res.json.publicId ? res.json.publicId : null;
      if (typeof store.setProof !== 'function') return;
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
    qs2_getStatus: true,
  };

  // Missing sender = an internal call (onInstalled) or a unit test; real
  // content scripts always carry sender.url (the page) and sender.tab.
  function isExtensionSender(sender) {
    if (!sender) return true;
    const runtimeId = chromeApi && chromeApi.runtime && chromeApi.runtime.id;
    if (runtimeId && sender.id && sender.id !== runtimeId) return false;
    const url = typeof sender.url === 'string' ? sender.url : '';
    if (url) return /^chrome-extension:\/\//.test(url);
    // No URL: an extension page has no tab, a content script always does.
    return !sender.tab;
  }

  async function previewCombine(msg) {
    const srcSid = msg && msg.srcSid; const dstSid = msg && msg.dstSid;
    if (typeof srcSid !== 'string' || !srcSid || typeof dstSid !== 'string' || !dstSid) {
      return { ok: false, error: 'combine_not_found' };
    }
    if (typeof store.previewCombine !== 'function') return { ok: false, error: 'combine_not_found' };
    const plan = await store.previewCombine(srcSid, dstSid);
    if (plan && plan.error) return { ok: false, error: plan.error };
    return { ok: true, plan: plan };
  }

  async function combineScopes(msg) {
    const srcSid = msg && msg.srcSid; const dstSid = msg && msg.dstSid;
    if (msg && msg.discard === true) {
      if (typeof srcSid !== 'string' || !srcSid || typeof store.discardCombine !== 'function') {
        return { ok: false, error: 'combine_not_found' };
      }
      const discarded = await store.discardCombine(srcSid);
      if (discarded && discarded.error) return { ok: false, error: discarded.error };
      return { ok: true, result: discarded };
    }
    if (msg && msg.resume === true) {
      if (typeof srcSid !== 'string' || !srcSid || typeof store.resumeCombine !== 'function') {
        return { ok: false, error: 'combine_not_found' };
      }
      engine.disableSync();
      try {
        const resumed = await store.resumeCombine(srcSid, {
          revokeParked: async function (parkRecord, signer) {
            const res = await engine.signedRequest(signer, 'DELETE', '/v1/devices/' + encodeURIComponent(parkRecord.deviceId));
            return !!(res && res.ok) || (res && res.status === 401 && res.json &&
              (res.json.error === 'revoked_device' || res.json.error === 'unknown_device'));
          },
        });
        if (resumed && resumed.error) return { ok: false, error: resumed.error };
        return { ok: true, result: resumed };
      } finally {
        await engine.refreshMode();
      }
    }
    if (typeof srcSid !== 'string' || !srcSid || typeof dstSid !== 'string' || !dstSid) {
      return { ok: false, error: 'combine_not_found' };
    }
    if (msg && msg.confirm !== true) return { ok: false, error: 'combine_plan_stale' };
    if (typeof store.previewCombine !== 'function' || typeof store.executeCombine !== 'function') {
      return { ok: false, error: 'combine_not_found' };
    }
    const plan = await store.previewCombine(srcSid, dstSid);
    if (plan && plan.error) return { ok: false, error: plan.error };
    engine.disableSync();
    try {
      const result = await store.withRegistryLock(function () {
        return store.executeCombine(plan, {
          revokeParked: async function (parkRecord, signer) {
            const res = await engine.signedRequest(signer, 'DELETE', '/v1/devices/' + encodeURIComponent(parkRecord.deviceId));
            return !!(res && res.ok) || (res && res.status === 401 && res.json &&
              (res.json.error === 'revoked_device' || res.json.error === 'unknown_device'));
          },
        });
      });
      return { ok: true, result: result };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err).indexOf('combine_') === 0 ? String(err.message) : 'combine_failed' };
    } finally {
      await engine.refreshMode();
    }
  }

  // Finish parked removals for one identity signed by a surviving device: the
  // server lets any bound device of a user revoke another, so after a
  // reconnect the fresh device completes removals the lost key never could.
  // Best-effort per park; a failure leaves the park for retry.
  async function finishParksForIdentity(userId, serverUrl, signer, skipDeviceId) {
    if (typeof store.listParked !== 'function') return;
    const parks = await store.listParked();
    for (let i = 0; i < (parks || []).length; i++) {
      const rec = (parks[i] && parks[i].record) || {};
      if (!rec.deviceId || rec.deviceId === skipDeviceId) continue;
      if (Number(rec.userId) !== Number(userId)) continue;
      if (rec.serverUrl && serverUrl && rec.serverUrl !== serverUrl) continue;
      try {
        const res = await engine.signedRequest(signer, 'DELETE',
          '/v1/devices/' + encodeURIComponent(rec.deviceId));
        const alreadyDead = res && res.status === 401 && res.json &&
          (res.json.error === 'revoked_device' || res.json.error === 'unknown_device');
        if ((res && res.ok) || alreadyDead) await store.removePark(rec.deviceId);
      } catch (_) { /* park stays for retry */ }
    }
  }

  // The disconnect banner describes one finished disconnect event; once no
  // removal is parked any more it would be a lie, so drop it with the last
  // park it was about.
  async function clearDisconnectBannerIfQuiet() {
    if (typeof store.listParked !== 'function') return;
    const parks = await store.listParked();
    if (parks && parks.length) return;
    const st = await store.getSettings();
    if (st && st.lastError === 'disconnect_revoke_failed') await store.setLastError(null);
  }

  async function retryParkedRevoke(msg) {
    const deviceId = msg && msg.deviceId;
    if (typeof deviceId !== 'string' || !deviceId || typeof store.listParked !== 'function') {
      return { ok: false, error: 'not_bound' };
    }
    const parks = await store.listParked();
    const park = parks.find(function (pk) { return pk.deviceId === deviceId; }) || null;
    if (!park || !park.record) return { ok: false, error: 'not_bound' };
    // A surviving device of the same identity can finish the removal even
    // when the parked device's own key is gone: the server lets any bound
    // device of a user revoke another. The parked record is the last resort.
    const devices = await store.listDevices();
    const signer = devices.filter(function (d) {
      return Number(d.userId) === Number(park.record.userId) &&
        d.serverUrl === park.record.serverUrl && d.deviceId !== deviceId;
    })[0] || park.record;
    const res = await engine.signedRequest(signer, 'DELETE', '/v1/devices/' + encodeURIComponent(deviceId));
    const alreadyDead = res && res.status === 401 && res.json &&
      (res.json.error === 'revoked_device' || res.json.error === 'unknown_device');
    if (!((res && res.ok) || alreadyDead)) {
      if (typeof store.updateParkAttempt === 'function') {
        await store.updateParkAttempt(deviceId, { lastError: apiError(res, 'revoke_failed') }).catch(function () {});
      }
      return { ok: false, error: apiError(res, 'revoke_failed') };
    }
    if (typeof store.removePark === 'function') await store.removePark(deviceId);
    await clearDisconnectBannerIfQuiet();
    return { ok: true };
  }

  async function forgetParked(msg) {
    const deviceId = msg && msg.deviceId;
    if (typeof deviceId !== 'string' || !deviceId || typeof store.removePark !== 'function') {
      return { ok: false, error: 'invalid_device_id' };
    }
    await store.removePark(deviceId);
    await clearDisconnectBannerIfQuiet();
    return { ok: true };
  }

  function dbg(event, data) {
    try { if (globalThis.QS2Debug) globalThis.QS2Debug.log(event, data); } catch (_) {}
  }
  async function getDebugLog() {
    const settings = await store.getSettings().catch(function () { return {}; });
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
    if (!isExtensionSender(sender) && !CONTENT_SCRIPT_TYPES[type]) {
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
        case 'qs2_getStatus': return await getStatus();
        case 'qs2_checkSync': return await checkSync();
        case 'bgd_qs2_session': return await sessionReport(msg, sender);
        case 'qs2_startChallenge': return await startChallenge(msg);
        case 'qs2_verify': return await verify(msg);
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
        case 'qs2_previewCombine': return await previewCombine(msg);
        case 'qs2_combineScopes': return await combineScopes(msg);
        case 'qs2_retryParkedRevoke': return await retryParkedRevoke(msg);
        case 'qs2_forgetParked': return await forgetParked(msg);
        case 'qs2_getDebugLog': return await getDebugLog();
        default: return { ok: false, error: 'unknown_type' };
      }
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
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
  importScripts('v2-debug.js', 'v2-store.js', 'v2-identity.js', 'v2-sync.js',
    'v2-pow.js', 'v2-connect.js');
  const store = QS2Store.createStore({ chrome: chrome });
  const identity = QS2Identity.createIdentity({ chrome: chrome });
  const engine = QS2Sync.createEngine({ store: store, identity: identity, chrome: chrome });
  let registryReady = Promise.resolve();
  const router = __QS2CreateRouter({
    store: store,
    identity: identity,
    engine: engine,
    chrome: chrome,
    fetchJson: QS2Sync.fetchJson,
    fetchImpl: (typeof fetch === 'function') ? fetch.bind(globalThis) : null,
    pow: QS2Pow,
    connect: QS2Connect,
    registryReady: function () { return registryReady; },
  });

  chrome.storage.onChanged.addListener(function (changes, areaName) {
    engine.handleStorageChanged(changes, areaName);
  });
  chrome.alarms.onAlarm.addListener(function (alarm) {
    engine.handleAlarm(alarm);
  });
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    router.handle(msg, sender).then(sendResponse, function (err) {
      sendResponse({ ok: false, error: String(err && err.message || err) });
    });
    return true; // async response
  });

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
  registryReady.then(function () { return engine.start(); }).catch(function () {});
  // Park retries after repair: complete revokes whose park survived a crash
  // or a failed disconnect. Best-effort only; never blocks engine start.
  async function retryParkedRevoke(park) {
    const record = park && park.record;
    if (!record || !record.deviceId) return;
    let signer = null;
    if (park.reason === 'disconnect') {
      signer = record;
    } else {
      // Superseded/combine parks are revoked by a surviving device of the
      // same identity bound on the park's server.
      const devices = await store.listDevices();
      signer = devices.filter(function (d) {
        return d.userId === record.userId && d.serverUrl === record.serverUrl &&
          d.deviceId !== record.deviceId;
      })[0] || null;
    }
    if (!signer) return;
    const res = await engine.signedRequest(
      signer, 'DELETE', '/v1/devices/' + encodeURIComponent(record.deviceId));
    const alreadyDead = res && res.status === 401 && res.json &&
      (res.json.error === 'revoked_device' || res.json.error === 'unknown_device');
    if ((res && res.ok) || alreadyDead) await store.removePark(record.deviceId);
  }
  registryReady.then(async function () {
    const parks = await store.listParked();
    const devices = await store.listDevices();
    (parks || []).forEach(function (park) {
      const rec = (park && park.record) || {};
      const survivor = devices.some(function (d) {
        return Number(d.userId) === Number(rec.userId) &&
          d.serverUrl === rec.serverUrl && d.deviceId !== park.deviceId;
      });
      // A key-drifted removal with no surviving device can never succeed by
      // retrying: the server holds a public key for this device id that this
      // browser's signing key no longer matches, so every attempt burns a
      // signed request and fails the same way. With a survivor the retry
      // signs with the survivor and can finish, so only the hopeless ones are
      // left for the user to reconnect or Forget.
      if (park && park.lastError === 'invalid_signature' && !survivor) return;
      retryParkedRevoke(park).catch(function () {});
    });
  }).catch(function () {});
}
