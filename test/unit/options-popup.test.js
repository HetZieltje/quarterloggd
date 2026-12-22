// DOM/event wiring for the REAL options.js and popup.js.
//
// options/export-core.js parsing internals and the background router are
// already covered (export-core.test.js / picker.test.js); here the pages'
// IIFEs are booted in a vm against the fake DOM in dom.js and driven like a
// user: clicks, changes, Enter keys, file picks. Assertions are on what the
// user sees (tiles, picker visibility, result lines, the download) and on
// the exact messages sent to the service worker -- not on page internals.
//
// Run standalone (no run.js edit needed to try it):
//   node -e "require('./test/unit/options-popup.test.js'); require('./test/unit/harness.js').run()"
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('./harness.js');
const dom = require('./dom.js');

const ROOT = path.join(__dirname, '..', '..');
function script(rel) {
  return { filename: rel, source: fs.readFileSync(path.join(ROOT, rel), 'utf8') };
}
const OPTIONS_SRC = script('options.js');
const POPUP_SRC = script('popup.js');
const EXPORT_SRC = script('options/export-core.js');
const FLOW_SRC = script('options/connect-flow.js');
const ERRORS_SRC = script('options/error-copy.js');
const DEBUG_SRC = script('background/debug.js');
const CONNECT_SRC = script('background/connect.js');

const flush = dom.flush;
const callsOf = dom.callsOfType;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Messages are built in the vm realm, so their prototypes differ from the
// host's; compare through a JSON round-trip instead of deepStrictEqual.
function assertDeep(actual, expected) {
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected);
}

/* --------------------------------------------------------------- fixtures */

function optionsSpec() {
  const hidden = { className: 'hidden' };
  return {
    'ext-version': {},
    // Markup-only ids (headings/labels): no script queries them, but the spec
    // mirrors the page so the id-parity test can catch drift.
    'ratings-title': {},
    'connect-title': {},
    'others-title': {},
    'accounts-title': {},
    'advanced-title': {},
    'storage-mode-label': {},
    'challenge-code-line': {},
    'choice-local': { tag: 'button' },
    'choice-sync': { tag: 'button' },
    'show-others': { tag: 'input', type: 'checkbox', checked: true },
    'share-ratings': { tag: 'input', type: 'checkbox', checked: true },
    'share-row': {},
    'settings-result': Object.assign({}, hidden),
    'verbose-debug': { tag: 'input', type: 'checkbox' },
    'status-connected': { text: 'Not syncing yet.' },
    'status-synced': {},
    'attention': {},
    'sync-actions': Object.assign({}, hidden),
    'sync-result': Object.assign({}, hidden),
    'copy-debug': { tag: 'button' },
    'copy-debug-row': Object.assign({}, hidden),
    'debug-result': {},
    'status-user': { text: '-' },
    'status-pull': { text: '-' },
    'status-error': { text: '-' },
    'status-queue': { text: '-' },
    'key-storage-warning': Object.assign({}, hidden),
    'username-input': { tag: 'input' },
    'start-challenge': { tag: 'button' },
    'connect-card': Object.assign({}, hidden),
    'setup-steps': {},
    'setup-hint': {},
    'challenge-box': Object.assign({}, hidden),
    'challenge-token-display': {},
    'challenge-expiry': {},
    'challenge-token': { tag: 'input' },
    'verify-challenge': { tag: 'button' },
    'connect-result': Object.assign({}, hidden),
    'device-list': { tag: 'ul' },
    'computer-name-result': Object.assign({}, hidden),
    'disconnect': Object.assign({ tag: 'button', text: 'Turn off sync' }, hidden),
    'refresh-status': { tag: 'button', text: 'Check sync status' },
    'export-button': { tag: 'button', text: 'Download backup' },
    'import-input': { tag: 'input', type: 'file' },
    'backup-result': Object.assign({}, hidden),
    'account-list': {},
    'account-result': Object.assign({}, hidden),
    'delete-all-local': { tag: 'button' },
    'delete-all-accounts': { tag: 'button' },
    'delete-cloud': { tag: 'button' },
    'claim-box': Object.assign({}, hidden),
    'claim-new-account': { tag: 'input', type: 'checkbox' },
    'claim-confirm': { tag: 'button', disabled: true },
    'export-accounts': Object.assign({}, hidden),
    'export-accounts-rows': {},
    'export-pick-hint': {},
    'export-confirm': { tag: 'button' },
    'import-accounts': Object.assign({}, hidden),
    'import-accounts-rows': {},
    'import-pick-hint': {},
    'import-confirm': { tag: 'button' },
    'busy-status': {},
  };
}

function popupSpec() {
  const hidden = { className: 'hidden' };
  return {
    'pp-version': { text: '?' },
    'pp-mode-local': { tag: 'button' },
    'pp-mode-cloud': { tag: 'button' },
    'pp-cloud-tip': {},
    'pp-msg': Object.assign({}, hidden),
    'pp-main': Object.assign({}, hidden),
    'pp-status': {},
    'pp-status-sub': Object.assign({}, hidden),
    'pp-actions': Object.assign({}, hidden),
    'pp-check-status': { tag: 'button' },
    'pp-last-error': Object.assign({}, hidden),
    'pp-session': Object.assign({}, hidden),
    'pp-session-remembered': Object.assign({}, hidden),
    'pp-cleanup': Object.assign({}, hidden),
    'pp-cleanup-text': {},
    'pp-cleanup-link': { tag: 'a', href: 'https://backloggd.com/settings' },
    'pp-cleanup-delete': Object.assign({ tag: 'button', text: 'Delete list' }, hidden),
    'pp-share-row': { tag: 'label' },
    'pp-share': { tag: 'input', type: 'checkbox', checked: true },
    'pp-show-others': { tag: 'input', type: 'checkbox', checked: true },
    'pp-disconnect': Object.assign({ tag: 'button', text: 'Turn off sync' }, hidden),
    'pp-wizard': Object.assign({}, hidden),
    'pp-step-user': {},
    'pp-step-token': Object.assign({}, hidden),
    'pp-auto-fail': Object.assign({}, hidden),
    'pp-connect-live': {},
    'pp-live-spinner': {},
    'pp-connect-status': { text: 'Checking Backloggd...' },
    'pp-username': { tag: 'input' },
    'pp-start': { tag: 'button' },
    'pp-open-site': Object.assign({ tag: 'button' }, hidden),
    'pp-newlist-link': { tag: 'a', href: 'https://backloggd.com/' },
    'pp-token': { tag: 'code' },
    'pp-code-line': {},
    'pp-copy': { tag: 'button' },
    'pp-retry': Object.assign({ tag: 'button' }, hidden),
    'pp-expiry': {},
    'pp-bio-fallback': {},
    'pp-profile-link': { tag: 'a', href: 'https://backloggd.com/settings' },
    'pp-verify-bio': { tag: 'button' },
    'pp-restart': { tag: 'button' },
    'pp-open-options': { tag: 'button' },
  };
}

// The fake DOM only mirrors the real pages if its id set equals the HTML's:
// a dead spec entry reads as coverage that does not exist, and a missing one
// silently nulls a queried element. Checked as a test so drift fails loudly.
test('the fake DOM specs match the real pages id for id', function () {
  function htmlIds(file) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const ids = [];
    const re = /\bid="([^"]+)"/g;
    let m;
    while ((m = re.exec(text)) !== null) ids.push(m[1]);
    return ids.sort();
  }
  assert.deepEqual(Object.keys(optionsSpec()).sort(), htmlIds('options.html'), 'options.html');
  assert.deepEqual(Object.keys(popupSpec()).sort(), htmlIds('popup.html'), 'popup.html');
});

function baseSettings(extra) {
  return Object.assign(
    { storageMode: 'local', showOthers: true, shareEnabled: true, verboseDebug: false }, extra || {});
}

function baseStatus(extra) {
  return Object.assign({
    boundUser: null, devices: [], lastPullAt: 0, lastError: null, queueDepth: 0, pending: null,
  }, extra || {});
}

// Scriptable service-worker answers. `fixtures` is read live on every call,
// so a test can mutate it between phases (e.g. status after a connect).
// `override(msg)` may return a response to win over the defaults, or
// undefined to fall through.
function bootOptions(opts) {
  const o = opts || {};
  const fixtures = o.fixtures || {};
  fixtures.settings = fixtures.settings || baseSettings();
  fixtures.status = fixtures.status || baseStatus();
  const handler = function (msg) {
    if (o.override) {
      const r = o.override(msg, fixtures);
      if (r !== undefined) return r;
    }
    switch (msg.type) {
      case 'qs2_getSettings': return { ok: true, settings: fixtures.settings };
      case 'qs2_getStatus':
      case 'qs2_checkSync': return fixtures.statusResponse || { ok: true, status: fixtures.status };
      case 'qs2_listExportScopes': return { ok: true, scopes: fixtures.exportScopes || [] };
      case 'qs2_setSettings': {
        if (fixtures.setSettingsResponse) return fixtures.setSettingsResponse;
        fixtures.settings = Object.assign({}, fixtures.settings, msg.patch);
        return { ok: true, settings: fixtures.settings };
      }
      case 'qs2_export': return fixtures.exportResponse || {
        ok: true,
        ratings: [{ gameId: '111', stars: 4, updatedAt: 1000 }],
      };
      case 'qs2_import': return fixtures.importResponse || { ok: true, imported: 0, groups: [] };
      case 'qs2_forgetScope': return fixtures.forgetScopeResponse || { ok: true, wiped: 0, dropped: 0 };
      case 'qs2_startChallenge': return fixtures.startResponse || {
        ok: true, challenge: { token: 'TOK-OPTS-1', expiresAt: Date.now() + 900000 },
      };
      case 'qs2_verify': return fixtures.verifyResponse || { ok: true, username: 'Alice' };
      case 'qs2_getDebugLog': return { ok: true, text: 'debug-line-1' };
      case 'qs2_previewCombine': return fixtures.previewResponse || {
        ok: true, plan: { counts: { games: 2 } },
      };
      case 'qs2_disconnect': return { ok: true };
      case 'qs2_revokeDevice': return { ok: true };
      case 'qs2_deleteAccountRatings': return fixtures.deleteAccountResponse || { ok: true, deleted: 0 };
      case 'qs2_deleteAllRatings': return fixtures.deleteAllResponse || { ok: true, deleted: 0 };
      case 'qs2_deleteCloudAccount': return fixtures.deleteCloudResponse || { ok: true };
      default: return { ok: false, error: 'unknown_type' };
    }
  };
  const made = dom.createDocument(optionsSpec());
  const chrome = dom.createFakeChrome(Object.assign(
    { handler: handler, manifestVersion: '2.0.0' }, o.chromeOptions || {}));
  const page = dom.bootPage(Object.assign({
    document: made.document,
    chrome: chrome,
    scripts: o.withoutExportCore
      ? [DEBUG_SRC, FLOW_SRC, ERRORS_SRC, OPTIONS_SRC]
      : [DEBUG_SRC, EXPORT_SRC, FLOW_SRC, ERRORS_SRC, OPTIONS_SRC],
  }, o.bootOptions || {}));
  return Object.assign({ els: made.els, document: made.document, chrome: chrome, fixtures: fixtures }, page);
}

function popupConnectedStatus(username, extra) {
  return baseStatus(Object.assign({
    boundUser: username,
    devices: [{ account: username, username: username, name: username, deviceId: 'dev-' + username }],
    session: { signedIn: true, username: username },
    activeAccount: username,
  }, extra || {}));
}

function bootPopup(opts) {
  const o = opts || {};
  const fixtures = o.fixtures || {};
  fixtures.settings = fixtures.settings || baseSettings();
  fixtures.status = fixtures.status || baseStatus();
  const handler = function (msg) {
    if (o.override) {
      const r = o.override(msg, fixtures);
      if (r !== undefined) return r;
    }
    switch (msg.type) {
      case 'qs2_getSettings': return fixtures.settingsResponse || { ok: true, settings: fixtures.settings };
      case 'qs2_getStatus': return fixtures.statusResponse || { ok: true, status: fixtures.status };
      case 'qs2_setSettings': {
        if (fixtures.setSettingsResponse) return fixtures.setSettingsResponse;
        fixtures.settings = Object.assign({}, fixtures.settings, msg.patch);
        return { ok: true, settings: fixtures.settings };
      }
      case 'qs2_startChallenge': {
        const res = fixtures.startResponse || {
          ok: true, challenge: { token: 'TOK123', expiresAt: Date.now() + 900000 },
        };
        // The real worker stores the challenge, so later getStatus calls
        // keep reporting it as pending (the popup adopts/clears from that).
        if (res.ok && res.challenge) {
          fixtures.status = Object.assign({}, fixtures.status, {
            pending: {
              token: res.challenge.token, username: msg.username,
              expiresAt: res.challenge.expiresAt,
            },
          });
        }
        return res;
      }
      case 'qs2_verify': {
        const v = typeof fixtures.verify === 'function' ? fixtures.verify(msg) : fixtures.verify;
        return v || { ok: false, error: 'token_not_found' };
      }
      case 'qs2_pollList': return { ok: true, visible: false };
      case 'qs2_disconnect': return fixtures.disconnectResponse || { ok: true };
      case 'qs2_getDebugLog': return { ok: true, text: 'popup-debug' };
      default: return { ok: false, error: 'unknown_type' };
    }
  };
  const made = dom.createDocument(popupSpec());
  const chrome = dom.createFakeChrome(Object.assign({
    handler: handler, manifestVersion: '2.0.0',
  }, o.chromeOptions || {}));
  const page = dom.bootPage(Object.assign({
    document: made.document,
    chrome: chrome,
    // popup.html loads background/connect.js too. Most tests run the degraded
    // branch (connectApi absent), which is a real product state; withConnect
    // boots the normal one.
    scripts: o.withConnect
      ? [CONNECT_SRC, FLOW_SRC, ERRORS_SRC, POPUP_SRC]
      : [FLOW_SRC, ERRORS_SRC, POPUP_SRC],
  }, o.bootOptions || {}));
  return Object.assign({ els: made.els, document: made.document, chrome: chrome, fixtures: fixtures }, page);
}

function pickerBoxes(container) {
  return container.querySelectorAll('input[type="checkbox"]');
}

function makeFile(name, text) {
  return { name: name, text: function () { return Promise.resolve(text); } };
}

function v1Text(ratings) {
  return JSON.stringify({
    format: 'bgd-qs-ratings', version: 1, exportedAt: 1000, exportedBy: 'Alice',
    extensionVersion: '2.0.0', ratings: ratings,
  });
}

function v2Text(groups) {
  return JSON.stringify({
    format: 'bgd-qs-ratings', version: 2, exportedAt: 1000, exportedBy: null,
    extensionVersion: '2.0.0',
    accounts: groups.map(function (g) {
      return { account: g.account, userId: null, publicId: null, ratings: g.ratings };
    }),
  });
}

/* ------------------------------------------------------------ options: boot */

test('options boot applies settings and status tiles (unbound)', async function () {
  const ctx = bootOptions({});
  await flush();
  const els = ctx.els;
  assert.equal(els['ext-version'].textContent, '2.0.0');
  assert.equal(els['choice-local'].getAttribute('aria-pressed'), 'true');
  assert.equal(els['show-others'].checked, true);
  // Local mode: the share row does not exist as a control.
  assert.equal(els['share-row'].classList.contains('hidden'), true);
  assert.equal(els['share-ratings'].disabled, false);
  assert.equal(els['share-ratings'].checked, false);
  assert.equal(els['status-connected'].textContent, 'Your ratings are saved on this computer.');
  assert.equal(els['status-user'].textContent, 'Not set up for sync');
  assert.equal(els['status-pull'].textContent, 'Never');
  assert.equal(els['status-error'].textContent, 'None');
  assert.equal(els['status-queue'].textContent, '0');
  // Local mode: no set-up card, no sync actions, no share switch.
  assert.equal(els['connect-card'].classList.contains('hidden'), true);
  assert.equal(els['sync-actions'].classList.contains('hidden'), true);
  assert.equal(els['disconnect'].classList.contains('hidden'), true);
  assert.equal(els['choice-local'].getAttribute('aria-pressed'), 'true');
  assert.equal(els['choice-sync'].getAttribute('aria-pressed'), 'false');
  assert.match(els['device-list'].textContent, /No computers set up for sync yet\./);
  assert.equal(els['account-list'].textContent, 'No accounts on this computer yet.');
  assert.equal(callsOf(ctx.chrome, 'qs2_getSettings').length, 1);
  assert.equal(callsOf(ctx.chrome, 'qs2_getStatus').length, 1);
});

test('options boot renders a connected account, attention line and key warning', async function () {
  const ctx = bootOptions({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync', shareEnabled: false }),
      status: baseStatus({
        boundUser: 'Alice', queueDepth: 3, lastError: 'boom_code',
        lastPullAt: Date.now() - 60000, keyStorage: 'storage-fallback',
        devices: [{ deviceId: 'devdeviceid1234', account: 'Alice', name: 'Alice', current: true, lastSeenAt: Date.now() - 60000 }],
      }),
    },
  });
  await flush();
  const els = ctx.els;
  assert.match(els['status-connected'].textContent, /^Synced\. Last updated .*ago$/);
  assert.match(els['status-synced'].textContent, /Last synced: .*ago/);
  assert.equal(els['status-user'].textContent, 'Alice');
  // An unknown code never prints raw: the plain fallback sentence replaces it.
  assert.equal(els['status-error'].textContent, 'Something went wrong. Check the troubleshooting log for details.');
  assert.doesNotMatch(els['status-error'].textContent, /boom_code/);
  assert.equal(els['status-error'].classList.contains('error-text'), true);
  assert.equal(els['status-queue'].textContent, '3');
  assert.equal(els['attention'].classList.contains('hidden'), false);
  assert.equal(els['attention'].textContent, 'Something went wrong. Check the troubleshooting log for details.');
  assert.doesNotMatch(els['attention'].textContent, /boom_code/);
  assert.equal(els['connect-card'].classList.contains('hidden'), true);
  assert.equal(els['sync-actions'].classList.contains('hidden'), false);
  assert.equal(els['disconnect'].classList.contains('hidden'), true);
  assert.equal(els['disconnect'].textContent, 'Turn off sync');
  assert.equal(els['key-storage-warning'].classList.contains('hidden'), true);
  assert.match(els['key-storage-warning'].textContent, /could not protect its sync setup as strongly/);
  // Sync mode exposes share again, with its stored preference.
  assert.equal(els['share-row'].classList.contains('hidden'), false);
  assert.equal(els['share-ratings'].disabled, false);
  assert.equal(els['share-ratings'].checked, false);
  // Computer row with its Remove control.
  assert.match(els['device-list'].textContent, /Alice/);
  const nameInput = els['device-list'].querySelector('.device-name-input');
  assert.ok(nameInput, 'the current computer name is typeable in place');
  assert.equal(nameInput.getAttribute('placeholder'), 'Name this computer');
  assert.equal(nameInput.value, '');
  assert.equal(els['device-list'].querySelector('.device-acct').textContent, 'Alice');
  assert.equal(els['device-list'].querySelectorAll('button').length, 1);
  assert.equal(els['device-list'].querySelectorAll('button')[0].textContent, 'Remove');
});

test('options active-account state: the bound account stays shown regardless of the browser session', async function () {
  const ctx = bootOptions({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: baseStatus({
        boundUser: 'Alice',
        devices: [{ deviceId: 'd1', account: 'Alice', name: 'Alice' }],
        session: { signedIn: true, username: 'Bob' },
        activeAccount: 'Alice',
      }),
    },
  });
  await flush();
  const els = ctx.els;
  // The rebuilt page keys everything off the binding, not the session:
  // Alice is still the account on this computer, and a connected page
  // never shows the set-up card.
  assert.equal(els['status-user'].textContent, 'Alice');
  assert.match(els['status-synced'].textContent, /Not synced yet/);
  assert.equal(els['connect-card'].classList.contains('hidden'), true);
  assert.equal(els['disconnect'].classList.contains('hidden'), true);
});

test('options signed-out session keeps the binding and its turn-off control', async function () {
  const ctx = bootOptions({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: baseStatus({
        boundUser: 'Alice',
        devices: [{ deviceId: 'd1', account: 'Alice', name: 'Alice' }],
        session: { signedIn: false, username: '' },
        activeAccount: 'Alice',
      }),
    },
  });
  await flush();
  assert.equal(ctx.els['status-user'].textContent, 'Alice');
  assert.equal(ctx.els['disconnect'].classList.contains('hidden'), true);
  assert.equal(ctx.els['sync-actions'].classList.contains('hidden'), false);
});

test('options getStatus failure keeps the last rendered lists', async function () {
  const ctx = bootOptions({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: baseStatus({
        boundUser: 'Alice',
        devices: [{ deviceId: 'dev1', account: 'Alice', name: 'Alice' }],
        scopes: [{ sid: 'Alice', usernameHint: 'Alice', deviceId: 'dev1', stars: 3, queuedLive: 0 }],
      }),
    },
  });
  await flush();
  const els = ctx.els;
  // The good status rendered the computer row and the account row.
  assert.match(els['device-list'].textContent, /Alice/);
  assert.match(els['account-list'].textContent, /Alice/);
  // A failing status check must not wipe them.
  ctx.fixtures.statusResponse = { ok: false, error: 'worker_down' };
  els['refresh-status'].click();
  await flush();
  assert.match(els['device-list'].textContent, /Alice/);
  assert.match(els['account-list'].textContent, /Alice/);
  // The refresh surfaces the problem without clearing the lists.
  assert.match(ctx.els['attention'].textContent, /could not finish checking your sync status/);
});

test('options Refresh button runs a real sync check and shows busy feedback', async function () {
  const ctx = bootOptions({});
  await flush();
  const btn = ctx.els['refresh-status'];
  const before = callsOf(ctx.chrome, 'qs2_checkSync').length;
  btn.click();
  // The button marks itself busy the instant it is clicked, before the check resolves.
  assert.equal(btn.getAttribute('aria-disabled'), 'true');
  assert.equal(btn.getAttribute('aria-busy'), 'true');
  assert.equal(btn.textContent, 'Checking\u2026');
  await flush();
  // The click asks the service worker for a real check, not a local re-read.
  assert.equal(callsOf(ctx.chrome, 'qs2_checkSync').length, before + 1);
  // Once the check resolves the button is restored and re-enabled.
  assert.equal(btn.getAttribute('aria-disabled'), 'false');
  assert.equal(btn.getAttribute('aria-busy'), 'false');
  assert.equal(btn.textContent, 'Check sync status');
  assert.equal(elsSyncResult(ctx), 'Sync status checked. Nothing new from the server.');
});

function elsSyncResult(ctx) { return ctx.els['sync-result'].textContent; }

/* -------------------------------------------------------- options: settings */

test('options storage choices and checkboxes save through qs2_setSettings', async function () {
  const ctx = bootOptions({});
  await flush();
  const els = ctx.els;
  els['choice-sync'].click();
  await flush();
  let patches = callsOf(ctx.chrome, 'qs2_setSettings').map((m) => m.patch);
  assertDeep(patches, [{ storageMode: 'sync' }]);
  // The rebuilt page saves silently: no result line on success.
  assert.equal(els['sync-result'].textContent, '');
  assert.equal(els['choice-sync'].getAttribute('aria-pressed'), 'true');
  assert.equal(els['choice-local'].getAttribute('aria-pressed'), 'false');
  // Unbound: the share switch stays hidden until sync is set up.
  assert.equal(els['share-row'].classList.contains('hidden'), true);
  assert.equal(els['connect-card'].classList.contains('hidden'), false);

  els['show-others'].checked = false;
  els['show-others'].fire('change');
  await flush();
  els['share-ratings'].checked = false;
  els['share-ratings'].fire('change');
  await flush();
  els['verbose-debug'].checked = true;
  els['verbose-debug'].fire('change');
  await flush();
  patches = callsOf(ctx.chrome, 'qs2_setSettings').map((m) => m.patch);
  assertDeep(patches[1], { showOthers: false });
  assertDeep(patches[2], { shareEnabled: false });
  assertDeep(patches[3], { verboseDebug: true });
});

test('options settings save failure shows the error and reloads the stored value', async function () {
  const ctx = bootOptions({
    fixtures: { setSettingsResponse: { ok: false, error: 'save_boom' } },
  });
  await flush();
  ctx.els['show-others'].checked = false;
  ctx.els['show-others'].fire('change');
  await flush();
  assert.equal(ctx.els['settings-result'].classList.contains('error'), true);
  assert.match(ctx.els['settings-result'].textContent, /could not be saved/);
  // The failed save reloads settings, so the control snaps back.
  assert.equal(ctx.els['show-others'].checked, true);
});

/* ---------------------------------------------------------- options: export */

test('options Export button downloads a Blob under the dated filename', async function () {
  const ctx = bootOptions({
    fixtures: {
      status: baseStatus({ boundUser: 'Alice' }),
      exportScopes: [
        { account: 'Alice', count: 2, usernameHint: 'Alice', hasDevice: true },
        { account: 'Bob', count: 1, usernameHint: 'Bob', hasDevice: false },
      ],
    },
  });
  await flush();
  const els = ctx.els;
  // The picker stays hidden until Download backup is pressed.
  assert.equal(els['export-accounts'].classList.contains('hidden'), true);
  els['export-button'].click();
  await flush();
  assert.equal(els['export-accounts'].classList.contains('hidden'), false);
  assert.equal(els['export-pick-hint'].textContent, 'You have 2 accounts. Choose which to include in the file.');
  const boxes = pickerBoxes(els['export-accounts-rows']);
  assert.equal(boxes.length, 2);
  assertDeep(boxes.map((b) => b.checked), [true, true]);
  assert.match(els['export-accounts-rows'].textContent, /Alice, 2 ratings/);
  assert.match(els['export-accounts-rows'].textContent, /Bob, 1 ratings/);
  assert.doesNotMatch(els['export-accounts-rows'].textContent, /—/);

  boxes[1].checked = false; // export Alice only
  els['export-confirm'].click();
  await flush();

  const sent = callsOf(ctx.chrome, 'qs2_export');
  assert.equal(sent.length, 1);
  assertDeep(sent[0].accounts, ['Alice']);

  assert.equal(ctx.url.created.length, 1);
  const blob = ctx.url.created[0].blob;
  assert.equal(blob.type, 'application/json');
  const data = JSON.parse(await blob.text());
  assert.equal(data.format, 'bgd-qs-ratings');
  assert.equal(data.exportedBy, 'Alice');
  assert.equal(data.ratings.length, 1);

  assert.equal(ctx.document.clickLog.length, 1);
  const click = ctx.document.clickLog[0];
  assert.equal(click.href, ctx.url.created[0].url);
  assert.match(click.download, /^bgd-qs-ratings-\d{4}-\d{2}-\d{2}\.json$/);
  assert.equal(els['backup-result'].textContent, 'Saved ' + click.download + ' with Alice.');
  assert.equal(els['backup-result'].classList.contains('ok'), true);
  assert.equal(els['export-accounts'].classList.contains('hidden'), true);
  assert.equal(els['export-button'].disabled, false);
  // The anchor is removed after the click.
  assert.equal(ctx.document.body.children.some((c) => c.tagName === 'A'), false);
});

test('options Export with no account selected, and a failed export, create no download', async function () {
  const ctx = bootOptions({
    fixtures: {
      exportScopes: [
        { account: 'Alice', count: 1, usernameHint: 'Alice', hasDevice: true },
        { account: 'Bob', count: 1, usernameHint: 'Bob', hasDevice: false },
      ],
    },
  });
  await flush();
  ctx.els['export-button'].click();
  await flush();
  assert.equal(ctx.els['export-accounts'].classList.contains('hidden'), false);
  const boxes = pickerBoxes(ctx.els['export-accounts-rows']);
  boxes.forEach((b) => { b.checked = false; b.fire('change'); });
  // Nothing ticked: the confirm is disabled and refuses to send.
  assert.equal(ctx.els['export-confirm'].disabled, true);
  ctx.els['export-confirm'].click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_export').length, 0);
  assert.equal(ctx.url.created.length, 0);
  assert.equal(ctx.els['export-accounts'].classList.contains('hidden'), false);

  boxes[0].checked = true;
  boxes[0].fire('change');
  assert.equal(ctx.els['export-confirm'].disabled, false);
  ctx.fixtures.exportResponse = { ok: false, error: 'export_boom' };
  ctx.els['export-confirm'].click();
  await flush();
  assert.equal(ctx.url.created.length, 0);
  assert.equal(ctx.document.clickLog.length, 0);
  // An unknown code reads as the plain fallback, never raw.
  assert.equal(ctx.els['backup-result'].textContent, 'Your ratings could not be saved.');
  assert.doesNotMatch(ctx.els['backup-result'].textContent, /export_boom/);
  assert.equal(ctx.els['backup-result'].classList.contains('error'), true);
  assert.equal(ctx.els['export-button'].disabled, false);
});

test('options Export without an account listing sends no accounts filter', async function () {
  const ctx = bootOptions({ fixtures: { exportScopes: [] } });
  await flush();
  assert.equal(ctx.els['export-accounts'].classList.contains('hidden'), true);
  ctx.els['export-button'].click();
  await flush();
  const sent = callsOf(ctx.chrome, 'qs2_export');
  assert.equal(sent.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(sent[0], 'accounts'), false);
  assert.equal(ctx.document.clickLog.length, 1);
});

/* ---------------------------------------------------------- options: import */

test('options single-group import auto-selects the only account', async function () {
  const ctx = bootOptions({
    fixtures: {
      importResponse: {
        ok: true, imported: 1, skipped: 1,
        groups: [{ account: 'Alice', linked: true }],
      },
    },
  });
  await flush();
  const text = v2Text([
    { account: 'Alice', ratings: [{ gameId: '111', stars: 4, updatedAt: 1000 }, { gameId: '112', stars: 3, updatedAt: 1000 }] },
  ]);
  ctx.els['import-input'].files = [makeFile('one.json', text)];
  ctx.els['import-input'].fire('change');
  await flush();
  const sent = callsOf(ctx.chrome, 'qs2_import');
  assert.equal(sent.length, 1);
  assertDeep(sent[0].accounts, [0]);
  assert.equal(sent[0].text, text);
  assert.equal(ctx.els['import-accounts'].classList.contains('hidden'), true);
  assert.equal(ctx.els['backup-result'].textContent, 'Restored Alice to this computer. 1 rating was not changed: already up to date on this computer, or the file record could not be read.');
  assert.equal(ctx.els['backup-result'].classList.contains('ok'), true);
  assert.equal(ctx.els['import-input'].value, '');
});

test('options single-group import without an account name has no double space', async function () {
  const ctx = bootOptions({
    fixtures: { importResponse: { ok: true, imported: 1, groups: [{ account: null, linked: false }] } },
  });
  await flush();
  const text = v2Text([{ account: null, ratings: [{ gameId: '111', stars: 4, updatedAt: 1000 }] }]);
  ctx.els['import-input'].files = [makeFile('anon.json', text)];
  ctx.els['import-input'].fire('change');
  await flush();
  assert.equal(ctx.els['backup-result'].textContent, 'Restored to this computer.');
  assert.doesNotMatch(ctx.els['backup-result'].textContent, /Restored  to/);
});

test('options multi-group import opens the picker and honours the selection', async function () {
  const ctx = bootOptions({
    fixtures: {
      importResponse: {
        ok: true, imported: 1,
        groups: [{ account: 'Bob', linked: false }],
      },
    },
  });
  await flush();
  const text = v2Text([
    { account: 'Alice', ratings: [{ gameId: '111', stars: 4, updatedAt: 1000 }, { gameId: '112', stars: 3, updatedAt: 1000 }] },
    { account: 'Bob', ratings: [{ gameId: '113', stars: 5, updatedAt: 1000 }] },
  ]);
  ctx.els['import-input'].files = [makeFile('multi.json', text)];
  ctx.els['import-input'].fire('change');
  await flush();
  // Picker first: nothing is sent until the user confirms.
  assert.equal(callsOf(ctx.chrome, 'qs2_import').length, 0);
  assert.equal(ctx.els['import-accounts'].classList.contains('hidden'), false);
  assert.equal(ctx.els['import-pick-hint'].textContent, 'This file has 2 accounts. Choose which to restore to this computer.');
  assert.equal(ctx.els['backup-result'].textContent, '');
  const boxes = pickerBoxes(ctx.els['import-accounts-rows']);
  assert.equal(boxes.length, 2);
  assertDeep(boxes.map((b) => b.checked), [true, true]);
  assert.match(ctx.els['import-accounts-rows'].textContent, /Alice, 2 ratings in the file/);
  assert.match(ctx.els['import-accounts-rows'].textContent, /Bob, 1 ratings in the file/);

  boxes[0].checked = false; // Bob only
  boxes[0].fire('change');
  ctx.els['import-confirm'].click();
  await flush();
  const sent = callsOf(ctx.chrome, 'qs2_import');
  assert.equal(sent.length, 1);
  assertDeep(sent[0].accounts, [1]);
  assert.equal(ctx.els['import-accounts'].classList.contains('hidden'), true);
  assert.equal(ctx.els['backup-result'].textContent, 'Restored Bob to this computer.');
});

test('options import picker with nothing selected refuses to send', async function () {
  const ctx = bootOptions({});
  await flush();
  const text = v2Text([
    { account: 'Alice', ratings: [{ gameId: '111', stars: 4, updatedAt: 1000 }] },
    { account: 'Bob', ratings: [{ gameId: '112', stars: 3, updatedAt: 1000 }] },
  ]);
  ctx.els['import-input'].files = [makeFile('multi.json', text)];
  ctx.els['import-input'].fire('change');
  await flush();
  pickerBoxes(ctx.els['import-accounts-rows']).forEach((b) => { b.checked = false; b.fire('change'); });
  assert.equal(ctx.els['import-confirm'].disabled, true);
  ctx.els['import-confirm'].click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_import').length, 0);
  assert.equal(ctx.els['backup-result'].textContent, '');
  assert.equal(ctx.els['import-accounts'].classList.contains('hidden'), false);
});

test('options import rejects an invalid file and an unreadable file', async function () {
  const ctx = bootOptions({});
  await flush();
  ctx.els['import-input'].files = [makeFile('bad.json', 'not json')];
  ctx.els['import-input'].fire('change');
  await flush();
  assert.equal(ctx.els['backup-result'].textContent, 'That file could not be read. Choose a Quarterloggd backup file and try again.');
  assert.equal(ctx.els['backup-result'].classList.contains('error'), true);
  assert.equal(callsOf(ctx.chrome, 'qs2_import').length, 0);

  // A wrong format reads as invalid_format, a malformed record as invalid_import.
  ctx.els['import-input'].files = [makeFile('wrong.json', JSON.stringify({ format: 'other', version: 1, ratings: [] }))];
  ctx.els['import-input'].fire('change');
  await flush();
  assert.equal(ctx.els['backup-result'].textContent, 'That file is not a Quarterloggd backup. Choose another file and try again.');
  assert.equal(callsOf(ctx.chrome, 'qs2_import').length, 0);

  ctx.els['import-input'].files = [makeFile('bad-record.json', v1Text([{ gameId: 'abc', stars: 4, updatedAt: 1000 }]))];
  ctx.els['import-input'].fire('change');
  await flush();
  assert.equal(ctx.els['backup-result'].textContent, 'That file could not be restored. Choose a Quarterloggd backup file and try again.');
  assert.equal(callsOf(ctx.chrome, 'qs2_import').length, 0);

  ctx.els['import-input'].files = [{
    name: 'nope.json',
    text: function () { return Promise.reject(new Error('read_fail')); },
  }];
  ctx.els['import-input'].fire('change');
  await flush();
  assert.equal(ctx.els['backup-result'].textContent, 'Could not read the file.');
  assert.doesNotMatch(ctx.els['backup-result'].textContent, /read_fail/);
  assert.equal(callsOf(ctx.chrome, 'qs2_import').length, 0);
});

test('options import failure from the worker is shown and clears the input', async function () {
  const ctx = bootOptions({
    fixtures: { importResponse: { ok: false, error: 'import_boom' } },
  });
  await flush();
  ctx.els['import-input'].files = [makeFile('one.json', v1Text([{ gameId: '111', stars: 4, updatedAt: 1000 }]))];
  ctx.els['import-input'].fire('change');
  await flush();
  assert.equal(ctx.els['backup-result'].textContent, 'That file could not be restored.');
  assert.doesNotMatch(ctx.els['backup-result'].textContent, /import_boom/);
  assert.equal(ctx.els['backup-result'].classList.contains('error'), true);
  assert.equal(ctx.els['import-input'].value, '');
  assert.equal(ctx.els['import-accounts'].classList.contains('hidden'), true);
});

/* --------------------------------------------------------- options: connect */

test('options connect: invalid username errors, valid start shows the challenge, verify list carrier', async function () {
  const ctx = bootOptions({});
  await flush();
  const els = ctx.els;
  els['username-input'].value = 'bad name!';
  els['start-challenge'].click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_startChallenge').length, 0);
  assert.equal(els['connect-result'].classList.contains('error'), true);
  assert.match(els['connect-result'].textContent, /Valid Backloggd username|username/i);

  els['username-input'].value = 'Alice';
  els['start-challenge'].click();
  await flush();
  assertDeep(callsOf(ctx.chrome, 'qs2_startChallenge').map((m) => m.username), ['Alice']);
  assert.equal(els['challenge-box'].classList.contains('hidden'), false);
  assert.equal(els['challenge-token-display'].textContent, 'TOK-OPTS-1');
  assert.equal(els['challenge-token'].value, 'TOK-OPTS-1');
  assert.match(els['challenge-expiry'].textContent, /This code expires .*\(single use\)/);
  assert.doesNotMatch(els['challenge-expiry'].textContent, /Token/);
  assert.match(els['connect-result'].textContent, /Code created\. Create a public list with this code as its title, then press Check\./);

  els['verify-challenge'].click();
  await flush();
  const verify = callsOf(ctx.chrome, 'qs2_verify');
  assert.equal(verify.length, 1);
  assert.equal(verify[0].token, 'TOK-OPTS-1');
  assert.equal(verify[0].carrier, 'list_title');
  assert.equal(els['connect-result'].textContent, 'Sync is on for Alice. You can delete the list now.');
  assert.equal(els['challenge-box'].classList.contains('hidden'), true);
  assert.equal(els['challenge-token'].value, '');
});

test('options verify retry keeps the list carrier', async function () {
  const ctx = bootOptions({
    override: function (msg) {
      if (msg.type === 'qs2_verify') {
        return { ok: false, error: 'token_not_found' };
      }
      return undefined;
    },
  });
  await flush();
  ctx.els['username-input'].value = 'Alice';
  ctx.els['start-challenge'].click();
  await flush();
  ctx.els['verify-challenge'].click();
  await flush();
  const verify = callsOf(ctx.chrome, 'qs2_verify');
  assert.equal(verify.length, 2);
  assert.equal(verify[0].carrier, 'list_title');
  assert.equal(verify[1].carrier, 'list_title');
  // The list is still not visible, so the banner keeps the token_not_found copy.
  assert.match(ctx.els['connect-result'].textContent, /cannot see a public list with this code as its title yet/);
});

test('options verify failure never overwrites the banner when a binding already exists', async function () {
  const ctx = bootOptions({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: baseStatus({ boundUser: 'Alice', devices: [{ deviceId: 'd1', account: 'Alice', name: 'Alice', current: true }] }),
      verifyResponse: { ok: false, error: 'rate_limited' },
    },
  });
  await flush();
  const els = ctx.els;
  els['username-input'].value = 'Alice';
  els['start-challenge'].click();
  await flush();
  els['verify-challenge'].click();
  await flush();
  // The check failed, so the banner stays a failure even though a binding exists.
  assert.equal(els['connect-result'].classList.contains('error'), true);
  assert.doesNotMatch(els['connect-result'].textContent, /Sync is on/);
  assert.match(els['connect-result'].textContent, /limiting new codes/);
});

test('options verify blocked by Backloggd points to the popup', async function () {
  const ctx = bootOptions({
    fixtures: { verifyResponse: { ok: false, error: 'anubis_blocked' } },
  });
  await flush();
  const els = ctx.els;
  els['username-input'].value = 'Alice';
  els['start-challenge'].click();
  await flush();
  els['verify-challenge'].click();
  await flush();
  assert.equal(els['connect-result'].classList.contains('error'), true);
  assert.match(els['connect-result'].textContent, /Backloggd is blocking checks/);
  assert.match(els['connect-result'].textContent, /Finish the check in the Quarterloggd popup\./);
});

test('options pubkey_mismatch offers the new-account claim with the checkbox set', async function () {
  const ctx = bootOptions({
    fixtures: { verifyResponse: { ok: false, error: 'pubkey_mismatch' } },
  });
  await flush();
  const els = ctx.els;
  els['username-input'].value = 'Alice';
  els['start-challenge'].click();
  await flush();
  els['verify-challenge'].click();
  await flush();
  // The claim box opens ready to set up as a new account.
  assert.equal(els['claim-box'].classList.contains('hidden'), false);
  assert.equal(els['claim-new-account'].checked, true);
  assert.equal(els['claim-confirm'].disabled, false);
});

test('options Enter in the username / token fields starts and verifies', async function () {
  const ctx = bootOptions({});
  await flush();
  ctx.els['username-input'].value = 'Alice';
  ctx.els['username-input'].fire('keydown', { key: 'Enter' });
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_startChallenge').length, 1);
  ctx.els['challenge-token'].fire('keydown', { key: 'Enter' });
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_verify').length, 1);
});

/* ------------------------------------------- options: disconnect / revoke */

test('options disconnect and device revoke are confirm-gated', async function () {
  let answer = false;
  const ctx = bootOptions({
    fixtures: {
      status: baseStatus({
        boundUser: 'Alice',
        devices: [{ deviceId: 'dev1234567890', account: 'Alice', name: 'Alice', current: true }],
        scopes: [{ sid: 'Alice', usernameHint: 'Alice', deviceId: 'dev1234567890', stars: 3, queuedLive: 0 }],
      }),
    },
    bootOptions: { confirm: function () { return answer; } },
    override: function (msg, fixtures) {
      if (msg.type === 'qs2_revokeDevice') fixtures.status = Object.assign({}, fixtures.status, { devices: [] });
      return undefined;
    },
  });
  await flush();
  ctx.els['disconnect'].click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_disconnect').length, 0);

  const revoke = ctx.els['device-list'].querySelectorAll('button')[0];
  assert.equal(revoke.textContent, 'Remove');
  revoke.click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_revokeDevice').length, 0);

  answer = true;
  revoke.click();
  await flush();
  const revokes = callsOf(ctx.chrome, 'qs2_revokeDevice');
  assert.equal(revokes.length, 1);
  assertDeep(
    { deviceId: revokes[0].deviceId, account: revokes[0].account },
    { deviceId: 'dev1234567890', account: 'Alice' });
  // Success clears the attention line and the reloaded list has no row.
  assert.equal(ctx.els['attention'].textContent, '');
  assert.match(ctx.els['device-list'].textContent, /No computers set up for sync yet\./);

  ctx.els['disconnect'].click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_disconnect').length, 1);
  assert.equal(ctx.els['choice-local'].getAttribute('aria-pressed'), 'true');
  assert.equal(ctx.els['sync-result'].textContent, '');
  assert.match(ctx.els['account-list'].textContent, /3 ratings/);
});

test('options covers the busy announcer, computer rename, debug row and debug result', async function () {
  let busyAtSend = '';
  const ctx = bootOptions({
    fixtures: {
      status: baseStatus({
        boundUser: 'Alice',
        devices: [{ deviceId: 'dev1234567890', account: 'Alice', name: 'Alice', current: true }],
      }),
    },
    override: function (msg) {
      if (msg.type === 'qs2_startChallenge') busyAtSend = ctx.els['busy-status'].textContent;
      if (msg.type === 'qs2_setDeviceName') return { ok: true };
      return undefined;
    },
  });
  await flush();
  const els = ctx.els;

  // busy-status is the aria-live announcer for in-flight work.
  els['username-input'].value = 'Alice';
  els['start-challenge'].click();
  await flush();
  assert.equal(busyAtSend, 'Getting a code.');
  assert.equal(els['busy-status'].textContent, '', 'the announcement clears when the work settles');

  // computer-name-result reports the rename result.
  const nameInput = els['device-list'].querySelector('input.device-name-input');
  assert.ok(nameInput, 'the self machine row offers a name field');
  nameInput.value = 'Studio PC';
  nameInput.fire('change');
  await flush();
  assert.equal(els['computer-name-result'].textContent, 'This computer is now named Studio PC.');

  // copy-debug-row follows the verbose switch; copy-debug reports into debug-result.
  assert.equal(els['copy-debug-row'].classList.contains('hidden'), true);
  els['verbose-debug'].checked = true;
  els['verbose-debug'].fire('change');
  await flush();
  assert.equal(els['copy-debug-row'].classList.contains('hidden'), false);
  els['copy-debug'].click();
  await flush();
  assert.equal(els['debug-result'].textContent, 'Copied the troubleshooting log.');
});

test('options account rows: Remove this account drops the account here without a revoke', async function () {
  let answer = false;
  const ctx = bootOptions({
    fixtures: {
      status: baseStatus({
        boundUser: 'Alice',
        devices: [{ deviceId: 'dev1234567890', account: 'Alice', name: 'Alice', current: true }],
        scopes: [
          { sid: 'Alice', usernameHint: 'Alice', deviceId: 'dev1234567890', stars: 3, queuedLive: 0 },
          { sid: 'Bob', usernameHint: 'Bob', deviceId: null, stars: 1, queuedLive: 0 },
        ],
      }),
    },
    bootOptions: { confirm: function () { return answer; } },
    override: function (msg, fixtures) {
      if (msg.type === 'qs2_forgetScope') {
        fixtures.status = Object.assign({}, fixtures.status, {
          scopes: fixtures.status.scopes.filter((s) => s.sid !== msg.account),
        });
      }
      return undefined;
    },
  });
  await flush();
  const rows = ctx.els['account-list'].querySelectorAll('.acct-row');
  assert.equal(rows.length, 2);
  const aliceBtns = rows[0].querySelectorAll('button');
  const bobBtns = rows[1].querySelectorAll('button');
  assert.equal(aliceBtns.length, 4);
  assert.equal(aliceBtns[0].textContent, 'Remove ratings');
  assert.equal(aliceBtns[1].textContent, 'Remove this account');
  assert.equal(bobBtns.length, 4);
  assert.equal(bobBtns[1].textContent, 'Remove this account');
  assert.match(rows[0].textContent, /3 ratings · syncing/);
  assert.match(rows[1].textContent, /1 ratings · not syncing/);

  aliceBtns[1].click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_forgetScope').length, 0);
  assert.equal(callsOf(ctx.chrome, 'qs2_revokeDevice').length, 0);
  answer = true;
  aliceBtns[1].click();
  await flush();
  const forgot = callsOf(ctx.chrome, 'qs2_forgetScope');
  assert.equal(forgot.length, 1);
  assert.equal(forgot[0].account, 'Alice');
  // Removing here is local only: no server revoke was sent.
  assert.equal(callsOf(ctx.chrome, 'qs2_revokeDevice').length, 0);
  assert.equal(ctx.els['account-list'].querySelectorAll('.acct-row').length, 1);
});

/* ---------------------------------------------------------- options: delete */

test('options account rows: Remove this account drops an unbound account from this computer', async function () {
  let answer = false;
  const ctx = bootOptions({
    fixtures: {
      status: baseStatus({
        scopes: [
          { sid: 'Alice', usernameHint: 'Alice', deviceId: 'dev1234567890', stars: 3, queuedLive: 0 },
          { sid: 'Bob', usernameHint: 'Bob', deviceId: null, stars: 0, queuedLive: 0 },
        ],
      }),
    },
    bootOptions: { confirm: function () { return answer; } },
    override: function (msg, fixtures) {
      if (msg.type === 'qs2_forgetScope') {
        fixtures.status = Object.assign({}, fixtures.status, {
          scopes: fixtures.status.scopes.filter((s) => s.sid !== msg.account),
        });
      }
      return undefined;
    },
  });
  await flush();
  const rows = ctx.els['account-list'].querySelectorAll('.acct-row');
  assert.equal(rows.length, 2);
  const aliceBtns = rows[0].querySelectorAll('button');
  const bobBtns = rows[1].querySelectorAll('button');
  // Both rows carry the full action matrix, with Remove this account second.
  assert.equal(aliceBtns.length, 4);
  assert.equal(bobBtns.length, 4);
  assert.equal(bobBtns[1].textContent, 'Remove this account');
  assert.match(rows[1].textContent, /0 ratings · not syncing/);
  bobBtns[1].click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_forgetScope').length, 0);
  answer = true;
  bobBtns[1].click();
  await flush();
  const forgot = callsOf(ctx.chrome, 'qs2_forgetScope');
  assert.equal(forgot.length, 1);
  assert.equal(forgot[0].account, 'Bob');
  assert.equal(ctx.els['attention'].textContent, '');
  assert.equal(ctx.els['account-list'].querySelectorAll('.acct-row').length, 1);
});

test('options connect steps link straight to Backloggd in a new tab', function () {
  const fs = require('node:fs');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'options.html'), 'utf8');
  const links = html.match(/<a href="https:\/\/backloggd\.com" target="_blank" rel="noopener">/g) || [];
  // Both step lists carry the link plus the explicit new-tab line in the
  // connect box: three anchors, all opening a new tab with noopener.
  assert.ok(links.length >= 3, 'expected at least three backloggd.com anchors, got ' + links.length);
  assert.match(html, /Open Backloggd in a new tab/);
  // Rebuilt contract: binary states are pill switches (checkbox input kept),
  // the verbose-debug switch lives only here, and the storage choice reads
  // in plain language with no "back up" / em-dash wording.
  assert.match(html, /<span class="switch"><input type="checkbox" id="verbose-debug"><span class="track"><\/span><\/span>/);
  assert.match(html, /<span class="switch"><input type="checkbox" id="show-others" checked><span class="track"><\/span><\/span>/);
  assert.match(html, /Just on this computer/);
  assert.match(html, /Synced to the server/);
  assert.doesNotMatch(html, /back up/i);
  assert.doesNotMatch(html, /—/);
  const popupHtml = fs.readFileSync(path.join(__dirname, '..', '..', 'popup.html'), 'utf8');
  assert.match(popupHtml, /<span class="pp-switch"><input[^>]*id="pp-share"[^>]*><span class="pp-track"><\/span><\/span>/);
  assert.match(popupHtml, /<span class="pp-switch"><input[^>]*id="pp-show-others"[^>]*><span class="pp-track"><\/span><\/span>/);
  assert.doesNotMatch(popupHtml, /verbose-debug/);
  assert.doesNotMatch(popupHtml, /back up/i);
  assert.doesNotMatch(popupHtml, /—/);
});

// The static guard above only sees markup. Half the copy is built in JS, so
// scan the shared string maps and the rendered element text after interactions
// too: a new em dash or "back up" in a status line must fail like one in HTML.
function assertPlainCopy(label, text) {
  assert.doesNotMatch(String(text), /—/, label + ' uses an em dash');
  assert.doesNotMatch(String(text), /back up/i, label + ' uses "back up"');
}

function scanElementCopy(label, ctx) {
  Object.keys(ctx.els).forEach(function (id) {
    assertPlainCopy(label + ' #' + id, ctx.els[id].textContent);
  });
  assertPlainCopy(label + ' body', ctx.document.body.textContent);
}

test('dynamic copy carries no em dash or "back up" wording', async function () {
  const errors = require('../../options/error-copy.js');
  const flow = require('../../options/connect-flow.js');
  function walk(label, value) {
    if (typeof value === 'string') assertPlainCopy(label, value);
    else if (Array.isArray(value)) value.forEach(function (v, i) { walk(label + '[' + i + ']', v); });
    else if (value && typeof value === 'object') {
      Object.keys(value).forEach(function (k) { walk(label + '.' + k, value[k]); });
    }
  }
  walk('error-copy', errors.ERROR_MESSAGES);
  Object.keys(flow).forEach(function (k) { walk('connect-flow.' + k, flow[k]); });

  const opts = bootOptions({ fixtures: { status: baseStatus({ lastError: 'rate_limited' }) } });
  await flush();
  opts.els['verbose-debug'].checked = true;
  opts.els['verbose-debug'].fire('change');
  await flush();
  scanElementCopy('options', opts);

  const pop = bootPopup({ fixtures: { status: popupConnectedStatus('Alice', { lastError: 'rate_limited' }) } });
  await flush();
  scanElementCopy('popup', pop);
});

test('options explains the disconnect remove failure in plain language', async function () {
  const ctx = bootOptions({
    fixtures: { status: baseStatus({ boundUser: 'Alice', lastError: 'disconnect_revoke_failed' }) },
  });
  await flush();
  assert.match(ctx.els['attention'].textContent, /could not be removed from the sync account/);
  assert.doesNotMatch(ctx.els['attention'].textContent, /disconnect_revoke_failed/);
  assert.match(ctx.els['attention'].textContent, /turn off sync again/);
  assert.doesNotMatch(ctx.els['attention'].textContent, /browser|parked|reconnect/);
  assert.doesNotMatch(ctx.els['attention'].textContent, /retried automatically/);
});

test('options delete cloud account failure keeps binding and ratings; success clears the error', async function () {
  let answer = false;
  let response = { ok: false, error: 'delete_account_failed' };
  const ctx = bootOptions({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: baseStatus({
        boundUser: 'Alice',
        lastError: null,
        scopes: [{ sid: 'Alice', usernameHint: 'Alice', deviceId: 'dev1234567890', stars: 3, queuedLive: 0 }],
      }),
    },
    bootOptions: { confirm: function () { return answer; } },
    override: function (msg, fixtures) {
      if (msg.type === 'qs2_deleteCloudAccount') {
        if (response.ok) {
          fixtures.status = Object.assign({}, fixtures.status, { boundUser: null, lastError: null });
        } else {
          fixtures.status = Object.assign({}, fixtures.status, { lastError: 'delete_account_failed' });
        }
        return response;
      }
      return undefined;
    },
  });
  await flush();
  answer = false;
  ctx.els['delete-cloud'].click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_deleteCloudAccount').length, 0);

  answer = true;
  ctx.els['delete-cloud'].click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_deleteCloudAccount').length, 1);
  assert.match(ctx.els['attention'].textContent, /could not be deleted from the server/);
  assert.match(ctx.els['account-list'].textContent, /3 ratings/);

  response = { ok: true };
  ctx.els['delete-cloud'].click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_deleteCloudAccount').length, 2);
  assert.equal(ctx.els['attention'].textContent, '');
  assert.match(ctx.els['backup-result'].textContent, /Ratings on this computer stay/);
});

test('options per-account and global delete rows send the right messages', async function () {
  let answer = false;
  const ctx = bootOptions({
    fixtures: {
      status: baseStatus({
        boundUser: 'Alice',
        accountsWithData: [{ account: 'Alice', name: 'Alice', ratings: 2, queued: 1, bound: true }],
        scopes: [],
      }),
    },
    override: function (msg) {
      if (msg.type === 'qs2_deleteAccountRatings') return { ok: true, deleted: 2 };
      if (msg.type === 'qs2_deleteAllRatings') return { ok: true, deleted: 5 };
      return undefined;
    },
    bootOptions: { confirm: function () { return answer; } },
  });
  await flush();
  const els = ctx.els;
  const rows = els['account-list'].querySelectorAll('.acct-row');
  assert.equal(rows.length, 1);
  assert.match(rows[0].textContent, /Alice/);
  assert.match(rows[0].textContent, /2 ratings · syncing/);
  const del = rows[0].querySelectorAll('button')[0];
  assert.equal(del.textContent, 'Remove ratings');
  del.click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_deleteAccountRatings').length, 0);

  answer = true;
  del.click();
  await flush();
  assertDeep(callsOf(ctx.chrome, 'qs2_deleteAccountRatings').map((m) => m.account), ['Alice']);
  assert.equal(els['account-result'].textContent, 'Removed ratings for Alice from this computer.');

  els['delete-all-local'].click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_deleteAllRatings').length, 1);
  assert.equal(els['backup-result'].textContent, 'Removed all ratings from this computer. Ratings on the server stay.');
});

test('options without the export core disables export/import and says why', async function () {
  const ctx = bootOptions({ withoutExportCore: true });
  await flush();
  assert.equal(ctx.els['export-button'].disabled, true);
  assert.equal(ctx.els['import-input'].disabled, true);
  assert.match(ctx.els['backup-result'].textContent, /Backup download and restore are unavailable\. Reload the extension and try again\./);
});

/* ------------------------------------------------------------- popup: boot */

test('popup boot in local mode shows the local line and hides share', async function () {
  const ctx = bootPopup({});
  await flush();
  const els = ctx.els;
  assert.equal(els['pp-version'].textContent, '2.0.0');
  assert.equal(els['pp-mode-local'].classList.contains('on'), true);
  assert.equal(els['pp-mode-local'].getAttribute('aria-pressed'), 'true');
  assert.equal(els['pp-mode-cloud'].classList.contains('on'), false);
  assert.equal(els['pp-main'].classList.contains('hidden'), false);
  assert.equal(els['pp-wizard'].classList.contains('hidden'), true);
  assert.equal(els['pp-status'].textContent, 'Your ratings are saved on this computer.');
  assert.equal(els['pp-status-sub'].classList.contains('hidden'), true);
  assert.equal(els['pp-actions'].classList.contains('hidden'), true);
  assert.equal(els['pp-share-row'].classList.contains('hidden'), true);
  assert.equal(els['pp-share'].disabled, true);
  assert.equal(els['pp-show-others'].checked, true);
  assert.equal(els['pp-disconnect'].classList.contains('hidden'), true);
  assert.equal(els['pp-last-error'].classList.contains('hidden'), true);
});

test('popup boots the normal connect controller when background/connect.js is present', async function () {
  const ctx = bootPopup({ withConnect: true, fixtures: { verify: { ok: false, error: 'token_not_found' } } });
  await flush();
  assert.equal(typeof ctx.sandbox.QS2Connect, 'object');
  ctx.els['pp-username'].value = 'Alice';
  ctx.els['pp-start'].click();
  await flush(20);
  assert.equal(ctx.els['pp-step-token'].classList.contains('hidden'), false);
  assert.doesNotMatch(ctx.els['pp-auto-fail'].textContent, /Automatic checking is not available/);
});

test('popup boot in cloud mode names the syncing account and surfaces lastError', async function () {
  const ctx = bootPopup({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: popupConnectedStatus('Alice', { lastPullAt: Date.now() - 60000, lastError: 'rate_limited' }),
    },
  });
  await flush();
  const els = ctx.els;
  assert.match(els['pp-status'].textContent, /^Syncing as Alice\. Ratings last changed .*\.?$/);
  assert.equal(els['pp-status-sub'].textContent, '');
  assert.equal(els['pp-status-sub'].classList.contains('hidden'), true);
  assert.equal(els['pp-mode-cloud'].classList.contains('on'), true);
  assert.equal(els['pp-mode-cloud'].getAttribute('aria-pressed'), 'true');
  assert.equal(els['pp-share-row'].classList.contains('hidden'), false);
  assert.equal(els['pp-share'].disabled, false);
  assert.equal(els['pp-actions'].classList.contains('hidden'), false);
  assert.equal(els['pp-disconnect'].classList.contains('hidden'), false);
  assert.equal(els['pp-disconnect'].textContent, 'Turn off sync');
  assert.equal(els['pp-last-error'].classList.contains('hidden'), false);
  assert.equal(els['pp-last-error'].textContent, 'The server is asking us to slow down for a moment.');
});

test('popup signed-out session pauses sync and lists remembered accounts', async function () {
  const ctx = bootPopup({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: baseStatus({
        boundUser: 'Alice',
        devices: [
          { account: 'Alice', username: 'Alice', name: 'Alice', deviceId: 'd1' },
          { account: 'Bob', username: 'Bob', name: 'Bob', deviceId: 'd2' },
        ],
        session: { signedIn: false, username: '' },
        activeAccount: 'Alice',
      }),
    },
  });
  await flush();
  assert.equal(ctx.els['pp-status'].textContent, 'Not syncing yet.');
  assert.equal(ctx.els['pp-session'].textContent, 'Signed out of Backloggd. Sync is paused.');
  assert.equal(ctx.els['pp-session'].classList.contains('hidden'), false);
  assert.equal(ctx.els['pp-session-remembered'].textContent, 'Also saved on this computer: Bob');
  assert.equal(ctx.els['pp-session-remembered'].classList.contains('hidden'), false);
});

test('popup opens the wizard prefilled for a signed-in account with no binding', async function () {
  const ctx = bootPopup({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: baseStatus({
        boundUser: 'Alice',
        devices: [{ account: 'Alice', username: 'Alice', name: 'Alice', deviceId: 'd1' }],
        session: { signedIn: true, username: 'Bob' },
        activeAccount: 'Alice',
      }),
    },
  });
  await flush();
  const els = ctx.els;
  assert.equal(els['pp-wizard'].classList.contains('hidden'), false);
  assert.equal(els['pp-main'].classList.contains('hidden'), true);
  assert.equal(els['pp-mode-cloud'].classList.contains('on'), true);
  assert.equal(els['pp-username'].value, 'Bob');
  assert.equal(els['pp-step-user'].classList.contains('hidden'), false);
});

test('popup resumes a stored pending challenge on the token step', async function () {
  const ctx = bootPopup({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: baseStatus({
        pending: { token: 'RESUME1', username: 'Alice', expiresAt: Date.now() + 900000 },
      }),
      verify: { ok: false, error: 'token_not_found' },
    },
  });
  await flush();
  const els = ctx.els;
  assert.equal(els['pp-wizard'].classList.contains('hidden'), false);
  assert.equal(els['pp-step-token'].classList.contains('hidden'), false);
  assert.equal(els['pp-token'].textContent, 'RESUME1');
  assert.equal(els['pp-newlist-link'].href, 'https://backloggd.com/u/Alice/lists');
  const verify = callsOf(ctx.chrome, 'qs2_verify');
  assert.equal(verify.length, 1);
  assert.equal(verify[0].token, 'RESUME1');
  assert.equal(verify[0].carrier, 'list_title');
  assert.equal(els['pp-auto-fail'].textContent, 'The server cannot see a public list with this code as its title yet. Check that the list is public and the title matches the code exactly, then try again.');
  assert.equal(els['pp-retry'].classList.contains('hidden'), false);
  assert.match(els['pp-expiry'].textContent, /^This code expires .*\(single use\)\.$/);
});

test('popup boot survives settings/status failures and renders defaults', async function () {
  const ctx = bootPopup({
    fixtures: {
      settingsResponse: { ok: false, error: 'worker_down' },
      statusResponse: { ok: false, error: 'worker_down' },
    },
  });
  await flush();
  assert.equal(ctx.els['pp-version'].textContent, '2.0.0');
  assert.equal(ctx.els['pp-status'].textContent, 'Your ratings are saved on this computer.');
  assert.equal(ctx.els['pp-main'].classList.contains('hidden'), false);
});

/* ------------------------------------------------------------- popup: modes */

test('popup mode buttons switch storage mode for a connected account', async function () {
  const ctx = bootPopup({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: popupConnectedStatus('Alice'),
    },
  });
  await flush();
  ctx.els['pp-mode-local'].click();
  await flush();
  let patches = callsOf(ctx.chrome, 'qs2_setSettings').map((m) => m.patch);
  assertDeep(patches[patches.length - 1], { storageMode: 'local' });
  assert.equal(ctx.els['pp-msg'].textContent, '');
  assert.equal(ctx.els['pp-msg'].classList.contains('hidden'), true);
  assert.equal(ctx.els['pp-status'].textContent, 'Your ratings are saved on this computer.');
  assert.equal(ctx.els['pp-status-sub'].textContent, 'Signed up as Alice. Sync is off.');
  assert.equal(ctx.els['pp-mode-local'].classList.contains('on'), true);

  ctx.els['pp-mode-cloud'].click();
  await flush();
  patches = callsOf(ctx.chrome, 'qs2_setSettings').map((m) => m.patch);
  assertDeep(patches[patches.length - 1], { storageMode: 'sync' });
  assert.equal(ctx.els['pp-msg'].textContent, '');
  assert.equal(ctx.els['pp-msg'].classList.contains('hidden'), true);
  assert.equal(ctx.els['pp-status'].textContent, 'Syncing as Alice. Synced.');
  assert.equal(ctx.els['pp-status-sub'].textContent, '');
  assert.equal(ctx.els['pp-wizard'].classList.contains('hidden'), true);
});

test('popup Cloud click for an unbound account opens the wizard; Local leaves it', async function () {
  const ctx = bootPopup({});
  await flush();
  ctx.els['pp-mode-cloud'].click();
  await flush();
  assert.equal(ctx.els['pp-wizard'].classList.contains('hidden'), false);
  assert.equal(ctx.els['pp-main'].classList.contains('hidden'), true);
  assert.equal(ctx.els['pp-step-user'].classList.contains('hidden'), false);
  assert.equal(ctx.els['pp-step-token'].classList.contains('hidden'), true);
  assert.equal(ctx.els['pp-mode-cloud'].classList.contains('on'), true);

  ctx.els['pp-mode-local'].click();
  await flush();
  assert.equal(ctx.els['pp-main'].classList.contains('hidden'), false);
  assert.equal(ctx.els['pp-wizard'].classList.contains('hidden'), true);
  assert.equal(
    callsOf(ctx.chrome, 'qs2_setSettings').some((m) => m.patch.storageMode === 'local'), true);
});

/* ---------------------------------------------------------- popup: connect */

async function drivePopupToTokenFailure(ctx) {
  ctx.els['pp-mode-cloud'].click();
  await flush();
  ctx.els['pp-username'].value = 'Alice';
  ctx.els['pp-start'].click();
  await flush(20);
}

test('popup start challenge: invalid username errors, valid shows token step and auto-fails visibly', async function () {
  const ctx = bootPopup({ fixtures: { verify: { ok: false, error: 'token_not_found' } } });
  await flush();
  ctx.els['pp-mode-cloud'].click();
  await flush();
  ctx.els['pp-username'].value = 'bad name!';
  ctx.els['pp-start'].click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_startChallenge').length, 0);
  assert.equal(ctx.els['pp-msg'].classList.contains('error'), true);
  assert.equal(ctx.els['pp-msg'].textContent, 'Type your Backloggd username. Use letters, numbers, underscore or hyphen.');

  ctx.els['pp-username'].value = 'Alice';
  ctx.els['pp-start'].click();
  await flush(20);
  const els = ctx.els;
  assert.equal(callsOf(ctx.chrome, 'qs2_startChallenge')[0].username, 'Alice');
  assert.equal(els['pp-step-token'].classList.contains('hidden'), false);
  assert.equal(els['pp-step-user'].classList.contains('hidden'), true);
  assert.equal(els['pp-token'].textContent, 'TOK123');
  assert.match(els['pp-expiry'].textContent, /^This code expires .*\(single use\)\.$/);
  assert.equal(els['pp-newlist-link'].href, 'https://backloggd.com/u/Alice/lists');
  assert.equal(els['pp-copy'].disabled, false);
  // The automatic list check ran once and its failure is the visible state.
  const verify = callsOf(ctx.chrome, 'qs2_verify');
  assert.equal(verify.length, 1);
  assert.equal(verify[0].token, 'TOK123');
  assert.equal(verify[0].carrier, 'list_title');
  assert.equal(els['pp-auto-fail'].classList.contains('hidden'), false);
  assert.match(els['pp-auto-fail'].textContent, /cannot see a public list with this code as its title yet/);
  assert.equal(els['pp-retry'].classList.contains('hidden'), false);
  assert.equal(els['pp-connect-status'].textContent, 'The check stopped. Press Check to try again.');
});

test('popup Retry after a failed list check connects, cleans up and turns sync on', async function () {
  const ctx = bootPopup({ fixtures: { verify: { ok: false, error: 'token_not_found' } } });
  await drivePopupToTokenFailure(ctx);
  assert.equal(ctx.els['pp-retry'].classList.contains('hidden'), false);

  ctx.fixtures.verify = { ok: true, username: 'Alice' };
  ctx.fixtures.status = popupConnectedStatus('Alice');
  ctx.els['pp-retry'].click();
  await flush(24);
  const els = ctx.els;
  assert.equal(callsOf(ctx.chrome, 'qs2_verify').length, 2);
  assert.equal(
    callsOf(ctx.chrome, 'qs2_setSettings').some((m) => m.patch.storageMode === 'sync'), true);
  // One post-connect message, not two: the success line lives in the cleanup
  // block (which carries the account name), so pp-msg stays empty here.
  assert.equal(els['pp-msg'].textContent, '');
  assert.equal(els['pp-main'].classList.contains('hidden'), false);
  assert.equal(els['pp-wizard'].classList.contains('hidden'), true);
  assert.equal(els['pp-status'].textContent, 'Syncing as Alice. Synced.');
  assert.equal(els['pp-status-sub'].textContent, '');
  assert.equal(els['pp-cleanup'].classList.contains('hidden'), false);
  assert.equal(els['pp-cleanup-text'].textContent, 'Sync is on for Alice. You can delete the list now.');
  // List path: the delete button is the only action, the deep link is redundant
  // and hidden; the button carries the slug and username for the content script.
  assert.equal(els['pp-cleanup-link'].classList.contains('hidden'), true);
  assert.equal(els['pp-cleanup-delete'].classList.contains('hidden'), false);
  assert.equal(els['pp-cleanup-delete'].dataset.slug, 'tok123');
  assert.equal(els['pp-cleanup-delete'].dataset.username, 'Alice');
});

test('popup Verify bio paste uses the default carrier and connects', async function () {
  const ctx = bootPopup({
    fixtures: {
      verify: function (msg) {
        return msg.carrier === 'list_title'
          ? { ok: false, error: 'token_not_found' }
          : { ok: true, username: 'Alice' };
      },
    },
  });
  await drivePopupToTokenFailure(ctx);
  ctx.fixtures.status = popupConnectedStatus('Alice');
  ctx.els['pp-verify-bio'].click();
  await flush(24);
  const verify = callsOf(ctx.chrome, 'qs2_verify');
  assert.equal(verify.length, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(verify[1], 'carrier'), false);
  assert.equal(ctx.els['pp-cleanup-text'].textContent, 'Sync is on for Alice. You can remove the code from your profile now.');
  assert.equal(ctx.els['pp-cleanup-link'].href, 'https://backloggd.com/settings');
  assert.equal(ctx.els['pp-status'].textContent, 'Syncing as Alice. Synced.');
  assert.equal(ctx.els['pp-status-sub'].textContent, '');
});

test('popup Use a different account discards the token so a refresh cannot re-adopt it', async function () {
  const ctx = bootPopup({ fixtures: { verify: { ok: false, error: 'token_not_found' } } });
  await drivePopupToTokenFailure(ctx);
  ctx.fixtures.status = baseStatus({
    pending: { token: 'TOK123', username: 'Alice', expiresAt: Date.now() + 900000 },
  });
  const verifyBefore = callsOf(ctx.chrome, 'qs2_verify').length;
  ctx.els['pp-restart'].click();
  await flush();
  assert.equal(ctx.els['pp-step-user'].classList.contains('hidden'), false);
  assert.equal(ctx.els['pp-step-token'].classList.contains('hidden'), true);

  ctx.els['pp-mode-cloud'].click();
  await flush(20);
  assert.equal(ctx.els['pp-step-user'].classList.contains('hidden'), false);
  assert.equal(ctx.els['pp-step-token'].classList.contains('hidden'), true);
  assert.equal(callsOf(ctx.chrome, 'qs2_verify').length, verifyBefore);
});

test('popup Copy copies the token through the clipboard API', async function () {
  const ctx = bootPopup({ fixtures: { verify: { ok: false, error: 'token_not_found' } } });
  await drivePopupToTokenFailure(ctx);
  ctx.els['pp-copy'].click();
  await flush();
  assertDeep(ctx.clipboardCalls, ['TOK123']);
  assert.equal(ctx.els['pp-msg'].textContent, 'Code copied. Paste it as the title of a new public list.');
  assert.equal(ctx.els['pp-msg'].classList.contains('ok'), true);
});

test('popup Copy without the clipboard API selects the token as the fallback', async function () {
  const ctx = bootPopup({
    fixtures: { verify: { ok: false, error: 'token_not_found' } },
    bootOptions: { clipboard: null },
  });
  await drivePopupToTokenFailure(ctx);
  ctx.els['pp-copy'].click();
  await flush();
  assert.equal(ctx.els['pp-msg'].textContent, 'Copy manually: the code is selected. Press Ctrl+C.');
  assert.equal(ctx.selection.ranges.length, 1);
  assert.equal(ctx.selection.ranges[0].selectedNode, ctx.els['pp-token']);
});

test('popup Enter in the username field starts the challenge', async function () {
  const ctx = bootPopup({ fixtures: { verify: { ok: false, error: 'token_not_found' } } });
  await flush();
  ctx.els['pp-mode-cloud'].click();
  await flush();
  ctx.els['pp-username'].value = 'Alice';
  ctx.els['pp-username'].fire('keydown', { key: 'Enter' });
  await flush(20);
  assert.equal(callsOf(ctx.chrome, 'qs2_startChallenge').length, 1);
  assert.equal(ctx.els['pp-token'].textContent, 'TOK123');
});

/* ---------------------------------------------------------- popup: toggles */

test('popup share / show-others toggles save and announce', async function () {
  const ctx = bootPopup({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: popupConnectedStatus('Alice'),
    },
  });
  await flush();
  ctx.els['pp-share'].checked = false;
  ctx.els['pp-share'].fire('change');
  await flush();
  assert.equal(ctx.els['pp-msg'].textContent, 'Other players cannot see your ratings.');

  ctx.els['pp-show-others'].checked = false;
  ctx.els['pp-show-others'].fire('change');
  await flush();
  assert.equal(ctx.els['pp-msg'].textContent, 'Not showing other players ratings.');

  const patches = callsOf(ctx.chrome, 'qs2_setSettings').map((m) => m.patch);
  assertDeep(patches.slice(-2), [
    { shareEnabled: false }, { showOthers: false },
  ]);
});

test('popup a failed settings save surfaces the error and reloads', async function () {
  const ctx = bootPopup({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: popupConnectedStatus('Alice'),
      setSettingsResponse: { ok: false, error: 'save_boom' },
    },
  });
  await flush();
  ctx.els['pp-show-others'].checked = false;
  ctx.els['pp-show-others'].fire('change');
  await flush();
  assert.equal(ctx.els['pp-msg'].classList.contains('error'), true);
  // save_boom is not a connect-flow code: the popup's own fallback sentence
  // replaces it, and the raw code never prints.
  assert.equal(ctx.els['pp-msg'].textContent, 'Could not save. Try again.');
  assert.doesNotMatch(ctx.els['pp-msg'].textContent, /save_boom/);
  assert.equal(ctx.els['pp-show-others'].checked, true);
});

test('popup disconnect is armed on first click and sent on the second', async function () {
  const ctx = bootPopup({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: popupConnectedStatus('Alice'),
    },
  });
  await flush();
  ctx.els['pp-disconnect'].click();
  await flush();
  assert.equal(ctx.els['pp-disconnect'].textContent, 'Turn off sync');
  assert.equal(callsOf(ctx.chrome, 'qs2_disconnect').length, 0);

  ctx.fixtures.status = baseStatus({});
  ctx.els['pp-disconnect'].click();
  await flush(20);
  assert.equal(callsOf(ctx.chrome, 'qs2_disconnect').length, 1);
  assert.equal(ctx.els['pp-disconnect'].textContent, 'Turn off sync');
  assert.equal(ctx.els['pp-msg'].textContent, 'Sync is turned off on this computer.');
});

test('popup open-site and open-options buttons reach chrome.tabs / runtime', async function () {
  const ctx = bootPopup({});
  await flush();
  ctx.els['pp-mode-cloud'].click();
  await flush();
  ctx.els['pp-open-site'].click();
  await flush();
  assertDeep(ctx.chrome._calls.tabsCreate, [{ url: 'https://backloggd.com/' }]);
  ctx.els['pp-open-options'].click();
  assert.equal(ctx.chrome._calls.openOptionsPage, 1);
});

/* -------------------------------------------------- shared error copy module */

test('shared error copy: a known code never prints raw on either page', async function () {
  const optsCtx = bootOptions({
    fixtures: { status: baseStatus({ boundUser: 'Alice', lastError: 'invalid_signature' }) },
  });
  await flush();
  assert.equal(optsCtx.els['status-error'].textContent, 'The server no longer recognises this computer.');
  assert.doesNotMatch(optsCtx.els['status-error'].textContent, /invalid_signature/);
  assert.match(optsCtx.els['attention'].textContent, /no longer recognises this computer\. Reload the extension, or set up sync on this computer again below\./);
  assert.doesNotMatch(optsCtx.els['attention'].textContent, /invalid_signature/);

  const popCtx = bootPopup({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: popupConnectedStatus('Alice', { lastError: 'invalid_token' }),
    },
  });
  await flush();
  assert.equal(popCtx.els['pp-last-error'].textContent,
    'That code is not valid. Get a new code and try again.');
  assert.doesNotMatch(popCtx.els['pp-last-error'].textContent, /invalid_token/);
});

test('shared error copy: options and popup share friendly wording and keep their explain layer apart', async function () {
  const optCopy = bootOptions({}).sandbox.BGDQSErrors;
  const popCopy = bootPopup({}).sandbox.BGDQSErrors;
  assert.ok(optCopy, 'options page exposes BGDQSErrors');
  assert.ok(popCopy, 'popup exposes BGDQSErrors');
  // Where the wordings always agreed (both pages delegate to the connect-flow
  // mapper), the shared module resolves a code identically on either page,
  // and the options explain layer falls through to that same headline.
  assert.equal(optCopy.friendly('invalid_token'), popCopy.friendly('invalid_token'));
  assert.equal(optCopy.friendly('invalid_token'), 'That code is not valid. Get a new code and try again.');
  assert.equal(optCopy.explainError('invalid_token')[0], optCopy.friendly('invalid_token'));
  // The rebuilt connect-flow copy no longer branches on the carrier: both
  // opts resolve to the same plain sentence.
  const notFound = 'The server cannot see a public list with this code as its title yet. Check that the list is public and the title matches the code exactly, then try again.';
  assert.equal(popCopy.friendly('token_not_found', undefined, { carrier: 'bio' }), notFound);
  assert.equal(popCopy.friendly('token_not_found', undefined, { carrier: 'list' }), notFound);
  // Where they differ today - codes the options ERROR_MESSAGES table owns -
  // the options headline and the popup friendly line stay exactly as they
  // were, mechanism unified but wording untouched.
  assert.equal(optCopy.explainError('rate_limited')[0], 'The server is asking us to slow down for a moment.');
  assert.equal(popCopy.friendly('rate_limited'), 'The server is limiting new codes right now. Try again in a moment.');
  assert.equal(optCopy.explainError('queue_full')[0], 'Too many changes are waiting to sync.');
  assert.equal(popCopy.friendly('queue_full'),
    'Too many changes are waiting to sync. Your ratings stay saved on this computer and will sync once the server catches up.');
  // codeText: known code -> headline, unknown code -> caller's fallback (or
  // the troubleshooting-log default), never the raw code; empty -> fallback.
  assert.equal(optCopy.codeText('invalid_signature', 'Fallback sentence.'),
    'The server no longer recognises this computer.');
  assert.equal(optCopy.codeText('totally_unknown_code', 'Fallback sentence.'), 'Fallback sentence.');
  assert.equal(optCopy.codeText('totally_unknown_code'), 'Something went wrong. Check the troubleshooting log for details.');
  assert.equal(optCopy.codeText('', 'Fallback sentence.'), 'Fallback sentence.');
  assert.equal(optCopy.friendly('totally_unknown_code'), null);
});

test('shared error copy: scope_registry_failed reaches its own table entry', function () {
  const copy = bootOptions({}).sandbox.BGDQSErrors;
  // The exact registry entry is returned, not the generic scope repair wording
  // the old prefix rule shadowed it with.
  assert.equal(copy.explainError('scope_registry_failed'), copy.ERROR_MESSAGES.scope_registry_failed);
  // A scope code with no entry of its still falls through to the generic rule.
  assert.equal(copy.explainError('scope_batch_failed'), copy.ERROR_MESSAGES.scope_repair_failed);
});

test('shared error copy: server and proof-of-work codes have plain options copy', function () {
  const copy = bootOptions({}).sandbox.BGDQSErrors;
  const cases = [
    ['too_many_usernames', 'The server is limiting how many accounts it checks right now.'],
    ['anubis_blocked', 'Backloggd is blocking checks right now.'],
    ['retry_later', 'The sync server needs a moment before it can check again.'],
    ['pow_already_spent', 'This check already spent its proof-of-work answer.'],
    ['pow_not_issued', 'The server did not issue a proof-of-work challenge for this check.'],
    ['anubis_not_required', 'Backloggd is not blocking the check right now.'],
    ['device_limit_reached', 'This account has reached the limit of computers set up for sync.'],
    ['username_taken', 'That username is already set up for sync.'],
    ['device_conflict', 'This computer conflicts with one already set up for the account.'],
    ['device_key_mismatch', 'This computer does not match the sync setup already saved for that username.'],
    ['token_not_found', 'The server cannot find that code.'],
    ['challenge_expired', 'This code has expired or was already used.'],
  ];
  for (const [code, headline] of cases) {
    const ex = copy.explainError(code);
    assert.ok(ex, code + ' has copy');
    assert.equal(ex[0], headline, code);
    assert.equal(typeof ex[1], 'string', code + ' has a next step');
    assert.ok(ex[1].length > 0, code + ' next step is not empty');
  }
});

/* ----------------------------------------- options/popup: batch, storage, rows */

test('options bulk remove reports one failed account and re-enables both bulk buttons', async function () {
  const ctx = bootOptions({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: baseStatus({
        boundUser: 'Alice',
        accountsWithData: [
          { account: 'Alice', name: 'Alice', ratings: 2, queued: 0, bound: true },
          { account: 'Bob', name: 'Bob', ratings: 1, queued: 0, bound: false },
        ],
      }),
    },
    bootOptions: { confirm: function () { return true; } },
    override: function (msg) {
      if (msg.type === 'qs2_forgetScope' && msg.account === 'Bob') return { ok: false, error: 'not_bound' };
      return undefined;
    },
  });
  await flush();
  const remove = ctx.els['delete-all-accounts'];
  remove.click();
  assert.equal(remove.disabled, true);
  assert.equal(ctx.els['delete-cloud'].disabled, true);
  await flush();
  assert.equal(remove.disabled, false);
  assert.equal(ctx.els['delete-cloud'].disabled, false);
  // One failed account still settles the batch, and the failure reads as words.
  assert.match(ctx.els['attention'].textContent, /not set up for sync/i);
  assert.doesNotMatch(ctx.els['attention'].textContent, /not_bound/);
});

test('options bulk cloud delete reports a failure and keeps the buttons usable', async function () {
  const ctx = bootOptions({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: baseStatus({
        boundUser: 'Alice',
        accountsWithData: [
          { account: 'Alice', name: 'Alice', ratings: 2, queued: 0, bound: true },
          { account: 'Bob', name: 'Bob', ratings: 1, queued: 0, bound: false },
        ],
      }),
    },
    bootOptions: { confirm: function () { return true; } },
    override: function (msg) {
      if (msg.type === 'qs2_deleteCloudAccount' && msg.account === 'Bob') {
        return { ok: false, error: 'delete_account_failed' };
      }
      return undefined;
    },
  });
  await flush();
  const del = ctx.els['delete-cloud'];
  assert.equal(del.classList.contains('hidden'), false);
  del.click();
  assert.equal(del.disabled, true);
  assert.equal(ctx.els['delete-all-accounts'].disabled, true);
  await flush();
  assert.equal(del.disabled, false);
  assert.equal(ctx.els['delete-all-accounts'].disabled, false);
  assert.match(ctx.els['attention'].textContent, /could not be deleted from the server/);
  assert.doesNotMatch(ctx.els['attention'].textContent, /delete_account_failed/);
});

test('options device rows show the saved computer name and a resolved account label', async function () {
  const ctx = bootOptions({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: baseStatus({
        boundUser: 'Alice X',
        device: { account: 'Alice%20X', username: 'Alice X', deviceId: 'd1' },
        devices: [{ deviceId: 'd1', account: 'Alice%20X', username: 'Alice X', computerName: 'Work laptop', current: true }],
        serverDevices: [{ deviceId: 'srv1', account: 'Alice%20X', name: 'Home PC', lastSeenAt: 10 }],
        serverLookup: 'ok',
      }),
    },
  });
  await flush();
  const list = ctx.els['device-list'];
  // The name box holds the saved computer name, never the account username.
  assert.equal(list.querySelector('.device-name-input').value, 'Work laptop');
  // The server row's name is the machine heading; the account reads as a name.
  assert.match(list.textContent, /Home PC/);
  assert.match(list.textContent, /Alice X/);
  assert.doesNotMatch(list.textContent, /Alice%20X/);
});

test('options ignores debug-log storage changes but refreshes for watched keys', async function () {
  const ctx = bootOptions({});
  await flush();
  const statusCalls = callsOf(ctx.chrome, 'qs2_getStatus').length;
  ctx.chrome.storage.local.set({ bgd_qs2_debuglog: [{ t: 1, ev: 'tick' }] });
  await wait(220);
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_getStatus').length, statusCalls,
    'debug log writes must not refresh the page');
  ctx.chrome.storage.local.set({ bgd_qs2_settings: { storageMode: 'local' } });
  await wait(220);
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_getStatus').length, statusCalls + 1);
});

test('popup ignores debug-log storage changes but refreshes for watched keys', async function () {
  const ctx = bootPopup({});
  await flush();
  const statusCalls = callsOf(ctx.chrome, 'qs2_getStatus').length;
  ctx.chrome.storage.local.set({ bgd_qs2_debuglog: [{ t: 1, ev: 'tick' }] });
  await wait(220);
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_getStatus').length, statusCalls,
    'debug log writes must not refresh the popup');
  ctx.chrome.storage.local.set({ bgd_qs2_settings: { storageMode: 'local' } });
  await wait(220);
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_getStatus').length, statusCalls + 1);
});

// options.js and popup.js each carry their own copy of the watched storage
// key list (the pages are separate documents, so no shared constant);
// load each copy from its source and assert the two lists are deep-equal.
function watchedStorageKeysFrom(src, label) {
  const m = /var\s+WATCHED_STORAGE_KEYS\s*=\s*(\[[^\]]*\])/.exec(src);
  assert.ok(m, label + ' declares WATCHED_STORAGE_KEYS');
  return eval(m[1]);
}

test('options and popup carry deep-equal WATCHED_STORAGE_KEYS lists', function () {
  const optsKeys = watchedStorageKeysFrom(OPTIONS_SRC.source, 'options.js');
  const popupKeys = watchedStorageKeysFrom(POPUP_SRC.source, 'popup.js');
  assert.deepEqual(popupKeys, optsKeys);
});

test('options Check sync status keeps the other computers in the list', async function () {
  const ctx = bootOptions({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: baseStatus({
        boundUser: 'Alice',
        device: { account: 'Alice', username: 'Alice', deviceId: 'd1' },
        devices: [{ deviceId: 'd1', account: 'Alice', username: 'Alice', current: true }],
        serverDevices: [{ deviceId: 'srv1', account: 'Alice', name: 'Home PC', lastSeenAt: 5 }],
        serverLookup: 'ok',
      }),
    },
  });
  await flush();
  assert.match(ctx.els['device-list'].textContent, /Home PC/);
  // A check-sync reply carries no server device list; the list must survive it.
  ctx.fixtures.statusResponse = {
    ok: true,
    status: baseStatus({
      boundUser: 'Alice',
      devices: [{ deviceId: 'd1', account: 'Alice', username: 'Alice', current: true }],
    }),
  };
  ctx.els['refresh-status'].click();
  await flush();
  assert.match(ctx.els['device-list'].textContent, /Home PC/);
});

test('options server lookup notes never print raw codes', async function () {
  const ctx = bootOptions({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: baseStatus({
        serverDevices: [],
        serverLookup: 'ok',
        serverLookupErrors: ['Alice: invalid_signature', 'Bob: http_503'],
      }),
    },
  });
  await flush();
  const text = ctx.els['device-list'].textContent;
  assert.match(text, /no longer recognises this computer/);
  assert.match(text, /temporarily unavailable/);
  assert.doesNotMatch(text, /invalid_signature|http_503/);
});

test('options username prefill reads a Backloggd tab, not the options tab', async function () {
  const ctx = bootOptions({
    chromeOptions: { tabsQueryResult: [{ id: 7 }], tabsSendMessageResult: { username: 'Zed' } },
  });
  await flush();
  assert.equal(ctx.els['username-input'].value, 'Zed');
  assertDeep(ctx.chrome._calls.tabsQuery[0].url,
    ['https://backloggd.com/*', 'https://www.backloggd.com/*']);
  assert.equal(ctx.chrome._calls.tabsSendMessage[0].tabId, 7);
});

test('options start challenge keeps the retry wait for a rate limit', async function () {
  const ctx = bootOptions({
    fixtures: { startResponse: { ok: false, error: 'rate_limited', retryAfterSeconds: 120 } },
  });
  await flush();
  ctx.els['username-input'].value = 'Alice';
  ctx.els['start-challenge'].click();
  await flush();
  assert.match(ctx.els['connect-result'].textContent, /about 2 minutes/);
  assert.doesNotMatch(ctx.els['connect-result'].textContent, /rate_limited/);
});

test('popup delete-list failure shows plain text, not the content code', async function () {
  const ctx = bootPopup({
    fixtures: { verify: { ok: false, error: 'token_not_found' } },
    chromeOptions: {
      tabsQueryResult: [{ id: 5 }],
      tabsSendMessageResult: { ok: false, error: 'form_not_found' },
    },
  });
  await drivePopupToTokenFailure(ctx);
  ctx.fixtures.verify = { ok: true, username: 'Alice' };
  ctx.fixtures.status = popupConnectedStatus('Alice');
  ctx.els['pp-retry'].click();
  await flush(24);
  assert.equal(ctx.els['pp-cleanup-delete'].classList.contains('hidden'), false);
  ctx.els['pp-cleanup-delete'].click();
  await flush();
  assert.equal(ctx.els['pp-cleanup-text'].textContent, 'The list could not be found. Delete it from its edit page.');
  assert.doesNotMatch(ctx.els['pp-cleanup-text'].textContent, /form_not_found/);
});

test('options account rows use the resolved username and match the badge without case', async function () {
  const ctx = bootOptions({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: baseStatus({
        boundUser: 'Alice',
        accountsWithData: [{ account: 'alice', name: 'Alice', ratings: 1, queued: 0, bound: true }],
      }),
    },
  });
  await flush();
  const row = ctx.els['account-list'].querySelector('.acct-row');
  assert.ok(row.querySelector('.device-badge'), 'the signed-in row carries its badge');
  assert.match(row.textContent, /Alice/);
  assert.doesNotMatch(row.textContent, /alice/);
});

test('options keeps the open export picker selection across storage changes', async function () {
  const ctx = bootOptions({
    fixtures: {
      exportScopes: [
        { account: 'Alice', count: 1, usernameHint: 'Alice' },
        { account: 'Bob', count: 1, usernameHint: 'Bob' },
      ],
    },
  });
  await flush();
  ctx.els['export-button'].click();
  await flush();
  const boxes = pickerBoxes(ctx.els['export-accounts-rows']);
  boxes[1].checked = false;
  boxes[1].fire('change');
  ctx.chrome.storage.local.set({ bgd_qs2_settings: { storageMode: 'local' } });
  await wait(220);
  await flush();
  const after = pickerBoxes(ctx.els['export-accounts-rows']);
  assert.equal(after.length, 2);
  assert.equal(after[1], boxes[1], 'the open picker was not rebuilt');
  assert.equal(after[1].checked, false);
});

test('popup Cloud then Local does not reopen the wizard or start a check', async function () {
  const ctx = bootPopup({});
  await flush();
  ctx.els['pp-mode-cloud'].click();
  ctx.els['pp-mode-local'].click();
  await flush(24);
  assert.equal(ctx.els['pp-wizard'].classList.contains('hidden'), true);
  assert.equal(ctx.els['pp-main'].classList.contains('hidden'), false);
  assert.equal(callsOf(ctx.chrome, 'qs2_verify').length, 0);
  assert.equal(ctx.els['pp-mode-local'].classList.contains('on'), true);
});
