// Route tests: POST /v1/verify and the profile fetcher failure ladder
// (ARCHITECTURE.md 5.1 steps 3-5, 7, 11).
import { describe, it, expect, beforeEach } from 'vitest';

import {
  testEnv,
  postJson,
  signedFetch,
  bindDevice,
  nextDeviceId,
  nextUsername,
  adminReset,
  adminList,
  adminProfile,
  adminRequests,
  profileWithToken,
  freshToken,
  resetRateCounters,
  seedChallenge,
  signRequest,
  signVerifyBody,
  fetchWorker,
  fetchWorkerStreamed,
} from './helpers/client.js';
import {
  generateKeyPair,
  exportPublicJwk,
  signCanonical,
  buildVerifyCanonical,
  buildVerifyCanonicalBound,
} from '../../src/canonical.js';
import { MAX_FETCHES_PER_VERIFY } from '../../src/fetcher.js';
import { MAX_UNAUTH_BODY_BYTES } from '../../src/http.js';
import {
  HOUR_MS,
  VERIFY_FETCH_BUDGET_PER_IP_PER_HOUR,
  VERIFY_PER_IP_PER_HOUR,
} from '../../src/ratelimit.js';

const WORKER_BASE = 'https://qs-sync.test';

// Positive rename signal: the profile resolves under a different canonical
// name. A bare 404 is NOT a rename signal and must not unverify an account.
async function detectRename(username) {
  const token = freshToken();
  await adminProfile({
    username,
    canonical: `${username}Renamed`,
    tokens: [{ token }],
  });
  return bindDevice({ username, token });
}

beforeEach(async () => {
  await adminReset();
  await resetRateCounters();
});

describe('POST /v1/verify', () => {
  it('binds user + device on a happy-path verify and takes the canonical case from the profile', async () => {
    const username = nextUsername('Verify'); // lowercase key: verifyN
    const canonical = username.charAt(0).toUpperCase() + username.slice(1); // VerifyN
    const bound = await bindDevice({ username, canonical });

    expect(bound.verifyResponse.status).toBe(200);
    expect(bound.verifyData.username).toBe(canonical);
    expect(bound.userId).toBeGreaterThan(0);

    const user = await testEnv.DB
      .prepare('SELECT * FROM users WHERE id = ?')
      .bind(bound.userId)
      .first();
    expect(user.username).toBe(canonical);
    expect(user.username_key).toBe(username.toLowerCase());
    expect(user.share_enabled).toBe(1);

    const device = await testEnv.DB
      .prepare('SELECT * FROM devices WHERE device_id = ?')
      .bind(bound.deviceId)
      .first();
    expect(device.user_id).toBe(bound.userId);
    expect(JSON.parse(device.pubkey_jwk).x).toBe(bound.publicJwk.x);
    expect(device.revoked_at).toBeNull();
    expect(device.last_seen_at).toBeGreaterThan(0);

    // The challenge was consumed.
    const challenge = await testEnv.DB
      .prepare('SELECT used_at FROM verify_challenges WHERE token = ?')
      .bind(bound.token)
      .first();
    expect(challenge.used_at).toBeGreaterThan(0);
  });

  it('rejects malformed tokens, device ids and missing signatures', async () => {
    const res1 = await postJson('/v1/verify', { token: 'nope', deviceId: 'dev_1', signature: 'x' });
    expect(res1.status).toBe(400);
    expect((await res1.json()).error).toBe('invalid_token');

    const res2 = await postJson('/v1/verify', {
      token: freshToken(),
      deviceId: 'bad id',
      signature: 'x',
    });
    expect(res2.status).toBe(400);
    expect((await res2.json()).error).toBe('invalid_device_id');

    const res3 = await postJson('/v1/verify', {
      token: freshToken(),
      deviceId: nextDeviceId(),
      signature: '',
    });
    expect(res3.status).toBe(400);
    expect((await res3.json()).error).toBe('invalid_signature');
  });

  it('404s unknown tokens, 410s expired tokens, 409s used tokens', async () => {
    const username = nextUsername('states');

    const unknown = await postJson('/v1/verify', {
      token: freshToken(),
      deviceId: nextDeviceId(),
      signature: 'AAAA',
    });
    expect(unknown.status).toBe(404);
    expect((await unknown.json()).error).toBe('unknown_token');

    // Expired: seeded challenge with expires_at in the past.
    const expired = await bindDevice({
      username,
      token: freshToken(),
      expiresAt: Date.now() - 1000,
    });
    expect(expired.verifyResponse.status).toBe(410);
    expect((await expired.verifyResponse.json()).error).toBe('expired_token');

    // Used: seeded challenge with used_at set.
    const used = await bindDevice({
      username,
      token: freshToken(),
      usedAt: Date.now() - 1000,
    });
    expect(used.verifyResponse.status).toBe(409);
    expect((await used.verifyResponse.json()).error).toBe('token_used');
  });

  it('rejects a verify signature made by the wrong key', async () => {
    const username = nextUsername('wrongkey');
    const kpA = await generateKeyPair();
    const kpB = await generateKeyPair();
    const jwkA = await exportPublicJwk(kpA.publicKey);
    const token = freshToken();

    // Challenge with key A, register the token, but sign verify with key B.
    const challengeRes = await postJson('/v1/challenge', { username, pubkeyJwk: jwkA });
    expect(challengeRes.status).toBe(200);
    const issued = await challengeRes.json();
    // The API issued its own token; seed the row for OUR token instead.
    await testEnv.DB.prepare(
      `INSERT INTO verify_challenges (token, username_key, pubkey_jwk, created_ip, created_at, expires_at, used_at)
       VALUES (?, ?, ?, 'test', ?, ?, NULL)`,
    )
      .bind(token, username.toLowerCase(), JSON.stringify(jwkA), Date.now(), Date.now() + 900_000)
      .run();
    await profileWithToken(username, token);
    void issued;

    const deviceId = nextDeviceId();
    const sigB = await signCanonical(
      kpB.privateKey,
      buildVerifyCanonical(token, deviceId, WORKER_BASE),
    );
    const res = await postJson('/v1/verify', { token, deviceId, signature: sigB });
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('invalid_signature');

    // Control: the correct key verifies.
    const sigA = await signCanonical(
      kpA.privateKey,
      buildVerifyCanonical(token, deviceId, WORKER_BASE),
    );
    const ok = await postJson('/v1/verify', { token, deviceId, signature: sigA });
    expect(ok.status).toBe(200);
  });

  it('rejects a signature over the wrong server origin or wrong device id', async () => {
    const username = nextUsername('origin');
    const bound = await bindDevice({ username, token: freshToken() });
    // bindDevice with a seeded token inserted the challenge for that token;
    // re-use the same token/device but sign against a different origin.
    const deviceId = bound.deviceId;
    const token = bound.token;

    const wrongOriginSig = await signCanonical(
      bound.keyPair.privateKey,
      buildVerifyCanonical(token, deviceId, 'https://evil.example'),
    );
    const res1 = await postJson('/v1/verify', { token, deviceId, signature: wrongOriginSig });
    expect(res1.status).toBe(401);
    expect((await res1.json()).error).toBe('invalid_signature');

    const wrongDeviceSig = await signCanonical(
      bound.keyPair.privateKey,
      buildVerifyCanonical(token, 'other_device', WORKER_BASE),
    );
    const res2 = await postJson('/v1/verify', { token, deviceId, signature: wrongDeviceSig });
    expect(res2.status).toBe(401);
    expect((await res2.json()).error).toBe('invalid_signature');
  });

  it('uses one origin resolver for signed requests and verify', async () => {
    const origin = 'https://public.example';
    const bound = await bindDevice({ username: nextUsername('proxyorig') });
    expect(bound.verifyResponse.status).toBe(200);
    const username = nextUsername('proxyverify');
    const seeded = await seedChallenge(username);
    await profileWithToken(username, seeded.token);

    testEnv.QS_SERVER_ORIGIN = origin;
    try {
      // A proxy-rewritten deployment: the client signs the public origin.
      const { headers } = await signRequest({
        method: 'GET',
        pathAndQuery: '/v1/me',
        body: null,
        deviceId: bound.deviceId,
        keyPair: bound.keyPair,
        origin,
      });
      const me = await fetchWorker('GET', '/v1/me', { headers });
      expect(me.status).toBe(200);

      const signature = await signCanonical(
        seeded.keyPair.privateKey,
        buildVerifyCanonicalBound(seeded.token, seeded.deviceId, origin, undefined, 'bio', false),
      );
      const verify = await postJson('/v1/verify', {
        token: seeded.token,
        deviceId: seeded.deviceId,
        signature,
      });
      expect(verify.status).toBe(200);
    } finally {
      delete testEnv.QS_SERVER_ORIGIN;
    }
  });

  it('accepts the legacy verify canonicals during the transition window', async () => {
    const cases = [
      { legacy: 'origin' },
      { legacy: 'originless' },
      { legacy: 'originless', siteUserId: 7_700_001 },
    ];
    for (const opts of cases) {
      const username = nextUsername('legacycanon');
      const seeded = await seedChallenge(username);
      await profileWithToken(username, seeded.token);
      const body = await signVerifyBody(
        seeded.token,
        seeded.deviceId,
        seeded.keyPair,
        opts.siteUserId,
        { legacy: opts.legacy },
      );
      const res = await postJson('/v1/verify', body);
      expect(res.status, `${opts.legacy} ${opts.siteUserId || ''}`).toBe(200);
    }
  });

  it('binds claimNewAccount and the carrier into the signature', async () => {
    const username = nextUsername('canonbound');
    const seeded = await seedChallenge(username);
    await profileWithToken(username, seeded.token);

    // A captured bio verify replayed with the destructive claim flag...
    const signed = await signVerifyBody(seeded.token, seeded.deviceId, seeded.keyPair);
    const claimed = await postJson('/v1/verify', { ...signed, claimNewAccount: true });
    expect(claimed.status).toBe(401);
    expect((await claimed.json()).error).toBe('invalid_signature');

    // ...or with another carrier is rejected, and neither replay consumes
    // the challenge.
    const resigned = await signVerifyBody(seeded.token, seeded.deviceId, seeded.keyPair);
    const recarried = await postJson('/v1/verify', { ...resigned, carrier: 'list_title' });
    expect(recarried.status).toBe(401);
    expect((await recarried.json()).error).toBe('invalid_signature');

    const row = await testEnv.DB
      .prepare('SELECT used_at FROM verify_challenges WHERE token = ?')
      .bind(seeded.token)
      .first();
    expect(row.used_at).toBeNull();
  });

  it('404s when the token is not on the pinned profile (pasted elsewhere)', async () => {
    const username = nextUsername('pasted');
    const token = freshToken();
    // Token lives on someone else's profile, not the pinned username's.
    await profileWithToken(nextUsername('other'), token);
    await profileWithToken(username, freshToken()); // pinned profile exists, wrong token

    const bound = await bindDevice({ username, token });
    expect(bound.verifyResponse.status).toBe(404);
    expect((await bound.verifyResponse.json()).error).toBe('token_not_found');

    // The challenge stays unconsumed so the user can retry.
    const challenge = await testEnv.DB
      .prepare('SELECT used_at FROM verify_challenges WHERE token = ?')
      .bind(token)
      .first();
    expect(challenge.used_at).toBeNull();
  });

  it('fetches only the pinned username, never a request-supplied one', async () => {
    const username = nextUsername('pinned');
    const other = nextUsername('other');
    const token = freshToken();
    await profileWithToken(username, freshToken()); // pinned profile, no token
    await profileWithToken(other, token); // token pasted on the OTHER profile

    const bound = await bindDevice({ username, token });
    expect(bound.verifyResponse.status).toBe(404);

    const requests = await adminRequests();
    const paths = requests.map((r) => r.path);
    expect(paths.some((p) => p.startsWith(`/u/${username}/`))).toBe(true);
    expect(paths.some((p) => p.startsWith(`/u/${other}/`))).toBe(false);
  });

  it('ignores a token that only appears in another user\'s comment', async () => {
    const username = nextUsername('comment');
    const token = freshToken();
    // The token is on the pinned profile's page, but inside a comment written
    // by someone else: not owner-authored, so it must not satisfy the challenge.
    await adminProfile({
      username,
      canonical: username,
      tokens: [],
      commentTokens: [{ token }],
    });

    const bound = await bindDevice({ username, token });
    expect(bound.verifyResponse.status).toBe(404);
    expect((await bound.verifyResponse.json()).error).toBe('token_not_found');

    // Positive control: the same surface still verifies when the token is in
    // the owner's bio.
    const bioUser = nextUsername('bio');
    const bioToken = freshToken();
    await profileWithToken(bioUser, bioToken);
    const control = await bindDevice({ username: bioUser, token: bioToken });
    expect(control.verifyResponse.status).toBe(200);
  });

  it('tries the profile surface with a browser UA, then the status surface (anti-bot ladder)', async () => {
    const username = nextUsername('antibot');
    const token = freshToken();
    // Profile surface is 403 (anti-bot); the token sits on the status surface.
    await adminProfile({
      username,
      canonical: username,
      antiBot: { profile: true },
      tokens: [{ token, surface: 'status' }],
    });

    const bound = await bindDevice({ username, token });
    expect(bound.verifyResponse.status).toBe(200);
    expect(bound.verifyData.username).toBe(username);

    const requests = await adminRequests();
    const profileHits = requests.filter((r) => r.path === `/u/${username}/`);
    const statusHits = requests.filter((r) => r.path === `/u/${username}/status/`);
    // One attempt per surface: the 3-fetch budget is shared by the ladder.
    expect(profileHits.length).toBe(1);
    expect(statusHits.length).toBe(1);
    // Every fetch used a normal browser UA.
    for (const r of requests) {
      expect(r.ua).toContain('Mozilla');
      expect(r.ua).toContain('Chrome');
    }
  });

  it('walks the whole surface ladder when profile and status are both blocked', async () => {
    const username = nextUsername('ladder');
    const token = freshToken();
    await adminProfile({
      username,
      canonical: username,
      antiBot: { profile: true, status: true },
      tokens: [{ token, surface: 'reviews' }],
    });

    const bound = await bindDevice({ username, token });
    expect(bound.verifyResponse.status).toBe(200);
    const requests = await adminRequests();
    expect(requests.filter((r) => r.path === `/u/${username}/`).length).toBe(1);
    expect(requests.filter((r) => r.path === `/u/${username}/status/`).length).toBe(1);
    expect(requests.filter((r) => r.path === `/u/${username}/reviews/`).length).toBe(1);
  });

  it(`caps outbound profile fetches at MAX_FETCHES_PER_VERIFY (${MAX_FETCHES_PER_VERIFY}) per verify attempt`, async () => {
    const username = nextUsername('fetchcap');
    const token = freshToken();
    // Every surface is anti-bot blocked: the ladder must stop at the budget.
    await adminProfile({
      username,
      canonical: username,
      antiBot: { profile: true, status: true, reviews: true },
    });

    const bound = await bindDevice({ username, token });
    // Every surface answered anti-bot: blocked, not a clean miss.
    expect(bound.verifyResponse.status).toBe(503);
    expect((await bound.verifyResponse.json()).error).toBe('retry_later');
    expect(bound.verifyResponse.headers.get('retry-after')).toBeTruthy();

    const requests = await adminRequests();
    expect(
      requests.filter((r) => r.path.startsWith(`/u/${username}/`)).length,
    ).toBe(MAX_FETCHES_PER_VERIFY);
  });

  it('503 retry_later when every surface fails at the network level', async () => {
    const username = nextUsername('netfail');
    const token = freshToken();
    await adminProfile({ username, canonical: username, networkError: true, tokens: [{ token }] });

    const bound = await bindDevice({ username, token });
    expect(bound.verifyResponse.status).toBe(503);
    const data = await bound.verifyResponse.json();
    expect(data.error).toBe('retry_later');
    expect(bound.verifyResponse.headers.get('retry-after')).toBeTruthy();

    // Challenge not consumed: the user can retry later.
    const challenge = await testEnv.DB
      .prepare('SELECT used_at FROM verify_challenges WHERE token = ?')
      .bind(token)
      .first();
    expect(challenge.used_at).toBeNull();
  });

  it('503 anubis_blocked when Backloggd serves the Anubis challenge page', async () => {
    const username = nextUsername('anubis');
    const token = freshToken();
    await adminProfile({ username, canonical: username, anubis: true, tokens: [{ token }] });

    const bound = await bindDevice({ username, token });
    expect(bound.verifyResponse.status).toBe(503);
    const data = await bound.verifyResponse.json();
    expect(data.error).toBe('anubis_blocked');
    expect(bound.verifyResponse.headers.get('retry-after')).toBeTruthy();

    // Challenge not consumed: the user can retry later.
    const challenge = await testEnv.DB
      .prepare('SELECT used_at FROM verify_challenges WHERE token = ?')
      .bind(token)
      .first();
    expect(challenge.used_at).toBeNull();

    // The fetch budget is not burned on the ladder: the fetcher stops at the
    // first Anubis page (the admin log shows exactly one fetch).
    const requests = await adminRequests();
    const hits = requests.filter((r) => r.path.startsWith(`/u/${username}`)).length;
    expect(hits).toBe(1);
  });

  it('a transient 404 during verify does not unverify; a later verify still succeeds', async () => {
    const username = nextUsername('flaky404');
    const bound = await bindDevice({ username, canonical: username });
    expect(bound.verifyResponse.status).toBe(200);

    // Anti-bot and transient misses also 404: not a positive rename signal.
    await adminProfile({ username, canonical: username, notFound: true });
    const token = freshToken();
    const flaky = await bindDevice({ username, token });
    expect(flaky.verifyResponse.status).toBe(404);
    expect((await flaky.verifyResponse.json()).error).toBe('token_not_found');

    const user = await testEnv.DB
      .prepare('SELECT username_key FROM users WHERE id = ?')
      .bind(bound.userId)
      .first();
    expect(user.username_key).toBe(username.toLowerCase());

    // The profile resolves again: the same device verifies without re-binding.
    const again = await bindDevice({
      username,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(again.verifyResponse.status).toBe(200);
    expect(again.userId).toBe(bound.userId);
  });

  it('detects a rename when the profile resolves to a different canonical name', async () => {
    const username = nextUsername('squat');
    const bound = await bindDevice({ username, canonical: username });
    expect(bound.verifyResponse.status).toBe(200);

    // The same URL now serves a different profile (canonical case differs).
    const token = freshToken();
    await adminProfile({
      username,
      canonical: 'DifferentPerson',
      tokens: [{ token }],
    });
    const again = await bindDevice({ username, token });
    expect(again.verifyResponse.status).toBe(409);
    const data = await again.verifyResponse.json();
    expect(data.error).toBe('username_changed');
    expect(data.canonicalUsername).toBe('DifferentPerson');

    const user = await testEnv.DB
      .prepare('SELECT * FROM users WHERE id = ?')
      .bind(bound.userId)
      .first();
    expect(user.username_key).toBeNull();
  });

  it('409 device_conflict when the device is already bound to another user', async () => {
    const usernameA = nextUsername('conflictA');
    const usernameB = nextUsername('conflictB');
    const sharedDevice = nextDeviceId('shared');

    const a = await bindDevice({ username: usernameA, deviceId: sharedDevice });
    expect(a.verifyResponse.status).toBe(200);

    // B challenges for their own username but presents A's device id with
    // B's own key: rejected as a key mismatch - presenting a device id one
    // does not hold the key for is the takeover shape, not a naming conflict.
    const b = await bindDevice({ username: usernameB, deviceId: sharedDevice });
    expect(b.verifyResponse.status).toBe(403);
    expect((await b.verifyResponse.json()).error).toBe('device_key_mismatch');

    // B's challenge was not consumed.
    const challenge = await testEnv.DB
      .prepare('SELECT used_at FROM verify_challenges WHERE token = ?')
      .bind(b.token)
      .first();
    expect(challenge.used_at).toBeNull();
    // A's device still points at A.
    const device = await testEnv.DB
      .prepare('SELECT user_id FROM devices WHERE device_id = ?')
      .bind(sharedDevice)
      .first();
    expect(device.user_id).toBe(a.userId);
  });

  it('re-binding a revoked device for the same user refreshes the key and un-revokes', async () => {
    const username = nextUsername('rebind');
    const deviceId = nextDeviceId('rebind');
    const first = await bindDevice({ username, deviceId });
    expect(first.verifyResponse.status).toBe(200);

    // Revoke via a second device of the same user (same keypair reused
    // here; a fresh keypair would also attach on token proof alone).
    const second = await bindDevice({ username, deviceId: nextDeviceId('rebind2'), keyPair: first.keyPair });
    const revokeRes = await signedFetch({
      method: 'DELETE',
      pathAndQuery: `/v1/devices/${deviceId}`,
      body: null,
      deviceId: second.deviceId,
      keyPair: second.keyPair,
    });
    expect(revokeRes.status).toBe(200);

    // Revoked device is rejected...
    const rejected = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      body: null,
      deviceId,
      keyPair: first.keyPair,
    });
    expect(rejected.status).toBe(401);
    expect((await rejected.json()).error).toBe('revoked_device');

    // ...until it re-binds with a fresh challenge (public profile is the
    // proof) using the SAME key: a revoked device id may never re-key.
    const reborn = await bindDevice({ username, deviceId, keyPair: first.keyPair });
    expect(reborn.verifyResponse.status).toBe(200);
    const device = await testEnv.DB
      .prepare('SELECT revoked_at, pubkey_jwk FROM devices WHERE device_id = ?')
      .bind(deviceId)
      .first();
    expect(device.revoked_at).toBeNull();
    expect(JSON.parse(device.pubkey_jwk).x).toBe(reborn.publicJwk.x);

    const me = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      body: null,
      deviceId,
      keyPair: reborn.keyPair,
    });
    expect(me.status).toBe(200);

    // A revoked device presented with a DIFFERENT key stays dead.
    const username2 = nextUsername('rebind2');
    const deviceId2 = nextDeviceId('rebind2');
    const first2 = await bindDevice({ username: username2, deviceId: deviceId2 });
    expect(first2.verifyResponse.status).toBe(200);
    const second2 = await bindDevice({ username: username2, deviceId: nextDeviceId('rebind2'), keyPair: first2.keyPair });
    const revoke2 = await signedFetch({
      method: 'DELETE',
      pathAndQuery: `/v1/devices/${deviceId2}`,
      body: null,
      deviceId: second2.deviceId,
      keyPair: second2.keyPair,
    });
    expect(revoke2.status).toBe(200);
    const rotate = await bindDevice({
      username: username2,
      deviceId: deviceId2,
      keyPair: await generateKeyPair(),
    });
    expect(rotate.verifyResponse.status).toBe(403);
    expect((await rotate.verifyResponse.json()).error).toBe('device_key_mismatch');
  });

  it('rename recovery: an unverified user is re-attached on re-verify and keeps pushes and reads', async () => {
    const oldName = nextUsername('recoverOld');
    const bound = await bindDevice({ username: oldName, canonical: oldName });
    expect(bound.verifyResponse.status).toBe(200);

    // A rating exists before the rename.
    const pushed = await signedFetch({
      method: 'POST',
      pathAndQuery: '/v1/ratings',
      body: { ratings: [{ gameId: '7701', stars: 4.5, updatedAt: Date.now() }] },
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(pushed.status).toBe(200);

    // Rename detected: the old name resolves to a different profile.
    const stale = await detectRename(oldName);
    expect(stale.verifyResponse.status).toBe(409);
    expect((await stale.verifyResponse.json()).error).toBe('username_changed');

    // Re-verify under the new name with the SAME device: the user is
    // re-attached instead of stranding its ratings under a dead account.
    const newName = nextUsername('recoverNew');
    const recovered = await bindDevice({
      username: newName,
      canonical: newName,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(recovered.verifyResponse.status).toBe(200);
    expect(recovered.userId).toBe(bound.userId);

    const user = await testEnv.DB
      .prepare('SELECT username, username_key FROM users WHERE id = ?')
      .bind(bound.userId)
      .first();
    expect(user.username_key).toBe(newName.toLowerCase());
    expect(user.username).toBe(newName);

    // No second, empty user was inserted for the new name.
    const users = await testEnv.DB
      .prepare('SELECT COUNT(*) AS n FROM users WHERE id = ? OR username_key = ?')
      .bind(bound.userId, newName.toLowerCase())
      .first();
    expect(users.n).toBe(1);

    // Pushes work again...
    const pushAgain = await signedFetch({
      method: 'POST',
      pathAndQuery: '/v1/ratings',
      body: { ratings: [{ gameId: '7702', stars: 2.5, updatedAt: Date.now() }] },
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(pushAgain.status).toBe(200);

    // ...and reads under the new name return the restored corpus.
    const read = await fetchWorker('GET', `/v1/users/${newName.toLowerCase()}/ratings`, {
      headers: { 'cf-connecting-ip': '8.8.4.4' },
    });
    expect(read.status).toBe(200);
    const data = await read.json();
    expect(data.ratings.map((r) => r.gameId).sort()).toEqual(['7701', '7702']);
  });

  it('rename recovery with a foreign key is rejected (device-id takeover)', async () => {
    // The victim's deviceId is public (read-tier provenance) and their user
    // is unverified after a rename. An attacker with their own keypair must
    // not be able to re-attach the victim's user row or re-key the device.
    const victimName = nextUsername('takeoverVictim');
    const victim = await bindDevice({ username: victimName, canonical: victimName });
    expect(victim.verifyResponse.status).toBe(200);

    const pushed = await signedFetch({
      method: 'POST',
      pathAndQuery: '/v1/ratings',
      body: { ratings: [{ gameId: '7801', stars: 3.75, updatedAt: Date.now() }] },
      deviceId: victim.deviceId,
      keyPair: victim.keyPair,
    });
    expect(pushed.status).toBe(200);

    const stale = await detectRename(victimName);
    expect(stale.verifyResponse.status).toBe(409);

    // Attacker: own key, own free username, victim's deviceId.
    const attackerName = nextUsername('takeoverAttacker');
    const attackerKeyPair = await generateKeyPair();
    const attack = await bindDevice({
      username: attackerName,
      canonical: attackerName,
      deviceId: victim.deviceId,
      keyPair: attackerKeyPair,
    });
    expect(attack.verifyResponse.status).toBe(403);
    expect((await attack.verifyResponse.json()).error).toBe('device_key_mismatch');

    // Nothing moved: the user row keeps its ratings and stays unverified; the
    // device keeps the victim's key.
    const user = await testEnv.DB
      .prepare('SELECT username_key FROM users WHERE id = ?')
      .bind(victim.userId)
      .first();
    expect(user.username_key).toBeNull();
    const device = await testEnv.DB
      .prepare('SELECT pubkey_jwk FROM devices WHERE device_id = ?')
      .bind(victim.deviceId)
      .first();
    const storedJwk = JSON.parse(device.pubkey_jwk);
    const victimJwk = await exportPublicJwk(victim.keyPair.publicKey);
    expect(storedJwk.x).toBe(victimJwk.x);
    expect(storedJwk.y).toBe(victimJwk.y);
    const ratings = await testEnv.DB
      .prepare('SELECT COUNT(*) AS n FROM ratings WHERE user_id = ?')
      .bind(victim.userId)
      .first();
    expect(ratings.n).toBe(1);
  });

  it('rename recovery is rejected for a revoked device', async () => {
    const oldName = nextUsername('revokedRecoverOld');
    const bound = await bindDevice({ username: oldName, canonical: oldName });
    expect(bound.verifyResponse.status).toBe(200);

    // Owner revokes the device from a live device, then the account is
    // unverified by a rename.
    const revokedAt = Date.now();
    await testEnv.DB
      .prepare('UPDATE devices SET revoked_at = ? WHERE device_id = ?')
      .bind(revokedAt, bound.deviceId)
      .run();
    const stale = await detectRename(oldName);
    expect(stale.verifyResponse.status).toBe(409);

    // Same key, same device id: still rejected - revocation is not lifted by
    // the rename-recovery path.
    const newName = nextUsername('revokedRecoverNew');
    const recovered = await bindDevice({
      username: newName,
      canonical: newName,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(recovered.verifyResponse.status).toBe(403);
    expect((await recovered.verifyResponse.json()).error).toBe('device_revoked');
  });

  it('rename recovery rejects squatting a name held by another active user', async () => {
    const oldName = nextUsername('squatOld');
    const victim = await bindDevice({ username: oldName, canonical: oldName });
    expect(victim.verifyResponse.status).toBe(200);

    // Rename detected -> the victim's account is unverified.
    const stale = await detectRename(oldName);
    expect(stale.verifyResponse.status).toBe(409);

    // Another active user holds the target name.
    const targetName = nextUsername('squatTarget');
    const holder = await bindDevice({ username: targetName, canonical: targetName });
    expect(holder.verifyResponse.status).toBe(200);

    // The unverified device presents a valid challenge for the held name.
    const attempt = await bindDevice({
      username: targetName,
      deviceId: victim.deviceId,
      keyPair: victim.keyPair,
    });
    expect(attempt.verifyResponse.status).toBe(409);
    expect((await attempt.verifyResponse.json()).error).toBe('username_taken');

    // The holder keeps the name; the victim stays unverified; no token consumed.
    const holderRow = await testEnv.DB
      .prepare('SELECT username_key FROM users WHERE id = ?')
      .bind(holder.userId)
      .first();
    expect(holderRow.username_key).toBe(targetName.toLowerCase());
    const victimRow = await testEnv.DB
      .prepare('SELECT username_key FROM users WHERE id = ?')
      .bind(victim.userId)
      .first();
    expect(victimRow.username_key).toBeNull();
    const challenge = await testEnv.DB
      .prepare('SELECT used_at FROM verify_challenges WHERE token = ?')
      .bind(attempt.token)
      .first();
    expect(challenge.used_at).toBeNull();
  });

  it('a fresh device on a freed name still creates a genuinely new user', async () => {
    const name = nextUsername('freed');
    const original = await bindDevice({ username: name, canonical: name });
    expect(original.verifyResponse.status).toBe(200);

    // Rename detected -> the original account is unverified and keeps its data.
    const stale = await detectRename(name);
    expect(stale.verifyResponse.status).toBe(409);

    // The freed name resolves again; a fresh device binds it as a NEW user.
    await adminProfile({ username: name, canonical: name, tokens: [] });
    const fresh = await bindDevice({ username: name, canonical: name });
    expect(fresh.verifyResponse.status).toBe(200);
    expect(fresh.userId).not.toBe(original.userId);

    const originalRow = await testEnv.DB
      .prepare('SELECT username_key FROM users WHERE id = ?')
      .bind(original.userId)
      .first();
    expect(originalRow.username_key).toBeNull();
  });

  it('undetected rename: a fresh keypair attaches to the active user (accepted squat window), claimNewAccount still forks', async () => {
    const name = nextUsername('squatwin');
    const victim = await bindDevice({ username: name, canonical: name });
    expect(victim.verifyResponse.status).toBe(200);
    expect(victim.publicId).toMatch(/^[0-9a-f]{32}$/);

    const pushed = await signedFetch({
      method: 'POST',
      pathAndQuery: '/v1/ratings',
      body: { ratings: [{ gameId: '7901', stars: 4, updatedAt: Date.now() }] },
      deviceId: victim.deviceId,
      keyPair: victim.keyPair,
    });
    expect(pushed.status).toBe(200);

    // No rename detection has run: the server still believes this row holds
    // the name (the squat window). Token proof alone attaches the fresh
    // device: the accepted window gives the SAME userId/publicId and a
    // second device row - indistinguishable from a legitimate second
    // browser/machine presenting its own keypair.
    const squatter = await bindDevice({ username: name, canonical: name });
    expect(squatter.verifyResponse.status).toBe(200);
    expect(squatter.userId).toBe(victim.userId);
    expect(squatter.publicId).toBe(victim.publicId);

    const victimRow = await testEnv.DB
      .prepare('SELECT username_key, public_id FROM users WHERE id = ?')
      .bind(victim.userId)
      .first();
    expect(victimRow.username_key).toBe(name.toLowerCase());
    expect(victimRow.public_id).toBe(victim.publicId);
    const squatterDevice = await testEnv.DB
      .prepare('SELECT user_id FROM devices WHERE device_id = ?')
      .bind(squatter.deviceId)
      .first();
    expect(squatterDevice.user_id).toBe(victim.userId);

    const me = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      deviceId: victim.deviceId,
      keyPair: victim.keyPair,
    });
    expect(me.status).toBe(200);
    expect((await me.json()).publicId).toBe(victim.publicId);

    const anon = await fetchWorker('GET', `/v1/users/${name.toLowerCase()}/ratings`, {
      headers: { 'cf-connecting-ip': '8.8.4.5' },
    });
    expect(anon.status).toBe(200);
    const anonData = await anon.json();
    expect(anonData.userId).toBe(victim.userId);
    expect(anonData.publicId).toBe(victim.publicId);
    expect(anonData.ratings.map((r) => r.gameId)).toEqual(['7901']);

    // Explicit claimNewAccount: the old row is unverified and the claimant
    // gets a genuinely new, empty identity - never the victim's corpus.
    const claimant = await bindDevice({ username: name, canonical: name, claimNewAccount: true });
    expect(claimant.verifyResponse.status).toBe(200);
    expect(claimant.userId).not.toBe(victim.userId);
    expect(claimant.publicId).toMatch(/^[0-9a-f]{32}$/);
    expect(claimant.publicId).not.toBe(victim.publicId);

    const oldRow = await testEnv.DB
      .prepare('SELECT username_key FROM users WHERE id = ?')
      .bind(victim.userId)
      .first();
    expect(oldRow.username_key).toBeNull();
    const oldRating = await testEnv.DB
      .prepare('SELECT stars FROM ratings WHERE user_id = ? AND game_id = ?')
      .bind(victim.userId, '7901')
      .first();
    expect(oldRating.stars).toBe(4);
    const newRatings = await testEnv.DB
      .prepare('SELECT COUNT(*) AS n FROM ratings WHERE user_id = ?')
      .bind(claimant.userId)
      .first();
    expect(newRatings.n).toBe(0);
  });

  it('second device: two fresh keypairs attach to one user and sync both ways (LWW merge across devices)', async () => {
    const username = nextUsername('twodev');
    const dev1 = await bindDevice({ username, canonical: username });
    expect(dev1.verifyResponse.status).toBe(200);
    // Second browser/machine: fresh deviceId AND fresh keypair.
    const dev2 = await bindDevice({ username, canonical: username });
    expect(dev2.verifyResponse.status).toBe(200);
    expect(dev2.userId).toBe(dev1.userId);
    expect(dev2.publicId).toBe(dev1.publicId);

    const devices = await testEnv.DB
      .prepare('SELECT COUNT(*) AS n FROM devices WHERE user_id = ?')
      .bind(dev1.userId)
      .first();
    expect(devices.n).toBe(2);

    // Device 1 pushes; device 2 pulls it back.
    const push1 = await signedFetch({
      method: 'POST',
      pathAndQuery: '/v1/ratings',
      body: { ratings: [{ gameId: '8001', stars: 4.5, updatedAt: Date.now() }] },
      deviceId: dev1.deviceId,
      keyPair: dev1.keyPair,
    });
    expect(push1.status).toBe(200);

    const pull2 = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/ratings',
      body: null,
      deviceId: dev2.deviceId,
      keyPair: dev2.keyPair,
    });
    expect(pull2.status).toBe(200);
    const pulled2 = await pull2.json();
    const fromDev1 = pulled2.ratings.find((r) => r.gameId === '8001');
    expect(fromDev1).toBeTruthy();
    expect(fromDev1.stars).toBe(4.5);
    expect(fromDev1.deviceId).toBe(dev1.deviceId);

    // Device 2 pushes another rating; device 1 pulls it back.
    const push2 = await signedFetch({
      method: 'POST',
      pathAndQuery: '/v1/ratings',
      body: { ratings: [{ gameId: '8002', stars: 3.25, updatedAt: Date.now() }] },
      deviceId: dev2.deviceId,
      keyPair: dev2.keyPair,
    });
    expect(push2.status).toBe(200);

    const pull1 = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/ratings',
      body: null,
      deviceId: dev1.deviceId,
      keyPair: dev1.keyPair,
    });
    expect(pull1.status).toBe(200);
    const pulled1 = await pull1.json();
    const fromDev2 = pulled1.ratings.find((r) => r.gameId === '8002');
    expect(fromDev2).toBeTruthy();
    expect(fromDev2.stars).toBe(3.25);
    expect(fromDev2.deviceId).toBe(dev2.deviceId);
    // And device 1's own rating is still there.
    expect(pulled1.ratings.map((r) => r.gameId).sort()).toEqual(['8001', '8002']);
  });

  it('rate-limits /v1/verify per IP in addition to the signature gate', async () => {
    const ip = '5.5.5.5';
    const hourStart = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
    await testEnv.DB.prepare(
      `INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, ?)
       ON CONFLICT(bucket) DO UPDATE SET count = ?`,
    )
      .bind(
        `vf:${ip}:${hourStart}`,
        hourStart,
        VERIFY_PER_IP_PER_HOUR,
        VERIFY_PER_IP_PER_HOUR,
      )
      .run();

    const res = await postJson(
      '/v1/verify',
      { token: freshToken(), deviceId: nextDeviceId(), signature: 'AAAA' },
      { 'cf-connecting-ip': ip },
    );
    expect(res.status).toBe(429);
    expect((await res.json()).error).toBe('rate_limited');
    expect(res.headers.get('retry-after')).toBeTruthy();
  });

  it('rate-limits the outbound profile fetches per IP with a separate budget', async () => {
    const ip = 'unknown'; // no cf-connecting-ip header in these tests
    const username = nextUsername('fetchbudget');
    const token = freshToken();
    await profileWithToken(username, token);

    const hourStart = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
    await testEnv.DB.prepare(
      `INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, ?)
       ON CONFLICT(bucket) DO UPDATE SET count = ?`,
    )
      .bind(
        `vff:${ip}:${hourStart}`,
        hourStart,
        VERIFY_FETCH_BUDGET_PER_IP_PER_HOUR,
        VERIFY_FETCH_BUDGET_PER_IP_PER_HOUR,
      )
      .run();

    const bound = await bindDevice({ username, token });
    expect(bound.verifyResponse.status).toBe(429);
    expect((await bound.verifyResponse.json()).error).toBe('rate_limited');

    // The budget is charged before the fetch: no outbound request happened.
    const requests = await adminRequests();
    expect(requests.filter((r) => r.path.startsWith(`/u/${username}/`)).length).toBe(0);
  });

  it('rejects /v1/verify bodies over the 16 KB cap with 413 body_too_large', async () => {
    const big = 'x'.repeat(MAX_UNAUTH_BODY_BYTES + 1);
    const res = await fetchWorker('POST', '/v1/verify', {
      body: big,
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(413);
    expect((await res.json()).error).toBe('body_too_large');

    // No Content-Length (streamed): the byte limit still applies.
    const streamed = await fetchWorkerStreamed('POST', '/v1/verify', big);
    expect(streamed.status).toBe(413);
    expect((await streamed.json()).error).toBe('body_too_large');
  });
});

describe('POST /v1/verify siteUserId anchor (Backloggd numeric user id)', () => {
  let siteCounter = 9_000_000;
  const nextSiteUserId = () => ++siteCounter;

  it('re-attaches a new nickname to the same user row when siteUserId matches', async () => {
    const oldName = nextUsername('anchorOld');
    const siteUserId = nextSiteUserId();
    const first = await bindDevice({ username: oldName, canonical: oldName, siteUserId });
    expect(first.verifyResponse.status).toBe(200);
    const oldRow = await testEnv.DB
      .prepare('SELECT site_user_id FROM users WHERE id = ?')
      .bind(first.userId)
      .first();
    expect(oldRow.site_user_id).toBe(siteUserId);

    const pushed = await signedFetch({
      method: 'POST',
      pathAndQuery: '/v1/ratings',
      body: { ratings: [{ gameId: '9101', stars: 4.25, updatedAt: Date.now() }] },
      deviceId: first.deviceId,
      keyPair: first.keyPair,
    });
    expect(pushed.status).toBe(200);

    // The anchored row is renamed away by a device already bound to it: the
    // first device presents the new nickname with the same site id. A fresh
    // device may not re-anchor the row (the takeover guard below), so the
    // re-attach rides the bound device.
    const newName = nextUsername('anchorNew');
    const renamed = await bindDevice({
      username: newName,
      canonical: newName,
      siteUserId,
      deviceId: first.deviceId,
      keyPair: first.keyPair,
    });
    expect(renamed.verifyResponse.status).toBe(200);
    expect(renamed.userId).toBe(first.userId);
    expect(renamed.publicId).toBe(first.publicId);
    expect(renamed.verifyData.username).toBe(newName);

    const row = await testEnv.DB
      .prepare('SELECT username, username_key, site_user_id FROM users WHERE id = ?')
      .bind(first.userId)
      .first();
    expect(row.username).toBe(newName);
    expect(row.username_key).toBe(newName.toLowerCase());
    expect(row.site_user_id).toBe(siteUserId);

    // One anchored row, no second user, old name freed, ratings preserved.
    const anchored = await testEnv.DB
      .prepare('SELECT COUNT(*) AS n FROM users WHERE site_user_id = ?')
      .bind(siteUserId)
      .first();
    expect(anchored.n).toBe(1);
    const oldHolder = await testEnv.DB
      .prepare('SELECT COUNT(*) AS n FROM users WHERE username_key = ?')
      .bind(oldName.toLowerCase())
      .first();
    expect(oldHolder.n).toBe(0);
    const ratings = await testEnv.DB
      .prepare('SELECT game_id FROM ratings WHERE user_id = ?')
      .bind(first.userId)
      .all();
    expect(ratings.results.map((r) => r.game_id)).toEqual(['9101']);
  });

  it('re-attaches a rename even when the pinned name resolves to the new canonical', async () => {
    const oldName = nextUsername('anchorCanonOld');
    const siteUserId = nextSiteUserId();
    const first = await bindDevice({ username: oldName, canonical: oldName, siteUserId });
    expect(first.verifyResponse.status).toBe(200);

    const newCanonical = nextUsername('anchorCanonNew');
    const renamed = await bindDevice({
      username: oldName,
      canonical: newCanonical,
      tokenOn: { username: oldName, canonical: newCanonical },
      siteUserId,
    });
    expect(renamed.verifyResponse.status).toBe(200);
    expect(renamed.userId).toBe(first.userId);
    expect(renamed.verifyData.username).toBe(newCanonical);
    const row = await testEnv.DB
      .prepare('SELECT username, username_key FROM users WHERE id = ?')
      .bind(first.userId)
      .first();
    expect(row.username).toBe(newCanonical);
    expect(row.username_key).toBe(newCanonical.toLowerCase());
  });

  it('creates a new user row carrying a new siteUserId', async () => {
    const username = nextUsername('anchorFresh');
    const siteUserId = nextSiteUserId();
    const bound = await bindDevice({ username, canonical: username, siteUserId });
    expect(bound.verifyResponse.status).toBe(200);
    const row = await testEnv.DB
      .prepare('SELECT site_user_id FROM users WHERE id = ?')
      .bind(bound.userId)
      .first();
    expect(row.site_user_id).toBe(siteUserId);
  });

  it('verify without siteUserId behaves as before and leaves site_user_id NULL', async () => {
    const username = nextUsername('anchorAbsent');
    const bound = await bindDevice({ username, canonical: username });
    expect(bound.verifyResponse.status).toBe(200);
    const row = await testEnv.DB
      .prepare('SELECT site_user_id FROM users WHERE id = ?')
      .bind(bound.userId)
      .first();
    expect(row.site_user_id).toBeNull();
    // A same-name second device still attaches via the username-key path.
    const second = await bindDevice({ username, canonical: username });
    expect(second.verifyResponse.status).toBe(200);
    expect(second.userId).toBe(bound.userId);
  });

  it('rejects a non-positive-integer siteUserId with 400 before consuming the token', async () => {
    const badValues = [0, -1, 1.5, '1121379', null, true, 9007199254740992];
    for (const bad of badValues) {
      const seeded = await seedChallenge(nextUsername('anchorBad'));
      const signed = await signVerifyBody(seeded.token, seeded.deviceId, seeded.keyPair);
      const res = await postJson('/v1/verify', { ...signed, siteUserId: bad });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('invalid_site_user_id');
      const challenge = await testEnv.DB
        .prepare('SELECT used_at FROM verify_challenges WHERE token = ?')
        .bind(seeded.token)
        .first();
      expect(challenge.used_at).toBeNull();
    }
  });

  it('prevents two users from holding the same site_user_id', async () => {
    const first = await bindDevice({ username: nextUsername('anchorUniqueA'), siteUserId: nextSiteUserId() });
    expect(first.verifyResponse.status).toBe(200);
    const siteUserId = (
      await testEnv.DB.prepare('SELECT site_user_id FROM users WHERE id = ?').bind(first.userId).first()
    ).site_user_id;

    let insertErr = null;
    try {
      await testEnv.DB
        .prepare(
          'INSERT INTO users (username, username_key, public_id, site_user_id, share_enabled, created_at) VALUES (?, ?, ?, ?, 1, ?)',
        )
        .bind(nextUsername('anchorUniqueB'), nextUsername('anchorUniqueBKey'), 'f'.repeat(32), siteUserId, Date.now())
        .run();
    } catch (err) {
      insertErr = err;
    }
    expect(String(insertErr && insertErr.message)).toMatch(/UNIQUE/i);

    // A verify presenting the same site id from a device NOT bound to the
    // anchored row never moves the id: it succeeds under its own name with
    // the id dropped (soft fallback), and no second claimant row is created.
    const attach = await bindDevice({ username: nextUsername('anchorUniqueC'), siteUserId });
    expect(attach.verifyResponse.status).toBe(200);
    expect(attach.userId).not.toBe(first.userId);
    const attachRow = await testEnv.DB
      .prepare('SELECT site_user_id FROM users WHERE id = ?')
      .bind(attach.userId)
      .first();
    expect(attachRow.site_user_id).toBeNull();
    const count = await testEnv.DB
      .prepare('SELECT COUNT(*) AS n FROM users WHERE site_user_id = ?')
      .bind(siteUserId)
      .first();
    expect(count.n).toBe(1);

    // A device already bound to the anchored row can still re-attach under a
    // new name: one anchored row, no second claimant.
    const reattach = await bindDevice({
      username: nextUsername('anchorUniqueD'),
      siteUserId,
      deviceId: first.deviceId,
      keyPair: first.keyPair,
    });
    expect(reattach.verifyResponse.status).toBe(200);
    expect(reattach.userId).toBe(first.userId);
    const countAfter = await testEnv.DB
      .prepare('SELECT COUNT(*) AS n FROM users WHERE site_user_id = ?')
      .bind(siteUserId)
      .first();
    expect(countAfter.n).toBe(1);
  });

  it('does not let a fresh keypair take a renamed-away siteUserId from its holder', async () => {
    const victim = nextUsername('anchorVic');
    const siteUserId = nextSiteUserId();
    const first = await bindDevice({ username: victim, canonical: victim, siteUserId });
    expect(first.verifyResponse.status).toBe(200);

    // The victim renames away on the site; the server observes it through the
    // victim's own bound device, so the row now holds the new name and the
    // old name is free.
    const victimNew = nextUsername('anchorVicNew');
    const recovered = await bindDevice({
      username: victim,
      canonical: victimNew,
      tokenOn: { username: victim, canonical: victimNew },
      siteUserId,
      deviceId: first.deviceId,
      keyPair: first.keyPair,
    });
    expect(recovered.verifyResponse.status).toBe(200);
    expect(recovered.userId).toBe(first.userId);

    // An attacker with a fresh keypair presents the victim's siteUserId plus
    // a free name: the bind succeeds, but the id stays with the victim.
    const attackerName = nextUsername('anchorAtt');
    const attack = await bindDevice({ username: attackerName, canonical: attackerName, siteUserId });
    expect(attack.verifyResponse.status).toBe(200);
    const attackerRow = await testEnv.DB
      .prepare('SELECT site_user_id FROM users WHERE id = ?')
      .bind(attack.userId)
      .first();
    expect(attackerRow.site_user_id).toBeNull();

    const row = await testEnv.DB
      .prepare('SELECT username, username_key, site_user_id FROM users WHERE id = ?')
      .bind(first.userId)
      .first();
    expect(row.username).toBe(victimNew);
    expect(row.site_user_id).toBe(siteUserId);
  });

  it('rejects a device bound to another user presenting the anchored siteUserId', async () => {
    const victim = nextUsername('anchorVic2');
    const siteUserId = nextSiteUserId();
    const first = await bindDevice({ username: victim, canonical: victim, siteUserId });
    expect(first.verifyResponse.status).toBe(200);

    // The attacker binds their own account first (their own row), then
    // presents the victim's siteUserId from that device under a third, free
    // name: a device bound to another row may not re-anchor the victim's row.
    const own = await bindDevice({ username: nextUsername('anchorOwn2') });
    expect(own.verifyResponse.status).toBe(200);

    const freeName = nextUsername('anchorFree2');
    const attack = await bindDevice({
      username: freeName,
      canonical: freeName,
      siteUserId,
      deviceId: own.deviceId,
      keyPair: own.keyPair,
    });
    // The id is dropped, then the device's own binding rejects the second
    // account: the id is never taken from the victim.
    expect(attack.verifyResponse.status).toBe(409);
    expect(attack.verifyData.error).toBe('device_conflict');

    // The victim's row is untouched and still holds exactly one claimant.
    const row = await testEnv.DB
      .prepare('SELECT username, site_user_id FROM users WHERE id = ?')
      .bind(first.userId)
      .first();
    expect(row.username).toBe(victim);
    expect(row.site_user_id).toBe(siteUserId);
    const count = await testEnv.DB
      .prepare('SELECT COUNT(*) AS n FROM users WHERE site_user_id = ?')
      .bind(siteUserId)
      .first();
    expect(count.n).toBe(1);
  });

  it('keeps a squatted siteUserId with its holder and lets the holder correct its own id', async () => {
    // Trust-on-first-use: an attacker binds a fresh username and presents the
    // victim's numeric site id first, so the attacker row holds it.
    const attackerName = nextUsername('anchorSquat');
    const siteUserId = nextSiteUserId();
    const attacker = await bindDevice({
      username: attackerName,
      canonical: attackerName,
      siteUserId,
    });
    expect(attacker.verifyResponse.status).toBe(200);
    const attackerHeld = await testEnv.DB
      .prepare('SELECT site_user_id FROM users WHERE id = ?')
      .bind(attacker.userId)
      .first();
    expect(attackerHeld.site_user_id).toBe(siteUserId);

    // The real owner verifies under their own username with the same site
    // id: token proof never moves the id, so the owner binds without it and
    // the holder keeps it.
    const victimName = nextUsername('anchorOwner');
    const victim = await bindDevice({
      username: victimName,
      canonical: victimName,
      siteUserId,
    });
    expect(victim.verifyResponse.status).toBe(200);
    expect(victim.userId).toBeGreaterThan(0);
    expect(victim.userId).not.toBe(attacker.userId);
    expect(victim.verifyData.username).toBe(victimName);

    const victimRow = await testEnv.DB
      .prepare('SELECT username, username_key, site_user_id FROM users WHERE id = ?')
      .bind(victim.userId)
      .first();
    expect(victimRow.username).toBe(victimName);
    expect(victimRow.username_key).toBe(victimName.toLowerCase());
    expect(victimRow.site_user_id).toBeNull();

    const attackerRow = await testEnv.DB
      .prepare('SELECT username_key, site_user_id FROM users WHERE id = ?')
      .bind(attacker.userId)
      .first();
    expect(attackerRow.username_key).toBe(attackerName.toLowerCase());
    expect(attackerRow.site_user_id).toBe(siteUserId);

    // The holder's own bound device can correct its row's id after the token
    // validates: the old id is released and the new one adopted.
    const correctedSiteUserId = nextSiteUserId();
    const corrected = await bindDevice({
      username: attackerName,
      canonical: attackerName,
      siteUserId: correctedSiteUserId,
      deviceId: attacker.deviceId,
      keyPair: attacker.keyPair,
    });
    expect(corrected.verifyResponse.status).toBe(200);
    expect(corrected.userId).toBe(attacker.userId);
    const correctedRow = await testEnv.DB
      .prepare('SELECT site_user_id FROM users WHERE id = ?')
      .bind(attacker.userId)
      .first();
    expect(correctedRow.site_user_id).toBe(correctedSiteUserId);
    const oldHolders = await testEnv.DB
      .prepare('SELECT COUNT(*) AS n FROM users WHERE site_user_id = ?')
      .bind(siteUserId)
      .first();
    expect(oldHolders.n).toBe(0);
  });
});
// Release 2.3.0 "two-reader verify": the list_title carrier (Read A). The
// Anubis-free turbo list search proves ownership through a PUBLIC list titled
// exactly the token; the href carries the owner's canonical display case.
describe('POST /v1/verify carrier list_title (Read A)', () => {
  /** Register the token list and drive a signed list_title verify. */
  async function readA(username, listOpts, bodyExtra) {
    const seeded = await seedChallenge(username);
    if (listOpts) {
      await adminList({ owner: username, title: seeded.token, ...listOpts });
    }
    const body = {
      ...(await signVerifyBody(seeded.token, seeded.deviceId, seeded.keyPair, undefined, {
        carrier: 'list_title',
        claimNewAccount: Boolean(bodyExtra && bodyExtra.claimNewAccount),
      })),
      carrier: 'list_title',
      ...bodyExtra,
    };
    const res = await postJson('/v1/verify', body);
    return { ...seeded, res, data: await res.clone().json() };
  }

  it('verifies through the turbo search and takes the canonical case from the href', async () => {
    const username = nextUsername('reada');
    const canonical = username.charAt(0).toUpperCase() + username.slice(1);
    const { res, data, token, deviceId } = await readA(username, { ownerHref: canonical });

    expect(res.status).toBe(200);
    expect(data.username).toBe(canonical);
    expect(data.userId).toBeGreaterThan(0);

    const challenge = await testEnv.DB
      .prepare('SELECT used_at FROM verify_challenges WHERE token = ?')
      .bind(token)
      .first();
    expect(challenge.used_at).toBeGreaterThan(0);
    const device = await testEnv.DB
      .prepare('SELECT user_id FROM devices WHERE device_id = ?')
      .bind(deviceId)
      .first();
    expect(device.user_id).toBe(data.userId);

    // Read A never touches the Anubis-walled /u/* pages: the turbo search is
    // the only Backloggd request.
    const requests = await adminRequests();
    expect(requests.filter((r) => r.path.startsWith('/u/')).length).toBe(0);
    expect(requests.filter((r) => r.path === '/search/results.turbo_stream').length).toBe(1);
  });

  it('404s token_not_found on an empty search without consuming the challenge (never auto-escalates)', async () => {
    const username = nextUsername('readamiss');
    // The list exists but is private: invisible to the turbo search, and the
    // server must NOT escalate to the relayed read on its own.
    const { res, data, token } = await readA(username, { hidden: true });

    expect(res.status).toBe(404);
    expect(data.error).toBe('token_not_found');
    const challenge = await testEnv.DB
      .prepare('SELECT used_at, pow_id FROM verify_challenges WHERE token = ?')
      .bind(token)
      .first();
    expect(challenge.used_at).toBeNull();
    expect(challenge.pow_id).toBeNull();
    const requests = await adminRequests();
    expect(requests.filter((r) => r.path.startsWith('/u/')).length).toBe(0);
  });

  it('503s retry_later when the turbo search returns a non-200 status without consuming the challenge', async () => {
    const username = nextUsername('reada503');
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('/search/results.turbo_stream')) {
        return new Response('upstream unavailable', { status: 503 });
      }
      return origFetch(input, init);
    };
    let result;
    try {
      result = await readA(username, null);
    } finally {
      globalThis.fetch = origFetch;
    }

    expect(result.res.status).toBe(503);
    expect(result.data.error).toBe('retry_later');
    expect(result.res.headers.get('retry-after')).toBe('30');
    const challenge = await testEnv.DB
      .prepare('SELECT used_at FROM verify_challenges WHERE token = ?')
      .bind(result.token)
      .first();
    expect(challenge.used_at).toBeNull();
  });

  it('409s username_changed when the matching card resolves under another owner', async () => {
    const username = nextUsername('readamove');
    const { res, data, token } = await readA(username, { ownerHref: 'SomeoneElse' });

    expect(res.status).toBe(409);
    expect(data.error).toBe('username_changed');
    expect(data.canonicalUsername).toBe('SomeoneElse');
    const challenge = await testEnv.DB
      .prepare('SELECT used_at FROM verify_challenges WHERE token = ?')
      .bind(token)
      .first();
    expect(challenge.used_at).toBeNull();
  });

  it('prefers the pinned owner card when a stranger list shares the slug', async () => {
    const username = nextUsername('readapref');
    const canonical = username.charAt(0).toUpperCase() + username.slice(1);
    // The fake search returns the stranger's card FIRST: the real search order
    // is not the pinned owner's, and taking the first slug match would report
    // username_changed for a legitimate owner.
    const { res, data, token } = await readA(username, {
      ownerHref: canonical,
      extraCards: [{ owner: 'Stranger' }],
    });

    expect(res.status).toBe(200);
    expect(data.username).toBe(canonical);
    const challenge = await testEnv.DB
      .prepare('SELECT used_at FROM verify_challenges WHERE token = ?')
      .bind(token)
      .first();
    expect(challenge.used_at).toBeGreaterThan(0);
  });

  it('verifies even when the list PAGE is Anubis-walled (the turbo surface is Anubis-free)', async () => {
    const username = nextUsername('readawall');
    const { res, data } = await readA(username, { anubis: { difficulty: 2 } });

    expect(res.status).toBe(200);
    expect(data.username.toLowerCase()).toBe(username);
  });

  it('rejects an unknown carrier with 400 before any fetch', async () => {
    const username = nextUsername('readacarr');
    const { res, data } = await readA(username, null, { carrier: 'carrier_pigeon' });

    expect(res.status).toBe(400);
    expect(data.error).toBe('invalid_carrier');
    const requests = await adminRequests();
    expect(requests.length).toBe(0);
  });

  it('charges the outbound-fetch budget before the turbo request', async () => {
    const ip = 'unknown';
    const hourStart = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
    await testEnv.DB.prepare(
      `INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, ?)
       ON CONFLICT(bucket) DO UPDATE SET count = ?`,
    )
      .bind(`vff:${ip}:${hourStart}`, hourStart, VERIFY_FETCH_BUDGET_PER_IP_PER_HOUR, VERIFY_FETCH_BUDGET_PER_IP_PER_HOUR)
      .run();

    const username = nextUsername('readabudget');
    const { res, data } = await readA(username, null);

    expect(res.status).toBe(429);
    expect(data.error).toBe('rate_limited');
    const requests = await adminRequests();
    expect(requests.filter((r) => r.path === '/search/results.turbo_stream').length).toBe(0);
  });
});
