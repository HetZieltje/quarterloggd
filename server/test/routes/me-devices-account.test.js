// Route tests: GET/PATCH /v1/me, DELETE /v1/devices/{id}, DELETE /v1/account
// (ARCHITECTURE.md 5.1 recovery/rotation, 5.3, 5.4, 7).
import { describe, it, expect, beforeEach } from 'vitest';

import {
  testEnv,
  signedFetch,
  bindDevice,
  nextDeviceId,
  nextUsername,
  adminReset,
  resetRateCounters,
  freshToken,
} from './helpers/client.js';

beforeEach(async () => {
  await adminReset();
  await resetRateCounters();
});

async function makeUser(username = nextUsername('me')) {
  const bound = await bindDevice({ username });
  expect(bound.verifyResponse.status).toBe(200);
  return bound;
}

describe('GET/PATCH /v1/me', () => {
  it('GET returns the owner profile and device list', async () => {
    const bound = await makeUser();
    const res = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.userId).toBe(bound.userId);
    expect(data.shareEnabled).toBe(true);
    expect(data.devices).toHaveLength(1);
    expect(data.devices[0].deviceId).toBe(bound.deviceId);
    expect(data.devices[0].revokedAt).toBeNull();
    expect(data.devices[0].createdAt).toBeGreaterThan(0);
  });

  it('GET lists every device of the user including revoked ones', async () => {
    const bound = await makeUser();
    // Second device for the SAME user (same keypair reused here).
    const second = await bindDevice({
      username: (await testEnv.DB.prepare('SELECT username FROM users WHERE id = ?').bind(bound.userId).first()).username,
      deviceId: nextDeviceId('me2'),
      keyPair: bound.keyPair,
    });
    expect(second.verifyResponse.status).toBe(200);

    await signedFetch({
      method: 'DELETE',
      pathAndQuery: `/v1/devices/${second.deviceId}`,
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });

    const res = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    const data = await res.json();
    expect(data.devices).toHaveLength(2);
    const revoked = data.devices.find((d) => d.deviceId === second.deviceId);
    expect(revoked.revokedAt).toBeGreaterThan(0);
  });

  it('PATCH toggles shareEnabled and persists it', async () => {
    const bound = await makeUser();
    const off = await signedFetch({
      method: 'PATCH',
      pathAndQuery: '/v1/me',
      body: { shareEnabled: false },
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ shareEnabled: false });

    const user = await testEnv.DB
      .prepare('SELECT share_enabled FROM users WHERE id = ?')
      .bind(bound.userId)
      .first();
    expect(user.share_enabled).toBe(0);

    const on = await signedFetch({
      method: 'PATCH',
      pathAndQuery: '/v1/me',
      body: { shareEnabled: true },
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(await on.json()).toEqual({ shareEnabled: true });
  });

  it('PATCH rejects non-boolean shareEnabled', async () => {
    const bound = await makeUser();
    for (const bad of ['true', 1, 0, null, {}]) {
      const res = await signedFetch({
        method: 'PATCH',
        pathAndQuery: '/v1/me',
        body: { shareEnabled: bad },
        deviceId: bound.deviceId,
        keyPair: bound.keyPair,
      });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect((await res.json()).error).toBe('invalid_share_enabled');
    }
  });

  it('answers 405 with an Allow header on a method mismatch', async () => {
    const bound = await makeUser();
    const res = await signedFetch({
      method: 'PUT',
      pathAndQuery: '/v1/me',
      body: { shareEnabled: true },
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(res.status).toBe(405);
    expect((await res.json()).error).toBe('method_not_allowed');
    expect(res.headers.get('allow')).toBe('GET, PATCH');
  });
});

describe('DELETE /v1/devices/{deviceId}', () => {
  it('revokes a device; the revoked device is rejected immediately', async () => {
    const bound = await makeUser();
    const second = await bindDevice({
      username: (await testEnv.DB.prepare('SELECT username FROM users WHERE id = ?').bind(bound.userId).first()).username,
      deviceId: nextDeviceId('dv2'),
      keyPair: bound.keyPair, // same keypair reused here
    });

    const res = await signedFetch({
      method: 'DELETE',
      pathAndQuery: `/v1/devices/${second.deviceId}`,
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    // Revocation takes effect immediately.
    const after = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      body: null,
      deviceId: second.deviceId,
      keyPair: second.keyPair,
    });
    expect(after.status).toBe(401);
    expect((await after.json()).error).toBe('revoked_device');

    // The revoking device still works.
    const ok = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(ok.status).toBe(200);
  });

  it('a repeat revoke hard-deletes the already-revoked row', async () => {
    const bound = await makeUser();
    const second = await bindDevice({
      username: (await testEnv.DB.prepare('SELECT username FROM users WHERE id = ?').bind(bound.userId).first()).username,
      deviceId: nextDeviceId('dv3'),
      keyPair: bound.keyPair,
    });
    expect(second.verifyResponse.status).toBe(200);

    const pathAndQuery = `/v1/devices/${second.deviceId}`;
    const revoke = await signedFetch({
      method: 'DELETE',
      pathAndQuery,
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(revoke.status).toBe(200);

    // The row is already revoked: a second owner-scoped delete frees it.
    const again = await signedFetch({
      method: 'DELETE',
      pathAndQuery,
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(again.status).toBe(200);
    const row = await testEnv.DB
      .prepare('SELECT 1 FROM devices WHERE device_id = ?')
      .bind(second.deviceId)
      .first();
    expect(row).toBeFalsy();
  });

  it('404s for another user device and for malformed ids', async () => {
    const a = await makeUser();
    const b = await makeUser();

    const cross = await signedFetch({
      method: 'DELETE',
      pathAndQuery: `/v1/devices/${b.deviceId}`,
      body: null,
      deviceId: a.deviceId,
      keyPair: a.keyPair,
    });
    expect(cross.status).toBe(404);
    expect((await cross.json()).error).toBe('device_not_found');

    const malformed = await signedFetch({
      method: 'DELETE',
      pathAndQuery: '/v1/devices/bad%20id',
      body: null,
      deviceId: a.deviceId,
      keyPair: a.keyPair,
    });
    expect(malformed.status).toBe(400);
    expect((await malformed.json()).error).toBe('invalid_device_id');

    // B's device is untouched.
    const device = await testEnv.DB
      .prepare('SELECT revoked_at FROM devices WHERE device_id = ?')
      .bind(b.deviceId)
      .first();
    expect(device.revoked_at).toBeNull();
  });
});

describe('DELETE /v1/account', () => {
  it('hard-deletes everything for the user, including challenges and nonces', async () => {
    const username = nextUsername('doom');
    const bound = await makeUser(username);

    // Seed data: a rating, a challenge row for the username, a nonce row.
    await signedFetch({
      method: 'POST',
      pathAndQuery: '/v1/ratings',
      body: { ratings: [{ gameId: '9901', stars: 4, updatedAt: Date.now() }] },
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    await testEnv.DB.prepare(
      `INSERT INTO verify_challenges (token, username_key, pubkey_jwk, created_ip, created_at, expires_at, used_at)
       VALUES (?, ?, '{}', 'test', ?, ?, NULL)`,
    )
      .bind(freshToken(), username.toLowerCase(), Date.now(), Date.now() + 900_000)
      .run();
    await testEnv.DB.prepare(
      'INSERT INTO nonces (device_id, nonce, seen_at) VALUES (?, ?, ?)',
    )
      .bind(bound.deviceId, 'b'.repeat(32), Date.now())
      .run();

    const res = await signedFetch({
      method: 'DELETE',
      pathAndQuery: '/v1/account',
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    // Everything for the user is gone.
    expect(
      await testEnv.DB.prepare('SELECT 1 FROM users WHERE id = ?').bind(bound.userId).first(),
    ).toBeFalsy();
    expect(
      await testEnv.DB.prepare('SELECT 1 FROM devices WHERE user_id = ?').bind(bound.userId).first(),
    ).toBeFalsy();
    expect(
      await testEnv.DB.prepare('SELECT 1 FROM ratings WHERE user_id = ?').bind(bound.userId).first(),
    ).toBeFalsy();
    expect(
      await testEnv.DB
        .prepare('SELECT 1 FROM verify_challenges WHERE username_key = ?')
        .bind(username.toLowerCase())
        .first(),
    ).toBeFalsy();
    expect(
      await testEnv.DB
        .prepare('SELECT 1 FROM nonces WHERE device_id = ?')
        .bind(bound.deviceId)
        .first(),
    ).toBeFalsy();

    // The deleted device can no longer authenticate.
    const after = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(after.status).toBe(401);
    expect((await after.json()).error).toBe('unknown_device');
  });

  it('purges pending challenges for the stored display name even when username_key is NULL', async () => {
    const username = nextUsername('doomunver');
    const bound = await makeUser(username);
    // Simulate an account unverified by rename detection (username_key NULL).
    await testEnv.DB
      .prepare('UPDATE users SET username_key = NULL WHERE id = ?')
      .bind(bound.userId)
      .run();
    const pendingToken = freshToken();
    await testEnv.DB.prepare(
      `INSERT INTO verify_challenges (token, username_key, pubkey_jwk, created_ip, created_at, expires_at, used_at)
       VALUES (?, ?, '{}', 'test', ?, ?, NULL)`,
    )
      .bind(pendingToken, username.toLowerCase(), Date.now(), Date.now() + 900_000)
      .run();

    const res = await signedFetch({
      method: 'DELETE',
      pathAndQuery: '/v1/account',
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(res.status).toBe(200);
    expect(
      await testEnv.DB
        .prepare('SELECT 1 FROM verify_challenges WHERE token = ?')
        .bind(pendingToken)
        .first(),
    ).toBeFalsy();
  });

  it('purges challenges a deleted device created under another name', async () => {
    const bound = await makeUser();
    const deviceRow = await testEnv.DB
      .prepare('SELECT pubkey_jwk FROM devices WHERE device_id = ?')
      .bind(bound.deviceId)
      .first();
    const otherName = nextUsername('doomOther');
    const token = freshToken();
    await testEnv.DB.prepare(
      `INSERT INTO verify_challenges (token, username_key, pubkey_jwk, created_ip, created_at, expires_at, used_at)
       VALUES (?, ?, ?, 'test', ?, ?, NULL)`,
    )
      .bind(token, otherName.toLowerCase(), deviceRow.pubkey_jwk, Date.now(), Date.now() + 900_000)
      .run();

    const res = await signedFetch({
      method: 'DELETE',
      pathAndQuery: '/v1/account',
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(res.status).toBe(200);
    expect(
      await testEnv.DB.prepare('SELECT 1 FROM verify_challenges WHERE token = ?').bind(token).first(),
    ).toBeFalsy();
  });

  it('chunks the pubkey_jwk challenge purge past D1\'s parameter ceiling', async () => {
    const bound = await makeUser();
    // A user can accumulate many revoked device rows (the cap counts only
    // live ones): seed enough distinct keys to force the chunked deletes.
    const keys = [];
    for (let i = 0; i < 120; i++) {
      const jwk = JSON.stringify({ kty: 'EC', crv: 'P-256', x: `x${i}`, y: `y${i}` });
      keys.push(jwk);
      await testEnv.DB.prepare(
        `INSERT INTO devices (user_id, device_id, pubkey_jwk, created_at, last_seen_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
        .bind(bound.userId, `ghost_${i}`, jwk, Date.now(), Date.now(), Date.now())
        .run();
    }
    // Challenges keyed on device keys in the LAST chunk must still be purged.
    const seededTokens = [];
    for (const i of [0, 89, 90, 119]) {
      const token = freshToken();
      seededTokens.push(token);
      await testEnv.DB.prepare(
        `INSERT INTO verify_challenges (token, username_key, pubkey_jwk, created_ip, created_at, expires_at, used_at)
         VALUES (?, 'othername', ?, 'test', ?, ?, NULL)`,
      )
        .bind(token, keys[i], Date.now(), Date.now() + 900_000)
        .run();
    }

    const res = await signedFetch({
      method: 'DELETE',
      pathAndQuery: '/v1/account',
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(res.status).toBe(200);
    // No challenge carrying any of the seeded device keys survived - keys in
    // every chunk were purged, not just the first 90. Check the seeded
    // boundary tokens directly (an IN-list over all 120 keys would itself
    // exceed D1's parameter ceiling).
    for (const token of seededTokens) {
      const left = await testEnv.DB
        .prepare('SELECT 1 FROM verify_challenges WHERE token = ?')
        .bind(token)
        .first();
      expect(left).toBeFalsy();
    }
  });

  it('deletion does not touch other users', async () => {
    const a = await makeUser();
    const b = await makeUser();
    await signedFetch({
      method: 'POST',
      pathAndQuery: '/v1/ratings',
      body: { ratings: [{ gameId: '9902', stars: 3, updatedAt: Date.now() }] },
      deviceId: b.deviceId,
      keyPair: b.keyPair,
    });

    const res = await signedFetch({
      method: 'DELETE',
      pathAndQuery: '/v1/account',
      body: null,
      deviceId: a.deviceId,
      keyPair: a.keyPair,
    });
    expect(res.status).toBe(200);
    expect(
      await testEnv.DB.prepare('SELECT 1 FROM users WHERE id = ?').bind(b.userId).first(),
    ).toBeTruthy();
    expect(
      await testEnv.DB
        .prepare('SELECT 1 FROM ratings WHERE user_id = ? AND game_id = ?')
        .bind(b.userId, '9902')
        .first(),
    ).toBeTruthy();
  });
});