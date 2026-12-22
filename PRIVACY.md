# Privacy

Scope: the sync companion server (`server/`) and the extension's sync storage
(`background/`). Local mode is the default; nothing is uploaded unless you connect.

## What the server stores

Per user, in D1:

| Data | Table | Content |
|---|---|---|
| Account | `users` | Numeric id, opaque random `public_id` (32 hex chars, generated server-side; distinguishes an account even if its numeric rowid is later reused), optional Backloggd numeric `site_user_id` (nullable, partially unique; returned publicly as `siteUserId` by the read tier when set), username (display case taken from the public profile), `username_key` (lower case; NULL while unverified after a rename), share flag, creation time. |
| Devices | `devices` | `device_id` (random, not secret), public key (EC P-256 JWK), optional name, created/last-seen/revoked times. |
| Ratings | `ratings` | `user_id`, `game_id`, `stars`, `updated_at` (client time, clamped to server receive time), `received_at`, `device_id`. |
| Challenges | `verify_challenges` | Token, `username_key`, public key, `created_ip`, created/expires/used times, optional Anubis PoW challenge parameters (`pow_id`, `pow_random_data`, `pow_difficulty`, `pow_spent`). Pending challenges expire after 15 minutes; expired rows are purged by the daily cron (used rows always expire within 15 minutes, so the expiry delete covers them too), and account deletion purges pending challenges for both `username_key` and `lower(username)` immediately. |
| Replay nonces | `nonces` | `device_id`, nonce, seen time. Purged after 15 minutes. |
| Rate counters | `rate_counters`, `rate_reads_seen` | Bucket keys that can contain an IP or device id, fixed hourly windows; purged by the cron. |

Not stored: emails, passwords, cookies, Backloggd page content, or log ids. Lookup
(viewer, target) pairs are not kept beyond the rate-limit hour.

## Identity without credentials

- The service worker generates an ECDSA P-256 keypair. The private key is a
  non-extractable CryptoKey in the service worker's IndexedDB on the extension origin. If
  persistent CryptoKey storage is unavailable, the key is stored as an extractable JWK in
  a dedicated IndexedDB `fallback-keys` store on the same origin. If IndexedDB itself is
  unavailable, setup fails and the account must be set up for sync again after storage is restored.
  The private key is never saved in `chrome.storage.local`. A legacy copy there is used
  only as a migration source: it is adopted into IndexedDB and deleted, or rejected and
  deleted.
- `POST /v1/challenge {username, pubkeyJwk}` returns a token `BQDQS-XXXXXXXX`: Crockford
  base32, 40 bits, 15-minute TTL, single use, bound to `(username_key, pubkeyJwk)`.
- The one-time code is put in the title of a public Backloggd list. The popup checks
  that list automatically; public profile text is available as a fallback. The protocol
  calls the code a token, but the setup screens call it a code.
  `POST /v1/verify {token, deviceId, signature, carrier?, claimNewAccount?, siteUserId?}`
  carries a signature over `QS-VERIFY`, token, device id, optional `siteUserId` (only when
  present, forming a 5-line canonical instead of 4 lines) and server origin, made with the
  challenge's key. The `carrier` selects how the token is read: `list_title` (Read A, the
  Anubis-free turbo list search for a public list titled the token) or `bio` (default, the
  public profile ladder: main page, status, reviews). When Backloggd fronts the page with
  Anubis, the extension completes the relayed Read B via `POST /v1/verify-pow/begin` and
  `POST /v1/verify-pow/complete` (the worker redeems the extension's proof-of-work solution
  in a single invocation; no clearance cookie is stored, logged, or returned). On success the
  server consumes the challenge atomically and upserts user and device. The canonical
  username case comes from the fetched page. `claimNewAccount: true` explicitly forks a
  fresh account instead of attaching the new device to an active user.
- What the token proves: that the device key's holder could place the token on that
  public profile at verification time. It is valid for the 15-minute TTL and can be used
  once. Afterwards every request is signed (`X-QS-Device`, `X-QS-Timestamp`,
  `X-QS-Nonce`, `X-QS-Signature`; 5-minute clock window, replay-protected nonces), so no
  password or session is needed.
- A copied token is useless without the private key that created the challenge. A token
  pasted on someone else's profile cannot bind that person, because the challenge pins
  the username.

## What is shared and to whom

- Read tier: `GET /v1/users/{username}/ratings`.
  - Anonymous: 120 reads/hour and 30 distinct usernames/hour per IP.
  - Signed device: 120 reads/hour and 30 distinct usernames/hour (the same ceiling).
  - CORS allows only extension origins and `https://backloggd.com`, with no
    credentials. Reads are per-username only, cursor-paginated, 500 ratings per page.
    There is no list or search endpoint.
- Sharing on (default): other Quarterloggd users and anonymous readers can see your
  exact ratings for your username. Read-tier 200 responses include `userId`, `publicId`,
  and (only when stored on the account) `siteUserId` (your numeric Backloggd user id).
- Sharing off: the endpoint returns `{ratings: [], cursor: null, more: false}` with
  status 404 to everyone except your own signed devices (omitting `userId`, `publicId`,
  and `siteUserId`). The same shape is used for unknown and unverified usernames, so it
  does not reveal whether a user exists or has sharing off.
- Your own devices always read your full data regardless of the share flag, through the
  owner-scoped signed endpoints.
- Rating values are not treated as confidential and are stored in plaintext. The
  security work targets integrity (signed writes, clamped timestamps, revocation),
  identity correctness and abuse resistance.
- "Show others' ratings" is a local preference: on (default) the extension performs
  profile lookups; off it performs none.

## What never leaves the browser

- Backloggd passwords, cookies and session tokens: never collected or sent.
- Private key material: signing happens in the service worker; only the public key JWK
  is sent.
- Log ids and filter bookkeeping: never synced.
- Fetched page content: the verification fetch is not persisted, and the server stores
  no Backloggd content.
- Local ratings and settings stay in `chrome.storage.local`; the key stays in the service
  worker's IndexedDB (or the flagged fallback).

## How to wipe

- **Turn off sync** (popup or settings): asks the server to remove this computer; its
  local binding is cleared only after the server confirms. Local ratings survive.
- **Remove a computer** (Advanced settings): removes that computer's binding from the
  account; it must be set up for sync again.
- **Delete the account**: `DELETE /v1/account`, a signed request from a bound device. It
  hard-deletes the user row, all devices, all ratings, that user's challenges and nonces
  immediately. The settings page's **Delete everything from the server** action deletes
  the server account and its ratings; this computer's local copy remains.
- **Local-only data**: removing the extension clears `chrome.storage.local` and the
  service worker's IndexedDB.
