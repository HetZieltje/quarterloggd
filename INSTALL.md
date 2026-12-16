# Install and use Quarterloggd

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

## Choose where ratings are saved

Click the toolbar icon or open **Full settings**.

- **Just on this computer** keeps ratings local. They are not sent to the server.
- **Synced to the server** syncs ratings across your computers. Set up sync first.

The settings page also lets you choose whether to share your ratings and whether to show
other players' ratings. Sharing is available only when ratings are synced.

The popup and settings page show **Turn off sync** when sync is set up. This keeps local
ratings on this computer.

## Set up sync

1. In the popup or settings page, enter your Backloggd username and choose **Get a code**.
2. On Backloggd, create a public list whose title is exactly the code. Keep the list
   public until the check passes; you can delete it afterwards.
3. The popup checks for the list automatically. On the settings page, press **Check**.
   If it is not visible yet, wait a moment and try again.
4. If you cannot use a public list, the popup offers **Use a public profile text instead**.
   Put the code somewhere public on your profile, then choose **Check profile text**.

The code works once and expires after 15 minutes. The setup screens use the word “code”;
the server protocol uses “token”.

The following codes are diagnostic references; the app shows a plain-language message
in its attention area instead of displaying these codes:

| Error | Meaning | What to do |
|---|---|---|
| `expired_token` / `challenge_expired` | The code is older than 15 minutes. | Get a new code. |
| `token_used` | The code was already used. | Get a new code. |
| `token_not_found` | The public list or profile text does not show the code for that username. | Check that it is public and the username is right, then try again. |
| `username_changed` | The profile resolves to a different display name. | Check the username. |
| `retry_later` | The Backloggd profile could not be checked. The code is still available. | Try again later. |
| `rate_limited` / `challenges_outstanding` | Too many setup attempts were made. | Wait, then try again. |
| `invalid_username` | Only letters, digits, `_` and `-`, up to 32 characters. | Fix the username. |
| `invalid_signature` | The server no longer recognises this computer. | Reload the extension or set up sync for this computer again. |
| `queue_full` | Too many changes are waiting to sync. Ratings remain saved here. | Leave sync on; changes will sync when the server catches up. |

## Accounts and computers

Open **Full settings** in the popup (or `chrome://extensions` -> Details -> Extension
options).

- **Your accounts** holds saved ratings and backup controls.
- **Advanced > Computers** lists computers that sync an account. Remove a computer to
  stop it syncing that account; its local ratings stay on that computer.
- **Turn off sync** keeps local ratings but stops this computer syncing.
- **Delete everything from the server** removes the server account and its ratings; the
  local copy on this computer stays.
- **Download backup** and **Restore from a file** work in every storage mode.

## Troubleshooting

- **Not syncing yet**: this computer is not set up for sync. Choose **Synced to the
  server**, then set up sync, or choose **Just on this computer**.
- **Changes waiting to sync**: edits are waiting to be sent. They are sent 2 seconds
  after an edit and retried with backoff (1 second to 5 minutes). A high count may mean
  the server is unavailable or entries are being rejected. The limit is 5,000 pending
  games; entries are not dropped.
- **Server unreachable**: Last error shows the failure; the extension backs off and
  retries, and profile pages simply look native meanwhile. Default server:
  `https://qs-sync.qs-sync.workers.dev`.
