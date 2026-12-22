// Route tests: signed-request auth middleware (ARCHITECTURE.md 5.2).
// Covers header validation, device lookup, signature check, clock window,
// nonce replay + purge, and per-device rate limits.
import { describe, it, expect, beforeEach } from 'vitest';

import worker from '../../src/index.js';
import {
  testEnv,
  fetchWorker,
  signedFetch,
  bindDevice,
  nextDeviceId,
  nextUsername,
  adminReset,
  resetRateCounters,
  randomNonce,
  signRequest,
} from './helpers/client.js';
import { generateKeyPair } from '../../src/canonical.js';
import { MAX_SIGNED_BODY_BYTES } from '../../src/http.js';
import { CLOCK_WINDOW_MS, NONCE_PURGE_MS } from '../../src/lww.js';
import { LEGACY_REQUEST_CANONICAL_CUTOFF_MS } from '../../src/auth.js';

beforeEach(async () => {
  await adminReset();
  await resetRateCounters();
});

describe('auth middleware', () => {
  it('rejects requests missing signing headers', async () => {
    const res = await fetchWorker('GET', '/v1/me');
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('missing_signing_headers');
  });

  it('rejects malformed device id, nonce and timestamp', async () => {
    const kp = await generateKeyPair();
    const deviceId = nextDeviceId();

    const badDevice = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      deviceId: 'has space',
      keyPair: kp,
    });
    expect(badDevice.status).toBe(401);
    expect((await badDevice.json()).error).toBe('invalid_device_id');

    const badNonce = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      deviceId,
      keyPair: kp,
      nonce: 'not-hex',
    });
    expect(badNonce.status).toBe(401);
    expect((await badNonce.json()).error).toBe('invalid_nonce');

    const badTs = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      deviceId,
      keyPair: kp,
      timestamp: 'abc',
    });
    expect(badTs.status).toBe(401);
    expect((await badTs.json()).error).toBe('invalid_timestamp');
  });

  it('rejects unknown devices', async () => {
    const kp = await generateKeyPair();
    const res = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      deviceId: nextDeviceId(),
      keyPair: kp,
    });
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('unknown_device');
  });

  it('accepts a correctly signed request after binding', async () => {
    const bound = await bindDevice({ username: nextUsername('auth') });
    expect(bound.verifyResponse.status).toBe(200);

    const res = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.userId).toBe(bound.userId);
    expect(data.devices.length).toBe(1);
    expect(data.devices[0].deviceId).toBe(bound.deviceId);
  });

  it('rejects a forged signature (wrong key signs the canonical)', async () => {
    const bound = await bindDevice({ username: nextUsername('forge') });
    const forgery = await generateKeyPair();

    const res = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      deviceId: bound.deviceId,
      keyPair: forgery, // correct device, wrong key
    });
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('invalid_signature');
  });

  it('rejects a signature over a different path than the one requested', async () => {
    const bound = await bindDevice({ username: nextUsername('pathswap') });

    // Sign /v1/me but request /v1/ratings.
    const { headers, bodyOut } = await signRequest({
      method: 'GET',
      pathAndQuery: '/v1/me',
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    const res = await fetchWorker('GET', '/v1/ratings', { headers });
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('invalid_signature');
    void bodyOut;
  });

  it('rejects a signature over a different body than the one sent', async () => {
    const bound = await bindDevice({ username: nextUsername('bodyswap') });

    const { headers } = await signRequest({
      method: 'POST',
      pathAndQuery: '/v1/ratings',
      body: { ratings: [] },
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    const res = await fetchWorker('POST', '/v1/ratings', {
      headers,
      body: { ratings: [{ gameId: '1', stars: 4, updatedAt: Date.now() }] },
    });
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('invalid_signature');
  });

  it('rejects signed request bodies over the 256 KB cap with 413', async () => {
    const bound = await bindDevice({ username: nextUsername('bigbody') });
    const big = 'x'.repeat(MAX_SIGNED_BODY_BYTES + 1);

    const res = await signedFetch({
      method: 'POST',
      pathAndQuery: '/v1/ratings',
      body: big,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(res.status).toBe(413);
    expect((await res.json()).error).toBe('body_too_large');
  });

  it('bodyless requests sign the empty-string hash', async () => {
    // DELETE without body must verify with sha256("") as bodyHash.
    const bound = await bindDevice({ username: nextUsername('bodyless') });
    const res = await signedFetch({
      method: 'DELETE',
      pathAndQuery: '/v1/ratings/999999', // tombstone of a never-set game
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
  });

  it('rejects timestamps outside the 5-minute window (past and future)', async () => {
    const bound = await bindDevice({ username: nextUsername('clock') });
    const now = Date.now();

    const past = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
      timestamp: now - CLOCK_WINDOW_MS - 1000,
    });
    expect(past.status).toBe(401);
    expect((await past.json()).error).toBe('timestamp_out_of_window');

    const future = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
      timestamp: now + CLOCK_WINDOW_MS + 1000,
    });
    expect(future.status).toBe(401);
    expect((await future.json()).error).toBe('timestamp_out_of_window');

    // Just inside the window works.
    const edge = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
      timestamp: now - CLOCK_WINDOW_MS + 5000,
    });
    expect(edge.status).toBe(200);
  });

  it('rejects a replayed nonce and purges nonces older than 15 minutes', async () => {
    const bound = await bindDevice({ username: nextUsername('nonce') });
    const nonce = randomNonce();

    const first = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
      nonce,
    });
    expect(first.status).toBe(200);

    const replay = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
      nonce, // same nonce again
    });
    expect(replay.status).toBe(401);
    expect((await replay.json()).error).toBe('replayed_nonce');

    // A stale nonce row is NOT purged per request anymore: the daily cron
    // owns nonce expiry, so the row survives the next authenticated request
    // and is gone only after the cron runs.
    const now = Date.now();
    await testEnv.DB.prepare(
      'INSERT INTO nonces (device_id, nonce, seen_at) VALUES (?, ?, ?)',
    ).bind(bound.deviceId, 'a'.repeat(32), now - NONCE_PURGE_MS - 60_000).run();
    const after = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(after.status).toBe(200);
    const stillThere = await testEnv.DB
      .prepare('SELECT 1 FROM nonces WHERE device_id = ? AND nonce = ?')
      .bind(bound.deviceId, 'a'.repeat(32))
      .first();
    expect(stillThere).toBeTruthy();
    await worker.scheduled({}, testEnv, {});
    const stale = await testEnv.DB
      .prepare('SELECT 1 FROM nonces WHERE device_id = ? AND nonce = ?')
      .bind(bound.deviceId, 'a'.repeat(32))
      .first();
    expect(stale).toBeFalsy();
  });

  it('nonces are scoped per device (same nonce on another device is fine)', async () => {
    const username = nextUsername('noncescope');
    const a = await bindDevice({ username });
    // Same keypair reused here; a distinct keypair now also attaches a
    // second device on token proof alone (accepted squat window).
    const b = await bindDevice({ username, keyPair: a.keyPair }); // same user, second device
    const nonce = randomNonce();

    const ra = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      deviceId: a.deviceId,
      keyPair: a.keyPair,
      nonce,
    });
    expect(ra.status).toBe(200);
    const rb = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      deviceId: b.deviceId,
      keyPair: b.keyPair,
      nonce, // same nonce, different device
    });
    expect(rb.status).toBe(200);
  });

  it('enforces per-device request rate limits', async () => {
    const bound = await bindDevice({ username: nextUsername('devlimit') });
    const now = Date.now();
    const hourStart = Math.floor(now / 3_600_000) * 3_600_000;

    // Seed the device counter at the cap.
    await testEnv.DB.prepare(
      `INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, 600)
       ON CONFLICT(bucket) DO UPDATE SET count = 600`,
    ).bind(`d:${bound.deviceId}:${hourStart}`, hourStart).run();

    const nonce = randomNonce();
    const res = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
      nonce,
    });
    expect(res.status).toBe(429);
    const data = await res.json();
    expect(data.error).toBe('device_rate_limited');
    expect(data.retryAfterSeconds).toBe(Number(res.headers.get('retry-after')));

    // The nonce stays recorded on 429 so the captured request cannot be replayed.
    const recorded = await testEnv.DB
      .prepare('SELECT 1 FROM nonces WHERE device_id = ? AND nonce = ?')
      .bind(bound.deviceId, nonce)
      .first();
    expect(recorded).toBeTruthy();

    const replay = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
      nonce,
    });
    expect(replay.status).toBe(401);
    expect((await replay.json()).error).toBe('replayed_nonce');
  });

  it('accepts the six-field legacy request canonical while the transition window is open', async () => {
    const bound = await bindDevice({ username: nextUsername('legacyreq') });

    // A pre-2.5.12 client signs the six-line canonical with no origin line:
    // the server must rebuild that exact shape from the request's own fields
    // and accept it, not only the current seven-field form.
    const { headers, canonical } = await signRequest({
      method: 'GET',
      pathAndQuery: '/v1/me',
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
      origin: null,
    });
    expect(canonical.split('\n')).toHaveLength(6);

    const res = await fetchWorker('GET', '/v1/me', { headers });
    expect(res.status).toBe(200);
    expect((await res.json()).userId).toBe(bound.userId);
  });

  it('stops accepting the six-field legacy canonical exactly at the deprecation cutoff', async () => {
    const bound = await bindDevice({ username: nextUsername('legacycut') });
    const realNow = Date.now;

    const legacyRequest = async () => {
      const { headers } = await signRequest({
        method: 'GET',
        pathAndQuery: '/v1/me',
        body: null,
        deviceId: bound.deviceId,
        keyPair: bound.keyPair,
        origin: null,
      });
      return fetchWorker('GET', '/v1/me', { headers });
    };

    // One millisecond before the cutoff the legacy form still verifies.
    Date.now = () => LEGACY_REQUEST_CANONICAL_CUTOFF_MS - 1;
    try {
      expect((await legacyRequest()).status).toBe(200);
    } finally {
      Date.now = realNow;
    }

    // At the cutoff it is rejected: only the seven-field form verifies. The
    // branch could invert (a >= instead of a <) and every other test would
    // still pass, so the boundary is asserted here.
    Date.now = () => LEGACY_REQUEST_CANONICAL_CUTOFF_MS;
    try {
      const res = await legacyRequest();
      expect(res.status).toBe(401);
      expect((await res.json()).error).toBe('invalid_signature');
    } finally {
      Date.now = realNow;
    }
  });

  it('updates last_seen_at on authenticated requests', async () => {
    const bound = await bindDevice({ username: nextUsername('lastseen') });
    const before = await testEnv.DB
      .prepare('SELECT last_seen_at FROM devices WHERE device_id = ?')
      .bind(bound.deviceId)
      .first();
    expect(before.last_seen_at).toBeGreaterThan(0);

    const res = await signedFetch({
      method: 'GET',
      pathAndQuery: '/v1/me',
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(res.status).toBe(200);
    const after = await testEnv.DB
      .prepare('SELECT last_seen_at FROM devices WHERE device_id = ?')
      .bind(bound.deviceId)
      .first();
    expect(after.last_seen_at).toBeGreaterThanOrEqual(before.last_seen_at);
  });
});