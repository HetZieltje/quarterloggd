# Install and use Backloggd Quarter Stars

## Install the unpacked extension

1. Open `chrome://extensions` in Brave or Chrome (`brave://extensions` shows the same page).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked**.
4. Select the repository root: the folder that contains `manifest.json`. Do not select
   `content/`, `background/`, or `test/`.
5. Optionally pin the extension from the toolbar's puzzle menu so the popup is one click
   away.

## First steps: rating a game with quarter stars

1. Open https://backloggd.com and go to a game page (search results and the log modal are
   upgraded too).
2. Hover the star widget: the preview moves in quarter steps.
3. Click to commit a value from 0.5 to 5.0 in 0.25 steps (for example 3.25).
4. Reload the page: the exact value is restored from local storage.

Backloggd itself only keeps floored/half values. The exact quarter is stored by the
extension in this browser and, in Cloud mode, on the sync server.

## The popup

Click the toolbar icon.

Local/Cloud switch:

- **Local** (default): ratings stay in this browser. Nothing of yours is uploaded and the
  server is not written to.
- **Cloud**: ratings are backed up to the sync server and can be shared with other
  Quarter Stars users. Cloud needs a connected account first.

Checkboxes:

- **Share my ratings**: only enabled in Cloud mode, default on. Off means other users see
  nothing for your profile; your own devices still see your data.
- **Show others' ratings**: default on. Whether you see other users' exact values on their
  profile pages (read-only lookups).

The popup also has **Disconnect this browser** (when connected) and **Full options**.

## Connect for Cloud sync

### Automatic (recommended)

1. Open https://backloggd.com in a tab and make sure you are logged in.
2. Click **Cloud** in the popup (or set Storage mode to "Sync with server" on the options
   page).
3. The popup detects your username from the tab and connects: it adds a one-time token
   to your profile bio, verifies it, turns on sync and puts your original bio back.
   Nothing has to be pasted by hand.
4. If the automatic step cannot reach the tab or the profile form, the popup falls back
   to the manual steps below with the same token (or click **Connect manually instead**).

### Manual fallback

1. Click **Cloud** and, if the username field is empty, enter your Backloggd username,
   then click **Start**.
2. Copy the one-time token (format `BQDQS-XXXXXXXX`).
3. Paste it anywhere public on your profile - bio, a status, or a public review. The
   popup links to https://backloggd.com/settings (the profile edit page).
4. Leave it visible and click **Verify and connect**.
5. Delete the token from your profile afterwards.

The token is single use and expires 15 minutes after it is created. After a successful
verify the extension stores the binding (user id, username, device id, server URL) and
signs its requests with this device's key.

What can fail (the popup shows the server's error code):

| Error | Meaning | What to do |
|---|---|---|
| `expired_token` / `challenge_expired` | The token is older than 15 minutes. | Start a new challenge. |
| `token_used` | The token was already consumed. | Start a new challenge. |
| `token_not_found` | The token was not found on the public profile under that username: not pasted, not public, wrong username, or pasted on someone else's profile. | Check the token is visible and the username is right, then Verify again. |
| `username_changed` | The profile resolves to a different display name. | Re-check the username. |
| `retry_later` | The Backloggd profile fetch failed or was blocked. The challenge is not consumed. | Try again later. |
| `rate_limited` / `challenges_outstanding` | Too many challenge requests. | Wait for the window to pass. |
| `invalid_username` | Only letters, digits, `_` and `-`, up to 32 characters. | Fix the username. |

## Sharing semantics

- **Share my ratings** (default on): when on, anyone can read your ratings through the
  read tier by looking up your username. When off, the read endpoint returns a
  404-shaped empty answer (`{ratings: [], cursor: null, more: false}`) to everyone except
  your own signed devices.
- **Show others' ratings** (default on): controls only what you fetch. Off means no
  profile lookups from this browser.
- Both toggles are in the popup and in the full options page (Storage & privacy card).
  The share checkbox is disabled outside Cloud mode.

## Managing devices (full options page)

Open **Full options** in the popup (or `chrome://extensions` -> Details -> Extension
options).

- **Sync account** shows Bound user, Last pull, Last error and Queue depth.
- **Authorized devices** lists every device bound to the account (short id, last seen).
  **Revoke** any other device; that device has to reconnect.
- **Disconnect this browser** unbinds this browser and best-effort revokes the device
  server-side. Local ratings survive - they are not deleted.
- **Export / import** JSON works in every storage mode.

## Troubleshooting

- **"Not connected" (options page) or the connect wizard in the popup**: no device is
  bound. Connect under Cloud, or stay in Local.
- **401 after revoking elsewhere**: the server answers `revoked_device` or
  `unknown_device`. The extension clears the stale binding, stops retrying and falls back
  to anonymous reads. Reconnect to sync again.
- **Queue depth > 0**: edits are waiting to upload. The queue drains 2 s after an edit and
  retries with backoff (1 s to 5 min). A permanently high depth means the server is
  unreachable, rate-limited, or entries are being rejected. The queue is capped at 5000
  pending games and never drops entries (`queue_full`).
- **Server unreachable**: Last error shows the failure; the extension backs off and
  retries, and profile pages simply look like plain V1 meanwhile. Default server:
  `https://qs-sync.qs-sync.workers.dev`.
