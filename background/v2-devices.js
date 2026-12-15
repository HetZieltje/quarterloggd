// V2 device disconnect/revoke and parked-removal retries.
//
// Moved out of sw.js verbatim in behavior: every storage call, signed
// DELETE and error string is the router's original. Parked removals (a
// device record parked before its slot was cleared) are finished by a
// surviving same-identity device when the parked key can no longer sign;
// pickRemovalSigner is the one place that picks that survivor.
//
// Plain script (no bundler): QS2Devices in the service worker via
// importScripts, CommonJS under Node for the unit tests. Dependencies
// arrive through createDevices(deps) exactly as v2-connect.js receives
// its poll/verify callbacks through createConnect(deps).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.QS2Devices = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // The surviving device allowed to sign a parked device's removal: same
  // userId and serverUrl as the parked record, and not the parked device
  // itself. Returns null when no survivor exists (the caller then falls
  // back to the parked record, or skips the retry). A park is the store's
  // listParked() row ({deviceId, record}); a bare record is also accepted
  // because revokeDevice resolves its device record the same way.
  function pickRemovalSigner(park, devices) {
    if (!park || !Array.isArray(devices)) return null;
    const record = park.record || park;
    const parkedId = park.deviceId || record.deviceId;
    return devices.filter(function (d) {
      return Number(d.userId) === Number(record.userId) &&
        d.serverUrl === record.serverUrl && d.deviceId !== parkedId;
    })[0] || null;
  }

  /**
   * Build the device handlers bound to one store/engine pair.
   *
   * deps:
   *   store        QS2Store instance (same reference the router uses)
   *   engine       QS2Sync engine instance (same reference the router uses)
   *   apiError(res, fallback)  optional; the router's helper, reimplemented
   *                identically here when not supplied (boot creates its own
   *                handler set without a router at hand)
   */
  function createDevices(deps) {
    var d = deps || {};
    var store = d.store;
    var engine = d.engine;
    var apiError = d.apiError || function (res, fallback) {
      if (res && res.json && typeof res.json.error === 'string') return res.json.error;
      if (res && res.status) return 'http_' + res.status;
      return fallback;
    };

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
        signer = pickRemovalSigner(parked, devices);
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
      const signer = pickRemovalSigner(park, devices) || park.record;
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

    async function retryParkedAtBoot(park) {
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

    // Boot retry loop: after registry repair, retry every park that survived
    // a crash or a failed disconnect. Best-effort only; never blocks engine
    // start (the caller chains it off registryReady without awaiting it into
    // the engine start).
    async function retryParkedOnBoot() {
      const parks = await store.listParked();
      const devices = await store.listDevices();
      (parks || []).forEach(function (park) {
        // A key-drifted removal with no surviving device can never succeed by
        // retrying: the server holds a public key for this device id that this
        // browser's signing key no longer matches, so every attempt burns a
        // signed request and fails the same way. With a survivor the retry
        // signs with the survivor and can finish, so only the hopeless ones are
        // left for the user to reconnect or Forget.
        if (park && park.lastError === 'invalid_signature' && !pickRemovalSigner(park, devices)) return;
        retryParkedAtBoot(park).catch(function () {});
      });
    }

    return {
      pickRemovalSigner: pickRemovalSigner,
      resolveProofTarget: resolveProofTarget,
      disconnect: disconnect,
      revokeDevice: revokeDevice,
      finishParksForIdentity: finishParksForIdentity,
      clearDisconnectBannerIfQuiet: clearDisconnectBannerIfQuiet,
      retryParkedRevoke: retryParkedRevoke,
      forgetParked: forgetParked,
      retryParkedAtBoot: retryParkedAtBoot,
      retryParkedOnBoot: retryParkedOnBoot,
    };
  }

  return {
    pickRemovalSigner: pickRemovalSigner,
    createDevices: createDevices,
  };
});
