// Fake timers: runNext must fire the lowest-delay pending timer (stable
// insertion order on ties), not merely the earliest-created one.
'use strict';

const assert = require('node:assert/strict');
const { test } = require('./harness.js');
const { createFakeTimers } = require('./fakes.js');

test('runNext fires a later-created short-delay timer before an earlier long-delay one', async function () {
  const timers = createFakeTimers();
  const fired = [];
  timers.setTimeout(async function () { fired.push('long'); }, 5000);
  timers.setTimeout(async function () { fired.push('short'); }, 10);
  assert.equal(await timers.runNext(), true);
  assert.deepEqual(fired, ['short']);
  assert.equal(await timers.runNext(), true);
  assert.deepEqual(fired, ['short', 'long']);
  assert.equal(await timers.runNext(), false);
});

test('runNext keeps stable insertion order for equal delays', async function () {
  const timers = createFakeTimers();
  const fired = [];
  timers.setTimeout(async function () { fired.push('first'); }, 100);
  timers.setTimeout(async function () { fired.push('second'); }, 100);
  timers.setTimeout(async function () { fired.push('third'); }, 100);
  await timers.runAll();
  assert.deepEqual(fired, ['first', 'second', 'third']);
});

test('runAll fires in due-delay order regardless of creation order', async function () {
  const timers = createFakeTimers();
  const fired = [];
  timers.setTimeout(async function () { fired.push('c-300'); }, 300);
  timers.setTimeout(async function () { fired.push('a-10'); }, 10);
  timers.setTimeout(async function () { fired.push('b-100'); }, 100);
  timers.setTimeout(async function () { fired.push('a2-10'); }, 10);
  await timers.runAll();
  assert.deepEqual(fired, ['a-10', 'a2-10', 'b-100', 'c-300']);
});

test('a cleared timer never fires and an empty runNext returns false', async function () {
  const timers = createFakeTimers();
  const fired = [];
  const id = timers.setTimeout(async function () { fired.push('cleared'); }, 1);
  timers.setTimeout(async function () { fired.push('kept'); }, 2);
  timers.clearTimeout(id);
  assert.equal(timers.size(), 1);
  assert.equal(await timers.runNext(), true);
  assert.deepEqual(fired, ['kept']);
  assert.equal(await timers.runNext(), false);
});
