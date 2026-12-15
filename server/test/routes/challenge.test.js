// Route tests: POST /v1/challenge (ARCHITECTURE.md 5.1 step 2, 7).
import { describe, it, expect, beforeEach } from 'vitest';

import {
  testEnv,
  fetchWorker,
  fetchWorkerStreamed,
  postJson,
  nextUsername,
  adminReset,
  adminProfile,
  resetRateCounters,
} from './helpers/client.js';
import { generateKeyPair, exportPublicJwk } from '../../src/canonical.js';
import { MAX_UNAUTH_BODY_BYTES } from '../../src/http.js';
import { TOKEN_RE } from '../../src/token.js';
import { CHALLENGE_TTL_MS } from '../../src/lww.js';
import {
  CHALLENGE_PER_IP_PER_HOUR,
  CHALLENGE_PER_USERNAME_PER_HOUR,
  CHALLENGE_OUTSTANDING_CAP,
  HOUR_MS,
} from '../../src/ratelimit.js';

beforeEach(async () => {
  await adminReset();
  await resetRateCounters();
});

async function pubkey() {
  const kp = await generateKeyPair();
  return { kp, jwk: await exportPublicJwk(kp.publicKey) };
}

describe('POST /v1/challenge', () => {
  it('issues a well-formed token with a 15-minute expiry', async () => {
    const { jwk } = await pubkey();
    const username = nextUsername('chal');
    const before = Date.now();
    const res = await postJson('/v1/challenge', { username, pubkeyJwk: jwk });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.token).toMatch(TOKEN_RE);
    expect(data.expiresAt).toBeGreaterThan(before + CHALLENGE_TTL_MS - 5000);
    expect(data.expiresAt).toBeLessThanOrEqual(Date.now() + CHALLENGE_TTL_MS + 5000);
  });

  it('stores the challenge row with lowercased username_key and the public JWK', async () => {
    const { jwk } = await pubkey();
    const username = nextUsername('ChAlRoW'); // mixed case
    const res = await postJson(
      '/v1/challenge',
      { username, pubkeyJwk: jwk },
      { 'cf-connecting-ip': '9.9.9.9' },
    );
    const { token } = await res.json();

    const row = await testEnv.DB
      .prepare('SELECT * FROM verify_challenges WHERE token = ?')
      .bind(token)
      .first();
    expect(row).toBeTruthy();
    expect(row.username_key).toBe(username.toLowerCase());
    expect(row.created_ip).toBe('9.9.9.9');
    expect(row.used_at).toBeNull();
    const storedJwk = JSON.parse(row.pubkey_jwk);
    expect(storedJwk.kty).toBe('EC');
    expect(storedJwk.crv).toBe('P-256');
    expect(storedJwk.x).toBe(jwk.x);
    expect(storedJwk.d).toBeUndefined(); // public part only
  });

  it('is uniform in shape whether or not the username exists (no registration oracle)', async () => {
    const { jwk } = await pubkey();
    const existing = nextUsername('exists');
    const missing = nextUsername('missing');

    // Make the existing username resolve on the fake profile server.
    await adminProfile({ username: existing, canonical: existing });

    const resExisting = await postJson('/v1/challenge', { username: existing, pubkeyJwk: jwk });
    const resMissing = await postJson('/v1/challenge', { username: missing, pubkeyJwk: jwk });

    expect(resExisting.status).toBe(200);
    expect(resMissing.status).toBe(200);
    const dataExisting = await resExisting.json();
    const dataMissing = await resMissing.json();
    // Identical shape: same keys, same token format, same expiry window.
    expect(Object.keys(dataExisting).sort()).toEqual(Object.keys(dataMissing).sort());
    expect(dataExisting.token).toMatch(TOKEN_RE);
    expect(dataMissing.token).toMatch(TOKEN_RE);
    expect(Math.abs(dataExisting.expiresAt - dataMissing.expiresAt)).toBeLessThan(
      CHALLENGE_TTL_MS,
    );
  });

  it('rejects invalid usernames including charset injection attempts', async () => {
    const { jwk } = await pubkey();
    for (const bad of [
      '',
      'a'.repeat(33),
      "bob'; DROP TABLE users;--",
      'bob/x',
      'b ob',
      'b\u00f6b',
    ]) {
      const res = await postJson('/v1/challenge', { username: bad, pubkeyJwk: jwk });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect((await res.json()).error).toBe('invalid_username');
    }
    // The users table survived the injection attempts.
    const tables = await testEnv.DB
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='users'")
      .first();
    expect(tables).toBeTruthy();
  });

  it('rejects invalid or malformed public keys', async () => {
    const cases = [
      null,
      { kty: 'RSA', crv: 'P-256', x: 'a', y: 'b' },
      { kty: 'EC', crv: 'P-384', x: 'a', y: 'b' },
      { kty: 'EC', crv: 'P-256', x: '!!!not-base64url!!!', y: 'b' },
      { kty: 'EC', crv: 'P-256', x: 'a' }, // missing y
      'not-a-jwk',
    ];
    for (const bad of cases) {
      const res = await postJson('/v1/challenge', {
        username: nextUsername('key'),
        pubkeyJwk: bad,
      });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect((await res.json()).error).toBe('invalid_pubkey');
    }
  });

  it('rejects malformed JSON bodies', async () => {
    const res = await fetchWorker('POST', '/v1/challenge', {
      body: '{not json',
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_json');
  });

  it('rejects request bodies over the 16 KB cap with 413 body_too_large', async () => {
    const big = 'x'.repeat(MAX_UNAUTH_BODY_BYTES + 1);
    const res = await fetchWorker('POST', '/v1/challenge', {
      body: big,
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(413);
    expect((await res.json()).error).toBe('body_too_large');

    // No Content-Length (streamed): the byte limit still applies.
    const streamed = await fetchWorkerStreamed('POST', '/v1/challenge', big);
    expect(streamed.status).toBe(413);
    expect((await streamed.json()).error).toBe('body_too_large');
  });

  it('keeps the outstanding cap by evicting the oldest challenge, not locking the name', async () => {
    const username = nextUsername('outstanding');
    const { jwk } = await pubkey();

    // Three stale outstanding rows, oldest first (distinct ages make the
    // eviction deterministic).
    const now = Date.now();
    const staleTokens = ['BQDQS-STALE001', 'BQDQS-STALE002', 'BQDQS-STALE003'];
    for (let i = 0; i < staleTokens.length; i++) {
      await testEnv.DB.prepare(
        `INSERT INTO verify_challenges (token, username_key, pubkey_jwk, created_ip, created_at, expires_at, used_at)
         VALUES (?, ?, ?, 'test', ?, ?, NULL)`,
      )
        .bind(
          staleTokens[i],
          username.toLowerCase(),
          JSON.stringify(jwk),
          now - (staleTokens.length - i) * 60_000,
          now + CHALLENGE_TTL_MS,
        )
        .run();
    }

    // The fourth creation succeeds: an attacker who fills the cap can no
    // longer lock the real owner out of binding.
    const fourth = await postJson('/v1/challenge', { username, pubkeyJwk: jwk });
    expect(fourth.status).toBe(200);
    const { token } = await fourth.json();

    const rows = await testEnv.DB
      .prepare(
        'SELECT token FROM verify_challenges WHERE username_key = ? AND used_at IS NULL',
      )
      .bind(username.toLowerCase())
      .all();
    const tokens = rows.results.map((r) => r.token);
    expect(tokens).not.toContain(staleTokens[0]);
    expect(tokens).toContain(staleTokens[1]);
    expect(tokens).toContain(staleTokens[2]);
    expect(tokens).toContain(token);
    expect(tokens).toHaveLength(CHALLENGE_OUTSTANDING_CAP);
  });

  it('counts only unused, unexpired challenges toward the outstanding cap', async () => {
    const username = nextUsername('outstanding2');
    const { jwk } = await pubkey();

    // One used challenge and one expired challenge do not count.
    const now = Date.now();
    await testEnv.DB.prepare(
      `INSERT INTO verify_challenges (token, username_key, pubkey_jwk, created_ip, created_at, expires_at, used_at)
       VALUES (?, ?, ?, 'test', ?, ?, ?)`,
    )
      .bind('BQDQS-USED123', username.toLowerCase(), JSON.stringify(jwk), now, now + CHALLENGE_TTL_MS, now)
      .run();
    await testEnv.DB.prepare(
      `INSERT INTO verify_challenges (token, username_key, pubkey_jwk, created_ip, created_at, expires_at, used_at)
       VALUES (?, ?, ?, 'test', ?, ?, NULL)`,
    )
      .bind('BQDQS-EXPIRED1', username.toLowerCase(), JSON.stringify(jwk), now - 2 * CHALLENGE_TTL_MS, now - CHALLENGE_TTL_MS)
      .run();

    for (let i = 0; i < CHALLENGE_OUTSTANDING_CAP; i++) {
      const res = await postJson('/v1/challenge', { username, pubkeyJwk: jwk });
      expect(res.status).toBe(200);
    }
  });

  it('rate limits per IP (10/hour)', async () => {
    const { jwk } = await pubkey();
    const now = Date.now();
    const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS;
    await testEnv.DB.prepare(
      `INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, ?)
       ON CONFLICT(bucket) DO UPDATE SET count = ?`,
    )
      .bind(`ch:1.2.3.4:${hourStart}`, hourStart, CHALLENGE_PER_IP_PER_HOUR, CHALLENGE_PER_IP_PER_HOUR)
      .run();

    const res = await postJson(
      '/v1/challenge',
      { username: nextUsername('ip'), pubkeyJwk: jwk },
      { 'cf-connecting-ip': '1.2.3.4' },
    );
    expect(res.status).toBe(429);
    const ipBody = await res.json();
    expect(ipBody.error).toBe('rate_limited');
    expect(ipBody.retryAfterSeconds).toBeGreaterThan(0);
    expect(res.headers.get('retry-after')).toBeTruthy();
  });

  it('rate limits per username (20/hour)', async () => {
    const username = nextUsername('userlimit');
    const { jwk } = await pubkey();
    const now = Date.now();
    const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS;
    await testEnv.DB.prepare(
      `INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, ?)
       ON CONFLICT(bucket) DO UPDATE SET count = ?`,
    )
      .bind(`ch-user:${username.toLowerCase()}:${hourStart}`, hourStart, CHALLENGE_PER_USERNAME_PER_HOUR, CHALLENGE_PER_USERNAME_PER_HOUR)
      .run();

    const res = await postJson('/v1/challenge', { username, pubkeyJwk: jwk });
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error).toBe('rate_limited');
    expect(body.retryAfterSeconds).toBeGreaterThan(0);
  });
});