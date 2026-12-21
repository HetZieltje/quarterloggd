// Unit tests for the ownership-proof extractor (server audit A3 regression).
// extractOwnedText must accept only the owner's containers (exact class-token
// allowlist, not a substring) and must not truncate a container at its first
// nested closing tag.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  extractOwnedText,
  fetchProfileForToken,
  fetchTurboListMatches,
} from '../../src/fetcher.js';
import { redeemAndFetch } from '../../src/anubis.js';

const BASE = 'https://backloggd.test';
const FAST_ENV = {
  QS_BACKLOGGD_BASE_URL: BASE,
  QS_FETCH_ATTEMPTS: '1',
  QS_FETCH_RETRY_BASE_MS: '1',
};

/** A fetch Response double carrying a final URL (res.url). */
function page(status, url, html) {
  return { status, url, text: async () => html };
}

test('owner bio and status containers are owned text', () => {
  const html =
    '<div class="user-bio">alpha token</div>' +
    '<div class="user-status">beta token</div>';
  const owned = extractOwnedText(html, 'someone');
  assert.match(owned, /alpha token/);
  assert.match(owned, /beta token/);
});

test('standalone bio/status class tokens are owned', () => {
  const html = '<div class="bio">gamma token</div><p class="status">delta token</p>';
  const owned = extractOwnedText(html, 'someone');
  assert.match(owned, /gamma token/);
  assert.match(owned, /delta token/);
});

test('a wrapper whose class merely contains bio/status is not owned', () => {
  const html =
    '<div class="status-comment">epsilon token</div>' +
    '<div class="comment-status">zeta token</div>' +
    '<div class="bio-reply">eta token</div>';
  const owned = extractOwnedText(html, 'someone');
  assert.equal(owned.includes('epsilon token'), false);
  assert.equal(owned.includes('zeta token'), false);
  assert.equal(owned.includes('eta token'), false);
});

test('a token after a nested block inside the bio is still owned', () => {
  const html =
    '<div class="user-bio"><div class="bio-inner">nested</div>theta token</div>';
  const owned = extractOwnedText(html, 'someone');
  assert.match(owned, /theta token/);
});

test('comments and other users are never owned', () => {
  const html =
    '<div class="comments"><div class="comment">' +
    '<a class="comment-author" href="/u/other/">other</a>' +
    '<div class="comment-body">iota token</div></div></div>';
  assert.equal(extractOwnedText(html, 'someone').includes('iota token'), false);
});

test('owner review cards are owned, other authors are not', () => {
  const html =
    '<div class="review-card"><a class="review-author" href="/u/someone/">Someone</a>' +
    '<div class="review-text">kappa token</div></div>' +
    '<div class="review-card"><a class="review-author" href="/u/other/">Other</a>' +
    '<div class="review-text">lambda token</div></div>';
  const owned = extractOwnedText(html, 'someone');
  assert.match(owned, /kappa token/);
  assert.equal(owned.includes('lambda token'), false);
});

test('fetchTurboListMatches reports httpError on non-200 status', async () => {
  const result = await fetchTurboListMatches({
    env: { QS_BACKLOGGD_BASE_URL: 'https://backloggd.test' },
    token: 'BQDQS-TEST0001',
    fetchImpl: async () => new Response('unavailable', { status: 503 }),
  });
  assert.deepEqual(result, { matches: [], fetches: 1, anubis: false, httpError: true });
});

test('a profile redirect off the pinned host is never parsed as content', async () => {
  const result = await fetchProfileForToken({
    env: FAST_ENV,
    username: 'victim',
    token: 'BQDQS-SECRET01',
    fetchImpl: async () =>
      page(200, 'https://evil.example/u/victim/', '<div class="user-bio">BQDQS-SECRET01</div>'),
  });
  assert.equal(result.found, false);
  assert.equal(result.blocked, true);
});

test('a profile redirect to another path under the pinned username is blocked', async () => {
  const result = await fetchProfileForToken({
    env: FAST_ENV,
    username: 'victim',
    token: 'BQDQS-SECRET01',
    fetchImpl: async () =>
      page(200, `${BASE}/u/someone-else/`, '<div class="user-bio">BQDQS-SECRET01</div>'),
  });
  assert.equal(result.found, false);
  assert.equal(result.blocked, true);
});

test('a profile redirect that stays under the pinned path is followed', async () => {
  const result = await fetchProfileForToken({
    env: FAST_ENV,
    username: 'victim',
    token: 'BQDQS-SECRET01',
    fetchImpl: async () =>
      page(200, `${BASE}/u/victim/status/`, '<div class="user-status">BQDQS-SECRET01</div>'),
  });
  assert.equal(result.found, true);
});

test('a turbo search redirect off the pinned host is an http error', async () => {
  const result = await fetchTurboListMatches({
    env: FAST_ENV,
    token: 'BQDQS-TEST0001',
    fetchImpl: async () =>
      page(200, 'https://evil.example/search/results.turbo_stream', '<a href="/u/x/list/y/">x</a>'),
  });
  assert.deepEqual(result, { matches: [], fetches: 1, anubis: false, httpError: true });
});

test('the Anubis first fetch never parses a challenge from an off-host redirect', async () => {
  const result = await redeemAndFetch({
    env: FAST_ENV,
    targetUrl: `${BASE}/u/victim/`,
    pow: { id: 'id', nonce: '1', response: 'a'.repeat(64), elapsedTimeMs: 1 },
    fetchImpl: async () =>
      page(
        200,
        'https://evil.example/u/victim/',
        '<script id="anubis_challenge" type="application/json">{"challenge":{"id":"x","randomData":"' +
          'a'.repeat(128) +
          '"},"rules":{"difficulty":1}}</script>',
      ),
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'target_guard');
});