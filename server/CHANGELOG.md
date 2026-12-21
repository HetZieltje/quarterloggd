# Server changelog

Releases of the `qs-sync-server` package in this directory. The root
`CHANGELOG.md` covers the extension and cross-cutting releases.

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
