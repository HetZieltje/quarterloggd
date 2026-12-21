// Workerd-side test helpers: build signed requests, run the full
// challenge -> register token on the fake profile -> verify binding flow,
// and talk to the fake Backloggd server's admin API.
import { env as rawEnv } from 'cloudflare:workers';

import worker from '../../../src/index.js';
import {
  buildRequestCanonical,
  buildVerifyCanonical,
  buildVerifyCanonicalBound,
  generateKeyPair,
  exportPublicJwk,
  signCanonical,
} from '../../../src/canonical.js';
import { generateToken } from '../../../src/token.js';
import { FAKE_ADMIN, TEST_ENV_OVERRIDES } from '../fake-backloggd/config.js';

// The worker env under test: real bindings from the pool, with fetcher/CORS
// knobs pointed at the fake server.
export const testEnv = {
  ...rawEnv,
  ...TEST_ENV_OVERRIDES,
};

const WORKER_BASE = 'https://qs-sync.test'; // arbitrary origin; signs against it

let deviceCounter = 0;
let usernameCounter = 0;

/** Fresh device id for a test. */
export function nextDeviceId(prefix = 'dev') {
  deviceCounter += 1;
  return `${prefix}_${deviceCounter}_${Math.random().toString(36).slice(2, 10)}`;
}

/** Fresh username for a test (keeps per-username rate limits isolated). */
export function nextUsername(prefix = 'user') {
  usernameCounter += 1;
  return `${prefix}${usernameCounter}`;
}

/** Wipe D1 rate-limit counters (they persist across tests within a file). */
export async function resetRateCounters() {
  await testEnv.DB.prepare('DELETE FROM rate_counters').run();
  await testEnv.DB.prepare('DELETE FROM rate_reads_seen').run();
}

/** A fresh challenge token (for seeding fixtures / direct DB rows). */
export function freshToken() {
  return generateToken();
}

/** Fetch the worker with an explicit env. */
export function fetchWorker(method, pathAndQuery, options = {}) {
  const url = WORKER_BASE + pathAndQuery;
  const init = { method, ...options };
  if (options.body !== undefined && typeof options.body !== 'string') {
    init.body = JSON.stringify(options.body);
    init.headers = { 'content-type': 'application/json', ...(options.headers || {}) };
  } else if (typeof options.body === 'string') {
    init.body = options.body;
    init.headers = { ...(options.headers || {}) };
  }
  return worker.fetch(new Request(url, init), testEnv, {});
}

/** POST JSON to the worker. */
export function postJson(pathAndQuery, body, headers) {
  return fetchWorker('POST', pathAndQuery, { body, headers });
}

/**
 * Fetch the worker with a streamed body: no Content-Length header, so this
 * exercises the read-with-byte-limit path rather than the declared-length one.
 */
export function fetchWorkerStreamed(method, pathAndQuery, text) {
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return worker.fetch(
    new Request(WORKER_BASE + pathAndQuery, {
      method,
      body,
      headers: { 'content-type': 'application/json' },
    }),
    testEnv,
    {},
  );
}

/** Build the signing headers + signature for a request. */
export async function signRequest({
  method,
  pathAndQuery,
  body, // object -> JSON bytes; string -> raw bytes; null -> bodyless
  deviceId,
  keyPair,
  timestamp = Date.now(),
  nonce = randomNonce(),
  origin = WORKER_BASE,
}) {
  let bodyBytes = null;
  let bodyOut = body;
  if (body !== null && body !== undefined) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    bodyBytes = new TextEncoder().encode(text);
    bodyOut = text;
  }
  const canonical = await buildRequestCanonical({
    method,
    pathAndQuery,
    body: bodyBytes,
    timestamp,
    nonce,
    deviceId,
    origin,
  });
  const signature = await signCanonical(keyPair.privateKey, canonical);
  const headers = {
    'x-qs-device': deviceId,
    'x-qs-timestamp': String(timestamp),
    'x-qs-nonce': nonce,
    'x-qs-signature': signature,
  };
  if (body !== null && body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  return { headers, bodyOut, timestamp, nonce, canonical };
}

export function randomNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Signed GET/DELETE/POST/PATCH against the worker. */
export async function signedFetch({
  method,
  pathAndQuery,
  body,
  deviceId,
  keyPair,
  timestamp,
  nonce,
}) {
  const { headers, bodyOut } = await signRequest({
    method,
    pathAndQuery,
    body,
    deviceId,
    keyPair,
    timestamp,
    nonce,
  });
  const init = { method, headers };
  if (bodyOut !== undefined) init.body = bodyOut;
  return worker.fetch(new Request(WORKER_BASE + pathAndQuery, init), testEnv, {});
}

/**
 * Full binding flow: challenge -> put the token on the fake profile ->
 * verify. Returns { deviceId, keyPair, publicJwk, token, userId, publicId,
 * username, challengeResponse, verifyResponse }.
 *
 * Options:
 *   username   pinned challenge username (required)
 *   deviceId   device id to bind (generated when absent)
 *   canonical  canonical display case served by the fake profile
 *   surface    fake surface holding the token ('profile' default)
 *   tokenOn    { username, surface, canonical, notFound, networkError,
 *                antiBot } - where to place the issued token; defaults to
 *                the challenge username's own profile
 *   token      seeded token: skips the API challenge and inserts the
 *              challenge row directly (caller must have registered the
 *              token on a fake profile beforehand, or wants it absent)
 *   keyPair    reuse a keypair (e.g. to test wrong-key verification)
 *   claimNewAccount  send the explicit claim flag on verify (fork a new user)
 *   siteUserId  optional Backloggd numeric site id (signed in the canonical
 *               and sent on the body when present)
 *   expiresAt  override for seeded challenges (expiry tests)
 *   usedAt     override for seeded challenges (used-token tests)
 */
export async function bindDevice(opts) {
  const {
    username,
    deviceId = nextDeviceId(),
    canonical,
    surface = 'profile',
    tokenOn,
    token,
    keyPair,
    claimNewAccount,
    siteUserId,
    expiresAt,
    usedAt,
  } = opts;
  const kp = keyPair || (await generateKeyPair());
  const publicJwk = await exportPublicJwk(kp.publicKey);

  let challengeToken;
  let challengeResponse = null;
  if (token) {
    // Seeded challenge: insert the row directly.
    challengeToken = token;
    const now = Date.now();
    await testEnv.DB.prepare(
      `INSERT INTO verify_challenges (token, username_key, pubkey_jwk, created_ip, created_at, expires_at, used_at)
       VALUES (?, ?, ?, 'test', ?, ?, ?)`,
    ).bind(
      token,
      username.toLowerCase(),
      JSON.stringify(publicJwk),
      now,
      expiresAt != null ? expiresAt : now + 15 * 60 * 1000,
      usedAt != null ? usedAt : null,
    ).run();
  } else {
    const challengeRes = await postJson('/v1/challenge', { username, pubkeyJwk: publicJwk });
    challengeResponse = await challengeRes.clone().json();
    if (challengeRes.status !== 200) {
      throw new Error(
        `challenge failed: ${challengeRes.status} ${JSON.stringify(challengeResponse)}`,
      );
    }
    challengeToken = challengeResponse.token;

    const place = tokenOn || { username: username.toLowerCase() };
    await adminProfile({
      username: place.username,
      canonical: place.canonical || canonical || place.username,
      notFound: place.notFound,
      networkError: place.networkError,
      antiBot: place.antiBot,
      tokens: [{ token: challengeToken, surface: place.surface || surface }],
    });
  }

  // The bound canonical covers the carrier and the claim flag; bindDevice
  // only ever sends the default carrier.
  const verifyCanonical = buildVerifyCanonicalBound(
    challengeToken,
    deviceId,
    WORKER_BASE,
    siteUserId,
    'bio',
    claimNewAccount === true,
  );
  const signature = await signCanonical(kp.privateKey, verifyCanonical);
  const verifyRes = await postJson('/v1/verify', {
    token: challengeToken,
    deviceId,
    signature,
    ...(siteUserId != null ? { siteUserId } : {}),
    ...(claimNewAccount ? { claimNewAccount: true } : {}),
  });
  // Clone before reading so callers can still inspect the original response.
  const verifyData = await verifyRes.clone().json();
  return {
    deviceId,
    keyPair: kp,
    publicJwk,
    token: challengeToken,
    challengeResponse,
    verifyResponse: verifyRes,
    verifyData,
    userId: verifyData.userId,
    publicId: verifyData.publicId,
    username: verifyData.username,
  };
}

/**
 * Seed a challenge row directly (no API challenge, no verify call) so a test
 * can drive its own verify-shaped calls (Read A, the relayed Read B pair).
 * Returns { token, deviceId, keyPair, publicJwk }.
 */
export async function seedChallenge(username, opts = {}) {
  const deviceId = opts.deviceId || nextDeviceId();
  const keyPair = opts.keyPair || (await generateKeyPair());
  const publicJwk = await exportPublicJwk(keyPair.publicKey);
  const token = opts.token || freshToken();
  const now = Date.now();
  await testEnv.DB.prepare(
    `INSERT INTO verify_challenges (token, username_key, pubkey_jwk, created_ip, created_at, expires_at, used_at)
     VALUES (?, ?, ?, 'test', ?, ?, ?)`,
  ).bind(
    token,
    username.toLowerCase(),
    JSON.stringify(publicJwk),
    now,
    opts.expiresAt != null ? opts.expiresAt : now + 15 * 60 * 1000,
    opts.usedAt != null ? opts.usedAt : null,
  ).run();
  return { token, deviceId, keyPair, publicJwk };
}

/**
 * The verify-shaped signed body shared by /v1/verify and /v1/verify-pow/*.
 * Signs the bound canonical (carrier + claim covered) by default; opts.legacy
 * signs an older form for the transition-window tests:
 *   'origin'     origin-bearing, no carrier/claim
 *   'originless' three lines, or four with the site id
 */
export async function signVerifyBody(token, deviceId, keyPair, siteUserId, opts = {}) {
  const carrier = opts.carrier || 'bio';
  const claimNewAccount = opts.claimNewAccount === true;
  let canonical;
  if (opts.legacy === 'originless') {
    const lines = ['QS-VERIFY', String(token), String(deviceId)];
    if (siteUserId != null) lines.push(String(siteUserId));
    canonical = lines.join('\n');
  } else if (opts.legacy === 'origin') {
    canonical = buildVerifyCanonical(token, deviceId, WORKER_BASE, siteUserId);
  } else {
    canonical = buildVerifyCanonicalBound(
      token,
      deviceId,
      WORKER_BASE,
      siteUserId,
      carrier,
      claimNewAccount,
    );
  }
  const signature = await signCanonical(keyPair.privateKey, canonical);
  const body = { token, deviceId, signature };
  if (siteUserId != null) body.siteUserId = siteUserId;
  return body;
}

// ---- Fake Backloggd admin API (from workerd over real HTTP) ----
export async function adminReset() {
  const res = await fetch(`${FAKE_ADMIN}/reset`, { method: 'POST' });
  if (res.status !== 200) throw new Error(`admin reset failed: ${res.status}`);
}

/** Register a list fixture (Read A/B surfaces) on the fake Backloggd. */
export async function adminList(fixture) {
  const res = await fetch(`${FAKE_ADMIN}/list`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(fixture),
  });
  if (res.status !== 200) throw new Error(`admin list failed: ${res.status}`);
}

export async function adminProfile(fixture) {
  const res = await fetch(`${FAKE_ADMIN}/profile`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(fixture),
  });
  if (res.status !== 200) throw new Error(`admin profile failed: ${res.status}`);
}

export async function adminRequests() {
  const res = await fetch(`${FAKE_ADMIN}/requests`);
  const data = await res.json();
  return data.requests;
}

/** Register a profile holding a specific token (for verify tests). */
export async function profileWithToken(username, token, options = {}) {
  await adminProfile({
    username,
    canonical: options.canonical || username,
    notFound: options.notFound,
    networkError: options.networkError,
    antiBot: options.antiBot,
    tokens: [{ token, surface: options.surface || 'profile' }],
  });
}