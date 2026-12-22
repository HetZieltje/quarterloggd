# Architecture

Status: the architecture of the tree on `master` (extension `manifest.json`
version and the CHANGELOG entries under `## v2 - unreleased` are the source of
truth for where the project is right now; this file deliberately carries no
version numbers of its own). One coherent system, organized by responsibility -
the own-profile surface paints from local storage and the foreign surfaces paint
from the server, but there is no generational split. It incorporates the user's
storage-mode decision (sync is opt-in, local default) and the fixes from the
independent security, implementation, server, content and storage audits.

## 1. Product decisions taken

- One central sync server (our own companion backend). No P2P, no hidden encodings in
  Backloggd data.
- **Storage mode is a user option: `local` (default) or `sync`, changeable at any time in
  the extension options page.** Local is the default: a fresh install captures
  locally only and never writes to the server unless the user opts in.
- Security is priority no. 1 - aimed at **identity correctness, data integrity, and abuse
  resistance**. Exact ratings are not classified as sensitive data by the product owner;
  nothing in the design spends complexity on hiding them.
- Cross-user display is live: viewing the profile of a fellow Quarterloggd user shows
  their exact quarter ratings automatically on the existing star rows, regardless of the
  viewer's storage mode.
- The site UI must stay untouched (binding vision): display reuses existing elements
  only; all extension UI lives in the options page and the toolbar popup. The single
  exception accepted so far is the extra quarter column the personal-ratings histogram
  needs to show quarter splits.

## 2. Goals and non-goals

Goals
- Durable exact ratings for users who opt in: survive device loss, browser reset, OS
  reinstall.
- Automatic exact display across Quarterloggd users on profile pages (read-only, works
  regardless of the viewer's storage mode).
- Local-first by default: the extension keeps working fully with no server and no
  network; syncing is opt-in.
- Site experience identical with and without sync (sync only deepens values).

Non-goals
- Changing Backloggd's data, API or UI.
- Storing Backloggd credentials, cookies, or page content on the server.
- Syncing log ids or the per-URL filter bookkeeping (session-scoped by design).
- Confidentiality of rating values (explicitly out of scope: ratings are not sensitive).
- Public aggregate statistics (deferred until separately decided).

## 3. Constraints

- Backloggd has no exact-rating API and floors every rating it receives (verified:
  `POST /rate` with 7.5 renders as 7). The companion service is the only durable home for
  exact values. The site also floors its own minimum at a half star, so 0.5 is the
  smallest stored non-zero value on both sides.
- No OAuth exists: identity must be proven through the public profile.
- MV3 extension, no bundler. The manifest loads two content-script entries:
  `content/bridge-main.js` in the MAIN world at `document_start`, then the isolated-world
  array in order `background/debug.js`, `content/geometry.js`, `content/histogram.js`,
  `content/client.js`, `content/own-profile.js`, `content/foreign.js`, with
  `content/quarter-stars.css` for the rebuilt widgets. That order is the module system:
  a file listed in two `content_scripts` entries would be injected once only, so every
  shared module is listed once. The service worker pulls its own modules with
  `importScripts` (`background/keys.js` before `background/store.js`).
- Declared permissions are `storage`, `alarms`, `scripting`; `host_permissions` cover
  `https://*.workers.dev`, `https://backloggd.com` and `https://www.backloggd.com`. There
  is no `tabs` permission: the tab-URL queries the sync engine uses are covered by the
  host permissions.
- Extension UI lives in extension pages (options/popup), never on the site.
- backloggd.com sits behind Cloudflare plus the Anubis bot wall, and a Cloudflare Worker
  fetching another Cloudflare-proxied site is a known rough edge. The worker's own profile
  reads reach the wall per surface, which is why verification has an extension-side
  pre-poll of the Anubis-free turbo list search and a relayed proof-of-work read (5.1).
  The fetcher base URL is a variable (`QS_BACKLOGGD_BASE_URL`), so moving the fetcher to a
  VPS endpoint stays a contingency rather than a rewrite.
- Cloudflare free tier: D1 rows-read and per-invocation statement counts shape the server
  code (single-statement guards, indexed purges, chunked deletes, batched writes).

## 4. System overview

    Backloggd page (content scripts)
      background/debug.js  opt-in verbose diagnostics (also loaded here)
      bridge-main.js       MAIN-world bridge over window.__bgdQS (DOM attribute
                           and postMessage channels, for local page checks)
      geometry.js          shared static-row geometry (painting helper, section 8)
      histogram.js         shared personal-ratings histogram treatment (section 8)
      client.js            entry point: surface detection, the single
                           MutationObserver/Turbo router, settings-toggle wiring
      own-profile.js       own surface: capture widgets, log-modal upgrade,
                           rating filters/pages, static rows from local storage,
                           the collection pagination walker that retires captures
                           for games the site no longer lists
      foreign.js           foreign surfaces: server reads painted into the
                           existing widgets (profile, feed, friend plays)
        |  chrome.runtime messages
        v
    MV3 service worker (background/sw.js)   <-- single arbiter: device keys, signing,
        |  chrome.storage.local                  queue, all server I/O
        v
    Companion API (Cloudflare Worker)
        |  D1
        v
    Exact ratings per (username, game)

All server communication lives in the service worker. Content scripts never hold keys
and never talk to the API directly.

## 5. Security model

### 5.1 Identity: public-challenge verification

State machine per device: `UNBOUND -> CHALLENGE_ISSUED -> VERIFYING -> BOUND (+ REVOKED)`.

1. The **service worker** generates an ECDSA P-256 keypair (triggered from the options
   page via a message - a non-extractable CryptoKey cannot cross JSON messaging) and
   persists it in its own IndexedDB on the extension origin. Keys never live in
   content-script storage: content-script IndexedDB belongs to the page origin, and a
   key there would hand backloggd.com's own JavaScript a signing oracle. Fallback for
   platforms that cannot persist a CryptoKey object: an extractable JWK in a dedicated
   IndexedDB `fallback-keys` store on the extension origin, isolated from every other
   key. **The private key is never written to `chrome.storage.local`**: every extension
   page can read that store, so a plaintext key there would hand any extension-context
   reader a permanent signing identity. When IndexedDB is absent or unusable the
   fallback hard-fails (status `error`) and the device must rebind on a platform with
   IndexedDB; a legacy loose copy found there is migrated into the dedicated store and
   deleted, or deleted without use. The status report carries the state as
   `keyStorage`, and the options page turns a fallback or error state into a plain
   reduced-assurance warning (`getKeyStorageKind()` feeds it).
2. `POST /v1/challenge { username, pubkeyJwk }` returns
   `{ token: "BQDQS-XXXXXXXX", expiresAt }`. Token: Crockford base32, 8 chars (40 bits),
   15-minute TTL, single use, bound to `(username_key, pubkeyJwk)` at creation.
   - `username` must match `^[A-Za-z0-9_-]{1,32}$` before any URL interpolation, on both
     client and server.
   - This is an unauthenticated endpoint: 30 requests/hour per IP, 20/hour per username
     (retry cycles must not lock a real user out), at most 3 outstanding unused
     challenges per username, and a bounded outbound-fetch budget per verify. Responses
     are uniform in shape and timing whether or not the username exists (no registration
     oracle).
3. The user pastes the token anywhere public on their profile (bio, status, public
   review) or titles a public list exactly with it, then clicks Verify. The popup and the
   options page run the same two-reader flow (`options/connect-flow.js` +
   `background/connect.js`).
4. `POST /v1/verify { token, deviceId, signature, carrier?, claimNewAccount?, siteUserId? }` where

       verifyCanonical = "QS-VERIFY" \n token \n deviceId [\n siteUserId]
                         \n carrier \n claim \n serverOrigin
       signature = base64(ECDSA-P256-SHA256(verifyCanonical))
       claim = "1" when claimNewAccount is set, "0" otherwise

   signed by the challenge's keypair. `siteUserId` is the optional Backloggd numeric user
   id (positive safe integer); its canonical line is present only when the field is sent.
   `carrier` and `claim` are bound into the string because both change what the server
   does: without them a captured verify could be replayed with the reader or the account
   fork switched. The origin line is `normalizeOrigin(serverOrigin)`, the same reduction
   the request canonical uses. The server still accepts the older origin-bearing and
   origin-less forms only for a default request (`bio`, no claim), and only until the hard
   cutoff `LEGACY_VERIFY_CANONICAL_CUTOFF_MS` (2027-03-22). `siteUserId` is currently
   signature-covered, not page-corroborated; once an anchored row has been renamed away,
   only a device already bound to that row may re-anchor it under a new name.

   `carrier` selects where the token is read from:
   - `bio` (default): the server fetches `https://backloggd.com/u/<username>/` (plus the
     `status/` and `reviews/` fallback surfaces, at most 6 fetches per verify) pinned to
     the challenge row's username (never from this request) and searches owner-authored
     text for the token.
   - `list_title` (Read A): the server searches Backloggd's Anubis-free turbo list stream
     (`/search/results.turbo_stream`) for a public list titled exactly the token. An
     empty Read A returns 404 without escalating server-side.

   When a target page is behind Anubis, the extension drives the relayed Read B pair:
   - `POST /v1/verify-pow/begin` fetches the pinned target page, parses the Anubis
     challenge, and stores its parameters on the `verify_challenges` row.
   - `POST /v1/verify-pow/complete` checks the extension's proof-of-work solution locally
     against the stored challenge, atomically marks `pow_spent = 1`, redeems the solution
     and reads the target page in one invocation (clearance cookie never leaves the
     invocation), and runs the same verdict + binding tail as `/v1/verify`.
   A solvable-but-blocked position answers retryable `anubis_blocked` (503, retry-after);
   the extension re-begins a bounded number of times, then fails loudly.

   On a positive verdict the server consumes the challenge **atomically** (`UPDATE ... SET
   used_at = ? WHERE token = ? AND used_at IS NULL`; zero rows updated -> 409) and upserts
   user + device (at most 32 live devices per user). Canonical display case of the
   username is taken from the fetched page, not from client input. Passing
   `claimNewAccount: true` (unsigned optional boolean, covered by the signature) forks a
   fresh account and unverifies the old row instead of attaching the new device to the
   existing active user.
5. The extension stores `{ userId, publicId, username, deviceId, serverUrl, boundAt }`
   under the resolved account scope, plus the scope-registry index rows (8).

Properties: a copied token is useless without the private key that created the
challenge; a token pasted onto someone else's profile cannot bind that person (the
challenge pins the username).

Failure ladder when the profile fetch is blocked (anti-bot): retries with backoff using a
normal browser UA -> try alternate public surfaces (status, latest review), always under
the pinned username, never persisted -> relayed proof-of-work (5.1 step 4) -> clear error
with retry-later. Hard rule: never fall back to weaker proofs (email, cookies, password -
never collected).

Rename and squatting:
- Identity is keyed to an immutable server-side `users.id`; ratings are attached to the
  id, never the name. `users.public_id` (opaque 128-bit hex) is the client-side anchor
  that survives SQLite rowid reuse after an account delete.
- `users.username_key` is nullable and holds only the currently verified name. When the
  server detects that a stored username no longer resolves, or resolves to a different
  profile, it sets `username_key = NULL` (state `unverified`): pushes are rejected until
  the account re-verifies under the new name; cross-user reads return 404 meanwhile.
  Detection points: every verify attempt and every profile fetch the server already
  performs; a scheduled weekly re-verification sweep of active accounts is a deferred
  NICE.
- A username freed by a rename can be bound again only as a NEW user id with a fresh
  challenge. The old account keeps its data and must re-verify under its new name.
- The extension's negative lookup cache keys on the resolved user id, so a renamed
  profile cannot briefly show the previous holder's ratings (see 8, cross-user display).

Recovery and rotation:
- A lost device (wiped profile = lost private key) re-binds via a fresh challenge; the
  public profile is the recovery proof.
- Any bound device can revoke another: `DELETE /v1/devices/{deviceId}`. Revocation takes
  effect immediately (auth middleware checks `revoked_at` on every request). Revoking an
  already-revoked device deletes the row and its device-keyed nonce and rate rows, so a
  reused device id inherits nothing.

### 5.2 Request signing

Headers:

    X-QS-Device: <deviceId>
    X-QS-Timestamp: <epoch ms>
    X-QS-Nonce: <random 128-bit hex>
    X-QS-Signature: base64(ECDSA-P256-SHA256(canonical))

    canonical = METHOD \n pathAndQuery \n bodyHash \n timestamp \n nonce \n deviceId
                \n origin
    bodyHash  = sha256hex(rawBody); sha256hex("") for bodyless requests (DELETE/GET)
    origin    = normalizeOrigin(serverOrigin) - the bare origin on both sides

Seven fields. The origin line binds a signature to one server: an origin allowed as
`serverUrl` could otherwise replay the same request against production. The client
(`background/identity.js` `canonicalRequest`) appends `normalizeOrigin(serverUrl)`; the
server rebuilds the string from its own origin (`server/src/auth.js`, which resolves the
public origin from `QS_SERVER_ORIGIN` when a proxy rewrites the request URL). The request
body is hashed **once** and the same digest feeds both canonical builds.

Compatibility: clients older than the origin append sign six fields. The server tries the
seven-field form first and only then rebuilds the six-field form; both candidates are
fixed shapes derived from the request's own fields, never a guess. That legacy window
hard-expires at `LEGACY_REQUEST_CANONICAL_CUTOFF_MS` (2027-03-22). Because the two sides
are coupled, an extension release and a worker deploy ship together, and the pairing is
covered by the route suite's own signing helper.

Server checks, in order:
1. Header shape (device id, nonce and signature charsets), then two cheap load-shedding
   pre-checks that spend no DB read or ECDSA work: an over-long or malformed signature
   encoding, and a timestamp outside the 5-minute clock window.
2. Device exists and is not revoked (`device_id` is globally unique).
3. Body read under a byte cap (16 KB unauthenticated, 256 KB signed), then signature
   over the canonical.
4. Clock window again authoritatively, then nonce unseen (insert; conflict is a replay).
   Expired nonces are purged by the daily cron, not per request.
5. Rate limits: per device (600 signed requests/hour) and per IP (1200 signed
   requests/hour, charged before the device lookup so a flood of well-formed device ids
   with random signatures cannot force the D1 read and the ECDSA verify).

Every endpoint except `/v1/challenge`, `/v1/verify`, the `/v1/verify-pow/*` pair and the
anonymous read (7) requires a signed request. OPTIONS preflight is answered everywhere.

### 5.3 Trust model (explicit)

- Rating values are stored in plaintext server-side and are not treated as secrets. The
  security program protects **integrity** (only verified devices write; timestamps
  clamped; revocation), **identity correctness** (challenge binding, rename handling) and
  **abuse resistance** (rate limits, validation, no bulk endpoints) - not confidentiality.
- The server must NEVER store: Backloggd cookies or passwords, tokens after use (used
  challenge rows leave with the daily cron's expiry delete, since a used row always
  expires within 15 min of issuance and no separate used-at purge exists; on account
  deletion pending challenges are purged immediately for both `username_key` and
  `lower(username)` and by the devices' public keys, along with all device nonces),
  fetched page content, or log ids. IPs appear in short-lived hourly rate-limit buckets
  and in `verify_challenges.created_ip` (retained while pending and for up to 15 min after
  use until the expiry delete purges the row). IPv6 addresses collapse to their `/64`
  prefix before bucketing, so a standard allocation cannot spread one caller across many
  buckets.
- Lookup (viewer, target-username) pairs are never logged beyond the rate-limit window.
- Backups are the operator's responsibility outside the request path: the Worker code reads
  no secret today, only vars with defaults (9), so nothing in the tree carries an export
  key. If the nightly encrypted `d1 export` is set up, its encryption key must live apart
  from anything the Worker can read, and the restore procedure must be written down (9, 13).
- Kill switch: storage mode `local` (the default) is the kill switch. In local mode the
  extension performs zero server writes; the only optional network call is the
  profile-lookup read, which has its own toggle (5.4).

### 5.4 Privacy and sharing semantics

Three independent user options in the options page:

| Option | Default | Meaning |
|---|---|---|
| Storage mode | `local` | `local`: nothing of yours is ever uploaded. `sync`: your ratings back up to the server (requires a bound device). |
| Show others' ratings | on | Profile pages of fellow Quarterloggd users display their exact values (read-only server lookups). |
| Share my ratings | on (sync mode only) | Other users viewing your profile see your exact values. Off = reads return 404-shaped emptiness to everyone but your own devices. |

A fourth option, verbose diagnostics (off by default), keeps a bounded local event log
that the options and popup pages can copy for troubleshooting. It never leaves the
browser.

- `DELETE /v1/account` hard-deletes all rows for the user immediately (one batch, so a
  failure cannot leave a half-deleted account).
- Reading others' ratings does not require the viewer to opt into sync: profile lookups
  use an anonymous, rate-limited read tier (7). Rationale: the owner's product decision
  is that viewing is automatic, ratings are not sensitive, and requiring full account
  binding just to view would contradict the local default. Residual risk (anonymous
  corpus scraping at limited rate) is accepted; there is deliberately no list or search
  endpoint, and reads are per-username only with 404-shaped responses that do not leak
  whether a user exists unregistered or has sharing off.
- First-run disclosure: show-others defaults on, so a fresh install performs anonymous
  profile lookups; the options page states this in plain words.

## 6. Data model

### 6.1 Extension storage (chrome.storage.local)

Capture keys stay the display source of truth, account-scoped by the signed-in username
(`encodeURIComponent`, empty before identity resolves):

- `bgd_qs_stars_<acct>_<gameId>` exact stars
- `bgd_qs_log_<acct>_<gameId>` log id (never synced)
- `bgd_qs_filter_*` session-only, never synced

Sync namespace (every account-bearing key is scoped; the names are data and never change):

- `bgd_qs2_settings` `{ storageMode, showOthers, shareEnabled, verboseDebug, lastPullAt,
  lastError, serverUrl }`. `lastPullAt` here is a legacy display fallback only: real pull
  watermarks live per account in `bgd_qs2_lastpull_<acct>`. `serverUrl` is reduced to its
  bare origin and accepted only from the allowlist (the shipped worker origin, any
  `*.workers.dev` host, or loopback for development); any other HTTPS host is rejected, so
  a storage-write primitive cannot silently redirect signed requests and ratings elsewhere.
- `bgd_qs2_dev_<acct>` `{ userId, publicId, username, deviceId, serverUrl, boundAt, name? }`
  - the device binding for that scope
- `bgd_qs2_meta_<acct>_<gameId>` `{ updatedAt, deviceId, syncedAt }`
- `bgd_qs2_queue_<acct>` map `{ [gameId]: { stars, updatedAt, deviceId, attempts?, retryAt?,
  lastError?, dead? } }` (stars 0 = tombstone; one entry per game, upserted in place).
  Entries that exhaust their bounded attempts are marked `dead` and stop counting against
  the cap, so a permanently rejected game can never wedge the queue.
- `bgd_qs2_invalid_queue_<acct>` quarantine for malformed queue entries that must not be
  silently dropped
- `bgd_qs2_migrated_<acct>` boolean flag (migration runs exactly once per scope)
- `bgd_qs2_apply_<acct>` echo marker: `{ key, stars, at }` for the newest apply plus a
  persisted `recent` list of this account's recent applies. Written by sync-originated
  storage writes so the change listener can tell its own applies from user edits.
- `bgd_qs2_lastpull_<acct>` pull watermark (server time), `bgd_qs2_siteuid_<acct>` the
  public Backloggd numeric user id for that scope
- `bgd_qs2_pending_challenge`, `bgd_qs2_active_account`, `bgd_qs2_active_scope`,
  `bgd_qs2_session` (the content script's report of the page's public sign-in state),
  `bgd_qs2_share_push_pending`, `bgd_qs2_share_checked`, `bgd_qs2_registry_boot`
- Scope registry: `bgd_qs2_scope_<name>`, `bgd_qs2_uid_<userId>`, `bgd_qs2_pub_<publicId>`,
  `bgd_qs2_proof_<name>` map a display name, a server id and a public id back to one
  scope, and the proof rows gate which binding follows the reported session (8).

Private key: non-extractable CryptoKey in the service worker's IndexedDB (extension
origin), with the dedicated-store JWK fallback described in 5.1. Never in
`chrome.storage.local`.

Migration (runs once per scope, on first sync-mode enable, after the account is resolved):
1. Pull the user's server records first.
2. For every existing capture stars key: if the server has a record for that game, adopt it
   (server wins; the local value had no timestamp and cannot prove itself newer).
   If the server has none, keep the local value with `updatedAt = 0` and enqueue it. Only
   records the pass would actually apply count here.
3. Set `bgd_qs2_migrated_<acct> = true`. Disabling and re-enabling sync never re-runs it.

### 6.2 Server schema (D1 dialect)

    CREATE TABLE users (
      id            INTEGER PRIMARY KEY,
      username      TEXT,                      -- canonical display case (from profile)
      username_key  TEXT UNIQUE,               -- lower-case; NULL when unverified/renamed
      public_id     TEXT UNIQUE,               -- opaque 128-bit hex (migration 0005)
      site_user_id  INTEGER,                   -- Backloggd numeric user id (migration 0009)
      share_enabled INTEGER NOT NULL DEFAULT 1,
      ratings_count INTEGER NOT NULL DEFAULT 0,-- live row count (migrations 0012, 0013)
      created_at    INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX users_site_user_id ON users(site_user_id) WHERE site_user_id IS NOT NULL;
    CREATE UNIQUE INDEX users_public_id ON users(public_id);

    CREATE TABLE devices (
      id           INTEGER PRIMARY KEY,
      user_id      INTEGER NOT NULL REFERENCES users(id),
      device_id    TEXT NOT NULL UNIQUE,       -- globally unique (auth lookup by device)
      pubkey_jwk   TEXT NOT NULL,
      name         TEXT,
      created_at   INTEGER NOT NULL,
      last_seen_at INTEGER,
      revoked_at   INTEGER
    );
    CREATE INDEX devices_by_user ON devices(user_id);

    CREATE TABLE ratings (
      user_id    INTEGER NOT NULL REFERENCES users(id),
      game_id    TEXT NOT NULL CHECK (game_id GLOB '[0-9]*' AND game_id NOT GLOB '*[^0-9]*'),
      stars      REAL NOT NULL CHECK (stars = 0 OR (stars >= 0.5 AND stars <= 5)),
      updated_at INTEGER NOT NULL,             -- client time, clamped server-side
      received_at INTEGER NOT NULL,            -- server receive time (audit, pull window)
      device_id  TEXT NOT NULL,
      PRIMARY KEY (user_id, game_id)
    );
    CREATE INDEX ratings_by_user_received ON ratings(user_id, received_at);      -- 0006
    CREATE INDEX ratings_tombstones_received ON ratings(received_at) WHERE stars = 0;   -- 0007
    CREATE INDEX ratings_live_by_user ON ratings(user_id, game_id) WHERE stars != 0;    -- 0013

    -- 0013: the row count is trigger-maintained, so no code path can drift it.
    CREATE TRIGGER ratings_count_insert  AFTER INSERT ON ratings  ... +1 on NEW.user_id;
    CREATE TRIGGER ratings_count_delete  AFTER DELETE ON ratings  ... -1 on OLD.user_id;
    CREATE TRIGGER ratings_count_user_update AFTER UPDATE OF user_id ON ratings ... both sides;

    CREATE TABLE verify_challenges (
      token           TEXT PRIMARY KEY,
      username_key    TEXT NOT NULL,
      pubkey_jwk      TEXT NOT NULL,
      created_ip      TEXT,                    -- kept while pending + up to 15 min after use
      created_at      INTEGER NOT NULL,
      expires_at      INTEGER NOT NULL,
      used_at         INTEGER,
      pow_id          TEXT,                    -- Anubis PoW relay fields (migration 0003)
      pow_random_data TEXT,
      pow_difficulty  INTEGER,
      pow_spent       INTEGER                  -- NULL until complete spends it
    );
    CREATE INDEX challenges_by_user ON verify_challenges(username_key, used_at);
    CREATE INDEX challenges_by_expiry ON verify_challenges(expires_at);          -- 0010
    CREATE INDEX verify_challenges_pubkey ON verify_challenges(pubkey_jwk);      -- 0013

    CREATE TABLE nonces (
      device_id TEXT NOT NULL,
      nonce     TEXT NOT NULL,
      seen_at   INTEGER NOT NULL,
      PRIMARY KEY (device_id, nonce)
    );
    CREATE INDEX nonces_age ON nonces(seen_at);

    -- Rate limiting (migration 0002, purge indexes from 0008)
    CREATE TABLE rate_counters (
      bucket TEXT NOT NULL PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL
    );
    CREATE TABLE rate_reads_seen (
      ip TEXT NOT NULL, username_key TEXT NOT NULL, hour_start INTEGER NOT NULL,
      PRIMARY KEY (ip, username_key, hour_start)
    );

Migrations are numbered SQL files in `server/migrations/`; the shipped schema is the sum of
0001 through 0014 (0004 raised the minimum rating from 0.25 to 0.5, 0011 tightened
`game_id` to canonical decimal and rebuilt the table, 0014 recounts `ratings_count` to
repair drift from the 0012/0013 rollout).

No cookies, passwords, Backloggd content or log ids are ever stored. Ratings and devices
are attached to `users.id`; a rename never moves or deletes rows.

## 7. HTTP API

    POST   /v1/challenge                  unauthenticated (rate-limited)
                                          { username, pubkeyJwk } -> { token, expiresAt }
    POST   /v1/verify                     signed-proved by challenge keypair
                                          { token, deviceId, signature, carrier?, claimNewAccount?, siteUserId? }
                                          -> { userId, publicId, username }
    POST   /v1/verify-pow/begin           relayed Read B: issue the Anubis challenge
                                          { token, deviceId, signature, carrier?, siteUserId? }
                                          -> { challenge: { id, randomData, difficulty }, anubisVersion }
    POST   /v1/verify-pow/complete        relayed Read B: redeem the solution and bind
                                          { token, deviceId, signature, carrier?, claimNewAccount?, siteUserId?, pow }
                                          -> { userId, publicId, username }
    GET    /v1/me                         signed, owner-scoped
                                          -> { userId, publicId, username, shareEnabled, devices }
    PATCH  /v1/me                         signed, owner-scoped { shareEnabled } -> { shareEnabled }
    GET    /v1/ratings?cursor=..&since=.. signed, owner-scoped
                                          -> { ratings: [{gameId, stars, updatedAt, deviceId}], cursor, more, serverNow }
    POST   /v1/ratings                    signed, owner-scoped { ratings: [...] }
                                          -> { accepted, rejected, stale, staleIds, serverNow }
    DELETE /v1/ratings/{gameId}           signed, owner-scoped -> writes tombstone (stars = 0),
                                          never removes the row (peers must see the clear);
                                          -> { ok, gameId, stars, tombstoneWon }
    DELETE /v1/devices/{deviceId}         signed, owner-scoped -> { ok }
    DELETE /v1/account                    signed, owner-scoped -> { ok }
    GET    /v1/users/{username}/ratings   READ TIER (see below)
                                          -> { userId, publicId, siteUserId?, ratings: [...], cursor, more } | 404-shaped empty

Semantics:
- `GET/POST/DELETE /v1/ratings*` and `/v1/me` are always scoped to the authenticated
  device's own user; there is no way to address another user's rows through them.
- Push LWW: per (user, game) keep the greater `updatedAt`, clamped to server-receive time
  (`min(updatedAt, now)`), tie broken by lexicographically greater `deviceId`. Clamping
  means a stolen or malicious device cannot stamp ratings into the future and permanently
  override newer honest values. The same ordering lives in the write statement's WHERE,
  so a prior SELECT cannot be raced. Push is idempotent; batch cap 500 records; per-user
  cap 100,000 ratings, enforced inside the write statement by the trigger-maintained
  `users.ratings_count` (never by a pre-check read); `game_id` validated
  `^(?:0|[1-9][0-9]{0,11})$` (canonical decimal, no leading zeros, so one game is never
  stored twice); `stars` validated server-side as 0 or a quarter in 0.5..5.
- The push response carries `stale` (count) and `staleIds` (the exact games whose guarded
  upsert kept the stored row), so a client retries only the tombstones that genuinely
  lost instead of every tombstone of the batch. An older worker omits `staleIds` and the
  client falls back to the batch-wide behavior.
- Tombstones (`stars: 0`) flow through pull and push like any record and are retained at
  least 90 days; a device whose last pull is older than tombstone retention ignores
  `since=` and does a full pull so it cannot miss deletes. Tombstones never leave the
  owner tier: the read tier filters `stars != 0`.
- `DELETE /v1/ratings/{gameId}` is the manual/API surface for clears; the extension ships
  deletes as tombstones through `POST /v1/ratings`. Its response carries `tombstoneWon`
  so a tombstone that loses LWW never claims the row was cleared.
- A `since=` watermark filters on `received_at` (server receive time, not the
  client-stamped `updated_at`, so a clock-skewed peer cannot hide a row) and is overlapped
  backwards by 60s, so a push that committed after the previous pull's SELECT but before
  its `serverNow` is re-delivered instead of skipped forever. Re-delivered rows are
  idempotent under LWW merge. A future `since=` degrades to a full pull.
- Read tier: allowed anonymously, or signed for the higher tier. Anonymous: 120 reads and
  30 distinct usernames per hour per IP. Signed: 240 reads and 60 distinct usernames per
  hour per device, plus a shared 480 reads/hour per-IP ceiling, because a device id is
  client-chosen and without the IP bound one caller could mint unlimited ids. Rate keys
  are prefixed by caller kind (`ip:` / `dev:`) so an `unknown` device id can never merge
  with the anonymous IP bucket. 200 responses include `userId`, `publicId`, and
  `siteUserId` (only when stored on the account); they return 404-shaped emptiness without
  those identity fields when the target is unverified or has sharing off, and the owner's
  own devices always see their full corpus regardless of the share flag. No list or search
  endpoint exists. Responses are cursor-paginated with a 500-rating page cap so a single
  request cannot dump a corpus; the service worker walks the cursor, so a profile above
  the page cap is not truncated client-side. CORS restricts browsers only - it is not an
  abuse control; the rate counters are.
- CORS: explicit origin allowlist (`https://backloggd.com`, `https://www.backloggd.com`,
  plus the installed `chrome-extension://` origins configured in `QS_CORS_ORIGINS`); no
  wildcard; no credentials; `Vary: Origin` always emitted. OPTIONS preflight answered
  everywhere.

## 8. Extension architecture

The MV3 **service worker is the single arbiter**: it holds the device key, performs all
signing and all server I/O, owns the queue, and serializes sync (one instance - no
cross-tab races). The manifest declares `background.service_worker` plus the
`host_permissions` above. Sync runs only while the worker is alive (a tab, the options
page or an alarm woke it); storage listeners registered at the SW top level wake it on
changes. `background/sw.js` is a message router for the options page and the popup
(`qs2_getSettings`, `qs2_setSettings`, `qs2_getStatus`, `qs2_startChallenge`, `qs2_verify`,
`qs2_pollList`, the `qs2_verifyPow*` trio, `qs2_revokeDevice`, `qs2_disconnect`,
`qs2_export`, `qs2_import`, `qs2_listExportScopes`, the delete paths,
`qs2_getProfileRatings`, `qs2_checkSync`, `qs2_getDebugLog`), plus the content script's
`bgd_qs2_session` report. Every response is `{ ok, ... }` or `{ ok: false, error }`.

Files:

    background/sw.js             service worker: listeners, message router, bootstrap
    background/identity.js       keypair (IndexedDB), canonical signing, challenge/verify
    background/sync.js           queue, pull/merge/push, backoff, clamped LWW, session gate
    background/store.js          storage helpers, migration, apply markers, tombstones
    background/keys.js           pure storage/wire key names, scope helpers, URL allowlist
    background/connect.js        device connect / bind flow (two readers, PoW retry)
    background/devices.js        computer (device) list, disconnect, cloud-account delete
    background/pow.js            Anubis proof-of-work solver (chunked, pure-JS sha256)
    background/debug.js          opt-in verbose diagnostics, mirrored to storage so it
                                 survives a worker suspend (loaded by content pages too)
    options.html / options.js    storage mode, show/share toggles, connect, device list,
                                 status, export/import, delete paths
    popup.html / popup.js        toolbar popup: same protocol, local/cloud switch
    options/connect-flow.js      setup flow and user-facing sync messages
    options/error-copy.js        plain-language sync error messages
    options/export-core.js       export/import format and validation (shared by both pages)
    options/options.css, options/popup.css  extension-page styles
    content/client.js            entry point: surface detection, single
                                 MutationObserver/Turbo router, toggle wiring
    content/own-profile.js       own surface: capture widgets, modal, filters,
                                 static rows from local storage, pagination walker,
                                 capture retirement, storage bridge
    content/foreign.js           foreign surfaces: server-read rendering
    content/geometry.js          shared static-row geometry + row resolver
    content/histogram.js         shared personal-ratings histogram treatment,
                                 including the shared count-source rule
    content/bridge-main.js       MAIN-world bridge over window.__bgdQS
    content/quarter-stars.css    styles for the rebuilt widgets

Content scripts do not sign and do not fetch from the API.

Change detection (all three are historical capture-surface bug classes):
- **Removals are events.** The capture surface clears ratings with
  `chrome.storage.local.remove(key)`; the SW's `chrome.storage.onChanged`
  listener treats `oldValue` present + `newValue` absent as a clear and
  enqueues a tombstone. Only listening to `newValue` would let the next pull
  resurrect cleared ratings.
- **Echo suppression.** Every sync-originated write to a capture stars key
  goes through `store.apply`, which writes `{ starsKey, metaKey, applyMarker }`
  in one `set` call under the per-account `apply:<acct>` lock, and the marker
  keeps this account's recent applies. `isEcho` reads, matches and consumes a
  marker under that same lock, so a concurrent apply cannot slip a replacement
  marker between the read and the consume (that race turned a delayed echo into
  a false user edit stamped with `now()`). Markers live until consumed or
  TTL-expired (30 s), so a delayed echo of an older key is still recognized.
  Without this, applying server data re-triggers the listener and re-enqueues
  its own writes (churn, and with a lossy cap, eviction of real edits).
- **Wipes beat in-flight pulls.** A delete-all or scope-forget raises the
  engine's generation and wipes metas explicitly through `apply(0)`, so a pull
  that started before it cannot re-write a cleared rating back.
- Multi-account: all sync keys are account-scoped, matching the capture keys;
  account switching reuses the capture surface's resolution hook, never a
  document_idle scan. `resetIdentity` clears the cached own-name so a same-tab
  logout or switch cannot drive the gates with the old name.

Sync engine states: `disabled (local mode) -> unbound -> signed_out -> idle -> pulling ->
merging -> pushing -> idle | error(backoff)`.

- Session follow (v2.4.0): the content script reports the page's public sign-in state
  (`bgd_qs2_session { signedIn, username }`, read from the public DOM after a scan, never
  session material) and only senders with `sender.tab` are accepted. When a session was
  ever reported it decides which binding drives sync: only the signed-in username's
  proof-gated device pushes or pulls, and signed out stops both entirely. With no session
  ever reported, the legacy all-devices rules apply unchanged. The binding itself is
  still the explicit challenge-verified device (5.1); the session report selects which
  binding is active, it proves nothing.
- User edit (removal or value change detected in the SW) -> meta update, queue upsert,
  2 s debounce, push.
- When local accounts resolve to the same server account, they join silently in the
  background; the newer rating wins.
- Pull on SW start, on focus, and on a `chrome.alarms` timer every 1 min while in sync
  mode (MV3 workers cannot hold timers; the `alarms` permission is declared). The
  periodic alarm is tab-scoped (v2.8.44): armed only while a Backloggd tab is open,
  disarmed when the last one closes, and a pull fires immediately on the first open
  (including the first reconcile after a worker wake). A second alarm, `qs2-retry`,
  durably shadows the in-memory retry timers so a suspended worker still honors queue
  `retryAt` entries.
- Every pull runs a full reconcile on a 30-minute interval while the local count stays
  under 5,000 (so a collection is never loaded whole every minute): an incremental pull
  cannot undo a divergence, and the retire pass drops synced captures the server no
  longer holds. A retention gap forces a full pull regardless.
- Merge is clamped LWW on `(updatedAt, deviceId)` per 7.
- Backoff 1 s .. 5 min with jitter; honors `Retry-After` on 429.
- Queue is a per-game map (upsert compacts naturally). Cap 5,000 live pending games: when
  full, STOP enqueueing, set `lastError`, retry when drain succeeds. Live entries are
  never dropped; entries that exhausted their 8 push attempts are marked dead and evicted
  first when room is needed, because they can never be pushed again.
- Dirty-flag re-drain: after a push completes, if edits arrived while
  `pushing` (queue non-empty), loop immediately; no lost wake-ups.
- A pulled tombstone clears the local stars key only when newer than the local meta.
- Sync never blocks the capture UI; failures land in `bgd_qs2_settings.lastError`
  (and the per-subsystem error paths) and surface in the options and popup status tiles.
- In `local` mode the entire engine stays disabled and the queue stays empty; edits
  still stamp `meta.updatedAt` in every mode, so re-enabling sync later pushes correct
  provenance.

Capture retirement (the deleted-game class): a capture for a game the site no longer
lists must leave the histogram and the card display, and its server row must be tombstoned.
Absence is only ever claimed from a **proven** walk: one shared pagination walker serves
both the live document (seeded from the rendered page-1 cards) and the fetched status tabs.
It decodes the HTML entity in a turbo-frame `src` before resolving it, stops on a frame
that repeats the current URL, checks same-origin, reads `Showing N total` once from the
first full page and remembers it across fragment pages that carry no such subtitle, walks
only a clean status list opened on page 1, and returns the id set only when completeness
can be proven. Anything else yields null and retires nothing. The union of the four status
tabs is what proves absence, and the walk result is cached per scope, reset on navigation
and scope switch, and trusted only when every column contributed a card. On a bare profile
with no collection grid, the same proof runs before a capture is retired.

Cross-user display (`content/foreign.js`):
- On `backloggd.com/u/<username>/`, ask the SW for that username's ratings (anonymous
  read tier; a bound device signs the read and gets the higher tier). SW caches positive 5
  min, negative 60 s, keyed by the server-resolved user id so a rename cannot misattribute,
  and walks the cursor so a corpus above the 500-row page cap is not truncated. A revoked
  device mid-read stops the loop instead of re-signing with a dead key, and a truncated
  page list is never cached.
- Render path: the own-profile surface deliberately gates static-row painting
  behind `isOwnProfileSurface` (shared detection in `content/client.js`).
  Both surfaces call the same shared renderer (`content/geometry.js`) and the same
  histogram treatment (`content/histogram.js`); no site element is added or removed
  except the histogram's extra quarter column. The foreign module publishes its
  fetched map and its settled signal (`window.__bgdQS2Profile`,
  `window.__bgdQS2ProfileSettled`) and the own-profile surface consumes them for its
  quarter-aware sort and rating filters on foreign collection views; announcing a
  retirement re-runs that sort so it never keeps ordering by a withdrawn map.
- Unregistered target, sharing off, show-others off, or server unreachable: the page
  looks exactly like the native render, and every outcome is logged. Fetched star values
  are validated as exact quarters before rendering (defense in depth).
- Turning show-others off, or retiring a map, must restore the native treatment for
  every host that was painted, including each host's axis legend, not just the last one.

Export/import (`options.js` + `options/export-core.js`, always available in every mode):
JSON format carries `updatedAt` per rating and import honors it (LWW), so importing never
fabricates timestamps that would clobber newer values. New exports use format version 2
(`format: 'bgd-qs-ratings'`), grouped by account in `accounts: [{ account, userId, publicId,
ratings }]`, with envelope metadata. Version 1 flat exports remain importable as a single
unscoped account. Strict validation applies on import and log ids are never included.
Import decides under the per-account lock with the meta re-read inside it and bumps the
engine edit generation, so an import cannot interleave with a user edit or a pull merge.

## 9. Backend architecture

- `server/`: wrangler config, `src/` (router, auth middleware, handlers, canonical and LWW
  helpers, profile fetcher, Anubis helpers, rate limiter), `migrations/` numbered SQL
  files, `test/unit` (plain `node --test`) and `test/routes` (vitest against local
  workerd plus a fake Backloggd server).
- D1 primary; rate-limit counters live in D1 (`rate_counters`, `rate_reads_seen`).
- Cron (`0 3 * * *`) purges expired challenges (which also removes used rows, since a
  used row always expires within 15 min of issuance), tombstones past the 90-day
  retention, nonces older than 15 min, and stale rate-limit windows. The deletes run as
  one batch. A request-time sample purges rate rows too (roughly 1 in 100) so a flood
  cannot hold a day of rows at once.
- Environments: the root config is the deployed worker; `env.dev` keeps a separate local
  database so dev and tests never collide. Everything the worker reads is a var today
  (`QS_BACKLOGGD_BASE_URL`, `QS_SERVER_ORIGIN`, `QS_CORS_ORIGINS`, `QS_FETCH_UA`,
  `QS_SURFACE_TEMPLATES`); there is no runtime secret in the request path.
- Observability: structured JSON logs that avoid usernames where possible. Today the
  Worker emits two events, `cron_purge` (`server/src/index.js`) and `anubis_pow`
  (`server/src/handlers/verify-pow.js`), and `[observability]` is enabled in
  `wrangler.toml`. Nothing in this tree wires an alert (a read-volume anomaly alert is an
  intent, not a configured mechanism).
- Backups: a nightly encrypted `d1 export` to object storage is the intended practice and
  is not part of this repo: there is no backup script, no scheduled export and no checked-in
  restore runbook. Until one exists, the D1 database is the only copy of the exact ratings,
  which is why the extension's local export stays available in every storage mode (13).
- Profile fetcher contingency: if Worker -> backloggd.com fetches are blocked or
  degraded (both CF-proxied), the base URL moves to a small endpoint on the user's VPS,
  or the whole backend moves. Today the identity path already routes around the wall
  with the Anubis-free list search and the relayed proof-of-work read (5.1).

## 10. Implementation status

All phases shipped, in security-first order:

- Foundation: D1 schema + migrations; signed-request middleware; challenge/verify
  with the profile fetcher; device revocation; options connect UI. Forged,
  replayed, expired, and revoked-device requests are rejected in automated
  tests; the Worker -> backloggd.com fetch experiment picked the fetcher host.
- Opt-in sync: push/pull for own ratings, clamped LWW, offline queue,
  removals-as-tombstones, echo suppression, migration (server-wins policy),
  storage-mode toggle and status UI, account deletion. Toggling to local
  stops all server writes.
- Cross-user display: anonymous read tier + signed-read tiers; `shareEnabled`
  toggle (`PATCH /v1/me`) and options UI; profile rendering via the shared
  geometry and histogram paths; negative cache keyed on user id. Unverified or share-off
  profiles show nothing (404-shaped); unregistered profiles look native.
- Identity hardening: two-reader verify with the `list_title` carrier and the relayed
  Anubis proof-of-work read, origin-bound request canonicals, carrier/claim-bound verify
  canonicals, `public_id` and `site_user_id` anchors, per-IP pre-auth gates.
- Audit remediation waves: the server audit (trigger-maintained `ratings_count`,
  `staleIds` tombstone retry, caller-kind read-tier rate keys with a signed per-IP
  ceiling, batched account delete, one body hash for both canonical builds), the content
  audit (one shared pagination walker, a single count-source rule, complete undo), and
  the storage-model echo-suppression race. Deleted games now leave the histogram and the
  card display, with their server rows tombstoned, once absence is proven across the
  status tabs.

The content layer is one system organized by responsibility (section 4): a
single entry point (`client.js`) detects the surface and routes to the
own-profile surface (local storage) or the foreign surfaces (server reads),
which share the geometry and histogram modules.

## 11. Test strategy

- Node units (`node test/unit/run.js`, plain Node, fake `chrome.storage` + WebCrypto):
  canonical strings (request + verify), empty-body hash, sign/verify, clamped LWW merge,
  queue upsert/cap/dead entries, TTLs, echo markers and the apply race, scope registry,
  session gating, export/import validation, migration idempotency, PoW solver, the
  service-worker router, options and popup copy and watched-key parity.
- Server: `npm test` in `server/` runs the unit files under `node --test` (canonical,
  golden canonical vectors, fetcher, http, lww, token, validation) and the route suite
  under vitest, which runs inside local workerd against the real worker entry, a real
  local D1 and a fake Backloggd profile server - no Cloudflare credentials required.
  Route files: auth, challenge, verify, verify-pow, ratings, read-tier,
  me/devices/account, cron, security, smoke.
- Security cases: replay, forged signature, expired token, wrong key, revoked device,
  future-stamped push (clamp), token reuse and double-verify race, challenge for another
  username, cross-user read denied (share off), username charset injection, rename and
  squat scenarios, anonymous read rate limits, carrier/claim tampering of a captured
  verify.
- Sync cases (each maps to a historical bug class): removal -> tombstone enqueue, echo
  suppression, two concurrent SW instances (worker restart mid-push), skewed client
  clocks, 429/Retry-After, full pull after retention gap, stale tombstone retry,
  multi-account isolation, session gating, storage-mode toggle stops writes.
- Browser-driven suites: content, sync and profile suites attach to a headless Chromium
  over CDP against local fixtures (a harness page, a mocked rating API, a companion stub
  and a hostname-mapped TLS fixture), never the logged-in real site. These harness files
  are local-only and are not part of the public tree.
- Release gates: the extension unit suite and the server test suite green is mandatory for
  every release, plus the user's own click-through on the live site, which no automated
  check replaces.

## 12. Top risks

1. Worker -> backloggd.com fetch blocked/degraded (both CF-proxied) - the identity
   risk. Bounded by the fallback ladder in 5.1 (alternate surfaces, the Anubis-free list
   search, the relayed proof-of-work read) and the VPS fetcher contingency in 9.
2. Stolen device key integrity - clamped LWW bounds the damage in time; the origin-bound
   canonical stops cross-server replay; revocation stops it; the key can never poison
   future timestamps.
3. Anonymous corpus scraping - bounded by server-side D1 rate counters keyed on
   `CF-Connecting-IP` (IPv6 collapsed to `/64`), per-device tiers with a shared per-IP
   ceiling, per-username-only reads, 500-row pages, no lists; accepted residual given
   ratings are non-sensitive.
4. Username rename/squatting - immutable ids, `public_id`, nullable username_key,
   re-verification, identity-keyed client caches.
5. Sync bugs resurrecting cleared ratings (the capture surface's worst
   historical class) - removals-as-events, apply markers consumed under the apply lock,
   wipe generations, dedicated test cases.
6. Retirement that fires on an unproven walk (deleting live ratings) - the shared
   pagination walker returns a result only when completeness is proven, and a slice, an
   unpinned page or a broken chain retires nothing.
7. Cloudflare free-tier ceilings - D1 rows-read and statement counts drive the design
   (trigger-maintained counts, partial indexes, single-statement guards, batched deletes,
   capped pulls); a growth in users is a plan-tier decision, not a code rewrite.
8. No-bundler module discipline - enforced by manifest load order and tests.

## 13. Open decisions

1. Hosting: Cloudflare Workers + D1 vs your VPS - decided: Cloudflare Workers + D1
   (deployed), with the fetcher base URL left variable as the escape hatch.
2. Preferred token surface order: bio, status, or public review - decided: bio and
   list title ship as the token carriers, with the relayed proof-of-work read behind them.
3. Weekly re-verification sweep for renamed accounts - deferred NICE (5.1).
4. Public aggregate statistics - deferred, and out of scope until separately decided (2).
5. Backup and restore procedure - open. No export automation and no runbook live in this
   repo (9), so the documented recovery paths today are the extension's own export in every
   storage mode and a re-verify onto a fresh device. Writing the runbook is the next step.
