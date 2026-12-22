## v2 - unreleased

### Changed

- (2.8.131) Audit remediation across the sync engine, the storage model and
  the content surfaces. The push retry for a stale tombstone now advances the
  queue stamp with the server's own clock and writes that stamp into the meta
  under the account lock, so a server-ahead clock no longer makes every attempt
  lose and a winning retry records syncedAt instead of leaving the entry to be
  requeued as a losing tombstone. The migration pull waits for an in-flight
  pull and holds the same pulling guard for its whole fetch and merge, closing
  a last-write-wins inversion with a concurrent pull. A profile read stops
  re-signing cursor pages with a device that just failed a signed request,
  importRatings marks the edit inside the account lock next to the apply and
  queue write, adoptBinding re-reads settings after the verify round trip
  instead of pushing a pre-verify snapshot, and the registry alias check and
  write run inside the registry lock. The manifest gains unlimitedStorage and
  the debug buffer is written per context so one context no longer clobbers
  another's history. Storage forks are namespaced: a fork sid is now
  u:pub:<publicId> or u:uid:<userId>, so a numeric public id can no longer
  collide with another user's id, while legacy bare u:<id> sids still parse so
  stored keys keep working. The storage lock no longer swallows a synchronous
  throw as a resolved value, keypair generation retries a non-extractable
  failure once before surfacing it instead of silently downgrading to an
  extractable key, the signed-request canonical now requires the seventh
  server-origin line rather than quietly signing the legacy six-field form, the
  proof-of-work solver rejects a non-hex challenge before hashing, and echo
  suppression matches and consumes the newest marker so it agrees with the
  apply dedupe. On the content surfaces the own-profile caches gain generation
  tokens so an in-flight read cannot re-latch a stale value after a rating
  change or a late scope resolve, the rating-modal submit channel only
  remembers the candidate quarter and persistence rides the bridge's observed
  request or the native radio change instead of firing blind at submit, the
  mutation classifier drops its dead class arm and treats a marked node as ours
  only while the mark matches the live value, and the foreign surface recovers
  from a canceled or failed turbo visit, matches the page username
  case-insensitively against the histogram links, marks a row painted only when
  the geometry helper accepted it, guards every load() call against rejection,
  keeps the foreign histogram to one host and serves cached self-reviews
  without re-reading storage. The histogram comment describing a mirror that
  does not exist is rewritten to the real fallback behavior.
- (2.8.130) Echo-suppression TOCTOU fixed in the storage model. isEcho now
  reads, matches and consumes the persisted echo marker atomically inside one
  apply-lock acquisition, so a concurrent apply cannot slip a replacement
  marker between the read and the consume and turn a delayed echo into a false
  user edit stamped with now(). The global sixteen-entry marker FIFO is gone:
  markers are retained per key until consumed or TTL-expired, so a delayed
  echo of an older key is still suppressed instead of being misread as an
  edit. The cleanup body is split into a lock-free consume helper shared by
  the locked isEcho path and the public cleanup wrapper, whose behavior is
  unchanged.
- (2.8.129) Content audit remediation, second wave. The live-document and
  fragment tab walkers are now one shared pagination walker: entity-decoded
  turbo-frame src, repeat-URL chain stop, same-origin check, grid-scoped
  Showing N total with a hard incomplete result whenever completeness cannot
  be proven, DOMParser-only card extraction that ignores ids outside the
  collection grid, and the page-1 refusal for the live path both kept inside
  the shared walker. The out-of-band bgd_qs_diag_search storage write is gone
  and the diagnostics stay console-only. The own-profile and foreign
  idempotence state machines now share the histogram module's countSource
  source selection, with a runtime fallback so a missing sibling module never
  breaks the page. The foreign undo pass restores every treated foreign host
  and each host's axis legend instead of only the last one. resetIdentity
  clears the cached bgd_qs_self name so a same-tab account switch or logout
  cannot drive the gates with the old name. The dead qs2_listServerDevices
  message case is removed, and a unit test now asserts the options and popup
  watched-key lists stay deep-equal.
- (2.8.128) Server audit implementation. users.ratings_count is now maintained
  by AFTER INSERT/UPDATE/DELETE triggers on ratings and the per-user cap is
  enforced inside the guarded upsert statement, closing the double-increment
  drift and the cap race. The push response carries staleIds naming the exact
  games whose guarded upsert kept the existing row, and the sync engine now
  retries only those tombstones instead of every tombstone of a stale batch,
  falling back to the old behavior against an older worker. The
  distinct-username rate check claims its marker first and lets the counter
  statement enforce the cap atomically. Read-tier rate keys are prefixed by
  caller kind so an unknown device id cannot merge with the anonymous IP
  bucket, signed reads carry an explicit per-IP ceiling, and IPv6 addresses
  collapse to their /64 prefix. Account delete deduplicates device keys,
  chunks challenge deletes under the bound-parameter ceiling and batches the
  per-device cleanup; hard-deleting a revoked device orphans nothing. The
  request body is hashed once for both canonical builds, the per-request nonce
  delete is gone, the legacy origin-less canonicals are gated behind a hard
  deprecation cutoff, redirect guards check host and pathname before reading
  bodies, the verify-pow title check rejects a missing title, CORS origins are
  normalized with Vary always emitted and www.backloggd.com added. New
  migration 0013 adds the triggers, the partial live-corpus index and the
  verify_challenges pubkey index.
- (2.8.127) Content audit follow-ups. Clearing the last quarter rating now
  puts the site's saved native histogram columns and axis legend back instead
  of leaving the quarter-split chart standing. The show-others undo no longer
  restores own-profile cards to the floored server value: the card undo pass
  is skipped on the own-profile surface, which owns those cards. The own
  surface's mutation classifier now reacts to in-place site updates (data-rating,
  style and class attribute writes, text-node changes and removals inside
  rating surfaces) while excluding our own painted nodes, and the three
  unanchored backloggd hostname gates now use the same label-anchored check
  as the client harness gate. The stale histogram-design comment is updated
  to describe the current rebuild path.
- (2.8.126) Background sync-engine audit remediation. Dead queue entries no
  longer count as "already queued", so a lost or local-mode edit for a game
  whose entry died is revived instead of skipped, and the migration pass only
  counts server records it would actually apply. Import ratings now decide
  under the per-account lock with the meta re-read inside it and bump the
  engine edit generation, so an import can no longer interleave with a user
  edit or a pull merge and lose the newer value. A revoked device during the
  signed profile read stops the cursor loop from re-signing with the dead
  device, and a truncated page list is never cached. The share toggle now
  addresses the same session-eligible device the engine pushes with instead
  of the active-account pointer, which could patch another account's share
  flag in a multi-account install. Stale-batch tombstone retries are bounded
  like every other retry instead of looping forever. Bind adoption prefers
  the first compatible uid_/pub_ index entry instead of blindly preferring
  pub_, expired pending-challenge cleanup is a compare-and-set that can no
  longer delete a concurrently written fresh challenge, and the auto-join
  removal now drops the source scope's wipe-generation key.
- (2.8.125) Audit remediation across the retirement, seed and read-tier paths.
  The own-profile surface no longer mistakes an adopted positive site rating for
  a user clear (which queued a tombstone and deleted the server rating), the
  own server seed revalidates scope and epoch and only writes keys that are still
  absent, the cross-tab union cache is reset on navigation and scope switches and
  is only trusted when every column contributed a card, the stale-capture removal
  callbacks recheck the epoch and the per-game busy flag, the live-document list
  reader refuses a clean status list opened past its first page, and the service
  worker now walks the read tier's cursor so profiles above the 500-row page cap
  are no longer truncated. Also drops an unused histogram export, syncs the
  server package version to its changelog, and adds the missing pagination
  regression test for the entity-encoded frame src and the repeated-page guard.
- (2.8.124) Deleting a game from the site now actually retires its capture and
  drops it from the personal ratings histogram. The cross-tab absence proof
  walked the played collection's pagination by reading the next-page frame's
  src, but that src carries the HTML entity for its query separator, so used
  raw it dropped the page parameter and re-fetched the same page forever until
  the hop limit marked the union unknown and the retirement never ran. The frame
  src is now decoded before resolving and a frame that repeats the current URL
  ends the chain, so the union of the four status tabs resolves, the deleted
  game's capture is removed and its tombstone is queued.
- (2.8.123) The cross-tab absence proof now completes on a real collection: the
  per-tab reader remembered the "Showing N" total only from the page it last read,
  and the later turbo fragments carry no such subtitle, so an exhausted chain was
  marked unknown and the profile retirement never removed the stale capture. The
  total is now read once from the first full page and remembered, so the union of
  the four status tabs resolves and the deleted game's capture is retired.
- (2.8.122) The personal ratings histogram now retires a capture for a game the
  collection no longer lists directly on the profile page: the stale-capture
  reconcile only ran on a collection grid, so the histogram kept counting a
  server-seeded capture for a deleted game until a collection tab was opened. The
  reconcile now also runs on the bare own profile and proves absence across the
  union of all four status tabs before removing the capture and queueing its
  tombstone.
- (2.8.121) The personal ratings histogram no longer counts a capture for a game the
  site's collection no longer lists when that capture arrived from the sync server:
  the stale-capture reconcile judged absence only for captures the site itself
  produced (a site log), so a seeded or pulled capture for a deleted game survived
  forever and over-counted its quarter. The reconcile now proves absence across the
  union of all four status tabs and retires the capture regardless of origin, and the
  removal queues a tombstone that clears the same record from the server. The
  pagination read also treats an exhausted turbo chain as complete, because the
  site's "Showing N" subtitle can claim more games than it renders.
- (2.8.120) The personal ratings histogram no longer over-counts a quarter when the
  sync server holds a different value for a game: the incremental pull's since=
  watermark only re-delivers records received after the previous pull, so a server
  re-rating or delete that lands behind the watermark was skipped forever and the
  stale local capture kept counting. The pull now runs a bounded full reconciliation
  on an interval (for collections under the memory ceiling) that re-fetches the whole
  server set, lets the merge overwrite a divergent local value, and retires a synced
  local capture the server no longer holds, instead of waiting for the 90-day
  retention pull.
- (2.8.119) The static-row rating renderer no longer skips a row whose .stars-top
  container reports zero width: at the half-star minimum and inside the tippy
  template the container starts at the site's width:0% while its spans are fully
  laid out, which is exactly the case the helper rewrites, so the pin loop now
  runs and the quarter clip paints. The span-width checks still reject a hidden or
  not-yet-laid-out row.
- (2.8.118) Importing a backup file in the wrong format now shows the invalid-format
  message instead of the generic invalid-import message: the error matcher had a
  stray leading quote that never matched the validator's actual text, so wrong-format
  files fell through to the generic branch.
- (2.8.117) A sync server URL saved before the allowlist required a bare origin can
  still carry a path; the sync engine now reduces it to the bare origin before the
  allowlist check, so signed requests to such a server no longer fail the allowlist
  and the signed canonical matches the origin the request actually uses.
- (2.8.116) The personal ratings histogram no longer counts a capture for a game the
  complete collection no longer lists: the stale-capture reconcile now follows the
  site's lazy pager pages and retires a site-log capture whose game is absent from the
  whole status list, so the quarter columns match the filtered rating page. The game
  page friends-rating strip resolves the page game from the rating radio name again, so
  a friend's exact quarter rating renders as its quarter glyph instead of the site's
  floored half star. A quarter filter on other people's pages now hides the games the
  published map does not place in that exact quarter, while a half filter keeps its
  bin comparison.
- (2.8.115) The verify signature now binds the carrier and the claim flag on the
  client side too, matching the worker, so a captured verify cannot be replayed
  with either changed and the two-sided canonical ships together. The signed-in
  homepage scrape resolves the account's own name from the nav My Profile link
  together with the numeric user id, so the anchor belongs to the signed-in
  account and not to whichever username was typed into the wizard. A thrown
  share-push network error sets the pending flag and records the error instead of
  letting the next reconcile adopt the server's stale value. The relayed
  proof-of-work begin half retries transient answers (rate limit, blocked Anubis,
  retry_later and 5xx) with a fresh challenge until the attempt cap, matching the
  complete half. The server URL allowlist rejects a path, query or credentials
  and the stored URL is reduced to its bare origin so it matches the signed origin
  line. A read-proof refresh keeps an existing bind proof with the same identity
  and replaces it only when the identity changed.
- (2.8.114) A local rating wipe now sticks instead of being partly undone by an
  in-flight pull: the wipe bumps a per-account generation, the pull captures that
  generation with its watermark, and the merge aborts and skips its watermark write
  when the generation changed under the account lock. An edit made mid-pull re-reads
  only the game that was actually edited, tracked per game, so one re-read no longer
  marks the whole preload fresh. A tombstone the server reports as stale stays in the
  queue for a short retry instead of being dropped, the first migration includes
  meta-only games and queues absent-capture clears, and the migration clamps stamps
  against the server clock. The sync fetch reduces a path-carrying server URL to its
  bare origin so it requests the path it signs, the drain stops when the proof that
  authorized it disappears or expires, and the share check clears its error on success
  and records it alone. The status device rows now carry the account name and the
  computer name separately.
- (2.8.113) The sync worker no longer moves a numeric Backloggd user id off its
  holder on token proof alone: a mismatched id is dropped and the bind proceeds
  without it instead of a blocking conflict, the real owner can still take the id
  back, and an authenticated row can replace its own id once the token validates.
  The verify signature now binds the carrier and the claim flag, so a captured
  verify cannot be replayed with either changed. A blocked profile read answers a
  retryable try-again instead of an empty not-found. The proof-of-work difficulty
  ceiling drops to 5 to match the extension solver, the per-user rating cap reads
  a maintained count instead of counting the whole corpus on every push, a future
  since watermark degrades to a full pull instead of skipping rows, rate-limit
  counters are one atomic upsert so parallel requests cannot overshoot, and a game
  id must be canonical decimal so one game cannot be stored twice.
- (2.8.112) The options and popup pages now show the signed-in site account and the
  device list against the live status payload instead of a stale snapshot: the device
  rows carry the account name and computer name, a signed-out or failed status hides
  the device block instead of leaving the last list on screen, and the connect flow
  keeps its challenge token and error state consistent across a retry. The popup
  reflects the current account and sync state on open and after each action, and both
  pages clear a stale error the moment the underlying state changes.
- (2.8.111) The stale-capture reconcile now treats a rating page as the whole bin
  only when the path carries nothing but the status tab, an optional sort pair and
  the rating segment, so an active platform, year or genre filter no longer retires
  the captures it excluded, and a path-style pager link counts as another page. A
  game missing from one rating page is only retired after a rendered card shows a
  zero site rating, and a saved zero that predates our own submit is treated as
  unknown, so a moved or just-made rating survives. The foreign histogram subtracts
  the fetched per-half-bin totals once before placing exact quarters, the axis undo
  no longer wipes the site's own inline styles, the auth observer disconnects before
  re-observing a new body, a leftover tombstone no longer blocks the own server
  seed, and page-chosen bridge ids are capped.
- (2.8.110) Deleting a game on the website now evicts its captured rating so the
  personal ratings histogram stops counting it. A card that shows no rating, or a
  complete rating page that no longer lists a game, retires the stale local capture
  through the existing tombstone path, and an exact last-write tie can no longer
  resurrect a deleted capture from the server copy it deleted.
- (2.8.109) The relayed proof-of-work bind now sends the same numeric user id
  anchor on its begin half as the plain verify and the complete half, so a
  rename cannot orphan the old account into a new user row. A revoked-device
  cleanup that throws no longer defeats the anonymous ratings read. The sender
  gate rejects prototype key names so they cannot pass as content-script types.
  Renaming a device reports not_bound when nothing is bound and the saved name
  only when a name was actually saved. The proof-of-work complete now requires
  the exact nonce and response the worker measured, so a caller cannot make the
  worker sign work it never performed. A retry_later 503 is treated as transient
  and retried instead of ending the connect run. The accepted maximum difficulty
  drops to 5 so a challenge finishes inside the solve timeout, and the
  byte-count comment is corrected.
- (2.8.108) The sync engine no longer lets a local wipe race an in-flight pull,
  so a wipe sticks instead of being partly undone. A second account bound on the
  same browser now migrates and pulls with the rest, and the pull follows the
  signed-in session's device instead of every binding. A sync error no longer
  sticks forever after the worker restarts, and a queue-full the pull recorded
  clears once the queue drains. A device record's server address is now checked
  against the allowlist before any signed request uses it. The merge re-reads a
  game when an edit lands mid-pull, clamps future stamps against the server
  clock, and the share check runs at most hourly instead of every minute. A pull
  no longer truncates on a zero cursor, a forgotten scope drops its name proof,
  and corrupt captures and malformed pulled records are surfaced instead of
  dropped silently. The relayed proof-of-work verify now sends the same numeric
  user id anchor as the plain verify.
- (2.8.107) A numeric Backloggd user id that a device squats is now reversible.
  The real owner can verify under their own username and take the id back; the
  previous holder drops back to no id and can claim it again later. The verify
  pre-check no longer locks the owner out with a conflict, and the release runs
  only after the token validates. A failed ratings push search now reports
  retry_later instead of reading as a clean miss, the proof-of-work verify maps
  its no-challenge and target-guard results to retry_later, deleting an account
  from the server also purges the row stored under the display name, and a
  rate-limited verify keeps its nonce so the retry can reuse it.
- (2.8.106) The options page no longer stacks its connect, settings and sync
  result messages into one slot, so a settings or refresh result no longer
  overwrites the "Code created" message. Retrying the list-title check keeps the
  list carrier instead of quietly falling back to the profile-text carrier. Bulk
  remove and bulk delete now report a failure instead of claiming every account
  was removed when a request failed. The connect flow shows its own error copy,
  for example that your code stays valid, instead of the status-tile wording,
  and the new-account claim box appears ready to confirm. A transient status
  failure keeps the last rendered Computers list and accounts instead of wiping
  them, the import pre-check shows the specific file error, the popup expiry line
  reads the real challenge expiry instead of a hardcoded fifteen minutes, and the
  refresh button now says "Could not finish checking your sync status" when the
  check fails.
- (2.8.105) The rating filter now compares a server-derived rating at the same
  half-star bin the site renders it in, so a game whose true quarter matches the
  filter is no longer hidden by a floor mismatch. The journal modal now saves and
  upgrades the game it was opened for even when it was opened from a feed, list
  or profile card over a different game page. The own-profile ratings histogram
  no longer merges two hidden tabs into one chart and leaves the second one
  empty. Quarter-star labels below one star drop the leading zero. On busy pages
  the page observer skips the nav-link and review re-scans unless a change
  actually touches them, and the two halves of the page bridge now agree on the
  protocol version by reading it off the page instead of keeping hand-synced
  copies.
- (2.8.104) Deleting local data now re-syncs from the server instead of
  leaving the wipe sticky. The wipe clears the account's pull watermark, so
  the next pull re-downloads the server's whole batch and the local copy is
  reset to the server state. The empty-capture full pull from 2.8.101 stays
  as a safety net for an older wipe whose watermark predates this change.
  This supersedes the 2.5.17 note that kept the watermark and treated the
  wipe as sticky.
- (2.8.103) A ratings push now writes the whole batch in one database call
  instead of one call per record. A full 500-record push used to issue around
  a thousand statements, which is what the free-tier ceiling punishes; the
  guarded writes now run as a single batch and the written and stale counts
  come from the batch results instead of a read-back per record.
- (2.8.102) A device can no longer take over someone else's account by
  presenting their numeric Backloggd user id. That id is covered only by the
  verify signature, not by the fetched page, so once the anchored account has
  been renamed away only a device already bound to that account may re-attach
  under the new name. A fresh or foreign device presenting the same id is
  rejected before its token is consumed. Attaching while the account still
  holds the challenge name is unchanged.
- (2.8.101) When a bound account has an empty local capture, the pull now
  ignores the incremental watermark and fetches everything the server holds,
  so a browser that never received a batch stops staying empty forever. The
  watermark still applies once the browser has ratings.
- (2.8.100) The sync pull now covers every account bound on the browser, not
  only the one the Backloggd session is signed in as. A second account bound on
  the same browser previously never received the server's ratings because the
  pull only followed the signed-in session; it now pulls all bound accounts so
  each gets the ratings the server holds.
- (2.8.99) The Computers list now shows one card per physical computer instead
  of one row per account binding. This machine's card carries a "This machine"
  indicator and lists every account bound to it, each with its own Remove.
  Other computers are labelled "Other computer" and list the account they sync,
  so the same computer bound to two accounts no longer appears twice.
- (2.8.98) The Computers list now asks the server for its device list inside
  the same status call the page already uses, so the merged rows no longer
  depend on a second message that can fail silently. A one-line summary under
  the list says what the lookup found and how many rows were added, or the
  error when the lookup fails. Remove on a row for another computer now works:
  the request is signed with a local device of the same account and the local
  binding is left alone, so removing a remote row no longer does nothing.
- (2.8.97) The Computers list now really shows the other synced computers.
  The server lookup added in 2.8.96 read the device rows with the wrong
  field names, so every row the server returned was dropped and the list
  stayed local-only. The handler now reads the same camelCase fields the
  worker sends, so a browser or laptop syncing the same account appears as
  its own row from either view.
- (2.8.96) The Computers list now shows every computer synced to the account,
  not just the ones bound on this browser. It signs the server's device list
  for each bound account and merges those rows in, so a laptop or another
  browser that is syncing the same account appears as its own row instead of
  being invisible.
- (2.8.95) The shared backup/restore status banner no longer sits sandwiched
  between the backup buttons and the remove-all/delete buttons. It now sits at
  the bottom of the accounts section, after every button group, so results are
  not mistaken for belonging to one group.
- (2.8.94) The signed-in account is now always listed first in the accounts
  section, so the account the connection follows is the one you see at the
  top; the rest keep their previous order.
- (2.8.93) The accounts section is now one consistent action matrix. Every
  account row carries the same four buttons: remove ratings, remove the
  account, delete it from the server, and download its backup. The bottom row
  carries the same actions spanning every account: remove all ratings, remove
  all accounts, delete every account from the server, plus the existing backup
  and restore. The account you are signed in as is marked with a signed-in
  badge.
- (2.8.92) The remove-ratings confirmation now lands under the accounts list it
  acted on, instead of the shared banner sitting between the backup and the
  delete buttons. The accounts section has its own status line; the shared
  banner still serves the backup, restore and delete-all actions.
- (2.8.91) The verify code no longer wears a pink focus ring. The code line is
  a readout, not a control, so focusing it after Get a code no longer draws the
  pink border around it in the popup and the settings page.
- (2.8.90) Each account is now anchored on its numeric Backloggd user id, so
  one account under two names stays one account. The extension reads that id
  from the signed-in home page and sends it when a device verifies; the server
  keeps it as the stable identity and tracks usernames on top, so a rename
  under the same id re-attaches the new name to the same account instead of
  creating a second one, and two accounts can no longer claim the same id.
  Signed requests were also dropping their arguments, which kept the share
  toggle and signed profile lookups from reaching the server as intended; they
  now send what they mean to send.
- (2.8.89) The personal ratings histogram bars now show the count their filter
  returns. The site counts a rating at the half star it floors to, so the 2.5
  column held every 2.75 game too, and the histogram moved your local ratings
  out of the wrong half bin: the 2.5 bar read 34 while its filter showed 28,
  and the 2.0 bar picked up the 2.25 games. Each local rating is now moved out
  of the half bin the site really counted it in, so every bar equals the games
  its filter shows.
- (2.8.88) Audit fixes across every surface. The sync server no longer blanks
  your username when a status or reviews page carries a different name, the
  ownership proof matches exact class tokens instead of substrings, a
  concurrent push can no longer be skipped by the pull watermark, a full
  500-record push is batched into one existence lookup, and a delete now
  reports whether its tombstone actually won. On your own profile the rating
  widget no longer repaints with another account's value when you rate a
  different account in another tab, turning off other players' ratings no
  longer clobbers your own profile's histogram and card marks, the quarter
  fill edge no longer recedes at the landmark fractions, and back/forward
  navigation no longer scans the page twice. On foreign profiles your review
  row updates the moment you re-rate instead of staying stale until a
  navigation, the feed and friend-plays strips no longer paint the previous
  page's ratings into the new page during a Turbo swap, rating requests stop
  after you navigate or toggle other ratings off, and review rows only paint
  for the game they belong to. The connect flow no longer leaves a cancelled
  claim pending forever, a failed switch to Cloud rolls back the optimistic
  setting, and the options page surfaces a failed status check instead of
  painting stale state. The options page also shows a failed verify as a
  failure instead of overwriting it with Sync is on, an import surfaces its
  warnings and skipped count, and the error copy covers the full set of
  server error codes. Forgotten scopes stop listing, delete-all counts only
  accounts with real data, and the popup's lists fallback points at the
  settings page.
- (2.8.87) Audit fixes for the sync engine. An edit you make while the sync
  queue is full is no longer lost: the queue-full path used to skip the
  provenance stamp, so the re-queue sweep treated the game as already pushed
  and skipped it forever, and the next pull overwrote your new value with the
  older server copy. Turning off "show other users" now also stops your
  signed-in username from leaving the browser for the session-proof refresh,
  which obeys the same consent gate as the other-user profile read. "Check
  sync status again" now pushes the edits it re-queues instead of waiting for
  the next alarm, and a Backloggd tab open on the www host re-reports its
  session after an extension update. Sync backoff now escalates when one
  device fails while another succeeds, and a storage read behind the options
  status surfaces instead of reading as "no devices bound".
- (2.8.86) Quarter bars now carry their quarter in the URL on every page. The
  generated quarter columns linked to the floored half-star rating view and only
  the own page re-added the quarter parameter after landing, so pressing the
  4.75 bar on a friend's page dropped you in the 4.5 view with nothing in the
  address bar. A quarter column that is not a half star now appends ?qs to its
  link, so any click lands on the exact quarter view and the foreign collection
  narrows to the games really sitting at that quarter.
- (2.8.85) The personal ratings histogram now counts your own ratings even
  when the site's chart lags behind. The site caches its histogram server-side,
  so minutes after rating a second game at 5 stars its column still showed the
  old count, and the extension trusted that count and only moved local values
  inside it, dropping the new rating entirely. Local exact values now land
  directly in their quarter bins and the site's counts survive only as the
  remainder for games with no local value. The chart also repaints in place the
  moment a rating changes, without a reload.
- (2.8.84) Lowering a rating from 5 stars now shows at once. The site's own
  stylesheet paints every star label pink from the checked radio onwards, and
  at 5 stars the checked radio is the first one in the markup, so the color the
  clone mirrored for empty stars came out as the fill pink. Empty stars then
  rendered as full pink stars and hid the quarter clip, leaving the picker
  looking stuck at 5 stars until you refreshed. The empty color is now mirrored
  from the rating field itself, which holds the site's unchecked tone no matter
  which star is checked.
- (2.8.83) The connect flow now remembers where you left it. Reopening the
  popup mid-setup (after clicking off to create the public list) resumes the
  code step instead of snapping back to the storage-mode page, and switching
  to Local and back to Cloud no longer discards the code and restarts the
  flow. Only "Use a different account" discards a code.
- (2.8.82) A profile read the worker did not answer is retried instead of giving
  up on the first failure. An MV3 worker is killed mid-read or is still
  cold-starting often enough that the first round trip frequently comes back
  empty, and the page logged "profile read failed ... null" and kept the native
  render. requestRatings now retries the round trip up to twice, waking the
  worker so the read lands and the quarter stars render.
- (2.8.81) Browsing no longer reads itself into a throttle. The service worker's
  profile cache and username-to-id hints now mirror into chrome.storage.session,
  so an MV3 worker restart answers from the cache instead of re-issuing a network
  read for every username on the page (the re-read storm that burned the
  anonymous read budget in under a minute). The server's anonymous read tier also
  rises to 120 reads/hour and 30 distinct usernames/hour per IP, matching the
  signed tier, so a normal browsing minute never hits the cap.
- (2.8.80) A throttled profile read no longer hammers the network. When the read
  tier answers 429 too_many_reads the service worker now negative-caches the
  read for the server's retry-after window and answers from cache inside it, so
  a throttled page stops re-issuing round trips that immediately 429 again (the
  cause of the slow page and the repeated error lines) and re-reads on its own
  once the window rolls over.
- (2.8.79) New logo. The icons and the store logo now clip the quarter fill at
  the star's upper elbow (558/1664 of the star box, the same constant the
  extension's clip-path uses) in the pink/slate/navy palette, instead of the
  old wedge at a flat 25% boundary, so the logo's proportions match the
  product's actual quarter fill. A full-bleed 512px logo is added for the
  store and social assets.
- (2.8.78) Re-rating a game while sitting on its page now repaints the review
  card at once instead of staying stale until you navigate away and back. The
  tri-state self cache served the old value after a re-rate wrote a new one to
  local storage, because the review path never watched storage changes. The
  review path now subscribes to chrome.storage.onChanged, drops the changed
  game from the self cache and re-runs the bounded review retry, so the row
  repaints from the new value immediately.
- (2.8.77) The review quarter-star implementation was reimplemented so the
  signed-in user's own review card shows the exact quarter fill on the game
  page in every case. The shared mutation classifiers early-returned on a game
  page because ownSurface() answers conservatively "own" there while the server
  map is still empty, so a lazily-added review card never scheduled a pass. The
  gate now only applies when a real page user exists, the review surface also
  schedules on its own clip rewrites, the self value is a tri-state local cache
  that waits for the storage read then falls back to the server map, and a
  bounded retry re-paints any unpainted review row until its value lands.
- (2.8.76) A lazily-added review card now repaints the moment its value lands.
  The first render pass for a late review card can run before the local read or
  the rater fetch has settled, leaving the row at the site's floored width until
  some unrelated mutation re-ran a pass (the card applying only after reload or
  minutes later). A bounded recovery now re-runs the review pass for up to eight
  ticks while any review row is still unpainted, stopping once every row is
  filled, so the exact quarter fill shows on lazy load the same as on reload.
- (2.8.75) The signed-in user's review value now triggers a render pass the
  moment the local-storage read settles, so the review card paints as soon as
  the value is known instead of waiting for the next page mutation. Previously
  the value could settle after the passes that would paint the card, leaving a
  late-rendered review card at the site's floored width for minutes until some
  unrelated event re-ran a pass.
- (2.8.74) Review cards now repaint on every render pass while they are
  present, not only when a scope bit names them. The game page's review
  section can render lazily after the load pass, and a missed scope left the
  row at the site's floored half-star width. The review pass and its rater
  top-up now run on every pass whenever a review card is on the page, so the
  exact quarter fill shows even for late-rendered cards.
- (2.8.73) The signed-in user's own review card now falls back to the shared
  ratings when local storage holds nothing for the game. Previously the own
  review painted only from local storage, so a missing or invalid local value
  left the card at the site's floored half-star width. The own review now reads
  local storage first and the server value second, and the signed-in user is
  fetched alongside the other reviewers, so the exact quarter fill shows either
  way.
- (2.8.72) The hover rating now steps at the star's fill landmarks instead of
  equal quarters. The rating leaves a quarter star at the star's left elbow,
  the half star at its centre line and the three-quarter star at its mirrored
  right elbow, the same points the painted fill edges stop on. The middle band
  between the elbow and the centre is now as wide as the fill between them, so
  the step up to the half star waits until the cursor reaches the elbow the
  quarter fill ends on instead of firing early at the quarter mark.
- (2.8.71) Review cards now show quarter-star ratings. The game page's Reviews
  section and the reviews page render each reviewer's rating at the site's
  floored half-star width, so a 2.75 review shows as two and a half stars. The
  extension now replaces that with the exact quarter fill. The signed-in
  user's own reviews render from local storage and always show the exact
  value; other reviewers' reviews render from the shared ratings when
  show-others is on. A review whose rating the extension cannot resolve keeps
  the site's own render.
- (2.8.70) The hover rating now steps up at the quarter marks of each star
  instead of lagging behind them. The steps used to sit on the fill's elbow
  landmarks, so the leading third of every star still read the previous value
  and the cursor had to travel a third of the way across the star before the
  rating stepped up. Each star is now split into four equal quarters and the
  quarter under the cursor gives that many quarters of the star filled: the
  left quarter reads a quarter star as soon as the cursor enters the star and
  the right quarter reads the whole star. The padding gap between two stars
  belongs to the previous star's full step, and the painted fill shape (the
  elbow and the centre line) is unchanged.
- (2.8.69) The quarter fill's edge is now one clean rule that holds at every
  zoom and device scale. The .25 and .75 edges used to be measured from a
  raster of the star glyph at the current device scale, with fallbacks and
  re-paints for when the raster was not ready, and that measurement went stale
  across zoom changes, so the same rating looked right at one zoom and wrong at
  another until the next hover re-painted it. The edge is now a fixed fraction
  of the star's layout box, taken from the glyph's own outline, so it scales
  with the star at every zoom, needs no raster, device scale or font state, and
  cannot go stale between repaints. The fallback pile and the zoom-settle
  re-paint are gone. The edge stops on the star's upper elbow notch, the half
  step stays on the centre line, and a quarter never shows as a full star. This
  holds on the game page rating controls, the profile hover ratings bar and the
  profile sort-by-user-rating view alike.
- (2.8.68) The quarter edge no longer goes stale when the browser zoom changes.
  The edge is measured against the glyph raster at the current device scale,
  but the browser updates the device scale and re-lays-out the glyph on
  separate ticks, so repainting on the zoom-change event alone could measure
  the old scale and leave the edge at the previous zoom's elbow, which read as
  filled too little or too much after zooming. The zoom change now repaints
  again on the next frame and after a short settle, so the edge always lands on
  the new scale's elbow. This was the flakiness: the same rating looked right
  at one zoom and wrong at another until the next hover re-painted it.
- (2.8.67) A quarter fill can no longer show as a full star. When the glyph
  raster did not run, the quarter used to be left unclipped at full width, so
  every fractional star read as filled. The quarter is now clipped in every
  case: the edge is the measured elbow when the raster ran, else the same elbow
  expressed geometrically from the font size, and the row re-paints once the
  raster is available so the measured value takes over. The half step and the
  whole-star steps are untouched.
- (2.8.66) The quarter fill's elbow measurement now actually resolves. The
  glyph raster was built with an unquoted font family, so a family name the
  canvas could not parse as one token made the whole font string reject and the
  raster come back empty, starving the elbow of its measurement and leaving the
  quarter on a fallback edge. The family is now quoted so the raster resolves at
  every device scale. A quarter whose raster came back empty also re-paints on
  the next frame when the font is already loaded, instead of keeping the wrong
  edge, so the measured elbow takes over as soon as the glyph is real.
- (2.8.65) The quarter fill has one rule instead of a pile of fallbacks. For a
  .25 or .75 step the edge is the elbow measured from the glyph raster at the
  current device scale, the only anchor that tracks the page's hinted ink,
  which widens with device scale. The geometric constant added in 2.8.64 is
  gone: it ignored the device-scale ink growth and underfilled at 400% zoom.
  The plain-width and area-curve fallbacks for quarters are gone too. When the
  raster is not available yet the quarter now defers, shows the stock glyph
  and re-paints once the webfont loads, instead of painting a wrong constant
  edge. The half step and the whole-star steps are untouched.
- (2.8.64) The quarter fill now stops on the star's elbow even when the glyph
  raster never ran. The elbow is measured from a raster of the star glyph, and
  when that raster comes back empty (the webfont not settled when the row was
  painted, or the canvas rejecting the font) the quarter step used to drop to a
  plain width fraction, which lands about three-quarters of the way across the
  glyph, past the elbow, so the fill edge overfilled the quarter and missed the
  notch. The quarter step now falls back to a geometric elbow scaled by the font
  size (the star's ink width and left bearing are fixed fractions of the font
  size), so the edge still stops on the elbow, and the row re-paints once the
  glyph is real so the measured elbow takes over. This is the overfill seen at
  400% zoom on a 3.75 rating that survived 2.8.63, because the elbow branch
  never ran when the curve was null.
- (2.8.63) The quarter fill's elbow now lands on the same spot of the star at
  every browser zoom. The fill edge stops at the star's upper elbow, found by
  measuring a raster of the star glyph. The old measurement took the elbow as
  a whole canvas column, and that column's rounding did not grow with the
  zoom, so the elbow sat at a slightly different fraction of the star at zoom
  200% and 400% than at zoom 100% and the fill edge missed the notch. The
  elbow is now set at a fixed fraction of the star's ink width, measured from
  the site's own star shape, so it grows with the zoom and the fill edge stops
  on the notch at every zoom level.
- (2.8.62) The profile histogram no longer re-bins its counts when it is
  rebuilt a second time. After a Turbo restore dropped the saved native
  columns, the rebuild read the live quarter columns as the site's half-star
  ones and pushed every count into the wrong quarter. It now counts from the
  saved native columns when they are there, and from the quarter columns' own
  exact counts when they are not, skipping the moves that are already baked
  in. The sync server was hardened in the same pass: deleting a rating now
  checks the account is verified before it leaves a delete marker, the same
  check pushing already makes, so an unverified account cannot override real
  ratings; each account is capped at 32 bound devices and a full cap returns a
  clear error instead of quietly dropping a device; the scheduled cleanup of
  the worker's expired rate-limit rows now uses indexes instead of scanning
  every row; when the bot wall is dropped between the start and the end of a
  rating check, the worker reads the page it already fetched instead of
  retrying forever; two first-asks for the same name at the same moment now
  spend the shared hourly budget once instead of twice; a rejected rating
  echoes the game id back in a form the client can match, instead of a raw
  object the client read as accepted; two devices verifying at the same moment
  no longer collide into an error; and a device row can no longer be left
  pointing at no account.
- (2.8.61) The quarter fill is pinned to the site's own markup and repaints
  itself on every event that can move it. The fill edge now rides a marker
  class and a row custom property that outrank the site's own rules, so the
  paint stays on the native element instead of fighting it, and a repaint
  that would change nothing performs no writes. The elbow pick holds against
  the quantized smear a hinted glyph produces where the steep apex meets the
  flat top, and the widget, tooltip, font-settle, resize and resolution
  triggers all repaint live rows instead of only scanning for new ones, so a
  fill measured before the webfont settled or before a resize is replaced the
  moment the glyph or layout is real. The foreign histogram no longer
  rebuilds itself in a loop, refines a late or replaced chart, and counts
  exact-quarter ratings the native buckets skip. The sync stack behind it was
  hardened in the same pass: a pull failure is no longer erased by the drain
  that follows it, a malformed push response no longer marks entries synced,
  a page without ratings no longer advances the watermark, a skewed clock
  converges to the server's clamped time, the watermark never moves backwards,
  the share toggle resolves the canonical scope and stays local when the
  browser is in local mode, tombstones apply in one atomic batch, the queue
  quarantine runs under the queue lock, the worker decides ratings atomically
  and tells the truth on a stale delete, the cron purge has its own index,
  the worker accepts signatures from older extensions, the router keeps
  actionable error codes instead of collapsing them, the origin allowlist
  accepts the whole workers.dev family, and the server's challenge states show
  real copy instead of generic failure text.
- (2.8.60) The quarter fill no longer sticks on the wrong edge on some rows
  and not others. A row painted before the star webfont finished loading was
  given a plain width fill instead of the elbow clip, and that paint counted
  as finished, so nothing ever redid it on the real elbow. Rows now carry a
  mark while they show that early fill and are repainted the moment the glyph
  is real, so every quarter and three-quarter stops on the elbow.
- (2.8.59) The quarter fill no longer moves with the zoom level. The fill
  edge is measured from a raster of the star glyph, and the browser
  rasterizes that glyph at the font size times the zoom scale, so at other
  zoom levels the visible elbow sat somewhere else than the edge measured
  at zoom 1. The raster is now taken at the page's device scale and the
  edge is placed on the elbow visible at the current zoom, so the fill
  stays on the elbow at any zoom level.
- (2.8.58) The quarter fill now stops on the elbow you can see on the sorted
  user-rating view. At listing sizes the star glyph is only a few pixels wide
  and the elbow scan picked a column off the notch the eye sees, so the fill
  stopped just short of the elbow on the quarter and just past it on the
  three-quarter. The elbow is now refined to the notch itself, the point
  where the steep apex edge meets the flat top edge of the side point,
  measured on the same hinted raster the page shows, and the fill edge is
  placed there on every surface.
- (2.8.57) Quarter ratings on the sorted listing views now apply reliably.
  A listing row could be painted before the site laid it out or before the
  webfont glyph existed, so the first paint bailed and the row kept the
  site's floored or over-reading width, which is why it sometimes showed no
  quarter and sometimes the wrong display without the elbow. Rows now retry
  on the next frames until the paint sticks, and the whole page re-scans when
  the font set finishes loading so every row re-measures against the real
  glyph.
- (2.8.56) The elbow fill now reaches the when-added hover overlay on the
  profile games page, and the hover steps line up with the fill. The overlay
  could be measured before the site laid it out, so its first repaint bailed
  and kept the site's over-reading percentage; it now retries on the next
  frames until the elbow paint sticks. The hover/click steps also move to the
  same landmarks the fill uses: the empty left edge reads .0, the step to .25
  lands at the left elbow, .5 at the centre line, .75 at the right elbow, and
  full is the next star's empty left edge.
- (2.8.55) The elbow fix can no longer vanish. A noisy hinted glyph could
  defeat the nearest-boundary elbow scan, and with nothing left the fill fell
  back to the over-wide area curve, so the quarter looked overfilled again.
  A five-point star's elbow sits at a near-fixed fraction of the ink width, so
  a missing elbow is now placed there instead of giving up, and the quarter
  fill always stops on the elbow.
- (2.8.54) The quarter fill now really stops at the elbow. The previous elbow
  detector looked for the point where the top boundary reverses direction, but
  on a real star the boundary only kinks at the elbow and never reverses, so
  the detector always returned nothing and the fill fell back to the over-wide
  area curve, which is why nothing appeared to change. The elbow is now found
  as the top-boundary point closest to the star's centre (the inner vertex),
  measured from the glyph's own ink centroid, and both quarter steps clip
  there. Verified against a rasterized star before shipping.
- (2.8.53) The .75 quarter now stops at the elbow too. The right-side elbow
  scan could fail on a noisy boundary and fall back to the over-wide area
  curve, so the .75 fill ran past the upper-right elbow. The star glyph is
  symmetric, so a side whose scan fails is now derived from the other side
  (left + right minus the found elbow) instead of falling back, and both
  quarter steps reliably end on the elbow notch.
- (2.8.52) A quarter star now fills exactly to the upper elbow. The fill edge
  used to run past the elbow and up the top point's edge, where the rise gets
  steeper, so the quarter read heavy. The edge is now placed on the star's
  elbow notch (the highest pink point stops there), measured from the glyph's
  own top boundary. .25 clips at the left elbow and .75 at the mirrored right
  elbow; the half and whole steps are unchanged.
- (2.8.50) The star colours now match the site's three-level hover model. Each
  star segment is gray when neither hovered nor clicked, dark pink when hovered
  or clicked, and light pink when both. Hovering a new rating over the existing
  one now recolors the existing rating too: the clicked-and-hovered overlap
  shows light pink, the clicked-but-not-hovered part stays dark pink, and going
  lower no longer drops the clicked part to gray. Quarter fills are unchanged.
- (2.8.49) A half star now ends on the star's centre line. The half-step fill
  used to be cut by the area curve, whose half column sits a touch right of the
  star's top point, so the half read heavy. It now clips at the glyph's vertical
  centre, the same clean half the site shows natively, and only the quarter
  steps (.25 and .75) still use the area curve. Whole stars are unchanged.
- (2.8.48) A half star now fills to exactly half. The pink fill on a half-rated
  star used to run a touch past the middle, reading about 52% of the star
  instead of 50%. The fill edge is now placed at the star's true centre for the
  half step, so a half star looks like half on game pages, listings, profiles
  and tooltips alike. The quarter fills at .25 and .75 are unchanged.
- (2.8.47) The popup syncing line and the options account rows now read
  "Ratings last changed <age>" instead of "Last updated <age>". The time is
  the same one, when that account's ratings last changed on this computer,
  but the wording now says so outright so it never reads as a last-sync
  stamp. Both places use the identical phrase.
- (2.8.46) Choosing Cloud in the popup now sticks even before you finish
  connecting. If you pick Cloud while not signed in, copy your code and close
  the popup before the list is made, reopening it lands you back on Cloud with
  the same code instead of dropping you to Local. The choice is saved the moment
  you press Cloud, and pressing Local still clears it.
- (2.8.45) Each account now shows when its ratings were last updated. The
  options page adds a "Last updated" time next to the rating count and
  syncing state on every account row, and the popup shows the same relative
  age on the syncing account line and beside each remembered account. The
  time is the newest change to that account's ratings on this computer, from
  an edit you made or a pull from the server, written as relative age like
  "2 hours ago".
- (2.8.44) Sync now only checks the server while a Backloggd tab is open.
  While a tab is open it pulls every minute, and the moment you open the first
  tab it pulls right away so the page shows the newest values without waiting.
  When the last Backloggd tab closes, the checking stops; opening a tab again
  or restarting the browser starts it again. Ratings you make with no tab open
  still upload, because those uploads follow your edits rather than the timer.
- (2.8.43) The post-connect cleanup block is a clean single column: the message
  on its own line and the Delete list button beneath it as a real button. The
  redundant "Open the list" deep link is gone for the list flow (the delete
  button is the only action); the bio flow keeps its profile-settings link.
- (2.8.42) The post-connect popup shows one success message instead of two
  duplicated boxes. The cleanup link deep-links to the code list's edit page
  (the lowercased challenge code is the list slug) instead of the generic lists
  index, and a Delete list button removes the code list from the signed-in
  Backloggd account by posting the edit page's own delete form. The cloud
  connect page now prefills the username from the signed-in Backloggd session,
  matching the popup, so it never asks for a name that is already known.
- (2.8.41) Own histograms now stay native on a fresh install until there is
  quarter data to show, instead of splitting into empty columns. A logged-in
  user's own server ratings are seeded into local storage on first visit (only
  for games with no local value, so local edits are never overwritten and an
  unlinked computer stays unlinked), so their own pages show quarter precision
  before this computer is ever linked. Server-only quarter ratings that the site
  never counted at the half star now still appear in the personal histogram.
- (2.8.40) Release hardening pass. The MAIN-world bridge now loads at
  document_start, so its fetch/XHR log-save observers are installed before any
  site script runs instead of at document_idle. Security audit fixes: the
  bridge request dedup state is bounded and only records validated protocol,
  bounded ids and known ops, so page spam can no longer grow it without bound;
  the release build no longer grants loopback host permissions (the test
  mirror adds them back for development); the connect wizard treats a
  superseded code as terminal and shows plain wording for it. Bug fixes: the
  static-row geometry pin restores pinned styles when post-write measurement
  fails; tooltip removal clears aria-describedby and the tooltip references;
  undo restores the native histogram columns in their original order; the
  saved static-row geometry is restored before undoing an open tooltip; the
  sync queue no longer reports queue_full after evicting dead entries; the
  service worker validates PoW challenges against the solver's real limits;
  the server caps PoW difficulty and requires the challenge to remain unused
  before spending it; public ratings reads exclude tombstones. Personal
  information (sandbox account name, real name) removed from shipping files.
- (2.8.39) Toggling show-others off no longer flattens a foreign histogram that
  was never painted. The undo now only puts the site's saved native columns back
  when the treatment actually saved them; when nothing was ever painted the
  native chart is left untouched instead of being reset to empty stubs.
- (2.8.38) The quarter histogram's hover tooltip now behaves like the site's
  own: it fades in over 300 ms, cross-fades between columns, fades out over
  250 ms and hides on click, matching the native tooltip's timing and states.
  The old two-bar and pixel-geometry code is gone, along with the hover and
  layout rules the site's own CSS already covers.
- (2.8.37) The rebuilt histogram now carries the same markup the native site
  uses: plain equal-share columns, plain block anchors, bars with only their
  height, and a two-column legend row, all laid out by the site's own CSS
  instead of forced pixel geometry; the leftover rule that hid the native
  anchors is gone so the bars stay visible.
- (2.8.36) The bars and legend are now vertically centred inside the widget
  column the same way the native site centres them on its widget container,
  with the heading left outside the centred group; shared columns are unchanged.
- (2.8.35) The quarter legend is now placed the same way the native site does:
  the legend row sits in normal flow directly under the bars with its labels
  pinned to the row's top, landing on the bars' baseline, with no arbitrary
  margin.
- (2.8.34) The quarter histogram's legend now uses the site's own label size
  instead of a smaller one, and the legend row is lifted to tuck against the
  bars' baseline the way the native legend does.
- (2.8.33) The quarter histogram's right-hand legend label now reads 5★ to
  match the site's own end-label formatting instead of 5.0★; the left stays at
  the quarter minimum 0.5★.
- (2.8.32) Browser back and forward no longer adds another row of bars; when a
  restored page carries the built quarter columns without the saved originals,
  the treatment re-paints the existing columns instead of rebuilding on top.
- (2.8.31) On the home page the rebuilt quarter histogram now lands in the
  visible native histogram's place instead of stacking below it; the treatment
  picks the host that is actually on screen when a page carries more than one.
- (2.8.30) Returning to the profile page no longer adds another row of bars to
  the chart; the rebuild now detects the quarter columns by the marker on their
  link, drops the previously built columns, and starts from the site's saved
  original columns.
- (2.8.29) Re-applying the profile histogram after a rating change or an
  account switch no longer doubles the columns; the rebuild now starts from the
  site's saved original columns instead of the already-built quarter columns.
- (2.8.28) The profile histogram now shows one bar per quarter column,
  nineteen columns from 0.5 to 5.0, instead of two bars packed inside each
  half-star column, and hovering a column shows that quarter's own count and
  percentage in the site's tooltip.
- (2.8.27) The profile histogram bars are now sized in whole pixels computed
  from the widget's own width, so the seam between every adjacent pair of bars
  is exactly the same 2px and every bar is the same width on every monitor and
  every display scaling.
- (2.8.26) The profile histogram columns are contiguous with a forced zero
  container gap, so the seam between every adjacent pair of bars is exactly
  the same 2px at any window width and zoom, and every bar is the same width.
- (2.8.25) The rename confirmation now appears under the Computers list where
  the name was changed, instead of at the top of the page.
- (2.8.24) Your accounts keeps the account name even when the computer has a
  custom name; the server's account list no longer lets the device name
  replace the account label.
- (2.8.23) The duplicate Name this computer field under the Computers list is
  removed; the inline name on the computer row is now the only way to rename.
- (2.8.22) The inline computer name on the Computers row no longer overlaps
  the syncing line under it, and Your accounts now lists the account name
  instead of the name you gave the computer.
- (2.8.21) The current computer's name on the Computers row is now typeable in
  place; typing a name and leaving the field or pressing Enter saves it, with
  the account badge kept beside it.
- (2.8.20) The Name this computer field now sits below the device list with a
  proper gap instead of crowding the last computer row.
- (2.8.19) The popup username field and its Get a code button now share one
  40px control height, the field's vertical padding is trimmed so the small
  text is not sitting in an oversized box, and the field's focus ring is
  drawn inside the border so the focused field reads the same height as the
  button.
- (2.8.18) The username field and its Get a code button on the settings page
  now share one 44px control height so they read as a pair, and the field's
  vertical padding is trimmed so the small text is not sitting in an
  oversized box.
- (2.8.17) The personal-ratings histogram bars now carry the site's own bar
  geometry instead of a flex row that rounded each bar's width independently:
  both bars are absolutely positioned at the stock left offsets with the
  stock width formula, so the fractional parts of every shared edge cancel
  and each gap measures exactly the stock 2px at every window width and every
  zoom level. The lowest column keeps its half width with the single 0.5 bar
  filling it, the dead quarter slot takes no space, and the last bar stops
  one stock seam short of the axis edge exactly like the site's own bars.
- (2.8.16) The personal-ratings histogram bars no longer round their gaps
  independently per column: the quarter bars now sit in a flex row with one
  fixed 2px seam inside each column and one fixed 2px seam between columns,
  the seam padding sits inside the column width instead of overflowing into
  the neighbour, and the lowest column's dead quarter slot no longer bills
  itself a gap. Every gap between adjacent bars reads the same stock 2px at
  every window width while the bars still scale to fill the axis.
- (2.8.15) A presentation sweep across the popup, the settings page and the
  injected site surfaces put every control on one geometry: pill switches
  are 40x24 with a 16px knob and 4px insets, checkboxes and switch labels
  sit on the 4px grid, every text control has an explicit 44px height, the
  selected segment fill is one shared tint on both surfaces, the popup uses
  a three-step type scale and the settings page a full token scale, code
  chips and badges sit on the grid, the heading underline is 32px, tooltips
  can no longer escape a narrow viewport, device and account rows are grid
  layouts so their buttons never wrap to a stray line, the Advanced arrow
  keeps its bare form but no longer collides with the heading, busy button
  labels reserve their width so neighbours never shift, the rating stars
  are keyboard-operable with a visible focus ring and a reserved slot so
  the clear button never covers the first star, turning the foreign
  ratings off can no longer strip the own-profile histogram, and the
  settings mock mirrors the real page's computer-name placement and result
  slots.
- (2.8.15) Choosing a storage mode no longer stacks the same sentence twice:
  the green banner that repeated the status line directly below the mode
  buttons is gone, since the line and the selected button already state the
  new mode.

- (2.8.14) The Name this computer field now defaults to the name this
  computer already carries in the extension instead of an empty box. The
  browser does not expose the OS system name, so the polled computer name is
  the default; the field lives in the Advanced drawer's Computers group.

- (2.8.13) The optional Name this computer field moved out of the top of
  Your ratings into the Advanced drawer's Computers group.

- (2.8.12) After an extension update the popup no longer asks you to log in
  again until you open a Backloggd page. The worker re-injects the sign-in
  report into every open Backloggd tab on start, so the stored session stays
  current without visiting the site.

- (2.8.11) The numbered step lists put the marker inside the text flow, so
  a wrapped second line starts under the number instead of jumping in under
  the text.

- (2.8.10) The numbered step lists keep a horizontal padding of their own
  again; the hanging indent only affects wrapped lines, so the numbers and
  text are no longer flush against the edge.

- (2.8.9) A hover tooltip no longer sticks after you press its button with
  the mouse; it shows only while hovering or when the control has keyboard
  focus.

- (2.8.8) The popup now keeps one vertical rhythm: every stacked block is
  separated by the same 8px and lines within the same fact by 4px, instead
  of a mix of 12px, 8px and 4px gaps plus extra container padding.

- (2.8.7) The popup's Full settings control is now a gear icon pinned to
  the top right of the header instead of a text button at the bottom; the
  footer is gone.

- (2.8.6) The storage-mode pills on the settings page no longer sit almost
  touch the label above them, and their height now comes from equal padding
  on all four sides instead of a forced minimum, so the proportions match
  around the whole pill.

- (2.8.5) The popup puts the syncing account and the last-updated time on
  one line instead of two. The connected status now reads Syncing as
  <name>. Last updated <time>. on a single line.

- (2.8.4) The popup no longer shows a Turn off sync button while sync is
  off. In local mode the sync actions are hidden entirely; the remembered
  account and its binding are managed in the full settings page.

- (2.8.3) One alignment and spacing system now runs through the popup and
  the settings page: every gap sits on the 4px grid, numbered lists hang
  flush to the shared left edge instead of indenting the whole block, rows
  put buttons and links on one line, and the mode buttons balance their
  wrapped labels. The connect flow's list link now reads Open your lists
  page, sits on its own line, and points straight at the account's lists
  page instead of the site home page.

- (2.8.2) The popup no longer prints the syncing account twice. The account
  name now appears once, on the line under the sync status, and the repeated
  second line is gone.

- (2.8.1) The all-ember megaswarm fix wave: every audit finding across
  the whole codebase is fixed. The settings page and popup are rebuilt
  with plain language, pill switches, and consolidated account lists.
  Sync semantics are tightened: turning off sync and removing a computer
  clear the local binding only after the server confirms; the parked
  queue, the unfinished-merge journals and the combine controls are gone;
  two local accounts that resolve to the same server account now merge
  silently in the background with newer-rating-wins. The rating histogram
  now uses the site's own column flex model, so the graph fills the
  bottom axis and scales with the widget at every window width while
  every seam keeps the stock 2 px spacing. Vocabulary throughout: computer
  instead of browser or device, set up sync instead of connect, code
  instead of challenge or token, check instead of verify.

- (2.8.0) The settings page and the popup are rebuilt in plain language:
  the page now runs header, Your ratings, Set up sync, What other people
  see, Your accounts, Advanced, footer; binary states are pill switches;
  buttons carry only their label with the detail in hover text; one
  consolidated account list holds every account with inline backup and
  restore picking; one Advanced drawer opens from a bare arrow pinned to
  its heading; the active problem lives once in a top attention box and
  raw codes never reach the main UI. Sync semantics: turning off sync and
  removing a computer clear the local binding only after the server
  confirms; the parked queue, the unfinished-merge journals and the
  combine controls are gone; two local accounts that resolve to the same
  server account now merge silently in the background with newer-rating-
  wins; "Delete everything from the server" removes the server account
  and its ratings while this computer keeps its copy. The rating
  histogram now uses the site's own column flex model, so the graph fills
  the bottom axis and scales with the widget at every window width while
  every seam keeps the stock 2 px spacing and the lowest column keeps its
  half-width collapse. Vocabulary throughout: computer instead of
  browser or device, set up sync instead of connect, code instead of
  challenge or token, check instead of verify; the word "back up" is
  retired.

- (2.7.3) The settings page is rebuilt from the ground up around proper
  UI/UX design principles: a token-based visual system, one clear primary
  path per section, everything technical behind progressive-disclosure
  "Advanced" areas, plain language throughout, immediate feedback on every
  action, and no dead ends in any state. Device and account rows no longer
  show raw internal identifiers (user numbers, public-key hashes, truncated
  device ids, timestamp counters); they read as plain sentences ("Alice —
  this browser, last synced 2 minutes ago", "75 ratings saved on this
  device"). Every sync error is now a plain sentence plus a concrete
  suggested next step instead of a bare code such as invalid_signature; the
  raw code survives only in the verbose debug log and the Advanced raw
  numbers. The verbose-debugging toggle moves off the toolbar popup and
  lives only on the full settings page; the popup keeps its Copy debug log
  button, which appears once verbose debugging is on.

- (2.7.0) The settings page is now written for people, not developers. The
  main view holds only what you would actually use: whether ratings stay on
  this device or sync to the server, whether to show other people's ratings,
  whether to share your own, a plain-language sync status ("Connected as
  <you>", "Last synced: 2 hours ago", and a "Needs attention" line when
  something is wrong), connecting this browser, exporting/importing a backup
  file, and deleting local data. Everything technical — authorized devices,
  local account records and combining them, parked devices, unfinished
  combines, claiming a new account, the raw sync numbers, and the key-storage
  warning — still works exactly as before but now lives under a collapsed
  "Advanced" section at the bottom. New: "Verbose debugging" (off by
  default, also in the popup) records extra diagnostic detail in this browser
  only — page, rating changes, sync runs and network outcomes, never
  passwords, cookies or your sync key — and a "Copy debug log" button under
  Advanced copies it as plain text to send to whoever is helping you.

### Fixed

- (2.8.51) A rating made on one computer now shows up on the other without a
  reload. Previously the laptop could open the site and still show the old
  score until you refreshed. Three things were wrong: the worker's first pull
  only ran on browser start, not on every wake; the first page open after a
  wake never triggered the immediate pull; and a pull that landed while the
  page was open did not repaint the star you were looking at. Now every page
  load asks for an immediate pull, every worker wake runs the first pull, the
  first open after a wake pulls at once, and a rating arriving from another
  device repaints the open star immediately.
- (2.7.11) The histogram bars are now exactly the same width. The user caught
  a 7 px bar next to an 8 px bar under zoom: every bar used to be a percentage
  of its column, and the columns divided the widget width unevenly, so each
  bar inherited a slightly different pixel width. Every quarter bar is now
  painted at exactly 8 px, centred in its half-slot, and every column takes an
  equal share of the widget width, so no two bars can rasterise a pixel apart
  and the gap inside a column and between columns is the same everywhere. The
  lowest column's single 0.5 bar is the same exact 8 px as all the others.

- (2.7.10) Reconnecting now finishes the parked removal that reconnecting was
  supposed to enable: the server lets any bound device of a user revoke
  another, so the fresh device signs the old removal away at bind time, the
  boot retry signs with a surviving device instead of the lost key, and the
  disconnect banner clears with the last park it was about (also when the
  last park is retried or forgotten). The banner's next step names the two
  real exits instead of promising an automatic retry that key drift can
  never satisfy.

- (2.7.9) A parked removal whose retry failed with invalid_signature stops
  retrying by itself. That failure means key drift - the server holds a public
  key for that device id which this browser's signing key no longer matches -
  so no retry can ever finish it, and each one only burns a signed request.
  The row now says that plainly and names the two exits: reconnect this
  browser for the account, which registers a fresh key and finishes the
  removal, or Forget to drop the local record now. The invalid_signature
  headline names both causes (extension/server drift, or key drift) instead of
  always blaming drift.

- (2.7.8) Every account row under "Accounts kept on this browser" now carries
  a "Forget this account here" button: confirming drops every local record
  for that account - saved ratings, waiting changes, watermarks, the device
  record, registry entries and parked removals - while the server copy and
  every other account stay untouched. It is the remove control for leftover
  rows, such as an account with zero ratings, that neither unlink nor the
  per-account rating delete can clear. Service-worker failure result lines
  (settings, combine, parked retry and forget, disconnect, revoke, unlink and
  challenge start) now read as the plain headline for a known code instead of
  printing the bare code; a bare code never appears on the page again.

- (2.7.7) Every connected account row under "Accounts kept on this browser"
  now carries an "Unlink from this browser" button: confirming drops this
  browser's device record for that account, so this browser stops syncing it
  while its saved ratings stay here and the account stays connected on every
  other browser. It works for accounts this browser is not signed in as,
  because the binding is a device record, not a session. Connected rows also
  read "connected for backup" so the button's meaning is visible. The connect
  steps and the challenge step list link the word Backloggd straight to
  backloggd.com in a new tab, with an explicit "Open Backloggd in a new tab"
  line beside them, and a failed disconnect revoke now reads as a plain
  sentence with its next step instead of the bare code
  disconnect_revoke_failed.

- (2.7.6) The "Record extra detail to help diagnose problems" checkbox stays
  checked. The storage layer's settings allowlist did not include the
  verbose-debug flag, so saving it was silently discarded and the page
  re-rendered the box from the stored value, flipping it straight back off.
  The flag now persists like every other setting, and a storage-layer test
  covers the save-and-read round trip.

- (2.7.5) The "Check sync status again" button now does what its name says.
  Pressing it asks the sync server for the latest ratings on your account,
  sends up anything waiting on this browser, merges the two sets (per game the
  newer edit wins) and refreshes the status lines; while that runs the button
  reads "Checking…" and cannot be pressed a second time. Previously it only
  re-displayed what this browser already knew, so a click looked dead whenever
  nothing had changed. The other places that refresh the status still do the
  cheap local re-read.

- (2.7.4) The quarter rating filter now hides what it should: searching for an
  exact quarter such as .25 or .75 no longer leaves the half-star .5 and .0
  games on screen. A game whose exact quarter is not known is compared against
  the quarter you asked for and hidden when it is not that quarter; a plain
  half-star page still keeps its whole bin visible, so a floored render never
  hides a genuinely matching game.

- (2.7.2) Ratings you set in the journal modal now keep their exact
  quarter-star value instead of rounding to a whole star. A 3.75-star rating
  shown in the modal's carrier and read by the site's save collector stays
  3.75 (the carrier carries 7.5) rather than snapping to 4, and a rating you
  gave survives a page reload at its exact value instead of dropping to zero.
  The modal built for a game opened from the journal now carries that game's
  own id, so your click lands on the right game, and a modal clone that went
  dead rebuilds from the rating currently shown instead of coming back empty.
  These restore the exact fractional ratings on the game-page, search and
  modal surfaces that the recent precision rework had regressed.

- (2.7.1) A correctness and cleanup wave across the whole extension. Your
  ratings now display reliably: the page filter no longer drops a game whose
  stored value is the site's own floored half-star rendering, so a rating you
  gave can stop vanishing from the page. Editing a rating back to the value it
  just had within a few seconds now syncs instead of being swallowed as a
  duplicate echo, and combining two local accounts no longer resurrects a
  rating you had cleared on one of them. Syncing is quicker under load — large
  batches of accepted ratings and pulls are stamped and merged in bulk instead
  of one storage write at a time — and the star rows settle without the
  repeated layout recalculations that made them jitter on busy pages. The
  connect and combine flow asks before overwriting, updates live across the
  options and popup pages, retries a stale challenge, and turns failures into
  plain-language messages. Under the hood the sync key is never left in
  ordinary extension storage (reconnecting is required if secure storage is
  unavailable), the signing origin is reduced identically on the extension and
  the server, the proof-of-work solver is bounded against out-of-range
  challenges, and malformed requests are turned away before the expensive
  signature check. The verbose debug log now redacts signatures and nonces too.

- (2.6.8) Two fixes. First, a dead extension context no longer kills the
  content scripts: when the extension reloads or the page outlives it, the
  direct chrome.* calls used to throw synchronously ("Extension context
  invalidated") and take the whole script down uncaught. Every direct
  chrome.* access now degrades gracefully in that state - storage reads
  resolve empty, listener registration skips, the boot path no-ops - while
  behaviour with a live context is unchanged. The log-modal batch read's
  catch, which had been sitting at the end of the file wrapping every
  function after it, now sits where the read is. Five new unit tests boot the
  real scripts in a sandbox with chrome undefined and with every chrome.*
  throwing, and assert the debug hooks still install. Second, the star rows
  no longer sit about 1/64px off: the pinned width was rounded to two decimals
  while the inset was derived from the unrounded width, and the layout snaps
  to a 1/64px grid, so the two disagreed by a fraction of a column. The
  pinned width now snaps up to the grid and the inset derives from it; the
  pixel checks tightened from 1.5px to 0.1px to hold it.

- (2.6.7) The extensions page no longer shows a manifest warning. A note
  explaining the sync-server and site origins had been written as a manifest
  key, which Chrome flagged as unrecognized on every load; the note now lives
  in the test mirror's build script, where it belongs. Nothing about rating
  behaviour changed.

- (2.6.6) A rating you click no longer gets lost when you click another game's
  rating before the first one finished saving. Rating two games back-to-back
  used to cancel the first game's save — its star could snap back and the
  rating never reach storage — because every click cancelled every in-flight
  save, not just the same game's newer save. Each save now runs to completion
  on its own; only switching account or navigating away still cancels an
  in-flight save, exactly as before.

- (2.6.5) The exact-quarter fill is tighter. The correction that places the
  fill edge was refit against all nine calibration points, cutting the worst
  edge miss from 0.06 to 0.035 of a pixel column. The live pixel proof now
  reads 74.7% of the star for a .75 fill and 24.3% for .25 (2.6.4 measured
  74.3% and 24.1%).

- (2.6.4) The partial-star fill now reads the exact quarter. 2.6.3 cut the pink
  row at the nearest whole pixel column, which could miss the target by up to a
  full column (a .75 fill showing ~74% of the star instead of 75%). The cut now
  sits between pixels — the browser blends the edge — at the position measured
  from the star's own ink plus a correction for how the page hints and places
  the glyph at subpixel offsets, so .75 shows 75% and .25 shows 25% on the
  tooltip, the listing rows and the widget alike.

- (2.6.3) The hover tooltip on a profile sorted by "when added" showed the
  wrong partial-star fill (a .75 read like ~.9, a .25 like ~.05). Two causes,
  both fixed. First, the tooltip kept the site's floored percentage when the
  reference card was not patched, and its lookup for the reference card was
  dead on the real site (the site puts the popper id on the root wrapper, not
  the tooltip box): the tooltip now repaints pixel-exact from the
  authoritative value - the fetched map on a foreign profile, the stored
  quarter on your own - and finds the reference through either id. Second,
  the fill clipped the star at a plain width fraction even though the star's
  ink is a star shape, not a rectangle, so high fractions over-read and low
  ones under-read: the clip now sits at the boundary whose visible ink area
  equals the rating, measured from the glyph's own shape at the size the page
  renders it and snapped to the pixel grid the browser actually paints (a
  .75 fill now shows ~75% of the star's ink instead of ~88%). The interactive
  widget's partial fill gets the same correction, and the fix holds on both
  own and other users' pages through the shared row painter.

- (2.6.2) The export/import account picker box no longer shows dead space
  below the last checkbox: the last picker row's bottom margin used to stack
  with the fieldset's own bottom padding, making the box look half-empty
  under a short account list.

- (2.6.1) Ratings edited or cleared while in local mode after an account's
  first sync migration now reach the server again. The migration used to run
  exactly once per account, and the pull's since-watermark never returned the
  older server record for a locally-edited game, so nothing ever re-queued
  the edit: re-enabling sync silently dropped local-mode changes (and
  clears left the server copy alive forever). The migrated skip path now
  runs a local-only re-queue sweep - no fetch - that queues any rating
  whose meta shows it was never pushed, tombstones included, with the same
  block-never-drop queue-full semantics as a live edit. The same one-shot
  class is fixed in the content script: a Turbo navigation now re-arms the
  unscoped-key migration gate, so keys written before the account scope
  re-resolves still migrate instead of stranding.

### Added

- (2.6) The scope registry now drives every storage and sync decision - the
  rewrite the 2.5.16 foundation prepared. Each account's captures resolve
  through its name alias to the account's stable sync scope, so the scope
  survives a rename and never depends on a cached account string; the content
  script reads the alias projection synchronously (no service-worker
  round-trip) and a mid-document account switch re-inits late, migrating
  first. The sync engine gates each push through proof, identity, index and
  device in that order, and the import path targets the resolved scope. A
  second machine links to the same account on token proof alone and pulls the
  complete rating set - no fork, no fresh account (the server half already
  shipped as server 2.5.0). Rollback follows the ladder: the registry metadata is permanently
  reversible, the points of no return are the squat-fork downgrade and the
  manual-combine garbage collection, and exporting before a combine is the
  backup.

- (2.6) Export and import now let you choose accounts. Export offers a
  checkbox per account stored on this device (all checked by default) and
  writes file format version 2, which groups ratings by account - with the
  account's server ids when linked - instead of merging every account into one
  list, so two accounts that rated the same game differently both survive the
  backup; deduplication is now per account group only. Import shows one
  checkbox per account found in the file and imports only the checked ones,
  each into its matching account here; a single-group file (every version 1
  file) imports automatically with no picker. Ratings for an account not
  linked on this device are stored locally under that account and start
  syncing once you connect it - they are never written into another account -
  and the result line says so without blocking. An interrupted import can be
  resumed or discarded from the options page. Exporting for an older
  extension version: export a version 1 file before downgrading.

- (2.5.17) A "Delete local data" option in Options wipes the saved ratings
  from this browser, globally or per account, removing the rating capture
  plus that account's pending sync queue and rating timestamps. It is
  ratings-only and browser-only: device bindings, the scope registry,
  settings, session and the server copy are untouched, no credential is
  revoked, and the account stays connected and keeps syncing (the pull
  watermark is kept, so deleted older ratings are not re-downloaded;
  restoring later means importing an export or a full re-sync). The release
  itself stays reversible per the R1 rollback tier: older builds simply have no
  delete option.

- (2.5.16) Registry foundation for the user_id rewrite: a scope registry
  (name aliases, uid/publicId indexes, per-name proofs, active_scope) adopted
  metadata-only at startup with device-first repair. No behavior change -
  nothing reads the registry to alter a decision yet, every rating stays in
  its legacy name scope, and the release is fully reversible per the R1
  rollback tier: older builds ignore
  the new keys entirely.

- (2.5.6) Another user's profile now shows the quarter-precision Personal
  Ratings histogram the extension already renders on your own page. The site's
  ten half-star columns seed their quarter counts from their own tooltips and
  every shared exact rating of that user moves one count to its nearest
  quarter position; each column keeps its native bar and gains one more native
  bar at the quarter position (the sanctioned second-bar exception), zero bars
  keep the native empty look, the axis legend starts at the real 0.5-star
  minimum, hovering rewrites the native tooltip per quarter, and clicking a
  quarter rewrites the column link to that quarter's bin with the exact value
  carried in ?qs=. Unshared games stay in the site's even slots - the only
  honest difference from the own page. Show-others off restores the native
  shape exactly; the widget re-treats itself after site re-renders and Turbo
  navigations like every other surface.

- (2.5.5) Game pages now show exact quarter ratings in the "friend plays"
  strip at the bottom of the page. Each entry there is one rater's rating of
  the page's game, rendered by the site as half-floored TEXT beside a star
  icon; the extension reads one ratings map per DISTINCT rater (shared with
  the homepage feed pipeline) and rewrites only the entry's text node with
  the exact quarter glyph - "N¼", "N½" or "N¾", bare "N" when whole - leaving
  the star icon and every other element untouched. Entries from raters who
  share nothing for that game keep the site's text and carry no attributes;
  the signed-in user's own entry paints through the same path. The
  show-others toggle restores the original text (ownership-guarded, like the
  card undo), late-injected entries re-paint through the observer path, and
  a site text rewrite is re-painted via a characterData watch.

- (2.5.4) The homepage "Latest from friends" feed now shows exact quarter
  stars. Every feed entry carries the rater's profile link, the game card and
  the site's own star row; the extension reads one ratings map per DISTINCT
  rater through the same anonymous read tier (the service worker's per-username
  cache makes repeat entries free) and repaints those rows pixel-exact with the
  rater's shared quarters - no added UI. Entries from raters who share nothing,
  or games they never synced, keep the site's render untouched. The show-others
  toggle undoes and re-paints the feed like every other surface, and a late
  feed entry (pagination / hydration) re-paints through the same observer path.

- (2.5.0) Sorting another user's collection by rating now orders by the exact
  quarters you see painted, not by the site's floored values. On a fellow
  user's rating-sorted collection view (/u/<name>/games/.../by/user-rating/)
  the extension re-ranks the site's existing columns by the synced exact
  values - the same CSS-order mechanism the own-profile sort has used since
  v1.6, no added UI - with the server-rendered value filling the gaps for
  games that were never synced, unrated last, and stable ties keeping the
  site's order. Both sort directions work. When the target shares nothing
  (or the read fails), the order falls back to server values with the site's
  own tiebreak intact. The bare profile page and non-rating sorts are
  untouched.

- (2.4.0) The extension follows your Backloggd login. The signed-in account
  (read from the page) now drives which remembered device binding is active:
  switch Backloggd accounts and the extension switches with you, activating
  that account's binding automatically; sign out of Backloggd and sync pauses
  with a "Signed out" state until you sign back in. Bindings for other
  accounts are remembered, listed with their account in Authorized devices,
  and never push while another account's session is active. When the browser
  session has never been seen (fresh install, tests), behavior is unchanged.
  The popup shows the session state ("Syncing as ...", "Signed in as ... -
  connect to sync", "Signed out of Backloggd - sync paused" with the
  remembered accounts); the options page marks the session account in the
  status tile, labels each device with its account scope, targets Disconnect
  and Revoke at the right binding, and keeps the connect block available when
  the signed-in account has no binding yet.

### Fixed

- (2.6) Ratings can no longer bleed from one account into another. The capture
  scope fell back to a cached account string that could still name a previous
  account, so after an in-document account switch one account's captures could
  land under another account's scope. The fallback is now always the encoded
  CURRENT username, and a resolved alias outranks any stale cache.

- (2.6) The rating filter's remembered quarter no longer sticks after a fresh
  half-star pick. Choosing the half-star floor of a bin now retires the
  remembered quarter for that bin, and a remembered quarter revives on a later
  sort change only when there is no fresh picker choice and no ?qs in the URL -
  previously the remembered quarter re-took the page after the user had picked
  the half-star floor in the same document.

- (2.6) The Personal Ratings histogram's quarter bars keep their seams again.
  Each quarter bar now holds 70% of its half-slot, centered (35% wide at a
  7.5% inset), so adjacent quarters and columns read as separate bars with an
  even gap instead of butt-joining into one block; the lowest column's single
  0.5 bar uses the same 70% width, so every bar is the same pixel width. The
  seam lives in the inline geometry, where the content script writes it, not
  in the CSS rules that never applied. Own page and other users' pages share
  the geometry.

- (2.5.14) Render can no longer strand state, revert a committed rating, or leave a
  half-painted widget set. Every paint path in content/quarter-stars.js - renderAll and
  each widget, the cancel and mirror passes, applySitePostRateUI's two blocks, the
  static-row and profile-card repaint helpers, the geometry and row-id delegates, every
  step of the healing scan, the modal restore - and the bridge's field reader are now
  contained individually: a throw logs and the next paint continues, so one hostile
  surface no longer aborts the rest. State stays the source of truth and busy is never
  touched by render, so the next scan repaints the DOM. The submit/clear committed-vs-
  failed discipline is unchanged.

- (2.5.13) A server URL carrying a path no longer breaks every signed request.
  The client's canonical origin line is now the bare URL origin (scheme, host
  and port) instead of the raw string with trailing slashes stripped, matching
  the origin the verifying server rebuilds from its own request URL
  (url.origin never carries a path). Previously a configured server URL like
  https://host/api signed a seventh canonical line the server could never
  reproduce, so every push, pull and connect failed invalid_signature. A
  string that is not a parseable absolute URL keeps the old trailing-slash
  behavior.

- (2.5.12) The rating filter on another user's page now narrows on half-star
  BINS when the published show-others map cannot supply an exact quarter, instead
  of hiding everything or nothing. The 2.5.11 foreign filter read exact quarters
  from the V2 client's published map and fell back to the server-rendered value
  for rows the map lacked - but the server floor is a half-star BIN, so comparing
  it at quarter precision hid genuinely matching games (a 3.75 intent against a
  3.5 floor), and a share-off target, whose read answers with an EMPTY map, hid
  the whole grid. The filter now waits for the client's read to SETTLE before it
  falls back: while the map has not landed every row stays visible, and once the
  read answers with no map at all (share-off target, show-others retired, or a
  failed read) or with an empty one, each row falls back to the server-rendered
  value and compares at bin level - the whole viewed bin stays visible and the
  rest hides, exactly like the native rating page's own bin filtering. A published
  map that is present and non-empty but lacks a given game still leaves that game
  visible, so a missing exact value can never hide a genuinely matching game.

- (2.5.12) Turning cloud sync on now actually backs up the ratings you made in
  local mode. The migration that queues existing local ratings for the first push
  skipped any game the queue already held, so a rating made before sync was
  enabled never reached the server and stayed invisible on every other device.
  The migration now queues every server-absent game with its ORIGINAL
  meta.updatedAt and device id, queue-before-meta preserved so a failed push
  cannot lose the stamp. The same pass fixed the pull watermark: it no longer
  anchors on the last page of a multi-page read, and a missing serverNow keeps
  the previous server anchor instead of forcing a full re-pull.

- (2.5.12) The connect flow no longer loses a pending challenge token. Starting a
  challenge, opening the wizard and switching between Local and Cloud used to
  drop or re-adopt the token out from under the user: the lists link fell back to
  the site home after Start, the Local/Cloud control ignored an open wizard, an
  async username detection could steal the caret mid-typing, overlapping loads
  applied out of order and reverted a saved toggle, the challenge box never
  retracted when the server reported nothing pending, and a second account's
  pending challenge was silently swallowed. Each now behaves: the pending
  username and its exact expiry survive every refresh, the mode control reflects
  the open wizard, the caret only moves when detection actually wrote the field,
  loads are generation-sequenced so stale responses are dropped instead of
  reverting a toggle, the challenge box retracts whenever the server has nothing
  pending (and never touches a hand-edited token), a pending challenge for a
  DIFFERENT account is surfaced rather than adopted, and cancel stops the
  in-flight relay instead of letting it finish behind the user.

- (2.5.12) A partial export now says so. Ratings without a timestamp were
  silently omitted from the exported file while the page reported plain success;
  the export now leads with applied and skipped counts and raises a loud
  partial-export warning whenever timestamp-less ratings were dropped, and the
  import result distinguishes "older or invalid" from a plain skip.

- (2.5.12) The page can no longer reach the extension's storage through the
  content-script bridge. bridge-main.js exposed storageGet/storageSet/Remove and
  the whole capture surface to any script on the page, which could read the
  device-keypair fallback, the device records, the session, the settings and the
  pending challenge token, and write arbitrary keys. Storage ops are now
  harness-only on BOTH halves - the real backloggd.com site gets a read-only
  surface, and handleBridgeRequest refuses them anyway, so a page writing the raw
  data-qs-req-* channel cannot reach them either - and the writable keys are
  whitelisted to the bgd_qs_stars_ / bgd_qs_log_ capture keys, scoped to the
  current account once known. The bridge protocol is versioned (proto 2): a
  mismatch or a legacy peer fails with an explicit error instead of answering
  blind, responses are validated on both request id and operation, and
  storageSet/storageRemove now resolve a real boolean from
  chrome.storage.lastError instead of undefined.

- (2.5.12) The background router now gates privileged message types on the
  sender: every privileged type requires an extension-page sender, and content
  scripts are allowlisted to the three they actually use (session, profile read,
  status), so a page-driven message can no longer reach device binding, settings
  writes or the sync engine. The signed-request canonical also no longer depends
  on the caller supplying the origin - canonicalRequest appends the effective
  server origin itself, so an origin-less caller signs the same bytes the server
  verifies - and getKeypair is single-flight (concurrent callers share one
  in-flight generation instead of racing two keypairs) with its adopted fallback
  JWK imported non-extractable.

- (2.5.12) The V2 client now stays out of the signed-in user's own profile for
  the right reason. Previously any page whose identity had not hydrated yet was
  treated as foreign and painted server values over the own profile's V1 rows,
  flipping the foreign sort on for our own games. ownSurface now requires a
  POSITIVE foreign signal - a known page user that differs from a known self, or
  a signed-out page - and a separate confirmedOwnSurface skips the server read
  entirely, so the own profile is never fetched, never published and never
  double-painted. clampQuarter also rejects anything snapping below 0.5 instead
  of rendering a quarter the site cannot show, and the style observer ignores
  tooltips so a hover can no longer trigger a repaint loop.

- (2.5.11) The rating filter now hides games on OTHER people's pages too. The
  quarter filter page (/u/<user>/games/<tab>/by/<sort>/rating:N/) hid
  non-matching cards at quarter precision on the signed-in user's own page but
  did nothing elsewhere: the whole filter refine was gated on the own-profile
  collection scope, so on a foreign page no game was ever hidden - the user
  caught it live. The foreign page now resolves the same intent and hides the
  same set: exact quarters come from the V2 client's published show-others map
  (the source the foreign sort branch already reads), rows without an exact
  value fall back to the server-rendered value exactly like the own path falls
  back from storage, the column's game id resolves from the foreign card's own
  [game_id] attribute, a map landing after the first refine re-runs the filter
  through the publish event, and the cache key carries the map version so a
  refreshed map re-applies. The plain rating-page visit (no ?qs) keeps the
  bin's lower quarter exactly like the own page.

- (2.5.11) The Personal Ratings quarter histogram's lowest column no longer
  leaves a hole of empty space beside the 0.5 bar. The column holds one real
  quarter - the 0.25 slot is never a rating - but its dead half-slot still
  reserved a whole half-column of width, so the 0.5-1.0 span (three quarters:
  0.5, 0.75, 1.0) rendered as three bars with open space between the first two
  for no reason; the user caught it by eye on the live page. The lowest column
  now shrinks to half a column (qs-half-col, flex-grow 0.5 against the other
  columns' 1): its single 0.5 bar fills that whole half-slot at exactly the
  same pixel width as every other quarter bar, flush at the chart's left edge,
  the dead slot collapses to zero width, and 0.5 / 0.75 / 1.0 read as three
  contiguous bars with the normal seams between them. Own page and other users'
  pages share the geometry; the toggle-off undo restores the full column; the
  V1 and profile suites assert the half-width column, the equal bar widths in
  real pixels and the collapsed dead slot.

- (2.5.10) The Personal Ratings quarter histogram's hover colour now follows
  the pointer anywhere in a column, matching stock. The site lights a bar from
  the column hover - any y within the graph at that bar's x - but the quarter
  treatment had keyed the hover colour to each painted bar's own :hover, so a
  short bar stayed dark until the mouse was physically over the bar rectangle
  instead of anywhere in its column; the user caught it against stock on the
  live page. The full-height column anchor now drives the highlight from its
  existing mousemove (a qs-hover class on the bar under the pointer's x half),
  cleared on mouseleave, on the own page and on other users' pages alike; the
  V1 suite asserts the any-y hitbox lights the correct bar on each half.

- (2.5.10) The lowest histogram column now shows a single flush-left 0.5 bar
  instead of a half-width bar with a dead empty slot beside it. The column holds
  only one real quarter - the 0.25 slot is never a rating - so the 0.5 bar sits
  half-width flush at the column's left edge like stock's first bar and the dead
  slot collapses to zero width. Previously the dead slot left empty space to the
  left of the bar and lit on hover beside the 0.5, reading the column as two
  bars; the user caught both on the live page. The own page and other users'
  pages share the geometry, and the profile suite asserts the single flush-left
  bar in real pixels.

- (2.5.8) The Personal Ratings quarter histogram's lowest column no longer
  reads as a double-width bar. The 2.5.7 split kept the 0.5 column's single
  bar at the native full width while every other column's bars were half the
  column, so the first bar was twice as wide as the rest on screen - the user
  caught it by eye on the live page. The lowest column now uses the same
  half-column geometry as every other column: its dead 0.25 left slot stays a
  visible empty stub and the 0.5 bar sits half-width on the right half, the
  same width as every other bar, on the own page and on other users' pages
  alike; the profile suite asserts the uniform geometry in real pixels.

- (2.5.7) The Personal Ratings quarter histogram now shows twenty bars instead
  of ten. The site's bars are absolutely positioned at the full column width,
  so the two quarter bars of each column stacked on top of each other and every
  column read as a single bar on screen - the user caught it by eye on the live
  page. The left quarter now paints on the left half of the column and the
  right quarter on the right half (the lowest column keeps its single
  full-width 0.5 bar), on the own page and on other users' pages alike, and the
  profile suite asserts the split geometry in real pixels so it cannot regress
  silently again.

- (2.5.3) Half-star ratings on another user's "when added" collection view now
  show their exact hover tooltip too. The 2.5.2 card patch wrote its ownership
  mark only when the exact value differed from the site's floored data-rating,
  so a card landing exactly on a half star (0.5, 1.0, ...) never got marked and
  its tooltip kept the site's raw percentage fill instead of the pixel-exact
  quarter geometry every other surface gets. The mark is now written
  unconditionally - the own-profile card patch's long-standing contract - so the
  tooltip gate pixel-exacts half-star cards too. The gate is hardened to check
  the marked value against the synced map and the live attribute before
  painting, and the show-others undo now validates the preserved value and
  always clears both attributes - including for rows the site hydrates under an
  already-patched card - so a spoofed, tampered or stale attribute can never
  become the card's rating or survive a toggle-off.

- (2.5.3) Toggling show-others off now also invalidates an in-flight profile
  read: the response that was already on its way when the flip landed is
  dropped instead of re-painting the page the user just cleaned (and
  re-publishing the sort authority). An open rating tooltip now follows its
  reference card instead of keeping a stale clip width until the next hover:
  exact quarter after a re-patch, the site's percentage look after the undo,
  exact again after toggle-on.

- (2.5.2) Another user's quarter stars now show on the "when added" view of
  their collection too. That view - the collection default, and the one sort
  whose screen kept showing the site's floored values - renders rated cards
  WITHOUT the static star row the other sorts carry: the rating display is the
  card's data-rating attribute alone, which the site turns into the hover
  tooltip's star fill. The extension now patches that attribute to the exact
  quarter value on the site's own 0-10 scale (preserving the server-rendered
  value first, same contract the own-profile card patch has used since v1.9),
  so the site's own tooltip code paints the quarter precision - zero added UI,
  zero geometry of our own, and the tooltip fill is pixel-exact like every
  other surface. A site re-render that overwrites the attribute back to the
  floor is re-patched immediately, and the show-others toggle restores the
  server value exactly.

- (2.5.1) Another user's collection sort now leaves the site's own order
  untouched when the page has no exact values to work with. The 2.5.0 fallback
  re-ranked every column by server values even when the synced map carried no
  exact value for any visible row - a share-off target (its read shapes
  ok:true with zero ratings), a failed read, or a map with no overlap with the
  page - which wrote inline order styles on another user's page for no benefit
  and could scramble the site order if the sort-direction heuristic ever
  misread. Now the foreign sort branch only re-ranks when at least one visible
  row resolves to an exact value in the published map; otherwise it clears any
  order it left and the site's tiebreak and unrated placement stand. The
  server value is also recorded on each row before the first paint
  (data-qs-server-rating, the same contract V1 uses on cards), so the
  server-value fallback and the sort cache key never depend on a clip width
  the paint had already overwritten in pixels. The re-paint observer only
  fires for clips added inside a real rating row (stray tippy/modal clones
  no longer trigger the full pass), and the page-user decode now lives in one
  shared, charset-validated decoder used by both the sort and the client.
  The sort's post-publish refresh is now a first-class isolated-world event
  instead of a call through the debug hook, the published map is a copy the
  paint path can never be corrupted through, the sort re-validates every
  fetched value before trusting it, and the show-others toggle now takes
  effect on an open foreign page immediately: the paint is undone to the
  exact server widths, the sort order clears, and toggling back on re-reads,
  re-paints and re-ranks.

- (2.4.6) Another user's quarter stars also survive the site's node-rebuild
  pass. The 2.4.5 fix re-paints rows whose star clip was RESTYLED back to the
  server floor, but the site can also rebuild the clip element itself - a
  fresh .stars-top inserted with the server width already baked in, which
  fires no style event at all. The content script's child-list observer now
  treats an added clip layer as a re-paint trigger too, so both wipe shapes
  (restyled and replaced) are restored. Profile-suite ordering stamps moved
  to performance.now so a same-millisecond wipe + re-paint can no longer
  tie the ordering assertions.

- (2.4.5) Another user's quarter-star rating stays painted on the default
  "when added" profile sort. The site rewrites the rating rows in place a
  moment after they render (a hydration pass resets each star clip's inline
  width back to the server-floored percentage), which silently wiped the
  extension's paint while leaving other sorts untouched. The content script
  now watches style rewrites on the star clip layers and re-paints any row
  whose width is no longer one of its own px values, so a wiped quarter
  value (for example 0.75 rendered as the server floor of half a star) is
  restored immediately.

- (2.4.4) A bound install no longer shows a blank profile page when the
  signed read tier is unhealthy. A profile lookup that fails with a bad
  signature, clock skew, a device rate limit, or a network error (for
  example a stale server URL) now falls back to the anonymous read tier
  once, keeping the device binding — a transient failure must not force a
  reconnect. The service worker marks 404 lookups with notShared, and the
  content script logs every outcome (failed read, show-others off, no
  shared ratings) to the page console, so an empty profile is diagnosable
  instead of silent.

- (2.4.3) The options page puts spacing between the Authorized devices list
  and the "Disconnect this browser" button, which sat flush against the
  last device card.

- (2.4.2) The popup no longer shows the session line ("Syncing as ...",
  "Signed in as ... - connect to sync", "Signed out of Backloggd - sync
  paused") in Local mode: nothing syncs there, so saying "Syncing as" next
  to the Local-only status line was contradictory. The session line is a
  Cloud-mode feature; Local keeps the plain status line.

- (2.4.1) In Cloud mode the popup now offers the connect flow when you are
  signed in as an account that has no device binding, instead of showing the
  connected view of another account's binding ("Connected as ...") with no
  way forward. The wizard opens straight on the signed-in account's name.
  A pending challenge still keeps the main view until you click Cloud (2.3.1
  no-hijack rule). Legacy installs whose session is unknown keep the old
  behavior.

- (2.3.3) The options page no longer shows the "Connect this browser" block
  (heading, explainer and username row) while this browser is already bound;
  the status tiles and Authorized devices list are the whole story then.
  Disconnecting brings the block back. A stale pending challenge from the
  popup is no longer adopted into the page while bound.

- (2.3.2) The "Open your lists on Backloggd" link on the token step no longer
  points at the dead global /lists/new page (that URL does not exist; list
  creation lives behind the profile name dropdown). With a known username it
  still opens your lists page; without one it now opens the Backloggd home
  page instead.

- (2.3.1) The popup opens on the mode you have selected: a stored pending
  challenge no longer reopens the connect wizard on its own. Clicking Cloud
  picks the challenge back up at the token step (same token, the automatic
  list check restarts), so mid-connect state survives close/reopen without
  hijacking the open.

- (2.2.3) The profile bio is now guaranteed to come back even when the
  connect flow is abandoned: if the popup dies after the token was written
  but before verify/restore (closed, crashed, browser quit), the autobind
  content script self-heals on the next Backloggd page load - it strips the
  marker once no live pending challenge matches it (popup records writes in
  `bgd_qs2_autobind_marker`, cleared on successful restore). A later write
  also replaces a stale marker line instead of stacking a second one, and a
  restore in a fresh tab strips exactly its own marker line. Backloggd pages
  never see the bio text: the original is kept in the tab's content script
  and only ever posted back to Backloggd.
- (2.2.2) Cloud verification now survives Backloggd's Anubis proof-of-work
  wall. Backloggd fronts all profile pages with it, so the server's profile
  fetch always received the challenge page (HTTP 200, no bio) and verify
  failed as `token_not_found` - misleading, since the token was in the bio
  all along. The fetcher now sends the worker's Anubis clearance cookie
  (`ANUBIS_COOKIE` secret, obtained by a browser solving the PoW) and, when a
  challenge page slips through (clearance missing or expired), verify returns
  a retryable `anubis_blocked` (503) instead of `token_not_found`, and the
  popup explains it. Note: the clearance lasts about 7 days; automatic
  renewal from the extension is a follow-up.
- (2.2.1) A reopened popup no longer shows Local selected above the connect
  wizard: while the wizard is the active surface (a resumed pending
  challenge), the Cloud side of the switch is highlighted, since the wizard
  is the Cloud flow. The switch only reflected `storageMode` before, which
  stays local until verify succeeds - the two disagreed on first open.
- (2.2.1) Flipping Local -> Cloud with a still-valid pending token now
  reuses it (the automatic flow retries the bio write with the same token)
  instead of discarding it and requesting a fresh challenge. The server
  rate-limits challenge issuance per hour, so every retry cycle used to
  burn that budget and could lock the user out entirely; only an expired
  (or missing, or different-username) token is replaced now.
- (2.2.1) Raw server error codes in the connect wizard are translated:
  `rate_limited` now reads as a friendly message with the wait time (the
  server puts `retryAfterSeconds` in the 429 body), and
  `challenges_outstanding` / `challenge_expired` explain themselves.

### Changed

- (2.5.15) The ratings export no longer narrows to the active account. Previously a bound
  install exported only the active account's stars and silently skipped every other scope,
  so a second account's ratings (the real account while a sandbox account is active, say)
  never made it into the backup file. The export now collects every account scope that has
  stars on this install - bound devices, lingering scopes and unscoped V1 entries - merged
  last-write-wins per game, regardless of which account is active.

- (2.5.14) The options-page export pre-check now soft-warns where the worker would still
  accept the file. Stars-0 tombstones (aggregated into one line) and missing envelope
  metadata - exportedAt, exportedBy, extensionVersion, which the importer never reads -
  come back as result.warnings and the import proceeds; hard failures remain for the
  structural rejects the worker also makes (non-JSON, wrong format or version, a non-array
  ratings list) plus three backup-hygiene checks the worker does not enforce - malformed
  records, duplicate gameIds and the 50000 cap, which the importer skips, applies
  last-write-wins and accepts uncapped respectively. The export the extension writes stays
  strict - createExport still throws on any warning - and the options page appends the
  warnings to the import result.

- (2.5.14) The fallback device key is isolated and surfaced. When IndexedDB exists but
  cannot persist a non-extractable CryptoKey, the fallback JWK now lives in a dedicated
  IndexedDB store instead of loose in chrome.storage.local; only when IndexedDB is absent
  entirely does it stay in chrome.storage.local. A legacy loose JWK is adopted and moved
  into the dedicated store, and the bound identity is still adopted on re-read, never
  regenerated. The options page shows a warning line whenever the key is in fallback mode,
  so the reduced assurance is visible rather than silent.

- (2.5.14) The dead 2.1-2.2 bio verify marker is removed. The service worker deletes a
  lingering bgd_qs2_autobind_marker key from storage once at startup - no button, no
  ongoing auto-strip - so the residue the deleted autobind path used to clean up is gone
  for good.

- (2.5.14) The sync state machine distinguishes a mode refresh from an operation
  completion. refreshMode still owns the engine lifecycle (reading settings, disabling
  or re-arming the pull alarm); a new refreshState re-derives state from the stored
  devices and session after a push, pull or revocation without re-reading settings or
  touching the alarm. Both share one derivation, and device revocation still clears the
  unbound state. Public behavior is unchanged for every caller.

- (2.5.13) The minimum rating is 0.5 everywhere. 0.25 stopped being a product
  value in v1.8.0 - the client already floors at 0.5 and never paints it - but
  the server, the sync push, the import path, the export validator and the D1
  CHECK constraint still accepted it, so a 0.25 pushed or imported through the
  API could be stored and never shown. Every floor is now 0.5: background import
  and sync validation, the worker's isValidStars, the options export pre-check,
  the V1 tooltip gate, the foreign-collection exact-value sort gate and the
  companion stub. A new D1 migration (0004) recreates the ratings table with
  the 0.5 CHECK; SQLite cannot alter a constraint, so it copies every row into
  the new shape and renames - no stored row was below 0.5, so nothing is lost.
  The histogram geometry is untouched: the lowest column's dead 0.25 slot stays
  a zero-width reservation, not a rating.

- (2.5.13) The dead autobind path is gone: content/v2-autobind.js, its
  programmatic injection (chrome.scripting) in the service worker, the
  qs2_injectAutobind router case, the onInstalled listener that refreshed every
  open tab, the scripting permission and the test mirror's re-add of the file.
  No production code had sent its messages since 2.3.0 - the popup connects
  through the list-title carrier and never writes the bio. The only behaviour
  lost: a bio marker abandoned by the 2.1-2.2 flow is no longer auto-stripped
  on the next page load. The V2 suite's abandoned-flow checks are retired.

- (2.5.12) v2-autobind.js is no longer injected by the manifest. The module had
  no production caller - commit d954c01 (2.3.0) deliberately removed the popup's
  bio write so the bio is never written by the popup - yet it still ran on every
  page. It is gated out of the static content-script array; the service worker
  still injects it programmatically for the legacy 2.1-2.2 marker self-heal, and
  the scripting permission stays for that. Its internals are fixed while it is
  kept: stale ownership on a bio-changed restore clears the saved bio and token,
  a memory-only refusal validates ownership against the bio, every Backloggd
  request goes through a 20s AbortController so "busy" cannot stick, the
  whole-HTML token self-check parses only the bio text and reports a tri-state
  result, writes and restores are serialized on a promise queue instead of
  rejecting, and an unknown username yields unverified rather than a bare
  success.

- (2.5.9) The options and popup identity screens now speak one vocabulary:
  the server identity is the "sync account", the site login is the
  "Backloggd session", and other local bindings are "remembered" accounts.
  The popup no longer claims "Connected as <X>" while the session line says
  signed out - the signed-out branch now reads "Sync paused - this browser
  syncs as <bound> when signed in" with the last pull time, and the
  remembered line lists only the OTHER accounts. The options device rows
  carry a "current sync key" badge instead of the "(this device)" suffix,
  every row can be revoked (the current row with its own confirm), the
  connect block becomes "Connect <session> as a second sync account" when
  the session names another account and stays visible in that state, and
  the status grid labels the binding "Sync account (this browser)".

- (2.2.1) Server: challenge rate caps raised from 5 to 20 per username-hour
  and from 10 to 30 per IP-hour. The old per-username cap interacted with
  the client's retry-on-every-Cloud-click behavior to lock real users out
  for an hour after a handful of attempts. Abuse shape is unchanged: the
  3-outstanding cap with oldest-eviction and the hourly verification
  cleanup still bound the cost.
- (2.2.0) The extension is renamed to **Quarterloggd** everywhere user-visible:
  manifest name and toolbar title, popup and options pages, docs, and the
  server package description. Identifiers, storage keys, the export format
  (`bgd-qs-ratings`), the `BQDQS-` token prefix, and the `qs-sync` worker name
  are unchanged, so existing local data, exports, and sync keep working.

- (2.1.3) The automatic connect now writes the bio through the site's real
  save path - the settings form never submits natively; the page's JS PATCHes
  `/users/<id>/profile/` (id from the save button's `user_id` attribute) with
  an `X-CSRF-Token` header. Direct form POSTs to `/settings` answer 404,
  which made every automatic attempt fail with `post_failed`. The classic
  form replay remains as the fallback, and failure reasons carry the HTTP
  status (e.g. `post_failed; HTTP 404`).
- (2.1.3) The options page now hides the "Share my ratings" row entirely in
  local mode (matching the popup) instead of showing a disabled checkbox.
- (2.1.2) In local mode the options page's disabled "Share my ratings"
  checkbox now renders unchecked (locked off) instead of keeping its stored
  checkmark (which read as locked on); the stored preference is restored
  when sync is selected again.
- (2.1.1) A failed automatic connect no longer traps the wizard on the manual
  token step: the failure reason stays visible there, and a fresh Cloud click
  always retries the automatic flow (a stale pending token is discarded and
  startChallenge replaces it).
- (2.1.1) Tabs opened before an extension reload keep running the previous
  version's content scripts, which made the automatic connect fail with "no
  site tab". The service worker now (re)injects the current autobind script
  into open tabs on install/update and before every automatic write
  (`chrome.scripting`, new `scripting` permission + explicit backloggd.com
  host permission); the script is inert outside backloggd.com and on repeat
  injections.

### Added

- Two-reader Cloud connect (2.3.0): the popup's token step now runs the check by itself. Read A
  pre-polls Backloggd's Anubis-free turbo list search
  (`/search/results.turbo_stream?query=<token>&type=lists`) - no cookies, no credentials - and
  verifies with the list-title carrier as soon as a public list titled with the token shows up.
  When the direct read is bot-blocked, Read B relays: the extension solves the worker-issued
  Anubis proof-of-work challenge locally (pure-JS sha256) and the worker redeems it and fetches in
  one invocation. The bio carrier stays available as a manual fallback (it now takes over from the
  automatic check on demand); the popup itself never writes or reads the bio - no cookies or
  passwords leave the browser, only signed API calls. Server: /v1/verify-pow/begin|complete with
  atomic challenge spend, a challenge-page parser, and D1 migration 0003 (pow columns on
  verify_challenges).
- Automatic Cloud connect (2.1.0): clicking Cloud with a Backloggd tab open detects the signed-in
  username, starts the challenge, writes the one-time token into the profile bio through the site's
  own settings form, verifies, and restores the original bio - no manual paste. A manual wizard
  remains as the fallback (and takes over automatically when the automatic write fails); the token
  never leaves the extension and the original bio text is kept only in the page's content script
  memory.
- Cloud sync (opt-in): exact ratings back up through the companion API at
  `https://qs-sync.qs-sync.workers.dev`; the toolbar popup has a Local/Cloud switch (Local is
  the default and performs no server writes). Edits queue per game, drain 2 s after an edit,
  and pulls run on a 5-minute alarm with backoff (1 s to 5 min) and a durable retry alarm.
- Device identity: the service worker generates an ECDSA P-256 keypair and keeps the private
  key as a non-extractable CryptoKey in its own IndexedDB. A one-time `BQDQS-XXXXXXXX` token
  pasted on the public Backloggd profile binds the device; the token is 40 bits, single use,
  15-minute TTL. Platforms without CryptoKey storage fall back to an extractable JWK in
  extension storage, flagged in the options page.
- Shared-ratings display: on `/u/<username>/` pages, other Quarterloggd users' exact ratings
  are painted into the existing star rows (read-only, no added site UI), behind the
  "Show others' ratings" option (default on).
- Full options page: storage mode, share/show toggles, connect wizard, sync status, the
  authorized-device list with Revoke, disconnect, and JSON export/import (export/import works
  in every mode).
- Release packaging: `dev/package-release.js` assembles a versioned folder under `release/`
  from the shipping files, validates every manifest/HTML reference and `node --check`s each
  shipped JS file, and zips it when PowerShell's Compress-Archive is available.

### Changed

- V1 local storage stays the display source of truth; V2 adds its own `bgd_qs2_*` namespace
  alongside the existing `bgd_qs_stars_*` keys, so V1 ratings keep working untouched.
- One-time V1-to-V2 storage migration on first sync-mode enable for a bound account (flag
  `bgd_qs2_migrated_<acct>`): a full server pull runs first; games the server knows adopt the
  server record (server wins), while local-only values are kept, stamped with a fresh
  timestamp and queued for push. Later sync toggles never re-run it.
- The default server URL is the production Worker,
  `https://qs-sync.qs-sync.workers.dev` (`http://localhost:8787` remains the local dev origin
  in the manifest host permissions).
- Removals sync as tombstones (`stars: 0`) rather than deletions, so a clear cannot
  resurrect from another device; the queue is capped at 5000 pending games and never drops
  entries.

### Security

- No credentials stored: no Backloggd password, cookie or session token is collected or
  sent; the server keeps only the username, public device keys, ratings, and short-lived
  challenge/nonce/rate-limit rows.
- Signed requests: every request except the challenge and the anonymous read carries
  `X-QS-Device`, `X-QS-Timestamp`, `X-QS-Nonce` and `X-QS-Signature` (ECDSA P-256 over
  method, path, body hash, timestamp, nonce and device id), with a 5-minute clock window,
  replay-protected nonces and per-device rate limits.
- One-time tokens: challenges are bound to `(username, public key)`, consumed atomically on
  verify, and used rows are purged; a copied token is useless without the private key.
- Share-off visibility: with sharing off, the read endpoint returns a 404-shaped empty
  answer to everyone except the owner's signed devices - the same shape as unknown or
  unverified users, so it does not reveal that an account exists.
- Device revocation (`DELETE /v1/devices/{deviceId}`) takes effect on the next request; a
  revoked device clears its binding and degrades to anonymous reads.

### Development

- V2 unit tests: `node test/v2-unit/run.js` (identity, store, sync, router) with a fake
  `chrome.storage` and WebCrypto; `node --test test/v2-unit/export-core.test.js` for the
  export format.
- Server tests: `npm test` in `server/` (`node --test` unit tests plus vitest route,
  security and CORS tests against wrangler/D1).
- Packaging: `node dev/package-release.js` (version read from `manifest.json`, never
  hardcoded).
