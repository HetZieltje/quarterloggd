'use strict';

// Node unit tests for options/export-core.js (format, strict validation and
// LWW merge). Run with: node --test test/unit/export-core.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const core = require('../../options/export-core.js');
const CORE_PATH = path.join(__dirname, '..', '..', 'options', 'export-core.js');

function rating(overrides) {
  return Object.assign({ gameId: '1104', stars: 4.25, updatedAt: 1700000000000 }, overrides);
}

function exportObject(overrides) {
  return Object.assign({
    format: 'bgd-qs-ratings',
    version: 1,
    exportedAt: 1700000000000,
    exportedBy: 'TestUser',
    extensionVersion: '2.0.0',
    ratings: [rating()]
  }, overrides);
}

test('loads as a Node module and as a page script (UMD guard)', () => {
  assert.equal(typeof core.validate, 'function');
  assert.equal(typeof core.merge, 'function');
  const sandbox = { self: {} };
  vm.runInNewContext(fs.readFileSync(CORE_PATH, 'utf8'), sandbox, { filename: CORE_PATH });
  assert.equal(typeof sandbox.self.BGDQSExport.validate, 'function');
  assert.equal(typeof sandbox.self.BGDQSExport.merge, 'function');
});

test('validate accepts a well-formed export and normalizes it', () => {
  const result = core.validate(exportObject());
  assert.equal(result.ok, true);
  const expected = exportObject();
  expected.accounts = [{ account: null, userId: null, publicId: null, ratings: expected.ratings }];
  assert.deepEqual(result.value, expected);
  assert.deepEqual(result.warnings, []);
});

test('validate accepts an empty ratings array', () => {
  const result = core.validate(exportObject({ ratings: [] }));
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.ratings, []);
});

test('validate accepts every quarter step from 0.5 to 5', () => {
  const ratings = [];
  for (let quarter = 2; quarter <= 20; quarter++) {
    ratings.push(rating({ gameId: String(quarter), stars: quarter / 4 }));
  }
  const result = core.validate(exportObject({ ratings }));
  assert.equal(result.ok, true);
  assert.equal(result.value.ratings.length, 19);
});

test('validate accepts 1- and 12-digit game ids and rejects other shapes', () => {
  for (const gameId of ['0', '7', '007', '123456789012']) {
    assert.equal(core.validate(exportObject({ ratings: [rating({ gameId })] })).ok, true, gameId);
  }
  for (const gameId of ['', '1234567890123', '12a', ' 12', '1.5', '-1', null, 123]) {
    const result = core.validate(exportObject({ ratings: [rating({ gameId })] }));
    assert.equal(result.ok, false, String(gameId));
    assert.match(result.error, /gameId/);
  }
});

test('validate rejects non-quarter, out-of-range and non-numeric stars', () => {
  for (const stars of [0.1, 0.25, 0.3, 4.2500001, 5.25, -1, NaN, Infinity, '4', null, undefined]) {
    const result = core.validate(exportObject({ ratings: [rating({ stars })] }));
    assert.equal(result.ok, false, String(stars));
    assert.match(result.error, /stars/);
  }
});

test('validate requires updatedAt to be a positive safe integer', () => {
  assert.equal(core.validate(exportObject({ ratings: [rating({ updatedAt: 1 })] })).ok, true);
  assert.equal(core.validate(exportObject({ ratings: [rating({ updatedAt: Number.MAX_SAFE_INTEGER })] })).ok, true);
  for (const updatedAt of [0, -1, 1.5, '123', NaN, Infinity, null, undefined]) {
    const result = core.validate(exportObject({ ratings: [rating({ updatedAt })] }));
    assert.equal(result.ok, false, String(updatedAt));
    assert.match(result.error, /updatedAt/);
  }
});

test('validate accepts stars-0 tombstones with ONE aggregate warning', () => {
  // The worker applies stars 0 as a delete, so the pre-check must not block it.
  const result = core.validate(exportObject({
    ratings: [rating({ gameId: '1', stars: 0 }), rating({ gameId: '2', stars: 0 }), rating({ gameId: '3' })]
  }));
  assert.equal(result.ok, true);
  assert.equal(result.value.ratings.length, 3);
  assert.equal(result.value.ratings[0].stars, 0);
  assert.equal(result.warnings.length, 1, 'one line, not one per record');
  assert.match(result.warnings[0], /2 tombstone records/);
});

test('validate accepts a title string but rejects other title types and oversize titles', () => {
  assert.equal(core.validate(exportObject({ ratings: [rating({ title: 'Cyberpunk 2077' })] })).ok, true);
  assert.equal(core.validate(exportObject({ ratings: [rating({ title: 42 })] })).ok, false);
  assert.equal(core.validate(exportObject({ ratings: [rating({ title: 'x'.repeat(4097) })] })).ok, false);
});

test('validate drops unknown fields, including log ids', () => {
  const data = exportObject({
    extra: 'ignored',
    ratings: [rating({ logId: 123456, deviceId: 'dev' })]
  });
  const result = core.validate(data);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.ratings[0], { gameId: '1104', stars: 4.25, updatedAt: 1700000000000 });
  assert.equal('extra' in result.value, false);
  assert.equal('logId' in result.value.ratings[0], false);
});

test('validate hard-fails on envelopes the worker also rejects', () => {
  const cases = [
    [null, /object/],
    [[], /object/],
    ['text', /object/],
    [exportObject({ format: 'other' }), /format/],
    [exportObject({ version: 2 }), /accounts/],
    [exportObject({ version: 3 }), /version/],
    [exportObject({ version: '1' }), /version/],
    [exportObject({ ratings: 'nope' }), /ratings/]
  ];
  for (const [data, pattern] of cases) {
    const result = core.validate(data);
    assert.equal(result.ok, false, String(data));
    assert.match(result.error, pattern);
  }
});

test('validate only warns on envelope metadata the worker ignores', () => {
  // importRatings never reads these three fields, so none of them can block an
  // import that the worker would accept.
  const cases = [
    [exportObject({ exportedAt: 0 }), /exportedAt/],
    [exportObject({ exportedAt: 'now' }), /exportedAt/],
    [exportObject({ exportedBy: 7 }), /exportedBy/],
    [exportObject({ exportedBy: 'x'.repeat(129) }), /exportedBy/],
    [exportObject({ extensionVersion: '' }), /extensionVersion/],
    [exportObject({ extensionVersion: 2 }), /extensionVersion/]
  ];
  for (const [data, pattern] of cases) {
    const result = core.validate(data);
    assert.equal(result.ok, true, String(data));
    assert.ok(result.warnings.some((w) => pattern.test(w)), JSON.stringify(result.warnings));
  }
  const missing = exportObject();
  delete missing.exportedAt;
  delete missing.extensionVersion;
  const result = core.validate(missing);
  assert.equal(result.ok, true);
  assert.equal(result.warnings.length, 2);
  assert.equal(result.value.exportedAt, 0);
  assert.equal(result.value.extensionVersion, null);
});

test('validate allows exportedBy to be null or absent', () => {
  assert.equal(core.validate(exportObject({ exportedBy: null })).ok, true);
  const data = exportObject();
  delete data.exportedBy;
  const result = core.validate(data);
  assert.equal(result.ok, true);
  assert.equal(result.value.exportedBy, null);
  assert.deepEqual(result.warnings, []);
});

test('validate rejects duplicate game ids in one file', () => {
  const result = core.validate(exportObject({
    ratings: [rating({ gameId: '42' }), rating({ gameId: '42', updatedAt: 1700000000001 })]
  }));
  assert.equal(result.ok, false);
  assert.match(result.error, /duplicate gameId 42/);
});

test('validate enforces the 50000 rating cap', () => {
  function many(count) {
    const ratings = [];
    for (let i = 0; i < count; i++) ratings.push(rating({ gameId: String(i) }));
    return ratings;
  }
  assert.equal(core.validate(exportObject({ ratings: many(core.MAX_RATINGS) })).ok, true);
  const over = core.validate(exportObject({ ratings: many(core.MAX_RATINGS + 1) }));
  assert.equal(over.ok, false);
  assert.match(over.error, /50000/);
});

test('parse handles valid and invalid JSON without throwing', () => {
  const valid = core.parse(JSON.stringify(exportObject()));
  assert.equal(valid.ok, true);
  assert.equal(valid.value.ratings.length, 1);
  assert.deepEqual(valid.warnings, []);

  // The worker-accepted shape passes the pre-check with warnings, not an error.
  const loose = core.parse(JSON.stringify(exportObject({
    exportedAt: 'now',
    ratings: [rating({ stars: 0 })]
  })));
  assert.equal(loose.ok, true);
  assert.equal(loose.warnings.length, 2);

  const invalid = core.parse('{not json');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error, 'invalid_json');

  assert.equal(core.parse(null).ok, false);
});

test('createExport drops tombstones and sorts game ids numerically', () => {
  const result = core.createExport([
    rating({ gameId: '10', stars: 2, updatedAt: 10 }),
    rating({ gameId: '2', stars: 1, updatedAt: 20 }),
    rating({ gameId: '7', stars: 0, updatedAt: 30 }) // tombstone
  ], { exportedBy: 'TestUser', extensionVersion: '2.0.0', now: 99 });
  assert.deepEqual(result.ratings.map(r => r.gameId), ['2', '10']);
  assert.equal(result.exportedAt, 99);
  assert.equal(result.exportedBy, 'TestUser');
  assert.equal(result.extensionVersion, '2.0.0');
  assert.equal(core.validate(result).ok, true);
});

test('createExport de-duplicates by game id keeping the newest timestamp', () => {
  const result = core.createExport([
    rating({ gameId: '5', stars: 1, updatedAt: 10 }),
    rating({ gameId: '5', stars: 3.5, updatedAt: 30 }),
    rating({ gameId: '5', stars: 2, updatedAt: 20 })
  ], { extensionVersion: '2.0.0', now: 99 });
  assert.equal(result.ratings.length, 1);
  assert.equal(result.ratings[0].stars, 3.5);
  assert.equal(result.ratings[0].updatedAt, 30);
});

test('createExport throws on invalid records', () => {
  assert.throws(() => core.createExport([rating({ gameId: 'abc' })], { extensionVersion: '2.0.0' }), /gameId/);
  assert.throws(() => core.createExport([rating({ updatedAt: 0 })], { extensionVersion: '2.0.0' }), /updatedAt/);
  assert.throws(() => core.createExport('nope', { extensionVersion: '2.0.0' }), /array/);
  // The writer stays strict even though the import pre-check only warns.
  assert.throws(() => core.createExport([rating()], {}), /extensionVersion/);
  assert.throws(() => core.createExport([rating()], { extensionVersion: '2.0.0', now: 0 }), /exportedAt/);
});

test('merge unions disjoint records sorted by game id', () => {
  const merged = core.merge(
    [rating({ gameId: '10', stars: 2, updatedAt: 100 })],
    [rating({ gameId: '2', stars: 1.25, updatedAt: 50 })]
  );
  assert.deepEqual(merged.map(r => [r.gameId, r.stars]), [['2', 1.25], ['10', 2]]);
});

test('merge is last-write-wins per game id (newer import wins)', () => {
  const merged = core.merge(
    [rating({ gameId: '42', stars: 4.75, updatedAt: 200 })],
    [rating({ gameId: '42', stars: 1, updatedAt: 100 })]
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].stars, 4.75);
  assert.equal(merged[0].updatedAt, 200);
});

test('merge keeps the existing value when the import is older', () => {
  const merged = core.merge(
    [rating({ gameId: '42', stars: 1, updatedAt: 100 })],
    [rating({ gameId: '42', stars: 4.75, updatedAt: 200 })]
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].stars, 4.75);
  assert.equal(merged[0].updatedAt, 200);
});

test('merge keeps the existing value on an updatedAt tie', () => {
  const merged = core.merge(
    [rating({ gameId: '42', stars: 2, updatedAt: 100 })],
    [rating({ gameId: '42', stars: 3, updatedAt: 100 })]
  );
  assert.equal(merged[0].stars, 3);
});

test('merge never resurrects a newer tombstone from existing', () => {
  const merged = core.merge(
    [rating({ gameId: '42', stars: 5, updatedAt: 100 })],
    [rating({ gameId: '42', stars: 0, updatedAt: 200 })]
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].stars, 0);
  assert.equal(merged[0].updatedAt, 200);
});

test('merge lets a newer import replace an older tombstone', () => {
  const merged = core.merge(
    [rating({ gameId: '42', stars: 3.25, updatedAt: 300 })],
    [rating({ gameId: '42', stars: 0, updatedAt: 200 })]
  );
  assert.equal(merged[0].stars, 3.25);
  assert.equal(merged[0].updatedAt, 300);
});

test('merge carries titles across without inventing or losing them', () => {
  const kept = core.merge(
    [rating({ gameId: '1', stars: 2, updatedAt: 200 })],
    [rating({ gameId: '1', stars: 1, updatedAt: 100, title: 'Old title' })]
  );
  assert.equal(kept[0].title, 'Old title');

  const replaced = core.merge(
    [rating({ gameId: '1', stars: 2, updatedAt: 300, title: 'New title' })],
    [rating({ gameId: '1', stars: 1, updatedAt: 100, title: 'Old title' })]
  );
  assert.equal(replaced[0].title, 'New title');
});

test('merge accepts an object map for existing and strips log ids', () => {
  const merged = core.merge(
    [rating({ gameId: '9', stars: 2.5, updatedAt: 200 })],
    {
      '9': rating({ gameId: '9', stars: 1, updatedAt: 100, logId: 777 }),
      'bgd_qs_log_acct_9': 777
    }
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].stars, 2.5);
  assert.equal('logId' in merged[0], false);
});

test('merge skips malformed records instead of throwing', () => {
  const merged = core.merge(
    [rating({ gameId: 'bad' }), rating({ gameId: '3', stars: 2, updatedAt: 10 })],
    [null, 'x', rating({ gameId: '4', stars: 1, updatedAt: 5 })]
  );
  assert.deepEqual(merged.map(r => r.gameId), ['3', '4']);
});

test('export -> JSON -> parse -> merge round trip', () => {
  const exported = core.createExport([
    rating({ gameId: '1', stars: 4.25, updatedAt: 100 }),
    rating({ gameId: '2', stars: 2, updatedAt: 200 })
  ], { exportedBy: 'TestUser', extensionVersion: '2.0.0', now: 500 });
  const parsed = core.parse(JSON.stringify(exported));
  assert.equal(parsed.ok, true);
  const merged = core.merge(parsed.value.ratings, [rating({ gameId: '2', stars: 1, updatedAt: 150 })]);
  assert.deepEqual(merged.map(r => [r.gameId, r.stars]), [['1', 4.25], ['2', 2]]);
});

// --- grouped v2 (E6 picker) ---
function grouped(overrides) {
  return Object.assign({
    format: 'bgd-qs-ratings', version: 2, exportedAt: 1700000000000,
    exportedBy: 'TestUser', extensionVersion: '2.6.0',
    accounts: [
      { account: 'Alice', userId: 42, publicId: 'a'.repeat(32), ratings: [rating({ gameId: '1', stars: 4.5 })] },
      { account: 'Bob', userId: 7, publicId: 'b'.repeat(32), ratings: [rating({ gameId: '1', stars: 2 })] }
    ]
  }, overrides);
}

test('v2: same gameId in two groups validates; duplicate within one group fails', () => {
  assert.equal(core.validate(grouped()).ok, true);
  const bad = grouped();
  bad.accounts[0].ratings.push(rating({ gameId: '1', updatedAt: 1700000000001 }));
  const r = core.validate(bad);
  assert.equal(r.ok, false);
  assert.match(r.error, /duplicate gameId 1/);
});

test('v2: total-across-groups 50000 cap (OQ7)', () => {
  function many(n, off) {
    const a = [];
    for (let i = 0; i < n; i++) a.push(rating({ gameId: String(off + i) }));
    return a;
  }
  const ok = grouped({ accounts: [
    { account: 'A', userId: 1, publicId: null, ratings: many(25000, 0) },
    { account: 'B', userId: 2, publicId: null, ratings: many(25000, 100000) }
  ] });
  assert.equal(core.validate(ok).ok, true);
  const over = grouped({ accounts: [
    { account: 'A', userId: 1, publicId: null, ratings: many(25000, 0) },
    { account: 'B', userId: 2, publicId: null, ratings: many(25001, 100000) }
  ] });
  const r = core.validate(over);
  assert.equal(r.ok, false);
  assert.match(r.error, /50000/);
});

test('v2: duplicate userId/publicId across groups hard-fails', () => {
  const a = grouped();
  a.accounts[1].userId = 42;
  assert.match(core.validate(a).error, /duplicate userId/);
  const b = grouped();
  b.accounts[1].publicId = 'a'.repeat(32);
  assert.match(core.validate(b).error, /duplicate publicId/);
});

test('v2: malformed group identity hard-fails; tombstone warns once aggregate', () => {
  const a = grouped();
  a.accounts[0].userId = -1;
  assert.equal(core.validate(a).ok, false);
  const b = grouped();
  b.accounts[0].publicId = 'bad id!';
  assert.equal(core.validate(b).ok, false);
  const c = grouped();
  c.accounts[0].ratings.push(rating({ gameId: '9', stars: 0 }));
  c.accounts[1].ratings.push(rating({ gameId: '8', stars: 0 }));
  const r = core.validate(c);
  assert.equal(r.ok, true);
  assert.equal(r.warnings.filter(w => /tombstone/.test(w)).length, 1);
});

test('v2: createExportGroups round-trip keeps per-group LWW only', () => {
  const out = core.createExportGroups([
    { account: 'Alice', userId: 42, publicId: 'a'.repeat(32), records: [rating({ gameId: '5', stars: 1, updatedAt: 10 }), rating({ gameId: '5', stars: 3, updatedAt: 30 })] },
    { account: 'Bob', userId: 7, publicId: null, records: [rating({ gameId: '5', stars: 2, updatedAt: 20 })] }
  ], { exportedBy: 'TestUser', extensionVersion: '2.6.0', now: 99 });
  assert.equal(out.version, 2);
  assert.equal(out.accounts.length, 2);
  assert.equal(out.accounts[0].ratings[0].stars, 3);
  assert.equal(out.accounts[1].ratings[0].stars, 2);
  const parsed = core.parse(JSON.stringify(out));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value.accounts.length, 2);
});

test('v1 file normalizes to a single-group wrapper keeping version 1', () => {
  const r = core.validate(exportObject());
  assert.equal(r.ok, true);
  assert.equal(r.value.version, 1);
  assert.equal(r.value.accounts.length, 1);
  assert.equal(r.value.accounts[0].account, null);
  assert.equal(r.value.accounts[0].ratings.length, 1);
});

test('v2: an empty group warns instead of passing silently', () => {
  const r = core.validate(grouped({ accounts: [
    { account: 'Alice', userId: 1, publicId: null, ratings: [rating({ gameId: '1' })] },
    { account: 'Bob', userId: 2, publicId: null, ratings: [] }
  ] }));
  assert.equal(r.ok, true);
  assert.ok(r.warnings.some((w) => /accounts\[1\] has no ratings/.test(w)), JSON.stringify(r.warnings));
});

test('v2: a duplicate non-null account label hard-fails', () => {
  const r = core.validate(grouped({ accounts: [
    { account: 'Alice', userId: 1, publicId: null, ratings: [rating({ gameId: '1' })] },
    { account: 'Alice', userId: 2, publicId: null, ratings: [rating({ gameId: '2' })] }
  ] }));
  assert.equal(r.ok, false);
  assert.match(r.error, /duplicate account Alice/);
});

test('v2: repeated null (unscoped) account labels are allowed', () => {
  const r = core.validate(grouped({ accounts: [
    { account: null, userId: 1, publicId: null, ratings: [rating({ gameId: '1' })] },
    { account: null, userId: 2, publicId: null, ratings: [rating({ gameId: '2' })] }
  ] }));
  assert.equal(r.ok, true);
});
