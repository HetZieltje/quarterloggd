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
//   node -e "require('./test/v2-unit/options-popup.test.js'); require('./test/v2-unit/harness.js').run()"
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

const flush = dom.flush;
const callsOf = dom.callsOfType;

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
    'storage-mode': { tag: 'select', options: [{ value: 'local', text: 'Local only' }, { value: 'sync', text: 'Sync' }] },
    'show-others': { tag: 'input', type: 'checkbox', checked: true },
    'share-ratings': { tag: 'input', type: 'checkbox', checked: true },
    'share-row': {},
    'settings-result': Object.assign({}, hidden),
    'verbose-debug': { tag: 'input', type: 'checkbox' },
    'status-connected': { text: 'Not connected' },
    'status-synced': {},
    'status-attention': Object.assign({}, hidden),
    'copy-debug': { tag: 'button' },
    'copy-debug-result': Object.assign({}, hidden),
    'status-user': { text: '-' },
    'status-pull': { text: '-' },
    'status-error': { text: '-' },
    'status-queue': { text: '-' },
    'key-storage-warning': Object.assign({}, hidden),
    'username-input': { tag: 'input' },
    'start-challenge': { tag: 'button' },
    'connect-box': {},
    'connect-heading': { text: 'Connect this browser' },
    'connect-extra': {},
    'challenge-box': Object.assign({}, hidden),
    'challenge-token-display': {},
    'challenge-expiry': {},
    'challenge-token': { tag: 'input' },
    'verify-challenge': { tag: 'button' },
    'connect-result': Object.assign({}, hidden),
    'device-list': { tag: 'ul' },
    'disconnect': Object.assign({ tag: 'button' }, hidden),
    'refresh-status': { tag: 'button' },
    'export-button': { tag: 'button' },
    'import-input': { tag: 'input', type: 'file' },
    'export-result': Object.assign({}, hidden),
    'import-result': Object.assign({}, hidden),
    'account-data-list': { tag: 'ul' },
    'delete-all-data': { tag: 'button' },
    'delete-result': Object.assign({}, hidden),
    'scope-list': { tag: 'ul' },
    'combine-src': { tag: 'select' },
    'combine-dst': { tag: 'select' },
    'combine-preview': { tag: 'button' },
    'combine-panel': Object.assign({}, hidden),
    'combine-summary': {},
    'combine-understand': { tag: 'input', type: 'checkbox' },
    'combine-confirm': { tag: 'button', disabled: true },
    'combine-result': Object.assign({}, hidden),
    'parks-box': Object.assign({}, hidden),
    'park-list': { tag: 'ul' },
    'journals-box': Object.assign({}, hidden),
    'journal-list': { tag: 'ul' },
    'claim-box': Object.assign({}, hidden),
    'claim-new-account': { tag: 'input', type: 'checkbox' },
    'claim-confirm': { tag: 'button', disabled: true },
    'export-accounts': Object.assign({ tag: 'fieldset' }, hidden),
    'import-accounts': Object.assign({ tag: 'fieldset' }, hidden),
    'import-accounts-rows': {},
    'import-confirm': { tag: 'button' },
  };
}

function popupSpec() {
  const hidden = { className: 'hidden' };
  return {
    'pp-version': { text: '?' },
    'pp-mode-local': { tag: 'button' },
    'pp-mode-cloud': { tag: 'button' },
    'pp-msg': Object.assign({}, hidden),
    'pp-main': Object.assign({}, hidden),
    'pp-status': {},
    'pp-last-error': Object.assign({}, hidden),
    'pp-session': Object.assign({}, hidden),
    'pp-session-remembered': Object.assign({}, hidden),
    'pp-cleanup': Object.assign({}, hidden),
    'pp-cleanup-text': {},
    'pp-cleanup-link': { tag: 'a', href: 'https://backloggd.com/lists' },
    'pp-share-row': { tag: 'label' },
    'pp-share': { tag: 'input', type: 'checkbox', checked: true },
    'pp-show-others': { tag: 'input', type: 'checkbox', checked: true },
    'pp-copy-debug': Object.assign({ tag: 'button' }, hidden),
    'pp-disconnect': Object.assign({ tag: 'button' }, hidden),
    'pp-wizard': Object.assign({}, hidden),
    'pp-step-user': {},
    'pp-step-token': Object.assign({}, hidden),
    'pp-auto-fail': Object.assign({}, hidden),
    'pp-live-spinner': {},
    'pp-connect-status': { text: 'Checking Backloggd...' },
    'pp-username': { tag: 'input' },
    'pp-start': { tag: 'button' },
    'pp-open-site': Object.assign({ tag: 'button' }, hidden),
    'pp-newlist-link': { tag: 'a', href: 'https://backloggd.com/' },
    'pp-token': { tag: 'code' },
    'pp-instruct-token': { tag: 'code' },
    'pp-copy': { tag: 'button' },
    'pp-retry': Object.assign({ tag: 'button' }, hidden),
    'pp-expiry': {},
    'pp-profile-link': { tag: 'a', href: 'https://backloggd.com/settings' },
    'pp-verify-bio': { tag: 'button' },
    'pp-restart': { tag: 'button' },
    'pp-open-options': { tag: 'button' },
  };
}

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
      default: return { ok: false, error: 'unknown_type' };
    }
  };
  const made = dom.createDocument(optionsSpec());
  const chrome = dom.createFakeChrome({ handler: handler, manifestVersion: '2.0.0' });
  const page = dom.bootPage(Object.assign({
    document: made.document,
    chrome: chrome,
    scripts: o.withoutExportCore ? [FLOW_SRC, ERRORS_SRC, OPTIONS_SRC] : [EXPORT_SRC, FLOW_SRC, ERRORS_SRC, OPTIONS_SRC],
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
    scripts: [FLOW_SRC, ERRORS_SRC, POPUP_SRC],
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
  assert.equal(els['storage-mode'].value, 'local');
  assert.equal(els['show-others'].checked, true);
  // Local mode: the share row does not exist as a control.
  assert.equal(els['share-row'].classList.contains('hidden'), true);
  assert.equal(els['share-ratings'].disabled, true);
  assert.equal(els['share-ratings'].checked, false);
  assert.equal(els['status-connected'].textContent, 'Not connected');
  assert.equal(els['status-user'].textContent, 'Not connected');
  assert.equal(els['status-pull'].textContent, 'Never');
  assert.equal(els['status-error'].textContent, 'None');
  assert.equal(els['status-queue'].textContent, '0');
  assert.equal(els['connect-box'].classList.contains('hidden'), false);
  assert.equal(els['disconnect'].classList.contains('hidden'), true);
  assert.match(els['device-list'].textContent, /No browsers connected yet/);
  assert.match(els['scope-list'].textContent, /No accounts kept on this browser yet/);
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
  assert.equal(els['status-connected'].textContent, 'Connected as Alice');
  assert.match(els['status-synced'].textContent, /Last synced: .*ago/);
  assert.equal(els['status-user'].textContent, 'Alice');
  assert.equal(els['status-error'].textContent, 'boom_code');
  assert.equal(els['status-error'].classList.contains('error-text'), true);
  assert.equal(els['status-queue'].textContent, '3');
  assert.equal(els['status-attention'].classList.contains('hidden'), false);
  assert.match(els['status-attention'].textContent, /Needs attention: boom_code/);
  assert.equal(els['connect-box'].classList.contains('hidden'), true);
  assert.equal(els['disconnect'].classList.contains('hidden'), false);
  assert.equal(els['key-storage-warning'].classList.contains('hidden'), false);
  assert.match(els['key-storage-warning'].textContent, /could not protect its connection as strongly/);
  // Sync mode exposes share again, with its stored preference.
  assert.equal(els['share-row'].classList.contains('hidden'), false);
  assert.equal(els['share-ratings'].disabled, false);
  assert.equal(els['share-ratings'].checked, false);
  // Device row with its revoke control.
  assert.match(els['device-list'].textContent, /Alice/);
  assert.match(els['device-list'].textContent, /This browser/);
  assert.equal(els['device-list'].querySelectorAll('button').length, 1);
});

test('options active-account state: a second signed-in account keeps the connect box', async function () {
  const ctx = bootOptions({
    fixtures: {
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
  assert.equal(els['status-user'].textContent, 'Bob (not connected)');
  assert.equal(els['connect-box'].classList.contains('hidden'), false);
  assert.equal(els['connect-heading'].textContent, 'Connect Bob as a second sync account');
  assert.match(els['connect-extra'].textContent, /already syncs as Alice/);
  assert.equal(els['disconnect'].classList.contains('hidden'), false);
});

test('options signed-out session pauses the status tile without dropping the binding', async function () {
  const ctx = bootOptions({
    fixtures: {
      status: baseStatus({
        boundUser: 'Alice',
        devices: [{ deviceId: 'd1', account: 'Alice', name: 'Alice' }],
        session: { signedIn: false, username: '' },
        activeAccount: 'Alice',
      }),
    },
  });
  await flush();
  assert.equal(ctx.els['status-user'].textContent, 'Signed out (sync paused)');
  assert.equal(ctx.els['disconnect'].classList.contains('hidden'), false);
});

test('options getStatus failure resets the tiles instead of showing stale state', async function () {
  const ctx = bootOptions({
    fixtures: { statusResponse: { ok: false, error: 'worker_down' } },
  });
  await flush();
  const els = ctx.els;
  assert.equal(els['status-user'].textContent, 'Not connected');
  assert.equal(els['status-pull'].textContent, '-');
  assert.match(els['status-error'].textContent, /could not finish checking your sync status/);
  assert.equal(els['status-error'].classList.contains('error-text'), true);
  assert.equal(els['status-queue'].textContent, '-');
  assert.equal(els['connect-box'].classList.contains('hidden'), false);
  assert.equal(els['disconnect'].classList.contains('hidden'), true);
  assert.match(els['device-list'].textContent, /No browsers connected yet/);
});

test('options Refresh button runs a real sync check and shows busy feedback', async function () {
  const ctx = bootOptions({});
  await flush();
  const btn = ctx.els['refresh-status'];
  const before = callsOf(ctx.chrome, 'qs2_checkSync').length;
  btn.click();
  // The button marks itself busy the instant it is clicked, before the check resolves.
  assert.equal(btn.disabled, true);
  assert.equal(btn.textContent, 'Checking…');
  await flush();
  // The click asks the service worker for a real check, not a local re-read.
  assert.equal(callsOf(ctx.chrome, 'qs2_checkSync').length, before + 1);
  // Once the check resolves the button is restored and re-enabled.
  assert.equal(btn.disabled, false);
  assert.equal(btn.textContent, 'Check sync status again');
});

/* -------------------------------------------------------- options: settings */

test('options storage-mode select and checkboxes save through qs2_setSettings', async function () {
  const ctx = bootOptions({});
  await flush();
  const els = ctx.els;
  els['storage-mode'].value = 'sync';
  els['storage-mode'].fire('change');
  await flush();
  let patches = callsOf(ctx.chrome, 'qs2_setSettings').map((m) => m.patch);
  assertDeep(patches, [{ storageMode: 'sync' }]);
  assert.equal(els['settings-result'].textContent, 'Settings saved.');
  assert.equal(els['settings-result'].classList.contains('ok'), true);
  assert.equal(els['share-row'].classList.contains('hidden'), false);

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
  assert.equal(els['export-accounts'].classList.contains('hidden'), false);
  const boxes = pickerBoxes(els['export-accounts']);
  assert.equal(boxes.length, 2);
  assertDeep(boxes.map((b) => b.checked), [true, true]);
  assert.match(els['export-accounts'].textContent, /Bob — 1 ratings/);
  assert.match(els['export-accounts'].textContent, /not linked on this device/);

  boxes[1].checked = false; // export Alice only
  els['export-button'].click();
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
  assert.equal(els['export-result'].textContent, 'Exported to ' + click.download + '.');
  assert.equal(els['export-result'].classList.contains('ok'), true);
  assert.equal(els['export-button'].disabled, false);
  // The anchor is removed after the click.
  assert.equal(ctx.document.body.children.some((c) => c.tagName === 'A'), false);
});

test('options Export with no account selected, and a failed export, create no download', async function () {
  const ctx = bootOptions({
    fixtures: {
      exportScopes: [{ account: 'Alice', count: 1, usernameHint: 'Alice', hasDevice: true }],
    },
  });
  await flush();
  pickerBoxes(ctx.els['export-accounts'])[0].checked = false;
  ctx.els['export-button'].click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_export').length, 0);
  assert.equal(ctx.url.created.length, 0);
  assert.equal(ctx.els['export-result'].textContent, 'Select at least one account to export.');
  assert.equal(ctx.els['export-result'].classList.contains('error'), true);

  pickerBoxes(ctx.els['export-accounts'])[0].checked = true;
  ctx.fixtures.exportResponse = { ok: false, error: 'export_boom' };
  ctx.els['export-button'].click();
  await flush();
  assert.equal(ctx.url.created.length, 0);
  assert.equal(ctx.document.clickLog.length, 0);
  assert.equal(ctx.els['export-result'].textContent, 'export_boom');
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
  const text = v1Text([
    { gameId: '111', stars: 4, updatedAt: 1000 },
    { gameId: '112', stars: 3, updatedAt: 1000 },
  ]);
  ctx.els['import-input'].files = [makeFile('one.json', text)];
  ctx.els['import-input'].fire('change');
  await flush();
  const sent = callsOf(ctx.chrome, 'qs2_import');
  assert.equal(sent.length, 1);
  assertDeep(sent[0].accounts, [0]);
  assert.equal(sent[0].text, text);
  assert.equal(ctx.els['import-accounts'].classList.contains('hidden'), true);
  assert.match(ctx.els['import-result'].textContent, /Import finished: 1 applied, 1 skipped/);
  assert.match(ctx.els['import-result'].textContent, /Alice → linked \(syncs\)/);
  assert.equal(ctx.els['import-result'].classList.contains('ok'), true);
  assert.equal(ctx.els['import-input'].value, '');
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
  assert.equal(ctx.els['import-result'].textContent, 'Choose which accounts in multi.json to import.');
  const boxes = pickerBoxes(ctx.els['import-accounts-rows']);
  assert.equal(boxes.length, 2);
  assertDeep(boxes.map((b) => b.checked), [true, true]);
  assert.match(ctx.els['import-accounts-rows'].textContent, /Alice — 2 ratings/);
  assert.match(ctx.els['import-accounts-rows'].textContent, /Bob — 1 ratings/);

  boxes[0].checked = false; // Bob only
  ctx.els['import-confirm'].click();
  await flush();
  const sent = callsOf(ctx.chrome, 'qs2_import');
  assert.equal(sent.length, 1);
  assertDeep(sent[0].accounts, [1]);
  assert.equal(ctx.els['import-accounts'].classList.contains('hidden'), true);
  assert.match(ctx.els['import-result'].textContent, /Import finished: 1 applied\. 1 record in multi\.json\./);
  assert.match(ctx.els['import-result'].textContent, /Bob → stored locally \(connect to sync\)/);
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
  pickerBoxes(ctx.els['import-accounts-rows']).forEach((b) => { b.checked = false; });
  ctx.els['import-confirm'].click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_import').length, 0);
  assert.equal(ctx.els['import-result'].textContent, 'Select at least one account to import.');
  assert.equal(ctx.els['import-result'].classList.contains('error'), true);
  assert.equal(ctx.els['import-accounts'].classList.contains('hidden'), false);
});

test('options import rejects an invalid file and an unreadable file', async function () {
  const ctx = bootOptions({});
  await flush();
  ctx.els['import-input'].files = [makeFile('bad.json', 'not json')];
  ctx.els['import-input'].fire('change');
  await flush();
  assert.match(ctx.els['import-result'].textContent, /Invalid export file:/);
  assert.equal(ctx.els['import-result'].classList.contains('error'), true);
  assert.equal(callsOf(ctx.chrome, 'qs2_import').length, 0);

  ctx.els['import-input'].files = [{
    name: 'nope.json',
    text: function () { return Promise.reject(new Error('read_fail')); },
  }];
  ctx.els['import-input'].fire('change');
  await flush();
  assert.equal(ctx.els['import-result'].textContent, 'Could not read the file: read_fail');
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
  assert.equal(ctx.els['import-result'].textContent, 'import_boom');
  assert.equal(ctx.els['import-result'].classList.contains('error'), true);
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
  assert.match(els['challenge-expiry'].textContent, /Token expires/);
  assert.match(els['connect-result'].textContent, /Challenge created/);

  els['verify-challenge'].click();
  await flush();
  const verify = callsOf(ctx.chrome, 'qs2_verify');
  assert.equal(verify.length, 1);
  assert.equal(verify[0].token, 'TOK-OPTS-1');
  assert.equal(verify[0].carrier, 'list_title');
  assert.match(els['connect-result'].textContent, /Sync account connected: Alice/);
  assert.equal(els['challenge-box'].classList.contains('hidden'), true);
  assert.equal(els['challenge-token'].value, '');
});

test('options verify falls back to the bio carrier when the list is not visible yet', async function () {
  const ctx = bootOptions({
    override: function (msg) {
      if (msg.type === 'qs2_verify') {
        return msg.carrier === 'list_title'
          ? { ok: false, error: 'token_not_found' }
          : { ok: true, username: 'Alice' };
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
  assert.equal(Object.prototype.hasOwnProperty.call(verify[1], 'carrier'), false);
  assert.match(ctx.els['connect-result'].textContent, /Sync account connected: Alice/);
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
      }),
    },
    bootOptions: { confirm: function () { return answer; } },
  });
  await flush();
  ctx.els['disconnect'].click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_disconnect').length, 0);

  const revoke = ctx.els['device-list'].querySelectorAll('button')[0];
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
  assert.match(ctx.els['connect-result'].textContent, /removed from sync/);

  ctx.els['disconnect'].click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_disconnect').length, 1);
  assert.match(ctx.els['connect-result'].textContent, /Disconnected/);
});

test('options unlink button shows only on connected account rows and unlinks without deleting', async function () {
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
  });
  await flush();
  const rows = ctx.els['scope-list'].querySelectorAll('li.device');
  assert.equal(rows.length, 2);
  const aliceBtns = rows[0].querySelectorAll('button');
  const bobBtns = rows[1].querySelectorAll('button');
  assert.equal(aliceBtns.length, 2);
  assert.equal(aliceBtns[0].textContent, 'Unlink from this browser');
  assert.equal(bobBtns.length, 1);
  assert.equal(bobBtns[0].textContent, 'Forget this account here');
  assert.match(rows[0].textContent, /connected for backup/);
  assert.doesNotMatch(rows[1].textContent, /connected for backup/);

  aliceBtns[0].click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_revokeDevice').length, 0);
  answer = true;
  aliceBtns[0].click();
  await flush();
  const revokes = callsOf(ctx.chrome, 'qs2_revokeDevice');
  assert.equal(revokes.length, 1);
  assertDeep(
    { deviceId: revokes[0].deviceId, account: revokes[0].account },
    { deviceId: 'dev1234567890', account: 'Alice' });
  assert.match(ctx.els['connect-result'].textContent, /unlinked from this browser/);
});

/* ---------------------------------------------------------- options: delete */

test('options scope rows carry a forget control that drops the account from this browser', async function () {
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
  });
  await flush();
  const rows = ctx.els['scope-list'].querySelectorAll('li.device');
  assert.equal(rows.length, 2);
  const aliceBtns = rows[0].querySelectorAll('button');
  const bobBtns = rows[1].querySelectorAll('button');
  // Connected row: unlink + forget; leftover row: forget only.
  assert.equal(aliceBtns.length, 2);
  assert.equal(bobBtns.length, 1);
  assert.equal(bobBtns[0].textContent, 'Forget this account here');
  bobBtns[0].click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_forgetScope').length, 0);
  answer = true;
  bobBtns[0].click();
  await flush();
  const forgot = callsOf(ctx.chrome, 'qs2_forgetScope');
  assert.equal(forgot.length, 1);
  assert.equal(forgot[0].account, 'Bob');
  assert.match(ctx.els['connect-result'].textContent, /forgotten on this browser/);
});

test('options parked retry failure reads as a plain sentence, never the raw code', async function () {
  const ctx = bootOptions({
    fixtures: {
      status: baseStatus({
        parks: [{
          deviceId: 'dev1234567890', sid: 'Alice', attempts: 1,
          lastError: 'invalid_signature',
          record: { username: 'Alice', deviceId: 'dev1234567890' },
        }],
      }),
    },
    override: function (msg) {
      if (msg.type === 'qs2_retryParkedRevoke') return { ok: false, error: 'invalid_signature' };
      return undefined;
    },
  });
  await flush();
  const retry = ctx.els['park-list'].querySelectorAll('button')[0];
  retry.click();
  await flush();
  assert.match(ctx.els['combine-result'].textContent, /did not recognise/);
  assert.doesNotMatch(ctx.els['combine-result'].textContent, /invalid_signature/);
});

test('options parked key-drift row names the drift and stops blaming extension drift', async function () {
  const ctx = bootOptions({
    fixtures: {
      status: baseStatus({
        parks: [{
          deviceId: 'dev1234567890', sid: 'TestUser', attempts: 3,
          lastError: 'invalid_signature',
          record: { username: 'TestUser', deviceId: 'dev1234567890' },
        }],
      }),
    },
  });
  await flush();
  const row = ctx.els['park-list'].querySelector('li.device');
  assert.match(row.textContent, /signing key no longer matches the server's copy of this device record/);
  assert.match(row.textContent, /Reconnect this browser for the account to register a fresh key/);
  assert.doesNotMatch(row.textContent, /drifted apart/);
});

test('options parked row without key drift keeps the explained error copy', async function () {
  const ctx = bootOptions({
    fixtures: {
      status: baseStatus({
        parks: [{
          deviceId: 'dev1234567890', sid: 'TestUser', attempts: 1,
          lastError: 'fetch_unavailable',
          record: { username: 'TestUser', deviceId: 'dev1234567890' },
        }],
      }),
    },
  });
  await flush();
  const row = ctx.els['park-list'].querySelector('li.device');
  assert.match(row.textContent, /could not reach the sync server/);
  assert.doesNotMatch(row.textContent, /signing key no longer matches/);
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
});

test('options explains the parked disconnect revoke failure in plain language', async function () {
  const ctx = bootOptions({
    fixtures: { status: baseStatus({ boundUser: 'Alice', lastError: 'disconnect_revoke_failed' }) },
  });
  await flush();
  assert.match(ctx.els['status-attention'].textContent, /could not be removed from the sync account/);
  assert.doesNotMatch(ctx.els['status-attention'].textContent, /disconnect_revoke_failed/);
  // The next step names the two real exits instead of promising a retry that
  // key drift can never satisfy.
  assert.match(ctx.els['status-attention'].textContent, /under Advanced/);
  assert.match(ctx.els['status-attention'].textContent, /reconnect this browser for the account/);
  assert.doesNotMatch(ctx.els['status-attention'].textContent, /retried automatically/);
});

test('options per-account and global delete rows send the right messages', async function () {
  let answer = false;
  const ctx = bootOptions({
    fixtures: {
      status: baseStatus({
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
  assert.match(els['account-data-list'].textContent, /Alice/);
  assert.match(els['account-data-list'].textContent, /2 saved ratings - 1 pending sync - connected/);
  const del = els['account-data-list'].querySelectorAll('button')[0];
  del.click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_deleteAccountRatings').length, 0);

  answer = true;
  del.click();
  await flush();
  assertDeep(callsOf(ctx.chrome, 'qs2_deleteAccountRatings').map((m) => m.account), ['Alice']);
  assert.match(els['delete-result'].textContent, /Deleted 2 saved ratings for Alice from this browser/);

  els['delete-all-data'].click();
  await flush();
  assert.equal(callsOf(ctx.chrome, 'qs2_deleteAllRatings').length, 1);
  assert.match(els['delete-result'].textContent, /Deleted 5 saved ratings from this browser/);
});

/* --------------------------------------------------------- options: combine */

test('options combine selects, preview panel and stale-pair reset are wired', async function () {
  const ctx = bootOptions({
    fixtures: {
      status: baseStatus({
        scopes: [
          { sid: 'src1', username: 'Alice', stars: 2 },
          { sid: 'dst2', username: 'Bob', stars: 1 },
        ],
      }),
    },
  });
  await flush();
  const els = ctx.els;
  assertDeep(els['combine-src'].options.map((o) => o.value), ['src1', 'dst2']);
  assertDeep(els['combine-dst'].options.map((o) => o.value), ['src1', 'dst2']);
  assert.equal(els['combine-dst'].value, 'dst2'); // defaults to "not the source"

  els['combine-preview'].click();
  await flush();
  const previews = callsOf(ctx.chrome, 'qs2_previewCombine');
  assert.equal(previews.length, 1);
  assertDeep(
    { srcSid: previews[0].srcSid, dstSid: previews[0].dstSid },
    { srcSid: 'src1', dstSid: 'dst2' });
  assert.equal(els['combine-panel'].classList.contains('hidden'), false);
  assert.match(els['combine-summary'].textContent, /Preview: ratings move from Alice .* into Bob .* \(2 games\)/);
  assert.equal(els['combine-confirm'].disabled, true);

  els['combine-understand'].checked = true;
  els['combine-understand'].fire('change');
  assert.equal(els['combine-confirm'].disabled, false);

  // Changing the pair invalidates the previewed confirmation.
  els['combine-src'].value = 'dst2';
  els['combine-src'].fire('change');
  assert.equal(els['combine-panel'].classList.contains('hidden'), true);
  assert.equal(els['combine-confirm'].disabled, true);
  assert.equal(els['combine-understand'].checked, false);
});

test('options without the export core disables export/import and says why', async function () {
  const ctx = bootOptions({ withoutExportCore: true });
  await flush();
  assert.equal(ctx.els['export-button'].disabled, true);
  assert.equal(ctx.els['import-input'].disabled, true);
  assert.match(ctx.els['import-result'].textContent, /Export core failed to load/);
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
  assert.equal(els['pp-status'].textContent, 'Ratings stay in this browser.');
  assert.equal(els['pp-share-row'].classList.contains('hidden'), true);
  assert.equal(els['pp-share'].disabled, true);
  assert.equal(els['pp-show-others'].checked, true);
  assert.equal(els['pp-disconnect'].classList.contains('hidden'), true);
  assert.equal(els['pp-last-error'].classList.contains('hidden'), true);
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
  assert.match(els['pp-status'].textContent, /Syncing as Alice/);
  assert.equal(els['pp-mode-cloud'].classList.contains('on'), true);
  assert.equal(els['pp-share-row'].classList.contains('hidden'), false);
  assert.equal(els['pp-share'].disabled, false);
  assert.equal(els['pp-disconnect'].classList.contains('hidden'), false);
  assert.equal(els['pp-last-error'].classList.contains('hidden'), false);
  assert.match(els['pp-last-error'].textContent, /Last sync error: .*limiting/);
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
  assert.match(ctx.els['pp-status'].textContent, /Sync paused - this browser syncs as Alice when signed in/);
  assert.equal(ctx.els['pp-session'].textContent, 'Signed out of Backloggd - sync paused');
  assert.equal(ctx.els['pp-session'].classList.contains('hidden'), false);
  assert.equal(ctx.els['pp-session-remembered'].textContent, 'Also remembered: Bob');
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
  assert.match(els['pp-auto-fail'].textContent, /list titled/);
  assert.equal(els['pp-retry'].classList.contains('hidden'), false);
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
  assert.equal(ctx.els['pp-status'].textContent, 'Ratings stay in this browser.');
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
  assert.equal(ctx.els['pp-msg'].textContent, 'Local mode: ratings stay in this browser.');
  assert.equal(ctx.els['pp-msg'].classList.contains('ok'), true);
  assert.equal(ctx.els['pp-status'].textContent, 'Connected as Alice - switch to Cloud to sync.');
  assert.equal(ctx.els['pp-mode-local'].classList.contains('on'), true);

  ctx.els['pp-mode-cloud'].click();
  await flush();
  patches = callsOf(ctx.chrome, 'qs2_setSettings').map((m) => m.patch);
  assertDeep(patches[patches.length - 1], { storageMode: 'sync' });
  assert.equal(ctx.els['pp-msg'].textContent, 'Cloud sync is on.');
  assert.match(ctx.els['pp-status'].textContent, /Syncing as Alice/);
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
  assert.match(ctx.els['pp-msg'].textContent, /Enter your Backloggd username/);

  ctx.els['pp-username'].value = 'Alice';
  ctx.els['pp-start'].click();
  await flush(20);
  const els = ctx.els;
  assert.equal(callsOf(ctx.chrome, 'qs2_startChallenge')[0].username, 'Alice');
  assert.equal(els['pp-step-token'].classList.contains('hidden'), false);
  assert.equal(els['pp-step-user'].classList.contains('hidden'), true);
  assert.equal(els['pp-token'].textContent, 'TOK123');
  assert.equal(els['pp-instruct-token'].textContent, 'TOK123');
  assert.match(els['pp-expiry'].textContent, /Token expires/);
  assert.equal(els['pp-newlist-link'].href, 'https://backloggd.com/u/Alice/lists');
  assert.equal(els['pp-copy'].disabled, false);
  // The automatic list check ran once and its failure is the visible state.
  const verify = callsOf(ctx.chrome, 'qs2_verify');
  assert.equal(verify.length, 1);
  assert.equal(verify[0].token, 'TOK123');
  assert.equal(verify[0].carrier, 'list_title');
  assert.equal(els['pp-auto-fail'].classList.contains('hidden'), false);
  assert.match(els['pp-auto-fail'].textContent, /list titled/);
  assert.equal(els['pp-retry'].classList.contains('hidden'), false);
  assert.equal(els['pp-connect-status'].textContent, 'Connect check stopped.');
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
  assert.match(els['pp-msg'].textContent, /Syncing as Alice/);
  assert.equal(els['pp-main'].classList.contains('hidden'), false);
  assert.equal(els['pp-wizard'].classList.contains('hidden'), true);
  assert.match(els['pp-status'].textContent, /Syncing as Alice/);
  assert.equal(els['pp-cleanup'].classList.contains('hidden'), false);
  assert.match(els['pp-cleanup-text'].textContent, /delete the test list/);
  assert.equal(els['pp-cleanup-link'].href, 'https://backloggd.com/u/Alice/lists');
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
  assert.match(ctx.els['pp-cleanup-text'].textContent, /delete the token from your bio/);
  assert.equal(ctx.els['pp-cleanup-link'].href, 'https://backloggd.com/settings');
  assert.match(ctx.els['pp-status'].textContent, /Syncing as Alice/);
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
  assert.equal(ctx.els['pp-msg'].textContent, 'Token copied. Paste it as the title of a new public list.');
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
  assert.match(ctx.els['pp-msg'].textContent, /Copy manually: the token is selected/);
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
  assert.equal(ctx.els['pp-msg'].textContent, 'Sharing off.');

  ctx.els['pp-show-others'].checked = false;
  ctx.els['pp-show-others'].fire('change');
  await flush();
  assert.match(ctx.els['pp-msg'].textContent, /Hiding others/);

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
  assert.match(ctx.els['pp-msg'].textContent, /save_boom/);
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
  assert.equal(ctx.els['pp-disconnect'].textContent, 'Really disconnect? Click again to confirm');
  assert.equal(callsOf(ctx.chrome, 'qs2_disconnect').length, 0);

  ctx.fixtures.status = baseStatus({});
  ctx.els['pp-disconnect'].click();
  await flush(20);
  assert.equal(callsOf(ctx.chrome, 'qs2_disconnect').length, 1);
  assert.equal(ctx.els['pp-disconnect'].textContent, 'Disconnect this browser');
  assert.equal(ctx.els['pp-msg'].textContent, 'Disconnected.');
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
  assert.match(optsCtx.els['status-error'].textContent, /did not recognise this browser's signature/);
  assert.doesNotMatch(optsCtx.els['status-error'].textContent, /invalid_signature/);
  assert.match(optsCtx.els['status-attention'].textContent, /did not recognise/);
  assert.doesNotMatch(optsCtx.els['status-attention'].textContent, /invalid_signature/);

  const popCtx = bootPopup({
    fixtures: {
      settings: baseSettings({ storageMode: 'sync' }),
      status: popupConnectedStatus('Alice', { lastError: 'invalid_token' }),
    },
  });
  await flush();
  assert.equal(popCtx.els['pp-last-error'].textContent,
    'Last sync error: The token is malformed - start the challenge again.');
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
  assert.equal(optCopy.friendly('invalid_token'), 'The token is malformed - start the challenge again.');
  assert.equal(optCopy.explainError('invalid_token')[0], optCopy.friendly('invalid_token'));
  // The popup opts pass-through (carrier/hasToken) is preserved byte-identical.
  assert.match(popCopy.friendly('token_not_found', undefined, { carrier: 'bio' }), /in your bio yet/);
  assert.match(popCopy.friendly('token_not_found', undefined, { carrier: 'list' }), /list titled with the token yet/);
  // Where they differ today - codes the options ERROR_MESSAGES table owns -
  // the options headline and the popup friendly line stay exactly as they
  // were, mechanism unified but wording untouched.
  assert.equal(optCopy.explainError('rate_limited')[0], 'The server is asking us to slow down for a moment.');
  assert.equal(popCopy.friendly('rate_limited'), 'The server is limiting new tokens right now.');
  assert.equal(optCopy.explainError('queue_full')[0], 'Too many changes are waiting to be sent.');
  assert.equal(popCopy.friendly('queue_full'),
    'The sync queue is full - changes stay saved on this device and push once it drains.');
  // codeText: known code -> headline, unknown code -> raw, empty -> fallback.
  assert.match(optCopy.codeText('invalid_signature', 'Fallback sentence.'),
    /did not recognise this browser's signature/);
  assert.equal(optCopy.codeText('totally_unknown_code', 'Fallback sentence.'), 'totally_unknown_code');
  assert.equal(optCopy.codeText('', 'Fallback sentence.'), 'Fallback sentence.');
  assert.equal(optCopy.friendly('totally_unknown_code'), null);
});
