// V2 service worker: top-level listeners and the options/status message
// router.
//
// The router protocol is binding for the options page (built by another agent):
//   qs2_getSettings, qs2_setSettings {patch}, qs2_getStatus,
//   qs2_startChallenge {username}, qs2_verify {token, carrier?},
//   qs2_disconnect, qs2_revokeDevice {deviceId}, qs2_export, qs2_import {text},
//   qs2_deleteAllRatings, qs2_deleteAccountRatings {account},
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
    return { ok: true, status: status };
  }

  async function startChallenge(msg) {
    const username = msg && msg.username;
    if (!identity.validateUsername(username)) return { ok: false, error: 'invalid_username' };
    const settings = await store.getSettings();
    const serverUrl = settings.serverUrl;
    const kp = await identity.getKeypair();
    const deviceId = identity.newDeviceId();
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
    if (settings.storageMode === 'sync') await engine.enableSync();
    return { ok: true, username: username, userId: userId, account: account };
  }

  async function verify(msg) {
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

  async function disconnect() {
    const active = await store.getActiveAccount();
    let account = active;
    // v2.4.0 session-follow: the options Disconnect button is gated on the
    // account whose binding drives sync - the reported session's account - so
    // clear THAT binding, not a stale active pointer to another remembered
    // account. No session reported keeps the legacy active-account target.
    const session = await store.getSession();
    if (session && session.signedIn && session.username) {
      const devices = await store.listDevices();
      let encoded = null;
      try { encoded = encodeURIComponent(session.username); } catch (_) { /* no match */ }
      const match = devices.find(function (d) {
        return d.username === session.username || (encoded !== null && d.account === encoded);
      });
      if (match) account = match.account;
    }
    const device = account ? await store.getDevice(account) : null;
    let revokeFailed = false;
    if (device) {
      // Best effort: revoke this device server-side too, but a local
      // disconnect must still succeed when the server is unreachable.
      try {
        const res = await engine.signedRequest(device, 'DELETE', '/v1/devices/' + encodeURIComponent(device.deviceId));
        // A 401 revoked/unknown means the credential is already dead.
        const alreadyDead = res && res.status === 401 && res.json &&
          (res.json.error === 'revoked_device' || res.json.error === 'unknown_device');
        revokeFailed = !(res && res.ok) && !alreadyDead;
      } catch (_) {
        revokeFailed = true;
      }
    }
    // Under the pending lock so an in-flight verify cannot adopt this binding
    // (or clear a newer challenge) after the disconnect clears it.
    await store.withPendingLock(async function () {
      if (account) await store.clearDevice(account);
      if (active === account) await store.setActiveAccount(null);
      await store.clearPending();
    });
    if (revokeFailed) {
      // The local disconnect still happened, but the server-side credential is
      // live: surface that instead of silently claiming a full disconnect.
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
    const device = devices.find(function (d) { return d.deviceId === deviceId; }) || null;
    if (!device) return { ok: false, error: 'not_bound' };
    const account = device.account;
    const res = await engine.signedRequest(device, 'DELETE', '/v1/devices/' + encodeURIComponent(deviceId));
    if (!res.ok) return { ok: false, error: apiError(res, 'revoke_failed') };
    await store.clearDevice(account);
    if ((await store.getActiveAccount()) === account) await store.setActiveAccount(null);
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

  async function exportRatings() {
    // Export works in every storage mode (architecture section 6.2): every
    // known account (bound devices plus unscoped V1 entries) merged LWW
    // per game, regardless of which account is active. A bound active
    // account no longer narrows the export to itself - every scope that
    // has stars on this install is collected.
    const account = await store.getActiveAccount();
    const accounts = [];
    const all = await store.get(null);
    Object.keys(all).forEach(function (k) {
      const parsed = store.parseStarsKey(k);
      if (!parsed) return;
      if (accounts.indexOf(parsed.account) === -1) accounts.push(parsed.account);
    });
    const best = new Map();
    let skippedNoTimestamp = 0;
    for (const acct of accounts) {
      const stars = await store.listStars(acct);
      for (const gameId of Object.keys(stars)) {
        const value = Number(stars[gameId]);
        if (!Number.isFinite(value) || value <= 0 || value > 5) continue;
        const meta = await store.getMeta(acct, gameId);
        const updatedAt = meta && Number.isFinite(meta.updatedAt) && meta.updatedAt > 0
          ? meta.updatedAt
          : 0;
        if (updatedAt <= 0) {
          // Without a provenance stamp the server and stricter importers
          // reject the record; exporting a fabricated 0 would bake the
          // problem into the file. Surface the skip instead.
          skippedNoTimestamp++;
          continue;
        }
        const prev = best.get(gameId);
        if (!prev || updatedAt > prev.updatedAt) {
          best.set(gameId, { gameId: gameId, stars: value, updatedAt: updatedAt });
        }
      }
    }
    const ratings = Array.from(best.values());
    const device = account ? await store.getDevice(account) : null;
    const extensionVersion = chromeApi && chromeApi.runtime && chromeApi.runtime.getManifest
      ? chromeApi.runtime.getManifest().version
      : null;
    const data = {
      format: 'bgd-qs-ratings',
      version: 1,
      exportedAt: now(),
      exportedBy: device ? device.username : null,
      extensionVersion: extensionVersion,
      ratings: ratings,
    };
    // v2-e2e finding (stub): the options page reads response.text / response.ratings
    // (see options.js), not {data,json} - expose both shapes.
    const json = JSON.stringify(data, null, 2);
    return { ok: true, data: data, json: json, text: json, ratings: ratings, skippedNoTimestamp: skippedNoTimestamp };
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

  async function importRatings(msg) {
    const text = msg && msg.text;
    if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'invalid_import' };
    let data = null;
    try { data = JSON.parse(text); } catch (_) { return { ok: false, error: 'invalid_json' }; }
    if (!data || data.format !== 'bgd-qs-ratings' || data.version !== 1 || !Array.isArray(data.ratings)) {
      return { ok: false, error: 'invalid_format' };
    }
    // Import works without a bound account too (local mode): unscoped V1
    // stars are the target then. Values imported in local mode are pushed
    // later by the pull's re-queue path once sync is enabled again.
    const account = (await store.getActiveAccount()) || '';
    const device = account ? await store.getDevice(account) : null;
    const deviceId = device ? device.deviceId : 'import';
    const settings = await store.getSettings();
    let imported = 0;
    let skipped = 0;
    for (const rec of data.ratings) {
      const gameId = rec && rec.gameId !== undefined && rec.gameId !== null ? String(rec.gameId) : '';
      const stars = rec ? validImportStars(rec.stars) : null;
      const rawAt = rec ? Number(rec.updatedAt) : NaN;
      // updatedAt must be a positive stamp: the server rejects 0, so
      // accepting it here would create a queue entry that can never push.
      if (!/^\d{1,12}$/.test(gameId) || stars === null || !Number.isFinite(rawAt) || rawAt <= 0) {
        skipped++;
        continue;
      }
      // Import honors updatedAt (LWW) so it can never fabricate a timestamp
      // that clobbers a newer local value.
      const updatedAt = Math.min(rawAt, now());
      const meta = { updatedAt: updatedAt, deviceId: deviceId, syncedAt: null };
      const local = await store.getMeta(account, gameId);
      if (!engine.isNewer(meta, local)) { skipped++; continue; }
      await store.apply(account, gameId, stars, meta);
      if (settings.storageMode === 'sync') {
        const queued = await store.upsertQueue(account, gameId, { stars: stars, updatedAt: updatedAt, deviceId: deviceId }, QUEUE_CAP);
        if (!queued.ok) await store.setLastError('queue_full');
      }
      imported++;
    }
    if (imported) engine.scheduleDrain(0);
    return { ok: true, imported: imported, skipped: skipped };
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

  async function sessionReport(msg, sender) {
    if (!sender || !sender.tab) return { ok: false, error: 'invalid_sender' };
    const signedIn = !!(msg && msg.signedIn === true);
    const raw = msg && typeof msg.username === 'string' ? msg.username : '';
    const username = signedIn && SESSION_USERNAME_RE.test(raw) ? raw : null;
    const prev = await store.getSession();
    await store.setSession({ username: username, signedIn: signedIn, at: now() });
    const changed = !prev || prev.signedIn !== signedIn ||
      (prev.username || null) !== (username || null);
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

  async function handle(msg, sender) {
    const type = msg && msg.type;
    if (!isExtensionSender(sender) && !CONTENT_SCRIPT_TYPES[type]) {
      return { ok: false, error: 'invalid_sender' };
    }
    // Never dispatch against a half-built registry: adoption/repair settles
    // first (fail-open - a failed repair still dispatches on legacy keys).
    await whenRegistryReady();
    try {
      switch (type) {
        case 'qs2_getSettings': return await getSettings();
        case 'qs2_setSettings': return await setSettings(msg);
        case 'qs2_getStatus': return await getStatus();
        case 'bgd_qs2_session': return await sessionReport(msg, sender);
        case 'qs2_startChallenge': return await startChallenge(msg);
        case 'qs2_verify': return await verify(msg);
        case 'qs2_disconnect': return await disconnect();
        case 'qs2_revokeDevice': return await revokeDevice(msg);
        case 'qs2_deleteAllRatings': return await deleteAllRatings();
        case 'qs2_deleteAccountRatings': return await deleteAccountRatings(msg);
        case 'qs2_export': return await exportRatings();
        case 'qs2_import': return await importRatings(msg);
        case 'qs2_getProfileRatings': return await getProfileRatings(msg);
        case 'qs2_pollList': return await pollList(msg);
        case 'qs2_verifyPowBegin': return await verifyPowBegin(msg);
        case 'qs2_verifyPowSolve': return await verifyPowSolve(msg);
        case 'qs2_verifyPowComplete': return await verifyPowComplete(msg);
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
  importScripts('v2-store.js', 'v2-identity.js', 'v2-sync.js',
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
  registryReady.then(function () { return store.listParked(); }).then(function (parks) {
    (parks || []).forEach(function (park) {
      retryParkedRevoke(park).catch(function () {});
    });
  }).catch(function () {});
}
