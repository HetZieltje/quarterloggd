// Unit tests for the ownership-proof extractor (server audit A3 regression).
// extractOwnedText must accept only the owner's containers (exact class-token
// allowlist, not a substring) and must not truncate a container at its first
// nested closing tag.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { extractOwnedText, fetchTurboListMatches } from '../../src/fetcher.js';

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