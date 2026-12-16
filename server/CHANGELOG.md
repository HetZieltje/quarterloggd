# Server changelog

Releases of the `qs-sync-server` package in this directory. The root
`CHANGELOG.md` covers the extension and cross-cutting releases.

## 2.8.0

- Include retry wait times in rate-limit error bodies as well as the
  `Retry-After` header.
- Reject proof-of-work difficulty above 32, matching the extension solver.
- Clarify that account deletion leaves shared per-IP rate buckets to expire.

## 2.5.1

- Migration 0006 adds an index on `ratings(user_id, received_at)` so the
  incremental (`since=`) ratings pull can seek to rows received since the
  watermark instead of scanning every row the user owns. No behavior or
  API change.
