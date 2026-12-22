'use strict';

// Unit coverage for content/geometry.js, the shipping shared static-row
// geometry module. The other content tests boot a geometry STUB
// (content-fixtures.js), so this file boots the real IIFE over the same fake
// DOM and asserts the three public entry points on captured site markup.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('./harness.js');
const { createRig } = require('./content-fixtures.js');

const GEOM_SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'content', 'geometry.js'), 'utf8');

function bootGeometry() {
  const rig = createRig();
  // Replace the rig's stub with the real module.
  delete rig.windowObj.__bgdQSGeometry;
  rig.boot(GEOM_SRC, 'geometry.js');
  assert.ok(rig.windowObj.__bgdQSGeometry, 'geometry.js exposes window.__bgdQSGeometry');
  return { rig, geom: rig.windowObj.__bgdQSGeometry };
}

function staticRow(doc) {
  const row = doc.createElement('div');
  row.className = 'star-ratings-static';
  const bottom = doc.createElement('div');
  bottom.className = 'stars-bottom';
  const top = doc.createElement('div');
  top.className = 'stars-top';
  for (let i = 0; i < 5; i++) {
    const b = doc.createElement('span');
    b.className = 'star';
    bottom.appendChild(b);
    const t = doc.createElement('span');
    t.className = 'star';
    top.appendChild(t);
  }
  row.appendChild(bottom);
  row.appendChild(top);
  return row;
}

test('geometry rowGameId: direct game_id ancestor wins, non-numeric and tippy rows resolve null', function () {
  const { rig, geom } = bootGeometry();
  const doc = rig.doc;
  const scope = doc.createElement('div');
  scope.setAttribute('game_id', '5402');
  const row = staticRow(doc);
  scope.appendChild(row);
  doc.body.appendChild(scope);
  assert.equal(geom.rowGameId(row), '5402');
  // Cached positive resolution is revalidated against the owning card.
  assert.equal(geom.rowGameId(row), '5402');

  // A non-numeric game id is not a game id.
  const bad = doc.createElement('div');
  bad.setAttribute('game_id', 'not-a-number');
  const badRow = staticRow(doc);
  bad.appendChild(badRow);
  doc.body.appendChild(bad);
  assert.equal(geom.rowGameId(badRow), null);

  // The hidden tippy template / poppers are never real rows.
  const tippy = doc.createElement('div');
  tippy.className = 'tippy-box';
  const tippyRow = staticRow(doc);
  tippy.appendChild(tippyRow);
  doc.body.appendChild(tippy);
  assert.equal(geom.rowGameId(tippyRow), null);
});

test('geometry rowGameId: listing scope resolves one game card and rejects ambiguity', function () {
  const { rig, geom } = bootGeometry();
  const doc = rig.doc;
  const column = doc.createElement('div');
  column.className = 'col-cus-user-games';
  const cover = doc.createElement('div');
  cover.className = 'game-cover';
  cover.setAttribute('game_id', '112');
  const row = staticRow(doc);
  column.appendChild(cover);
  column.appendChild(row);
  doc.body.appendChild(column);
  assert.equal(geom.rowGameId(row), '112');

  // Two game cards in the scope: ambiguous, left to server truth.
  const ambiguous = doc.createElement('div');
  ambiguous.className = 'col-cus-user-games';
  for (const id of ['1', '2']) {
    const card = doc.createElement('div');
    card.className = 'game-cover';
    card.setAttribute('game_id', id);
    ambiguous.appendChild(card);
  }
  const aRow = staticRow(doc);
  ambiguous.appendChild(aRow);
  doc.body.appendChild(ambiguous);
  assert.equal(geom.rowGameId(aRow), null);
});

test('geometry fixStaticRow pins a uniform row and restores it', function () {
  const { rig, geom } = bootGeometry();
  const row = staticRow(rig.doc);
  rig.doc.body.appendChild(row);

  // Out-of-range or non-numeric values are refused before any write.
  [NaN, -0.5, 5.5, '3', null].forEach(function (bad) {
    assert.equal(geom.fixStaticRow(row, bad), false, 'stars=' + String(bad));
  });
  assert.equal(rig.doc.querySelector('.qs-glyph-pinned'), null);

  assert.equal(geom.fixStaticRow(row, 3.75), true);
  assert.equal(row.classList.contains('qs-glyph-pinned'), true);
  assert.equal(row.style.getPropertyValue('--qs-star-w'), '10px');
  // The .75 step clips at the glyph's right elbow, expressed as a right inset.
  const top = row.querySelector('.stars-top');
  assert.equal(top.style.width, '10px');
  assert.match(top.style.clipPath, /^inset\(0px 3\.3\d+px 0px 0px\)$/);

  geom.restoreStaticRow(row);
  assert.equal(row.classList.contains('qs-glyph-pinned'), false);
  assert.equal(row.style.getPropertyValue('--qs-star-w'), '');
  assert.equal(top.style.width, '');
  assert.equal(top.style.clipPath, '');
});

test('geometry fixStaticRow falls back to per-span pins when twin widths differ', function () {
  const { rig, geom } = bootGeometry();
  const row = staticRow(rig.doc);
  rig.doc.body.appendChild(row);
  const bottom = row.querySelector('.stars-bottom').querySelectorAll('.star');
  const top = row.querySelector('.stars-top').querySelectorAll('.star');
  bottom[0]._rect = { left: 0, top: 0, right: 12, bottom: 20, width: 12, height: 20 };

  assert.equal(geom.fixStaticRow(row, 2), true);
  assert.equal(row.classList.contains('qs-glyph-pinned'), false, 'uniform pin is not used');
  assert.equal(top[0].style.width, '12px', 'pink span pinned to its gray twin');
  assert.equal(top[1].style.width, '10px');
});

test('geometry glyphInfoFor reads text glyphs and ::before content', function () {
  const { rig, geom } = bootGeometry();
  const doc = rig.doc;
  assert.equal(geom.glyphInfoFor(null), null);

  // Objects built in the vm realm have foreign prototypes, so compare through
  // a JSON round-trip (same as options-popup.test.js).
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const text = doc.createElement('span');
  text.textContent = '\u2605';
  text._computed = { fontFamily: 'TestFont', fontSize: '16px' };
  // The fake getComputedStyle exposes no fontWeight, so the module's '400'
  // default is the documented fallback here.
  assert.deepEqual(plain(geom.glyphInfoFor(text)),
    { char: '\u2605', family: 'TestFont', size: 16, weight: '400' });

  const before = doc.createElement('span');
  before._computed = { fontFamily: 'Fallback', fontSize: '12px' };
  before._computedBefore = { content: '"\uF005"', fontFamily: 'FontAwesome', fontSize: '20px' };
  assert.deepEqual(plain(geom.glyphInfoFor(before)),
    { char: '\uF005', family: 'FontAwesome', size: 20, weight: '400' });
});
