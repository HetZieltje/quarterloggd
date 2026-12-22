// The required security cases (ARCHITECTURE.md section 11):
//   replay, forged signature, expired token, wrong key, revoked device,
//   future-stamped push clamped, token reuse, double-verify race,
//   challenge for another username, share-off cross-user read denial,
//   username charset injection, rename sets username_key NULL and blocks
//   pushes, anonymous rate limits.
import { describe, it, expect, beforeEach } from 'vitest';

import {
  testEnv,
  fetchWorker,
  postJson,
  signedFetch,
  bindDevice,
  nextDeviceId,
  nextUsername,
  adminReset,
  adminProfile,
  adminRequests,
  profileWithToken,
  freshToken,
  randomNonce,
  resetRateCounters,
} from './helpers/client.js';
import {
  generateKeyPair,
  exportPublicJwk,
  signCanonical,
  buildVerifyCanonical,
} from '../../src/canonical.js';
import { CLOCK_WINDOW_MS } from '../../src/lww.js';
import { READ_ANON_PER_HOUR, READ_ANON_USERNAMES_PER_HOUR, HOUR_MS } from '../../src/ratelimit.js';

const WORKER_BASE = 'https://qs-sync.test';

beforeEach(async () => {
  await adminReset();
  await resetRateCounters();
});

async function makeUser(username = nextUsername('sec')) {
  const bound = await bindDevice({ username });
  expect(bound.verifyResponse.status).toBe(200);
  return bound;
}

describe('security cases (section 11)', () => {
  it('1. replay: a seen nonce is rejected on every later request', async () => {
    const bound = await makeUser();
    const nonce = randomNonce();

    const first = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
      nonce,
    });
    expect(first.status).toBe(200);

    for (let i = 0; i < 3; i++) {
      const replay = await signedFetch({
        method: 'GET',
        pathAndQuery: '/v1/me',
        body: null,
        deviceId: bound.deviceId,
        keyPair: bound.keyPair,
        nonce,
      });
      expect(replay.status).toBe(401);
      expect((await replay.json()).error).toBe('replayed_nonce');
    }
  });

  it('2. forged signature: a valid-looking signature from another key fails', async () => {
    const bound = await makeUser();
    const forgery = await generateKeyPair();

    const res = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      body: null,
      deviceId: bound.deviceId,
      keyPair: forgery,
    });
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('invalid_signature');
  });

  it('3. expired token: verify after the 15-minute TTL is 410', async () => {
    const username = nextUsername('expired');
    const bound = await bindDevice({
      username,
      token: freshToken(),
      expiresAt: Date.now() - 1, // TTL already passed at verify time
    });
    expect(bound.verifyResponse.status).toBe(410);
    expect((await bound.verifyResponse.json()).error).toBe('expired_token');

    // Nothing was bound.
    expect(
      await testEnv.DB
        .prepare('SELECT 1 FROM devices WHERE device_id = ?')
        .bind(bound.deviceId)
        .first(),
    ).toBeFalsy();
  });

  it('4. wrong key: a token bound to key A cannot be verified with key B', async () => {
    const username = nextUsername('wrongkey');
    const kpA = await generateKeyPair();
    const kpB = await generateKeyPair();
    const jwkA = await exportPublicJwk(kpA.publicKey);
    const token = freshToken();

    const challengeRes = await postJson('/v1/challenge', { username, pubkeyJwk: jwkA });
    expect(challengeRes.status).toBe(200);
    await testEnv.DB.prepare(
      `INSERT INTO verify_challenges (token, username_key, pubkey_jwk, created_ip, created_at, expires_at, used_at)
       VALUES (?, ?, ?, 'test', ?, ?, NULL)`,
    )
      .bind(token, username.toLowerCase(), JSON.stringify(jwkA), Date.now(), Date.now() + 900_000)
      .run();
    await profileWithToken(username, token);

    const deviceId = nextDeviceId();
    const sigB = await signCanonical(
      kpB.privateKey,
      buildVerifyCanonical(token, deviceId, WORKER_BASE),
    );
    const res = await postJson('/v1/verify', { token, deviceId, signature: sigB });
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('invalid_signature');
    // The challenge survives a failed signature attempt.
    const challenge = await testEnv.DB
      .prepare('SELECT used_at FROM verify_challenges WHERE token = ?')
      .bind(token)
      .first();
    expect(challenge.used_at).toBeNull();
  });

  it('5. revoked device: revocation takes effect on the next request', async () => {
    const username = nextUsername('revoked');
    const first = await bindDevice({ username, deviceId: nextDeviceId('rv1') });
    const second = await bindDevice({
      username,
      deviceId: nextDeviceId('rv2'),
      keyPair: first.keyPair, // same keypair reused here
    });

    const revoke = await signedFetch({
      method: 'DELETE',
      pathAndQuery: `/v1/devices/${first.deviceId}`,
      body: null,
      deviceId: second.deviceId,
      keyPair: second.keyPair,
    });
    expect(revoke.status).toBe(200);

    const after = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      body: null,
      deviceId: first.deviceId,
      keyPair: first.keyPair,
    });
    expect(after.status).toBe(401);
    expect((await after.json()).error).toBe('revoked_device');
  });

  it('6. future-stamped push is clamped and cannot override newer honest values', async () => {
    const bound = await makeUser();
    const future = Date.now() + 365 * 86_400_000;

    const res = await signedFetch({
      method: 'POST',
      pathAndQuery: '/v1/ratings',
      body: { ratings: [{ gameId: '5001', stars: 1, updatedAt: future }] },
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(res.status).toBe(200);

    const row = await testEnv.DB
      .prepare('SELECT updated_at, received_at FROM ratings WHERE user_id = ? AND game_id = ?')
      .bind(bound.userId, '5001')
      .first();
    // Clamped to server receive time, never the future stamp.
    expect(row.updated_at).toBeLessThanOrEqual(Date.now());
    expect(row.updated_at).toBeGreaterThan(future - 365 * 86_400_000 - 5000);

    // Real time advances; an honest push of its current clock wins.
    await new Promise((r) => setTimeout(r, 5));
    const honest = await signedFetch({
      method: 'POST',
      pathAndQuery: '/v1/ratings',
      body: { ratings: [{ gameId: '5001', stars: 5, updatedAt: Date.now() }] },
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(honest.status).toBe(200);
    const after = await testEnv.DB
      .prepare('SELECT stars, updated_at FROM ratings WHERE user_id = ? AND game_id = ?')
      .bind(bound.userId, '5001')
      .first();
    expect(after.stars).toBe(5);
    expect(after.updated_at).toBeGreaterThan(row.updated_at);
  });

  it('7. token reuse: a second verify with the same token is 409', async () => {
    const username = nextUsername('reuse');
    const bound = await bindDevice({ username });
    expect(bound.verifyResponse.status).toBe(200);

    // Same token, same device, same signature again.
    const again = await postJson('/v1/verify', {
      token: bound.token,
      deviceId: bound.deviceId,
      signature: await signCanonical(
        bound.keyPair.privateKey,
        buildVerifyCanonical(bound.token, bound.deviceId, WORKER_BASE),
      ),
    });
    expect(again.status).toBe(409);
    expect((await again.json()).error).toBe('token_used');
  });

  it('8. double-verify race: two concurrent verifies of one token yield exactly one winner', async () => {
    const username = nextUsername('race');
    const kp = await generateKeyPair();
    const jwk = await exportPublicJwk(kp.publicKey);
    const token = freshToken();

    const challengeRes = await postJson('/v1/challenge', { username, pubkeyJwk: jwk });
    expect(challengeRes.status).toBe(200);
    await testEnv.DB.prepare(
      `INSERT INTO verify_challenges (token, username_key, pubkey_jwk, created_ip, created_at, expires_at, used_at)
       VALUES (?, ?, ?, 'test', ?, ?, NULL)`,
    )
      .bind(token, username.toLowerCase(), JSON.stringify(jwk), Date.now(), Date.now() + 900_000)
      .run();
    await profileWithToken(username, token);

    const deviceId = nextDeviceId('race');
    const signature = await signCanonical(
      kp.privateKey,
      buildVerifyCanonical(token, deviceId, WORKER_BASE),
    );
    const body = { token, deviceId, signature };

    const [r1, r2] = await Promise.all([
      postJson('/v1/verify', body),
      postJson('/v1/verify', body),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = r1.status === 409 ? r1 : r2;
    expect((await loser.json()).error).toBe('token_used');

    // Exactly one device row was created.
    const devices = await testEnv.DB
      .prepare('SELECT COUNT(*) AS n FROM devices WHERE device_id = ?')
      .bind(deviceId)
      .first();
    expect(devices.n).toBe(1);
  });

  it('9. challenge for another username: a token pasted elsewhere cannot bind', async () => {
    const alice = nextUsername('alice');
    const bob = nextUsername('bob');
    const token = freshToken();
    const kp = await generateKeyPair();
    const jwk = await exportPublicJwk(kp.publicKey);

    // Alice challenges (API row); the seeded challenge row carries the same
    // pubkey. The token is pasted on BOB's profile instead.
    const challengeRes = await postJson('/v1/challenge', { username: alice, pubkeyJwk: jwk });
    expect(challengeRes.status).toBe(200);
    await profileWithToken(bob, token); // token lives on Bob's profile
    await profileWithToken(alice, freshToken()); // Alice's profile exists, token absent

    // bindDevice seeds the challenge row for `token` with kp's pubkey.
    const bound = await bindDevice({ username: alice, token, keyPair: kp });
    expect(bound.verifyResponse.status).toBe(404);
    expect((await bound.verifyResponse.json()).error).toBe('token_not_found');

    // The server only ever fetched the pinned username (Alice), never Bob.
    const paths = (await adminRequests()).map((r) => r.path);
    expect(paths.some((p) => p.startsWith(`/u/${alice}/`))).toBe(true);
    expect(paths.some((p) => p.startsWith(`/u/${bob}/`))).toBe(false);
  });

  it('10. share-off cross-user read denial (identical to unregistered)', async () => {
    const sharer = await makeUser();
    const viewer = await makeUser();

    await signedFetch({
      method: 'POST',
      pathAndQuery: '/v1/ratings',
      body: { ratings: [{ gameId: '5002', stars: 4, updatedAt: Date.now() }] },
      deviceId: sharer.deviceId,
      keyPair: sharer.keyPair,
    });
    await signedFetch({
      method: 'PATCH',
      pathAndQuery: '/v1/me',
      body: { shareEnabled: false },
      deviceId: sharer.deviceId,
      keyPair: sharer.keyPair,
    });

    // Another signed device (not the owner) gets 404-shaped emptiness.
    const crossUser = await signedFetch({
      method: 'GET',
      pathAndQuery: `/v1/users/${sharer.username.toLowerCase()}/ratings`,
      body: null,
      deviceId: viewer.deviceId,
      keyPair: viewer.keyPair,
    });
    expect(crossUser.status).toBe(404);
    expect(await crossUser.json()).toEqual({ ratings: [], cursor: null, more: false });

    // Anonymous too.
    const anon = await fetchWorker(
      'GET',
      `/v1/users/${sharer.username.toLowerCase()}/ratings`,
      { headers: { 'cf-connecting-ip': '8.8.8.8' } },
    );
    expect(anon.status).toBe(404);
    expect(await anon.json()).toEqual({ ratings: [], cursor: null, more: false });

    // The owner still sees everything.
    const owner = await signedFetch({
      method: 'GET',
      pathAndQuery: `/v1/users/${sharer.username.toLowerCase()}/ratings`,
      body: null,
      deviceId: sharer.deviceId,
      keyPair: sharer.keyPair,
    });
    expect(owner.status).toBe(200);
    expect((await owner.json()).ratings).toHaveLength(1);
  });

  it('11. username charset injection is rejected before URL interpolation', async () => {
    const injections = [
      "x'; DROP TABLE users;--",
      'x" OR ""="',
      'x/../../admin',
      'x%00',
      'x y',
      'x\nY',
    ];
    const { jwk } = await (async () => {
      const kp = await generateKeyPair();
      return { jwk: await exportPublicJwk(kp.publicKey) };
    })();

    for (const bad of injections) {
      const res = await postJson('/v1/challenge', { username: bad, pubkeyJwk: jwk });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect((await res.json()).error).toBe('invalid_username');
    }
    // Tables intact.
    const tables = await testEnv.DB
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all();
    const names = tables.results.map((t) => t.name);
    expect(names).toContain('users');
    expect(names).toContain('ratings');
    expect(names).toContain('verify_challenges');
  });

  it('12. rename: username_key goes NULL and pushes are blocked until re-verify', async () => {
    const username = nextUsername('renamer');
    const bound = await makeUser(username);

    // Push works while verified.
    const pushOk = await signedFetch({
      method: 'POST',
      pathAndQuery: '/v1/ratings',
      body: { ratings: [{ gameId: '5003', stars: 4, updatedAt: Date.now() }] },
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(pushOk.status).toBe(200);

    // The old name now resolves to a different profile (rename happened).
    const reverifyToken = freshToken();
    await adminProfile({ username, canonical: 'NewName', tokens: [{ token: reverifyToken }] });
    const reverify = await bindDevice({ username, token: reverifyToken });
    expect(reverify.verifyResponse.status).toBe(409);
    const data = await reverify.verifyResponse.json();
    expect(data.error).toBe('username_changed');
    expect(data.canonicalUsername).toBe('NewName');

    // username_key is NULL: the account is unverified.
    const user = await testEnv.DB
      .prepare('SELECT username_key FROM users WHERE id = ?')
      .bind(bound.userId)
      .first();
    expect(user.username_key).toBeNull();

    // Pushes are rejected until the account re-verifies under the new name.
    const pushBlocked = await signedFetch({
      method: 'POST',
      pathAndQuery: '/v1/ratings',
      body: { ratings: [{ gameId: '5004', stars: 5, updatedAt: Date.now() }] },
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(pushBlocked.status).toBe(403);
    expect((await pushBlocked.json()).error).toBe('unverified_account');

    // Cross-user reads of the old name return 404-shaped emptiness.
    const read = await fetchWorker(
      'GET',
      `/v1/users/${username}/ratings`,
      { headers: { 'cf-connecting-ip': '8.8.8.9' } },
    );
    expect(read.status).toBe(404);

    // The freed username can be bound again as a NEW user id: a new holder
    // whose canonical name matches the freed name takes it over.
    await adminProfile({ username, canonical: username, tokens: [] });
    const squatter = await bindDevice({ username });
    expect(squatter.verifyResponse.status).toBe(200);
    expect(squatter.userId).not.toBe(bound.userId);
    // The old account keeps its data (the rating pushed before the rename).
    const oldRow = await testEnv.DB
      .prepare('SELECT stars FROM ratings WHERE user_id = ? AND game_id = ?')
      .bind(bound.userId, '5003')
      .first();
    expect(oldRow.stars).toBe(4);
  });

  it('13. anonymous rate limits: 120 reads/hour and 30 distinct usernames/hour per IP', async () => {
    const bound = await makeUser();
    const ip = '9.9.9.9';
    const now = Date.now();
    const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS;

    // Read limit: seed at limit-1, then one pass and one denial.
    await testEnv.DB.prepare(
      `INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, ?)
       ON CONFLICT(bucket) DO UPDATE SET count = ?`,
    )
      .bind(`r:ip:${ip}:${hourStart}`, hourStart, READ_ANON_PER_HOUR - 1, READ_ANON_PER_HOUR - 1)
      .run();
    const pass = await fetchWorker(
      'GET',
      `/v1/users/${bound.username.toLowerCase()}/ratings`,
      { headers: { 'cf-connecting-ip': ip } },
    );
    expect(pass.status).toBe(200);
    const fail = await fetchWorker(
      'GET',
      `/v1/users/${bound.username.toLowerCase()}/ratings`,
      { headers: { 'cf-connecting-ip': ip } },
    );
    expect(fail.status).toBe(429);
    expect((await fail.json()).error).toBe('too_many_reads');

    // Clear the reads bucket so the next request reaches the distinct check.
    await testEnv.DB.prepare('DELETE FROM rate_counters WHERE bucket = ?')
      .bind(`r:ip:${ip}:${hourStart}`)
      .run();

    // Distinct-username limit: seed at the limit; a fresh username is denied.
    await testEnv.DB.prepare(
      `INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, ?)
       ON CONFLICT(bucket) DO UPDATE SET count = ?`,
    )
      .bind(
        `ru:ip:${ip}:${hourStart}`,
        hourStart,
        READ_ANON_USERNAMES_PER_HOUR,
        READ_ANON_USERNAMES_PER_HOUR,
      )
      .run();
    const fresh = await fetchWorker(
      'GET',
      `/v1/users/${nextUsername('anonlimit')}/ratings`,
      { headers: { 'cf-connecting-ip': ip } },
    );
    expect(fresh.status).toBe(429);
    expect((await fresh.json()).error).toBe('too_many_usernames');
  });

  it('bonus: timestamps outside the clock window are rejected both ways', async () => {
    const bound = await makeUser();

    // Fresh timestamp per request with a 1 s margin: the worker clock keeps
    // running between capture and handling, so a 1 ms margin could drift
    // back inside the window.
    const stale = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
      timestamp: Date.now() - CLOCK_WINDOW_MS - 1000,
    });
    expect(stale.status).toBe(401);
    expect((await stale.json()).error).toBe('timestamp_out_of_window');

    const future = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
      timestamp: Date.now() + CLOCK_WINDOW_MS + 1000,
    });
    expect(future.status).toBe(401);
    expect((await future.json()).error).toBe('timestamp_out_of_window');
  });
});