// Route tests: POST /v1/verify-pow/begin + /complete (release 2.3.0
// "two-reader verify", the relayed Read B). The fake Backloggd runs the whole
// Anubis dance (challenge page -> pass-challenge -> clearance), so these are
// end-to-end: the worker fetches the challenge, the test solves it locally
// (low difficulty), the worker redeems it and reads the cleared page.
import { describe, it, expect, beforeEach } from 'vitest';

import {
  testEnv,
  postJson,
  nextUsername,
  adminReset,
  adminProfile,
  adminList,
  adminRequests,
  freshToken,
  resetRateCounters,
  seedChallenge,
  signVerifyBody,
} from './helpers/client.js';
import { sha256HexOfString } from '../../src/canonical.js';
import {
  ANUBIS_PAGE_RE,
  parseChallengePage,
  redeemAndFetch,
} from '../../src/anubis.js';
import {
  HOUR_MS,
  VERIFY_FETCH_BUDGET_PER_IP_PER_HOUR,
  VERIFY_PER_IP_PER_HOUR,
} from '../../src/ratelimit.js';

// Low difficulty keeps the in-test solver (crypto.subtle per hash) fast.
const TEST_DIFFICULTY = 2;

/** Solve the fake Anubis PoW: nonce such that sha256(randomData + nonce) has
 *  `difficulty` leading zero hex digits. Returns { nonce, response }. */
async function solvePow(randomData, difficulty) {
  const prefix = '0'.repeat(difficulty);
  for (let nonce = 0; nonce < 10_000_000; nonce++) {
    const digest = await sha256HexOfString(randomData + String(nonce));
    if (digest.startsWith(prefix)) return { nonce: String(nonce), response: digest };
  }
  throw new Error('no pow solution found');
}

/** Seed a challenge + register an Anubis-gated list titled the token. */
async function seedList(username, listOpts = {}) {
  const seeded = await seedChallenge(username);
  await adminList({ owner: username, title: seeded.token, anubis: { difficulty: TEST_DIFFICULTY }, ...listOpts });
  return seeded;
}

/** Drive begin for a seeded challenge; returns { seeded, res, data }. */
async function beginFor(seeded, carrier) {
  const body = {
    ...(await signVerifyBody(seeded.token, seeded.deviceId, seeded.keyPair, undefined, {
      carrier: carrier || 'bio',
    })),
    ...(carrier ? { carrier } : {}),
  };
  const res = await postJson('/v1/verify-pow/begin', body);
  return { seeded, res, data: await res.clone().json() };
}

/** begin -> solve locally. Returns everything complete needs. */
async function beginAndSolve(seeded, carrier) {
  const { res, data } = await beginFor(seeded, carrier);
  expect(res.status).toBe(200);
  const solved = await solvePow(data.challenge.randomData, data.challenge.difficulty);
  return {
    seeded,
    challenge: data.challenge,
    solved,
    elapsedTimeMs: 1500,
  };
}

/** Drive complete for a beginAndSolve result. powOverride: undefined = the
 *  real solution; anything else (incl. null) is sent verbatim. */
async function completeFor(run, bodyExtra, powOverride) {
  const carrier = bodyExtra && bodyExtra.carrier ? bodyExtra.carrier : undefined;
  const body = {
    ...(await signVerifyBody(run.seeded.token, run.seeded.deviceId, run.seeded.keyPair, undefined, {
      carrier: carrier || 'bio',
      claimNewAccount: Boolean(bodyExtra && bodyExtra.claimNewAccount),
    })),
    ...(carrier ? { carrier } : {}),
    pow:
      powOverride === undefined
        ? {
            id: run.challenge.id,
            nonce: run.solved.nonce,
            response: run.solved.response,
            elapsedTimeMs: run.elapsedTimeMs,
          }
        : powOverride,
    ...bodyExtra,
  };
  const res = await postJson('/v1/verify-pow/complete', body);
  return { res, data: await res.clone().json() };
}

/** Set a rate counter bucket to its cap. */
async function exhaustBucket(bucketKind, ip) {
  const hourStart = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
  const cap = bucketKind === 'vf' ? VERIFY_PER_IP_PER_HOUR : VERIFY_FETCH_BUDGET_PER_IP_PER_HOUR;
  await testEnv.DB.prepare(
    `INSERT INTO rate_counters (bucket, window_start, count) VALUES (?, ?, ?)
     ON CONFLICT(bucket) DO UPDATE SET count = ?`,
  )
    .bind(`${bucketKind}:${ip}:${hourStart}`, hourStart, cap, cap)
    .run();
}

beforeEach(async () => {
  await adminReset();
  await resetRateCounters();
});

describe('POST /v1/verify-pow/begin', () => {
  it('returns the worker-issued Anubis challenge for the pinned list and stores it', async () => {
    const username = nextUsername('powbegin');
    const { seeded, res, data } = await beginFor(await seedList(username), 'list_title');

    expect(res.status).toBe(200);
    expect(typeof data.challenge.id).toBe('string');
    expect(data.challenge.id.length).toBeGreaterThan(0);
    // 128 hex chars (64 random bytes), straight from the challenge page.
    expect(data.challenge.randomData).toMatch(/^[0-9a-f]{128}$/);
    expect(data.challenge.difficulty).toBe(TEST_DIFFICULTY);
    expect(data.anubisVersion).toBe('v1.28.2');
    // NO cookies in the response - the clearance never leaves the worker.
    expect(res.headers.get('set-cookie')).toBeNull();

    const row = await testEnv.DB
      .prepare('SELECT pow_id, pow_random_data, pow_difficulty, pow_spent FROM verify_challenges WHERE token = ?')
      .bind(seeded.token)
      .first();
    expect(row.pow_id).toBe(data.challenge.id);
    expect(row.pow_random_data).toBe(data.challenge.randomData);
    expect(row.pow_difficulty).toBe(TEST_DIFFICULTY);
    expect(row.pow_spent).toBeNull();

    // Exactly one Backloggd fetch: the pinned list page.
    const requests = await adminRequests();
    expect(requests.filter((r) => r.path.startsWith('/u/')).length).toBe(1);
    expect(requests[0].path).toBe(`/u/${username}/list/${seeded.token.toLowerCase()}/`);
  });

  it('serves the bio carrier from the Anubis-gated profile', async () => {
    const username = nextUsername('powbeginbio');
    const seeded = await seedChallenge(username);
    await adminProfile({ username, canonical: username, anubis: { difficulty: TEST_DIFFICULTY }, tokens: [{ token: seeded.token }] });
    const { res, data } = await beginFor(seeded);

    expect(res.status).toBe(200);
    expect(data.challenge.difficulty).toBe(TEST_DIFFICULTY);
    const requests = await adminRequests();
    expect(requests.filter((r) => r.path === `/u/${username}/`).length).toBe(1);
  });

  it('409s anubis_not_required when the pinned page has no Anubis gate', async () => {
    const username = nextUsername('pownogate');
    const seeded = await seedChallenge(username);
    await adminList({ owner: username, title: seeded.token }); // no anubis
    const { res, data } = await beginFor(seeded, 'list_title');

    expect(res.status).toBe(409);
    expect(data.error).toBe('anubis_not_required');
  });

  it('503s anubis_blocked (retryable) when the page is Anubis but the challenge JSON is garbled', async () => {
    const username = nextUsername('powgarble');
    const seeded = await seedChallenge(username);
    await adminList({ owner: username, title: seeded.token, anubis: { difficulty: TEST_DIFFICULTY }, garbled: true });
    const { res, data } = await beginFor(seeded, 'list_title');

    expect(res.status).toBe(503);
    expect(data.error).toBe('anubis_blocked');
    expect(res.headers.get('retry-after')).toBe('5');
    // Never parsed as content, never stored.
    const row = await testEnv.DB
      .prepare('SELECT pow_id FROM verify_challenges WHERE token = ?')
      .bind(seeded.token)
      .first();
    expect(row.pow_id).toBeNull();
  });

  it('503s anubis_blocked at difficulty 6 (the extension solver caps at 5)', async () => {
    const username = nextUsername('powcapdifficulty');
    const seeded = await seedList(username, { anubis: { difficulty: 6 } });
    const { res, data } = await beginFor(seeded, 'list_title');

    expect(res.status).toBe(503);
    expect(data.error).toBe('anubis_blocked');
    expect(res.headers.get('retry-after')).toBe('5');
  });

  it('503s anubis_blocked when the challenge exceeds the extension solver limit', async () => {
    const username = nextUsername('powhighdifficulty');
    const seeded = await seedList(username, { anubis: { difficulty: 33 } });
    const { res, data } = await beginFor(seeded, 'list_title');

    expect(res.status).toBe(503);
    expect(data.error).toBe('anubis_blocked');
    expect(res.headers.get('retry-after')).toBe('5');
    const row = await testEnv.DB
      .prepare('SELECT pow_id FROM verify_challenges WHERE token = ?')
      .bind(seeded.token)
      .first();
    expect(row.pow_id).toBeNull();
  });

  it('404s token_not_found when the pinned target does not exist', async () => {
    const username = nextUsername('powmissing');
    const seeded = await seedChallenge(username); // no list fixture at all
    const { res, data } = await beginFor(seeded, 'list_title');

    expect(res.status).toBe(404);
    expect(data.error).toBe('token_not_found');
    const row = await testEnv.DB
      .prepare('SELECT pow_id FROM verify_challenges WHERE token = ?')
      .bind(seeded.token)
      .first();
    expect(row.pow_id).toBeNull();
  });

  it('gates on the signature before any Backloggd fetch', async () => {
    const username = nextUsername('powsig');
    const seeded = await seedChallenge(username);
    await adminList({ owner: username, title: seeded.token, anubis: { difficulty: TEST_DIFFICULTY } });
    // Sign with a key that is not the challenge's key.
    const other = await seedChallenge(nextUsername('powsigother'));
    const body = await signVerifyBody(seeded.token, seeded.deviceId, other.keyPair);
    const res = await postJson('/v1/verify-pow/begin', body);

    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('invalid_signature');
    const requests = await adminRequests();
    expect(requests.length).toBe(0);
  });

  it('rate-limits per IP (vf) before the body is even read', async () => {
    await exhaustBucket('vf', 'unknown');
    const res = await postJson('/v1/verify-pow/begin', { token: freshToken(), deviceId: 'dev_x', signature: 'AAAA' });

    expect(res.status).toBe(429);
    const data = await res.json();
    expect(data.error).toBe('rate_limited');
    expect(data.retryAfterSeconds).toBe(Number(res.headers.get('retry-after')));
    const requests = await adminRequests();
    expect(requests.length).toBe(0);
  });

  it('charges the outbound-fetch budget (vff) before the challenge fetch', async () => {
    await exhaustBucket('vff', 'unknown');
    const username = nextUsername('powbudget');
    const seeded = await seedChallenge(username);
    await adminList({ owner: username, title: seeded.token, anubis: { difficulty: TEST_DIFFICULTY } });
    const { res, data } = await beginFor(seeded, 'list_title');

    expect(res.status).toBe(429);
    expect(data.error).toBe('rate_limited');
    expect(data.retryAfterSeconds).toBe(Number(res.headers.get('retry-after')));
    const requests = await adminRequests();
    expect(requests.length).toBe(0);
  });

  it('409s token_used and 404s unknown_token through the shared challenge gate', async () => {
    const username = nextUsername('powused');
    const used = await seedChallenge(username, { usedAt: Date.now() - 10 });
    const { res: usedRes } = await beginFor(used);
    expect(usedRes.status).toBe(409);
    expect((await usedRes.json()).error).toBe('token_used');

    const unknown = await seedChallenge(nextUsername('powunknown'));
    const body = { ...(await signVerifyBody(freshToken(), unknown.deviceId, unknown.keyPair)) };
    const res = await postJson('/v1/verify-pow/begin', body);
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('unknown_token');
  });
});

describe('POST /v1/verify-pow/complete', () => {
  it('redeems a correct solution and binds (list carrier, canonical case from the list page)', async () => {
    const username = nextUsername('powok');
    const canonical = username.charAt(0).toUpperCase() + username.slice(1);
    const run = await beginAndSolve(await seedList(username, { ownerHref: canonical }), 'list_title');
    const { res, data } = await completeFor(run, { carrier: 'list_title' });

    expect(res.status).toBe(200);
    expect(data.username).toBe(canonical);
    expect(data.userId).toBeGreaterThan(0);

    // Token consumed, device bound.
    const challenge = await testEnv.DB
      .prepare('SELECT used_at FROM verify_challenges WHERE token = ?')
      .bind(run.seeded.token)
      .first();
    expect(challenge.used_at).toBeGreaterThan(0);
    const device = await testEnv.DB
      .prepare('SELECT user_id FROM devices WHERE device_id = ?')
      .bind(run.seeded.deviceId)
      .first();
    expect(device.user_id).toBe(data.userId);

    // Exactly three fetches of the list page across the whole dance: one on
    // begin (challenge #1) and two on complete (fresh challenge + test
    // cookie, then the cleared read). Plus the single pass-challenge.
    const requests = await adminRequests();
    const listHits = requests.filter((r) => r.path === `/u/${username}/list/${run.seeded.token.toLowerCase()}/`);
    expect(listHits.length).toBe(3);
    expect(requests.filter((r) => r.path === '/.within.website/x/cmd/anubis/api/pass-challenge').length).toBe(1);

    // The relayed-read contract on the pass request: full-hex response, the
    // worker-issued challenge id, the pinned redir path, a sane elapsedTime.
    const pass = requests.find((r) => r.path === '/.within.website/x/cmd/anubis/api/pass-challenge');
    expect(pass.pass.id).toBe(run.challenge.id);
    expect(pass.pass.response).toBe(run.solved.response);
    expect(pass.pass.response).toMatch(/^[0-9a-f]{64}$/);
    expect(pass.pass.nonce).toBe(run.solved.nonce);
    expect(pass.pass.redir).toBe(`/u/${username}/list/${run.seeded.token.toLowerCase()}/`);
    expect(Number(pass.pass.elapsedTime)).toBeGreaterThanOrEqual(1);
  });

  it('binds through the bio carrier end-to-end', async () => {
    const username = nextUsername('powokbio');
    const seeded = await seedChallenge(username);
    // Canonical case variant of the same username_key.
    const canonical = username.charAt(0).toUpperCase() + username.slice(1);
    await adminProfile({ username, canonical, anubis: { difficulty: TEST_DIFFICULTY }, tokens: [{ token: seeded.token }] });
    const run = await beginAndSolve(seeded);
    const { res, data } = await completeFor(run);

    expect(res.status).toBe(200);
    expect(data.username).toBe(canonical);
  });

  it('rejects a wrong solution locally (400) before spending any Backloggd fetch', async () => {
    const username = nextUsername('powbad');
    const run = await beginAndSolve(await seedList(username), 'list_title');
    const before = (await adminRequests()).length;

    const tampered = { ...run.solved, response: 'f'.repeat(64) };
    const { res, data } = await completeFor(run, { carrier: 'list_title' }, tampered);

    expect(res.status).toBe(400);
    expect(data.error).toBe('invalid_pow');
    expect((await adminRequests()).length).toBe(before);

    // Malformed shapes land on the same local rejection.
    expect((await completeFor(run, { carrier: 'list_title' }, { id: run.challenge.id, nonce: '-5', response: run.solved.response, elapsedTimeMs: 1 })).res.status).toBe(400);
    expect((await completeFor(run, { carrier: 'list_title' }, { id: run.challenge.id, nonce: run.solved.nonce, response: 'nothex', elapsedTimeMs: 1 })).res.status).toBe(400);
    expect((await completeFor(run, { carrier: 'list_title' }, null)).res.status).toBe(400);
    expect((await adminRequests()).length).toBe(before);

    // The solution is still spendable: nothing was burnt.
    const row = await testEnv.DB
      .prepare('SELECT pow_spent FROM verify_challenges WHERE token = ?')
      .bind(run.seeded.token)
      .first();
    expect(row.pow_spent).toBeNull();
  });

  it('rejects difficulty above the extension solver limit before fetching', async () => {
    const username = nextUsername('powdifficulty');
    const run = await beginAndSolve(await seedList(username), 'list_title');
    await testEnv.DB
      .prepare('UPDATE verify_challenges SET pow_difficulty = 33 WHERE token = ?')
      .bind(run.seeded.token)
      .run();
    const before = (await adminRequests()).length;

    const { res, data } = await completeFor(run, { carrier: 'list_title' });

    expect(res.status).toBe(400);
    expect(data.error).toBe('invalid_pow');
    expect((await adminRequests()).length).toBe(before);
  });

  it('rejects a solution for a stale challenge id (re-begin invalidates the old one)', async () => {
    const username = nextUsername('powstale');
    const seeded = await seedList(username);
    const first = await beginAndSolve(seeded, 'list_title');
    const second = await beginAndSolve(seeded, 'list_title'); // overwrites the row
    const before = (await adminRequests()).length;

    const { res, data } = await completeFor(
      { ...second, challenge: first.challenge, solved: first.solved },
      { carrier: 'list_title' },
    );

    expect(res.status).toBe(400);
    expect(data.error).toBe('invalid_pow');
    expect((await adminRequests()).length).toBe(before);

    // The fresh challenge still redeems.
    const { res: okRes, data: okData } = await completeFor(second, { carrier: 'list_title' });
    expect(okRes.status).toBe(200);
    expect(okData.username.toLowerCase()).toBe(username);
  });

  it('spends the solution atomically: double-submit is a 409, and the retry ladder recovers', async () => {
    const username = nextUsername('powspend');
    // The redirect steers the cleared fetch off the pinned path: complete
    // fails retryable AFTER the atomic spend.
    const run = await beginAndSolve(
      await seedList(username, { redirectTo: '/u/someoneelse/' }),
      'list_title',
    );
    const { res, data } = await completeFor(run, { carrier: 'list_title' });
    expect(res.status).toBe(503);
    expect(data.error).toBe('retry_later');
    expect(res.headers.get('retry-after')).toBe('30');

    // Same pow again: the spend is single-use -> 409, not another fetch.
    const before = (await adminRequests()).length;
    const { res: againRes, data: againData } = await completeFor(run, { carrier: 'list_title' });
    expect(againRes.status).toBe(409);
    expect(againData.error).toBe('pow_already_spent');
    expect((await adminRequests()).length).toBe(before);
    const mid = await testEnv.DB
      .prepare('SELECT used_at FROM verify_challenges WHERE token = ?')
      .bind(run.seeded.token)
      .first();
    expect(mid.used_at).toBeNull();

    // The extension's recovery: re-begin (resets the spend), solve the new
    // challenge, complete -> success. Re-register the list without the
    // redirect first.
    await adminList({ owner: username, title: run.seeded.token, anubis: { difficulty: TEST_DIFFICULTY } });
    const retry = await beginAndSolve(run.seeded, 'list_title');
    const { res: okRes, data: okData } = await completeFor(retry, { carrier: 'list_title' });
    expect(okRes.status).toBe(200);
    expect(okData.username.toLowerCase()).toBe(username);
  });

  it('409s username_changed when the cleared list page resolves under another owner', async () => {
    const username = nextUsername('powmove');
    const run = await beginAndSolve(
      await seedList(username, { ownerHref: 'SomeoneElse' }),
      'list_title',
    );
    const { res, data } = await completeFor(run, { carrier: 'list_title' });

    expect(res.status).toBe(409);
    expect(data.error).toBe('username_changed');
    expect(data.canonicalUsername).toBe('SomeoneElse');
    const challenge = await testEnv.DB
      .prepare('SELECT used_at FROM verify_challenges WHERE token = ?')
      .bind(run.seeded.token)
      .first();
    expect(challenge.used_at).toBeNull();
  });

  it('404s token_not_found when the cleared page title is not the token (never consumes)', async () => {
    const username = nextUsername('powtitle');
    // slug override: the list lives at the pinned slug but carries a
    // different title (a renamed list must never consume the token).
    const seeded = await seedChallenge(username);
    await adminList({
      owner: username,
      title: 'A Different List',
      slug: seeded.token.toLowerCase(),
      anubis: { difficulty: TEST_DIFFICULTY },
    });
    const run = await beginAndSolve(seeded, 'list_title');
    const { res, data } = await completeFor(run, { carrier: 'list_title' });

    expect(res.status).toBe(404);
    expect(data.error).toBe('token_not_found');
    const challenge = await testEnv.DB
      .prepare('SELECT used_at FROM verify_challenges WHERE token = ?')
      .bind(run.seeded.token)
      .first();
    expect(challenge.used_at).toBeNull();
  });

  it('404s token_not_found when the list disappears between begin and complete', async () => {
    const username = nextUsername('powgone');
    const run = await beginAndSolve(await seedList(username), 'list_title');
    await adminList({ owner: username, title: run.seeded.token, anubis: { difficulty: TEST_DIFFICULTY }, notFound: true });
    const { res, data } = await completeFor(run, { carrier: 'list_title' });

    expect(res.status).toBe(404);
    expect(data.error).toBe('token_not_found');
  });

  it('404s token_not_found on no_challenge 404 and 503s retry_later on no_challenge 503', async () => {
    const username404 = nextUsername('pownoch404');
    const run404 = await beginAndSolve(await seedList(username404), 'list_title');
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes(`/u/${username404}/list/`)) {
        return new Response('not found', { status: 404 });
      }
      return origFetch(input, init);
    };
    let out404;
    try {
      out404 = await completeFor(run404, { carrier: 'list_title' });
    } finally {
      globalThis.fetch = origFetch;
    }
    expect(out404.res.status).toBe(404);
    expect(out404.data.error).toBe('token_not_found');

    const username503 = nextUsername('pownoch503');
    const run503 = await beginAndSolve(await seedList(username503), 'list_title');
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes(`/u/${username503}/list/`)) {
        return new Response('bad gateway', { status: 503 });
      }
      return origFetch(input, init);
    };
    let out503;
    try {
      out503 = await completeFor(run503, { carrier: 'list_title' });
    } finally {
      globalThis.fetch = origFetch;
    }
    expect(out503.res.status).toBe(503);
    expect(out503.data.error).toBe('retry_later');
    expect(out503.res.headers.get('retry-after')).toBe('30');
  });

  it('charges the outbound-fetch budget (vff) before the redemption fetches', async () => {
    const username = nextUsername('powcbudget');
    const run = await beginAndSolve(await seedList(username), 'list_title');
    await exhaustBucket('vff', 'unknown');
    const before = (await adminRequests()).length;

    const { res, data } = await completeFor(run, { carrier: 'list_title' });
    expect(res.status).toBe(429);
    expect(data.error).toBe('rate_limited');
    expect((await adminRequests()).length).toBe(before);
  });

  it('rate-limits per IP (vf) before the body is read', async () => {
    await exhaustBucket('vf', 'unknown');
    const res = await postJson('/v1/verify-pow/complete', { token: freshToken(), deviceId: 'dev_x', signature: 'AAAA' });
    expect(res.status).toBe(429);
    expect((await res.json()).error).toBe('rate_limited');
  });
});

// ---- anubis.js unit coverage: parse + the relay guards (mocked fetch) ----

// Probe-shaped challenge page (the real v1.28.2 markup, as captured by the
// throwaway probe worker).
const CHALLENGE_FIXTURE = [
  '<!doctype html><html><head><title>Making sure you&#39;re not a bot!</title></head><body>',
  '<div id="anubis-main">Making sure you&#39;re not a bot!</div>',
  `<form id="anubis-fallback"><input type="hidden" name="anubis" value=""/></form>`,
  '<script id="anubis_challenge" type="application/json">' +
    JSON.stringify({
      challenge: {
        id: 'ch_unit_1',
        randomData: 'ab'.repeat(64),
        method: 'fast',
        issuedAt: '2026-01-01T00:00:00.000Z',
        metadata: { blob: '' },
      },
      rules: { difficulty: 5 },
    }) +
  '</script>',
  '<script id="anubis_version">v1.28.2</script>',
  '</body></html>',
].join('');

const PROFILE_FIXTURE = '<!doctype html><html><head><title>User - Backloggd</title></head><body><h1>User</h1></body></html>';

describe('anubis parseChallengePage', () => {
  it('parses the probe-shaped challenge page', () => {
    const parsed = parseChallengePage(CHALLENGE_FIXTURE);
    expect(parsed.challenge.id).toBe('ch_unit_1');
    expect(parsed.challenge.randomData).toBe('ab'.repeat(64));
    expect(parsed.challenge.difficulty).toBe(5);
    expect(parsed.anubisVersion).toBe('v1.28.2');
  });

  it('returns null for real content, garbled JSON, wrong-format randomData and truncated pages', () => {
    expect(parseChallengePage(PROFILE_FIXTURE)).toBeNull();
    // Garbled embedded JSON (format drift): null, never parsed as content.
    const garbled = CHALLENGE_FIXTURE.replace(
      '<script id="anubis_challenge" type="application/json">' +
        JSON.stringify({
          challenge: {
            id: 'ch_unit_1',
            randomData: 'ab'.repeat(64),
            method: 'fast',
            issuedAt: '2026-01-01T00:00:00.000Z',
            metadata: { blob: '' },
          },
          rules: { difficulty: 5 },
        }) +
      '</script>',
      '<script id="anubis_challenge" type="application/json">{"challenge":{"id":"truncat</script>',
    );
    expect(parseChallengePage(garbled)).toBeNull();
    // Base64 payload (a stale-fact format): rejected, never decoded.
    const base64 = CHALLENGE_FIXTURE.replace('ab'.repeat(64), btoa('x'.repeat(96)));
    expect(parseChallengePage(base64)).toBeNull();
    // Truncated page: the shell marker without the challenge script.
    expect(parseChallengePage('<div id="anubis-main">bot check</div>')).toBeNull();
    expect(parseChallengePage(null)).toBeNull();
  });

  it('falls back to the challenge body for the difficulty and tolerates a missing version', () => {
    const noRules = CHALLENGE_FIXTURE
      .replace('"rules":{"difficulty":5}', '"rules":{}')
      .replace('"method":"fast"', '"method":"fast","difficulty":4')
      .replace('<script id="anubis_version">v1.28.2</script>', '');
    const parsed = parseChallengePage(noRules);
    expect(parsed.challenge.difficulty).toBe(4);
    expect(parsed.anubisVersion).toBeNull();
  });

  it('exports the page guard used by every reader', () => {
    expect(ANUBIS_PAGE_RE.test(CHALLENGE_FIXTURE)).toBe(true);
    expect(ANUBIS_PAGE_RE.test('<div id="anubis-main">x</div>')).toBe(true);
    expect(ANUBIS_PAGE_RE.test(PROFILE_FIXTURE)).toBe(false);
  });
});

describe('anubis redeemAndFetch guards', () => {
  const targetUrl = String(testEnv.QS_BACKLOGGD_BASE_URL || 'https://backloggd.com') + '/u/u1/list/tok/';
  const pow = { id: 'ch_unit_1', nonce: '7', response: 'c'.repeat(64), elapsedTimeMs: 1234 };

  /** Plain-object Response double (workerd Headers for getSetCookie). */
  function htmlRes(html, opts = {}) {
    return {
      ok: (opts.status || 200) === 200,
      status: opts.status || 200,
      url: opts.url || '',
      headers: new Headers(opts.headers || {}),
      text: async () => html,
    };
  }

  /** Scripted fetch: responses consumed in call order; records URL + cookies. */
  function mockFetch(responses) {
    const calls = [];
    const impl = async (url, init) => {
      calls.push({
        url: String(url),
        cookie: (init && init.headers && init.headers.cookie) || null,
      });
      const next = responses[calls.length - 1];
      if (!next) throw new Error('unexpected fetch #' + calls.length);
      return next;
    };
    return { impl, calls };
  }

  const testCookie = 'techaro.lol-anubis-cookie-verification-97f61f47=tc; Path=/';
  const authCookie = 'techaro.lol-anubis-auth-97f61f47=auth; Path=/';

  function challengeResponse(withCookie = true) {
    return htmlRes(CHALLENGE_FIXTURE, withCookie ? { headers: { 'set-cookie': testCookie } } : {});
  }

  it('runs the dance and returns the cleared page (contract: pass params + cookies)', async () => {
    const { impl, calls } = mockFetch([
      challengeResponse(),
      htmlRes('', { status: 302, headers: { 'set-cookie': authCookie, location: '/u/u1/list/tok/' } }),
      htmlRes('<html>real page</html>', { url: targetUrl }),
    ]);
    const result = await redeemAndFetch({ env: testEnv, targetUrl, pow, fetchImpl: impl });

    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.html).toContain('real page');
    expect(result.anubisVersion).toBe('v1.28.2');

    expect(calls.length).toBe(3);
    // The pass carries the extension's solution + the self-minted test cookie.
    const passUrl = new URL(calls[1].url);
    expect(passUrl.pathname).toBe('/.within.website/x/cmd/anubis/api/pass-challenge');
    expect(passUrl.searchParams.get('id')).toBe('ch_unit_1');
    expect(passUrl.searchParams.get('response')).toBe('c'.repeat(64));
    expect(passUrl.searchParams.get('nonce')).toBe('7');
    expect(passUrl.searchParams.get('redir')).toBe('/u/u1/list/tok/');
    expect(Number(passUrl.searchParams.get('elapsedTime'))).toBe(1234);
    expect(calls[1].cookie).toContain('techaro.lol-anubis-cookie-verification');
    // The cleared fetch carries test + clearance cookies.
    expect(calls[2].cookie).toContain('techaro.lol-anubis-cookie-verification');
    expect(calls[2].cookie).toContain('techaro.lol-anubis-auth');
  });

  it('never parses a still-challenged target as content (anubis_page -> retryable)', async () => {
    const { impl } = mockFetch([
      challengeResponse(),
      htmlRes('', { status: 302, headers: { 'set-cookie': authCookie } }),
      challengeResponse(false), // clearance did not take
    ]);
    const result = await redeemAndFetch({ env: testEnv, targetUrl, pow, fetchImpl: impl });
    expect(result).toMatchObject({ ok: false, reason: 'anubis_page' });
  });

  it('rejects a redirected target (target_guard -> retryable)', async () => {
    const { impl } = mockFetch([
      challengeResponse(),
      htmlRes('', { status: 302, headers: { 'set-cookie': authCookie } }),
      htmlRes('<html>elsewhere</html>', { url: String(testEnv.QS_BACKLOGGD_BASE_URL || 'https://backloggd.com') + '/u/other/' }),
    ]);
    const result = await redeemAndFetch({ env: testEnv, targetUrl, pow, fetchImpl: impl });
    expect(result).toMatchObject({ ok: false, reason: 'target_guard' });
  });

  it('reports pass_rejected when the 302 carries no clearance cookie', async () => {
    const { impl } = mockFetch([
      challengeResponse(),
      htmlRes('access denied', { status: 403 }),
    ]);
    const result = await redeemAndFetch({ env: testEnv, targetUrl, pow, fetchImpl: impl });
    expect(result).toMatchObject({ ok: false, reason: 'pass_rejected', status: 403 });
  });

  it('reports no_test_cookie when the challenge fetch self-mints nothing', async () => {
    const { impl } = mockFetch([challengeResponse(false)]);
    const result = await redeemAndFetch({ env: testEnv, targetUrl, pow, fetchImpl: impl });
    expect(result).toMatchObject({ ok: false, reason: 'no_test_cookie' });
  });

  it('reports no_challenge when the target is not Anubis-gated', async () => {
    const { impl } = mockFetch([htmlRes(PROFILE_FIXTURE, { url: targetUrl })]);
    const result = await redeemAndFetch({ env: testEnv, targetUrl, pow, fetchImpl: impl });
    expect(result).toMatchObject({ ok: false, reason: 'no_challenge', status: 200 });
  });

  it('maps a network-level failure to the retryable network reason', async () => {
    const result = await redeemAndFetch({
      env: testEnv,
      targetUrl,
      pow,
      fetchImpl: async () => {
        throw new Error('boom');
      },
    });
    expect(result).toMatchObject({ ok: false, reason: 'network' });
  });
});
