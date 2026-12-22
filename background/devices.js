// Device disconnect/revoke and cloud-account deletion.
//
// Removals are instantaneous: the local binding is cleared only after the
// server call succeeds. On failure the binding and row stay and lastError
// is set; nothing is queued for retry.
//
// Plain script (no bundler): QS2Devices in the service worker via
// importScripts, CommonJS under Node for the unit tests.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.QS2Devices = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  function createDevices(deps) {
    var d = deps || {};
    var store = d.store;
    var engine = d.engine;
    var apiError = d.apiError || function (res, fallback) {
      if (res && res.json && typeof res.json.error === 'string') return res.json.error;
      if (res && res.status) return 'http_' + res.status;
      return fallback;
    };
    async function setDeviceName(msg) {
      if (typeof store.setDeviceName !== 'function') return { ok: false, error: 'not_bound' };
      // The store's structured result is authoritative: {ok:true,name} when a
      // name was saved or cleared, {ok:false,error:'not_bound'} when there is
      // no device to name.
      return store.setDeviceName(msg && msg.name);
    }
    function alreadyDead(res) {
      return !!(res && res.status === 401 && res.json &&
        (res.json.error === 'revoked_device' || res.json.error === 'unknown_device'));
    }
    async function clearProofForDevice(device, knownProof) {
      if (!device || typeof store.clearProof !== 'function') return;
      const username = (knownProof && knownProof.username) || device.username;
      if (!username) return;
      const proof = knownProof || (typeof store.getProof === 'function' ? await store.getProof(username) : null);
      if (proof && Number(proof.userId) === Number(device.userId) &&
          (!proof.publicId || !device.publicId || proof.publicId === device.publicId)) {
        await store.clearProof(username);
      }
    }
    async function clearRevokedError() {
      const settings = await store.getSettings();
      const err = settings.lastError;
      // 'device_revoked; <reason>' is the legacy combined form an older sync
      // folded a push rejection into. Clear it too, so a disconnect clears a
      // stored combined error and not only the bare code.
      if (err === 'device_revoked' ||
          err === 'revoked_device' ||
          err === 'unknown_device' ||
          (typeof err === 'string' && err.indexOf('device_revoked;') === 0)) {
        await store.setLastError(null);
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
          const matches = devices.filter(function (d) {
            return Number(d.userId) === Number(proof.userId) &&
              (!proof.publicId || !d.publicId || d.publicId === proof.publicId);
          });
          if (matches.length === 1) return { account: matches[0].account, proof: proof };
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
      var resolved = await resolveProofTarget();
      var account = resolved.account;
      if (!account) return { ok: false, error: 'not_bound' };
      var device = await store.getDevice(account);
      if (!device) return { ok: false, error: 'not_bound' };
      var res = null;
      try { res = await engine.signedRequest(device, 'DELETE', '/v1/devices/' + encodeURIComponent(device.deviceId)); } catch (_) { res = null; }
      if (!((res && res.ok) || alreadyDead(res))) {
        var err = apiError(res, 'disconnect_revoke_failed');
        await store.setLastError(err);
        return { ok: false, error: err };
      }
      try {
        await store.withPendingLock(async function () {
          await clearProofForDevice(device, resolved.proof);
          if (typeof store.clearBindingLocal === 'function') await store.clearBindingLocal(account);
          else await store.clearDevice(account);
          if ((await store.getActiveAccount()) === account) await store.setActiveAccount(null);
          await store.clearPending();
        });
      } catch (_) {
        await store.setLastError('local_cleanup_failed');
        return { ok: false, error: 'local_cleanup_failed' };
      }
      await clearRevokedError();
      await engine.refreshMode();
      return { ok: true };
    }
    async function revokeDevice(msg) {
      var deviceId = msg && msg.deviceId;
      if (typeof deviceId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(deviceId)) return { ok: false, error: 'invalid_device_id' };
      var devices = await store.listDevices();
      var local = devices.find(function (x) { return x.deviceId === deviceId; }) || null;
      // The target can be a row the server knows but this browser does not hold
      // locally (the Computers list merges those in). Such a row is removed by
      // signing the DELETE with any local device of the same account; the local
      // binding is a different device and must stay.
      var account = local ? local.account : (msg && typeof msg.account === 'string' && msg.account ? msg.account : null);
      var signer = local || (account ? devices.find(function (x) { return (x.account || x.username) === account; }) || null : null);
      if (!signer) return { ok: false, error: 'not_bound' };
      var res;
      try { res = await engine.signedRequest(signer, 'DELETE', '/v1/devices/' + encodeURIComponent(deviceId)); } catch (_) { res = null; }
      if (!((res && res.ok) || alreadyDead(res))) {
        var err = apiError(res, 'revoke_failed');
        await store.setLastError(err);
        return { ok: false, error: err };
      }
      if (local) {
        var acc = local.account;
        try {
          await store.withPendingLock(async function () {
            await clearProofForDevice(local);
            if (typeof store.clearBindingLocal === 'function') await store.clearBindingLocal(acc);
            else await store.clearDevice(acc);
            if ((await store.getActiveAccount()) === acc) await store.setActiveAccount(null);
          });
        } catch (_) {
          await store.setLastError('local_cleanup_failed');
          return { ok: false, error: 'local_cleanup_failed' };
        }
      }
      await clearRevokedError();
      await engine.refreshMode();
      return { ok: true };
    }
    async function deleteCloudAccount(msg) {
      var account = msg && typeof msg.account === 'string' && msg.account ? msg.account : null;
      var proof = null;
      if (!account) { var r = await resolveProofTarget(); account = r.account; proof = r.proof; }
      if (!account) return { ok: false, error: 'not_bound' };
      var device = await store.getDevice(account);
      if (!device) return { ok: false, error: 'not_bound' };
      var res;
      try { res = await engine.signedRequest(device, 'DELETE', '/v1/account'); } catch (_) { res = null; }
      if (!(res && res.ok)) {
        var err = alreadyDead(res) ? 'device_already_revoked_rebind_to_delete_account' : apiError(res, 'delete_account_failed');
        await store.setLastError(err);
        return { ok: false, error: err };
      }
      try {
        await store.withPendingLock(async function () {
          await clearProofForDevice(device, proof);
          if (typeof store.clearBindingLocal === 'function') await store.clearBindingLocal(account);
          else await store.clearDevice(account);
          if ((await store.getActiveAccount()) === account) await store.setActiveAccount(null);
          await store.clearPending();
        });
      } catch (_) {
        await store.setLastError('local_cleanup_failed');
        return { ok: false, error: 'local_cleanup_failed' };
      }
      await clearRevokedError();
      await engine.refreshMode();
      return { ok: true };
    }
    return { resolveProofTarget: resolveProofTarget, disconnect: disconnect, revokeDevice: revokeDevice, deleteCloudAccount: deleteCloudAccount, setDeviceName: setDeviceName };
  }
  return { createDevices: createDevices };
});
