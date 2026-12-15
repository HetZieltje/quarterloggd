# Quarterloggd

Quarterloggd is a Manifest V3 browser extension for [backloggd.com](https://backloggd.com). It replaces the site's native half-star rating widget with a quarter-star version (0.5 to 5.0 in 0.25 steps) on game pages, search results and the log modal. Backloggd itself only keeps floored/half values, so the extension stores the exact quarter in `chrome.storage.local` and, optionally, syncs it through a Cloudflare Worker so Quarterloggd users can see each other's ratings.

## Features

- **Quarter-star rating UI** (`content/own-profile.js`, `content/quarter-stars.css`): mirrors the native widget's glyph, font, size and colors, previews on hover in quarter steps, and commits values from 0.5 to 5.0.
- **Local storage by default**: exact ratings live in `chrome.storage.local` and are restored on reload. Local mode contacts no server.
- **Optional cloud sync** (`background/sync.js`): rating edits are queued, pushed after a 2 s debounce, retried with backoff, and pulled on a 5-minute alarm.
- **Device identity without credentials** (`background/identity.js`): the service worker generates an ECDSA P-256 keypair and signs sync requests. Connecting requires pasting a one-time token on your public Backloggd profile, not a password.
- **Other users' ratings** (`content/foreign.js`): on `/u/<username>/` pages, exact values are read from the server's read tier and painted into the existing star widgets, subject to each user's share flag.
- **Popup and options** (`popup.html`, `options.html`): Local/Cloud switch, share and show-others toggles, sync status, authorized devices with revoke, and JSON import/export with newest-wins merge per game.

## Install

See [INSTALL.md](INSTALL.md) for loading the unpacked extension, first steps, Cloud connection and troubleshooting.

## Privacy

See [PRIVACY.md](PRIVACY.md). In Cloud mode the sync server stores your quarter ratings under your Backloggd username plus your device's public key (and short-lived verification tokens); no account passwords, Backloggd cookies or session tokens are collected.

## Repository layout

- `content/` - on-page scripts and styles: the shared client entry point (`client.js`: surface detection + observer/Turbo router), the own-profile capture surface (`own-profile.js`), the foreign surfaces (`foreign.js`), MAIN-world bridge (`bridge-main.js`), shared geometry (`geometry.js`) and histogram (`histogram.js`).
- `background/` - MV3 service worker (`sw.js`) plus storage, sync engine and device identity modules.
- `options/` - styles for the options page and popup, and the export/import core (`export-core.js`).
- `icons/` - extension icons.
- `test/` - unit suite and release packaging.
- `server/` - Cloudflare Worker sync backend (D1 migrations, route handlers, vitest suite).
- `dev/` - build helpers: icon generation and release packaging.

Release builds are produced by `dev/package-release.js` into `release/v<version>/`, with the version read from `manifest.json`.

## Documentation

- `README.md` - this file: what the extension is, features, install, privacy, layout, development.
- `INSTALL.md` - loading the unpacked extension, first steps, Cloud connection, troubleshooting.
- `PRIVACY.md` - what sync stores and what never leaves the browser.
- `ARCHITECTURE.md` - the central-sync architecture and security model.
- `CHANGELOG.md` - the user-visible change log.

## Development

Unit suite (`test/unit/`, plain Node, no dependencies):

```powershell
node test/unit/run.js
```

Sync server, from `server/`:

```powershell
npm test          # unit tests (node --test) + route tests (vitest)
npm run dev       # wrangler dev
```

Package a release:

```powershell
node dev/package-release.js
```
