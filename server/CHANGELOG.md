# Server changelog

Releases of the `qs-sync-server` package in this directory. The root
`CHANGELOG.md` covers the extension and cross-cutting releases.

## 2.8.3

- Push: `users.ratings_count` is now maintained by AFTER INSERT/UPDATE/DELETE
  triggers on `ratings`, so the cap guard inside the guarded upsert statement
  is always current and the count can no longer drift or be raced by
  concurrent pushes, deletes or the cron purge. The per-user cap is enforced
  inside the statement, not by a pre-check read.
- Push: the response now carries `staleIds` alongside the batch-wide `stale`
  count, naming the exact games whose guarded upsert kept the existing row, so
  the client retries only the genuinely losing tombstones instead of every
  tombstone of a stale batch.
- Rate limits: the distinct-username check claims its `rate_reads_seen` marker
  first and lets the counter statement enforce the cap atomically, closing the
  parallel-request bypass and the same-username double charge. Read-tier rate
  keys are prefixed by caller kind (`ip:` vs `dev:`) so an `unknown` device id
  can no longer merge with the anonymous IP bucket, signed reads also carry an
  explicit per-IP ceiling, and the signed tier is differentiated from the
  anonymous one. IPv6 addresses collapse to their `/64` prefix so a standard
  allocation cannot evade the per-IP buckets.
- Deletes: account delete deduplicates device keys, chunks the challenge
  deletes under D1's bound-parameter ceiling and batches the per-device
  nonce/rate-key cleanup; hard-deleting a revoked device now orphans nothing.
  Challenge eviction deletes run in one batch.
- Auth: the request body is hashed once and shared by both canonical builds;
  the per-request nonce delete is gone (cron owns expiry); the legacy
  origin-less request and verify canonicals are gated behind a hard
  deprecation cutoff; `QS_SERVER_ORIGIN` is trimmed before use and the
  duplicate clock-window check is gone.
- Fetcher/redirect guards: the landed document must match the pinned host and,
  case-insensitively for `/u/<name>/`, the pinned pathname before any body is
  read; the verify-pow title check rejects a missing title instead of passing
  it; reversed `og:title` attribute order and dynamic tag names are handled.
- CORS: `QS_CORS_ORIGINS` entries are normalized (extension origins preserved
  without becoming `null`), `json()` always emits `Vary: Origin`, and
  `https://www.backloggd.com` joins the default allowed origins.
- Schema: migration 0013 adds the ratings triggers, a partial live-corpus index
  for the read tier and an index on `verify_challenges(pubkey_jwk)`.

## 2.8.2

- Verify: a followed redirect must land on the pinned host, and a profile read
  must stay under `/u/<key>/` (profile ladder, turbo list search, Anubis first
  fetch). An off-host document is never parsed as content.
- Verify: a site user id is never moved off its holder by token proof alone.
  A mismatched id is dropped and the bind proceeds without it (soft fallback)
  instead of a blocking 409; a device already bound to the holder can still
  re-attach it, and an authenticated row can replace its own id after the
  token validates (both writes reversible).
- Verify: the canonical now binds the carrier and `claimNewAccount`, so a
  captured verify cannot be replayed with either changed. Legacy
  origin-bearing and origin-less canonicals stay accepted for a default
  request (bio carrier, no claim) during the transition.
- Verify: blocked profile reads (403/429/5xx exhausted, or a redirect off the
  pinned profile) answer retryable 503 `retry_later` with a retry hint
  instead of an empty 404.
- Verify: one origin resolver now feeds both the signed-request and the
  verify canonical, so `QS_SERVER_ORIGIN` cannot pass one and fail the other.
- Anubis PoW: the difficulty ceiling is 5, matching the extension solver
  (`background/pow.js`), so the worker never stores a challenge the only
  client refuses to solve. An over-cap challenge from begin is retryable
  `anubis_blocked`.
- Ratings: the per-user cap reads a maintained `users.ratings_count` instead
  of `SELECT COUNT(*)` over the whole corpus on every push and delete. The
  count is updated in the push batch, the delete path and the cron tombstone
  purge.
- Ratings: a `since=` watermark in the future degrades to a full pull instead
  of being clamped to now, which could skip rows permanently.
- Rate limits: the counter is one atomic upsert with `RETURNING`, so parallel
  requests cannot both read the old count and overshoot. The opportunistic
  purge no longer runs on the request path when `waitUntil` is available,
  and its errors never fail a request.
- Cron: the used-challenge delete is gone (a used row always expires within
  15 minutes, so the expiry delete covers it); the remaining purges run as one
  batch. Migration 0003's comment no longer claims a separate 24 h purge.
- Migrations: 0004 is retry-safe (no data is dropped before the swap; a retry
  detects the state a previous run left). 0011 tightens the `game_id` CHECK,
  normalizes numeric ids and keeps the LWW winner. 0012 adds
  `users.ratings_count` and backfills it.
- Validation: `game_id` must be canonical decimal (`0` or no leading zero),
  so one game cannot be stored twice as `1` and `01`.
- Account deletion also purges challenges by the deleted devices' public
  keys, not just by username. A repeat revoke of an already-revoked device
  frees its row; the device cap counts live rows only.

## 2.8.1

- Raise the anonymous read tier to 120 reads/hour and 30 distinct usernames/hour
  per IP, matching the signed tier, so normal browsing never hits the cap. The
  per-IP key remains the abuse control.

## 2.8.0

- Include retry wait times in rate-limit error bodies as well as the
  `Retry-After` header.
- Reject proof-of-work difficulty above 6, matching the extension solver.
- Clarify that account deletion leaves shared per-IP rate buckets to expire.

## 2.5.1

- Migration 0006 adds an index on `ratings(user_id, received_at)` so the
  incremental (`since=`) ratings pull can seek to rows received since the
  watermark instead of scanning every row the user owns. No behavior or
  API change.
