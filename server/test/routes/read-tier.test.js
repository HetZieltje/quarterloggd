// Route tests: GET /v1/users/{username}/ratings - the anonymous read tier
// (ARCHITECTURE.md 5.4, 7, 11) plus CORS allowlist behaviour.
import { describe, it, expect, beforeEach } from 'vitest';

import {
  testEnv,
  fetchWorker,
  signedFetch,
  bindDevice,
  nextUsername,
  adminReset,
  adminProfile,
  resetRateCounters,
} from './helpers/client.js';
import {
  READ_ANON_PER_HOUR,
  READ_ANON_USERNAMES_PER_HOUR,
  READ_SIGNED_PER_HOUR,
  READ_SIGNED_USERNAMES_PER_HOUR,
  READ_SIGNED_PER_IP_PER_HOUR,
  HOUR_MS,
} from '../../src/ratelimit.js';

const ALLOWED_ORIGIN = 'chrome-extension://testextension';
const BACKLOGGD_ORIGIN = 'https://backloggd.com';

beforeEach(async () => {
  await adminReset();
  await resetRateCounters();
});

/** Bind a user and push one rating so reads have content. */
async function sharerWithRating(username = nextUsername('share')) {
  const bound = await bindDevice({ username });
  expect(bound.verifyResponse.status).toBe(200);
  await signedFetch({
    method: 'POST',
    pathAndQuery: '/v1/ratings',
    body: { ratings: [{ gameId: '4242', stars: 4.25, updatedAt: Date.now() }] },
    deviceId: bound.deviceId,
    keyPair: bound.keyPair,
  });
  return bound;
}

function anonRead(username, query = '', headers = {}) {
  return fetchWorker('GET', `/v1/users/${username}/ratings${query}`, { headers });
}

describe('read tier semantics', () => {
  it('anonymous read of a sharer returns the ratings', async () => {
    const bound = await sharerWithRating();
    const res = await anonRead(bound.username.toLowerCase(), '', {
      'cf-connecting-ip': '5.5.5.5',
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ratings).toHaveLength(1);
    expect(data.ratings[0].gameId).toBe('4242');
    expect(data.ratings[0].stars).toBe(4.25);
    expect(data.more).toBe(false);
    // Provenance stays owner-only: the anonymous tier must not hand out
    // device ids (they are the handle for the rename-recovery takeover).
    expect(data.ratings[0]).not.toHaveProperty('deviceId');
  });

  it('returns siteUserId alongside userId and publicId only when set', async () => {
    const siteUserId = 8_877_6655;
    const anchored = await bindDevice({ username: nextUsername('anchored'), siteUserId });
    expect(anchored.verifyResponse.status).toBe(200);
    const anchoredRes = await anonRead(anchored.username.toLowerCase(), '', {
      'cf-connecting-ip': '5.5.5.61',
    });
    expect(anchoredRes.status).toBe(200);
    const anchoredData = await anchoredRes.json();
    expect(anchoredData.userId).toBe(anchored.userId);
    expect(anchoredData.publicId).toBe(anchored.publicId);
    expect(anchoredData.siteUserId).toBe(siteUserId);

    const plain = await bindDevice({ username: nextUsername('unanchored') });
    expect(plain.verifyResponse.status).toBe(200);
    const plainRes = await anonRead(plain.username.toLowerCase(), '', {
      'cf-connecting-ip': '5.5.5.62',
    });
    expect(plainRes.status).toBe(200);
    const plainData = await plainRes.json();
    expect(plainData.userId).toBe(plain.userId);
    expect(plainData.publicId).toBe(plain.publicId);
    expect(plainData).not.toHaveProperty('siteUserId');
  });

  it('keeps a siteUserId with its holder when another username presents it', async () => {
    const siteUserId = 8_877_6656;
    const holderName = nextUsername('readHolder');
    const holder = await bindDevice({ username: holderName, canonical: holderName, siteUserId });
    expect(holder.verifyResponse.status).toBe(200);

    // Token proof of another username never moves the id: the bind succeeds
    // without it (soft fallback) and the holder keeps it.
    const ownerName = nextUsername('readOwner');
    const owner = await bindDevice({ username: ownerName, canonical: ownerName, siteUserId });
    expect(owner.verifyResponse.status).toBe(200);
    expect(owner.userId).not.toBe(holder.userId);

    const ownerRes = await anonRead(owner.username.toLowerCase(), '', {
      'cf-connecting-ip': '5.5.5.63',
    });
    expect(ownerRes.status).toBe(200);
    const ownerData = await ownerRes.json();
    expect(ownerData.userId).toBe(owner.userId);
    expect(ownerData).not.toHaveProperty('siteUserId');

    const holderRes = await anonRead(holder.username.toLowerCase(), '', {
      'cf-connecting-ip': '5.5.5.64',
    });
    expect(holderRes.status).toBe(200);
    const holderData = await holderRes.json();
    expect(holderData.userId).toBe(holder.userId);
    expect(holderData.siteUserId).toBe(siteUserId);
  });

  it('unregistered, unverified and share-off all return the same 404-shaped emptiness', async () => {
    const unregistered = nextUsername('nobody');
    const resUnregistered = await anonRead(unregistered, '', {
      'cf-connecting-ip': '5.5.5.6',
    });
    expect(resUnregistered.status).toBe(404);
    const bodyUnregistered = await resUnregistered.json();

    // Share off.
    const sharer = await sharerWithRating();
    await signedFetch({
      method: 'PATCH',
      pathAndQuery: '/v1/me',
      body: { shareEnabled: false },
      deviceId: sharer.deviceId,
      keyPair: sharer.keyPair,
    });
    const resShareOff = await anonRead(sharer.username.toLowerCase(), '', {
      'cf-connecting-ip': '5.5.5.7',
    });
    expect(resShareOff.status).toBe(404);
    const bodyShareOff = await resShareOff.json();

    // Unverified (username_key NULLed by rename detection).
    const renamed = nextUsername('renamed');
    const bound = await bindDevice({ username: renamed });
    expect(bound.verifyResponse.status).toBe(200);
    await testEnv.DB
      .prepare('UPDATE users SET username_key = NULL WHERE id = ?')
      .bind(bound.userId)
      .run();
    const resUnverified = await anonRead(renamed, '', { 'cf-connecting-ip': '5.5.5.8' });
    expect(resUnverified.status).toBe(404);
    const bodyUnverified = await resUnverified.json();

    // Identical shape everywhere: nothing leaks existence or share state.
    const shape = { ratings: [], cursor: null, more: false };
    expect(bodyUnregistered).toEqual(shape);
    expect(bodyShareOff).toEqual(shape);
    expect(bodyUnverified).toEqual(shape);
  });

  it("the owner's own devices see the full corpus even with sharing off", async () => {
    const bound = await sharerWithRating();
    await signedFetch({
      method: 'PATCH',
      pathAndQuery: '/v1/me',
      body: { shareEnabled: false },
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });

    const res = await signedFetch({
      method: 'GET',
      pathAndQuery: `/v1/users/${bound.username.toLowerCase()}/ratings`,
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ratings).toHaveLength(1);
    expect(data.ratings[0].gameId).toBe('4242');
  });

  it('rejects username charset injection before any lookup', async () => {
    for (const bad of [
      "bob'; DROP TABLE users;--",
      'bob/x',
      'b ob',
      'a'.repeat(33),
    ]) {
      const res = await fetchWorker('GET', `/v1/users/${encodeURIComponent(bad)}/ratings`, {
        headers: { 'cf-connecting-ip': '5.5.5.9' },
      });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect((await res.json()).error).toBe('invalid_username');
    }
  });

  it('paginates reads with the 500-rating page cap', async () => {
    const bound = await sharerWithRating();
    await testEnv.DB.prepare(
      `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM seq WHERE x < 501)
       INSERT INTO ratings (user_id, game_id, stars, updated_at, received_at, device_id)
       SELECT ?, printf('300%04d', x), 4, 1000, 1000, 'seed' FROM seq`,
    )
      .bind(bound.userId)
      .run();

    const first = await anonRead(bound.username.toLowerCase(), '', {
      'cf-connecting-ip': '5.5.6.0',
    });
    const firstData = await first.json();
    expect(firstData.ratings).toHaveLength(500);
    expect(firstData.more).toBe(true);
    expect(firstData.cursor).toBe('3000500');

    const second = await anonRead(
      bound.username.toLowerCase(),
      `?cursor=${firstData.cursor}`,
      { 'cf-connecting-ip': '5.5.6.0' },
    );
    const secondData = await second.json();
    // The leftover seeded row plus the pushed rating (which sorts after).
    expect(secondData.ratings).toHaveLength(2);
    expect(secondData.ratings.map((r) => r.gameId)).toEqual(['3000501', '4242']);
    expect(secondData.more).toBe(false);
  });
});

describe('read tier rate limits', () => {
  it('anonymous IPs get 120 reads/hour', async () => {
    const bound = await sharerWithRating();
    const ip = '6.6.6.6';
    const now = Date.now();
    const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS;

    // Seed the counter at the limit minus one.
    await testEnv.DB.prepare(
      `INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, ?)
       ON CONFLICT(bucket) DO UPDATE SET count = ?`,
    )
      .bind(`r:ip:${ip}:${hourStart}`, hourStart, READ_ANON_PER_HOUR - 1, READ_ANON_PER_HOUR - 1)
      .run();

    const atLimit = await anonRead(bound.username.toLowerCase(), '', {
      'cf-connecting-ip': ip,
    });
    expect(atLimit.status).toBe(200); // the limit-th read still passes

    const over = await anonRead(bound.username.toLowerCase(), '', {
      'cf-connecting-ip': ip,
    });
    expect(over.status).toBe(429);
    const data = await over.json();
    expect(data.error).toBe('too_many_reads');
    expect(data.retryAfterSeconds).toBe(Number(over.headers.get('retry-after')));
  });

  it('parallel reads cannot overshoot the counter at the limit', async () => {
    const bound = await sharerWithRating();
    const ip = '6.6.6.9';
    const now = Date.now();
    const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS;
    await testEnv.DB.prepare(
      `INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, ?)
       ON CONFLICT(bucket) DO UPDATE SET count = ?`,
    )
      .bind(`r:ip:${ip}:${hourStart}`, hourStart, READ_ANON_PER_HOUR - 1, READ_ANON_PER_HOUR - 1)
      .run();

    const [a, b] = await Promise.all([
      anonRead(bound.username.toLowerCase(), '', { 'cf-connecting-ip': ip }),
      anonRead(bound.username.toLowerCase(), '', { 'cf-connecting-ip': ip }),
    ]);
    // Exactly one of the two takes the last slot, whichever order they run in.
    expect([a.status, b.status].sort()).toEqual([200, 429]);
  });

  it('anonymous IPs get 30 distinct usernames/hour; repeats are free', async () => {
    const bound = await sharerWithRating();
    const ip = '6.6.6.7';
    const now = Date.now();
    const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS;

    // Seed the distinct counter at the limit.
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

    // A brand-new username is denied...
    const fresh = await anonRead(nextUsername('distinct'), '', { 'cf-connecting-ip': ip });
    expect(fresh.status).toBe(429);
    const data = await fresh.json();
    expect(data.error).toBe('too_many_usernames');
    expect(data.retryAfterSeconds).toBe(Number(fresh.headers.get('retry-after')));

    // ...but a username already seen this hour is allowed through.
    await testEnv.DB.prepare(
      'INSERT INTO rate_reads_seen (ip, username_key, hour_start) VALUES (?, ?, ?)',
    )
      .bind(`ip:${ip}`, bound.username.toLowerCase(), hourStart)
      .run();
    const seen = await anonRead(bound.username.toLowerCase(), '', { 'cf-connecting-ip': ip });
    expect(seen.status).toBe(200);
  });

  it('signed devices get the higher per-device tier plus a shared per-IP ceiling', async () => {
    const bound = await sharerWithRating();
    const now = Date.now();
    const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS;

    // Seed the signed read counter at the limit.
    await testEnv.DB.prepare(
      `INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, ?)
       ON CONFLICT(bucket) DO UPDATE SET count = ?`,
    )
      .bind(
        `r:dev:${bound.deviceId}:${hourStart}`,
        hourStart,
        READ_SIGNED_PER_HOUR,
        READ_SIGNED_PER_HOUR,
      )
      .run();

    const res = await signedFetch({
      method: 'GET',
      pathAndQuery: `/v1/users/${bound.username.toLowerCase()}/ratings`,
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(res.status).toBe(429);
    expect((await res.json()).error).toBe('too_many_reads');

    // Clear the reads bucket so the next request reaches the distinct check.
    await testEnv.DB.prepare('DELETE FROM rate_counters WHERE bucket = ?')
      .bind(`r:dev:${bound.deviceId}:${hourStart}`)
      .run();

    // Distinct-username limit for signed devices is keyed on the device.
    await testEnv.DB.prepare(
      `INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, ?)
       ON CONFLICT(bucket) DO UPDATE SET count = ?`,
    )
      .bind(
        `ru:dev:${bound.deviceId}:${hourStart}`,
        hourStart,
        READ_SIGNED_USERNAMES_PER_HOUR,
        READ_SIGNED_USERNAMES_PER_HOUR,
      )
      .run();
    const fresh = await signedFetch({
      method: 'GET',
      pathAndQuery: `/v1/users/${nextUsername('signedistinct')}/ratings`,
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(fresh.status).toBe(429);
    expect((await fresh.json()).error).toBe('too_many_usernames');
  });

  it('charges the signed tier per-IP ceiling on top of the per-device budget', async () => {
    const bound = await sharerWithRating();
    const now = Date.now();
    const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS;

    // The device's own bucket is fresh, so only the shared per-IP ceiling can
    // reject this read: device ids are client-chosen, and without the ceiling
    // one IP could mint unlimited ids and bypass every per-device limit.
    await testEnv.DB.prepare(
      `INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, ?)
       ON CONFLICT(bucket) DO UPDATE SET count = ?`,
    )
      .bind(
        `rip:unknown:${hourStart}`,
        hourStart,
        READ_SIGNED_PER_IP_PER_HOUR,
        READ_SIGNED_PER_IP_PER_HOUR,
      )
      .run();

    const res = await signedFetch({
      method: 'GET',
      pathAndQuery: `/v1/users/${bound.username.toLowerCase()}/ratings`,
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(res.status).toBe(429);
    expect((await res.json()).error).toBe('too_many_reads');
    expect(res.headers.get('retry-after')).toBeTruthy();

    // The per-device bucket was not charged by the rejected read.
    const device = await testEnv.DB
      .prepare('SELECT count FROM rate_counters WHERE bucket = ?')
      .bind(`r:dev:${bound.deviceId}:${hourStart}`)
      .first();
    expect(device).toBeFalsy();
  });

  it('a request with malformed signing headers is rejected, not downgraded to anonymous', async () => {
    const bound = await sharerWithRating();
    const res = await fetchWorker(
      'GET',
      `/v1/users/${bound.username.toLowerCase()}/ratings`,
      { headers: { 'x-qs-device': bound.deviceId } }, // only one signing header
    );
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('missing_signing_headers');
  });
});

describe('CORS allowlist (section 7)', () => {
  it('answers OPTIONS preflight for allowed origins', async () => {
    for (const origin of [ALLOWED_ORIGIN, BACKLOGGD_ORIGIN]) {
      const res = await fetchWorker('OPTIONS', '/v1/users/someone/ratings', {
        headers: { origin, 'access-control-request-method': 'GET' },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get('access-control-allow-origin')).toBe(origin);
      expect(res.headers.get('access-control-allow-methods')).toContain('GET');
      expect(res.headers.get('access-control-allow-headers')).toContain('X-QS-Signature');
    }
  });

  it('does not grant CORS headers to disallowed origins (no wildcard)', async () => {
    const res = await fetchWorker('OPTIONS', '/v1/users/someone/ratings', {
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('actual GET responses carry the allow-origin header for allowed origins only', async () => {
    const bound = await sharerWithRating();

    const allowed = await fetchWorker(
      'GET',
      `/v1/users/${bound.username.toLowerCase()}/ratings`,
      { headers: { origin: ALLOWED_ORIGIN, 'cf-connecting-ip': '7.7.7.1' } },
    );
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);

    const denied = await fetchWorker(
      'GET',
      `/v1/users/${bound.username.toLowerCase()}/ratings`,
      { headers: { origin: 'https://evil.example', 'cf-connecting-ip': '7.7.7.2' } },
    );
    expect(denied.status).toBe(200);
    expect(denied.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('backloggd.com origin is always allowed (extension origins come from env)', async () => {
    const bound = await sharerWithRating();
    const res = await fetchWorker(
      'GET',
      `/v1/users/${bound.username.toLowerCase()}/ratings`,
      { headers: { origin: BACKLOGGD_ORIGIN, 'cf-connecting-ip': '7.7.7.3' } },
    );
    expect(res.headers.get('access-control-allow-origin')).toBe(BACKLOGGD_ORIGIN);
  });
});