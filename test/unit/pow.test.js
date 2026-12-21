// PoW solver vectors (release 2.3.0): the pure-JS sha256 must agree with
// node:crypto, the response is the FULL hex digest, and difficulty N means N
// leading zero HEX digits of sha256(randomData + decimalNonce).
'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('./harness.js');

const QS2Pow = require('../../background/pow.js');

function nodeSha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

test('sha256HexOfText matches node:crypto on known vectors', function () {
  assert.equal(QS2Pow.sha256HexOfText(''), nodeSha256Hex(''));
  assert.equal(
    QS2Pow.sha256HexOfText('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  assert.equal(
    QS2Pow.sha256HexOfText('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
  );
  // 128-hex randomData-sized input (the real challenge shape, 64 bytes).
  const randomData = 'ab'.repeat(64);
  assert.equal(QS2Pow.sha256HexOfText(randomData), nodeSha256Hex(randomData));
  assert.equal(QS2Pow.sha256HexOfText(randomData + '0'), nodeSha256Hex(randomData + '0'));
  // Multi-block input (65+ bytes exercises the padding path).
  const long = 'x'.repeat(200);
  assert.equal(QS2Pow.sha256HexOfText(long), nodeSha256Hex(long));
});

test('leadingZeroHexCount counts leading zero hex digits', function () {
  assert.equal(QS2Pow.leadingZeroHexCount('0000abc'), 4);
  assert.equal(QS2Pow.leadingZeroHexCount('00abc'), 2);
  assert.equal(QS2Pow.leadingZeroHexCount('abc'), 0);
  assert.equal(QS2Pow.leadingZeroHexCount(''), 0);
});

test('solve finds a nonce whose full-hex response has the required leading zeros', async function () {
  const randomData = 'ef'.repeat(64);
  const solved = await QS2Pow.solve(randomData, 2, { chunkSize: 500 });
  assert.equal(typeof solved.nonce, 'string');
  assert.match(solved.nonce, /^\d+$/);
  // The response is the FULL sha256 hex of randomData + the decimal nonce,
  // cross-checked against node:crypto.
  assert.equal(solved.response, nodeSha256Hex(randomData + solved.nonce));
  assert.ok(solved.response.startsWith('00'), 'difficulty 2 = 2 leading zero hex digits');
  assert.ok(solved.hashes > 0);
});

test('solve difficulty 4 matches node:crypto and carries 4 leading zeros', async function () {
  const randomData = '31'.repeat(64); // the probe's known challenge prefix
  const solved = await QS2Pow.solve(randomData, 4, { chunkSize: 2000 });
  assert.equal(solved.response, nodeSha256Hex(randomData + solved.nonce));
  assert.ok(QS2Pow.leadingZeroHexCount(solved.response) >= 4);
});

test('solve uses the general path for an odd-length head and still matches node:crypto', async function () {
  const randomData = 'a'.repeat(63); // 63 bytes: no midstate fast path
  const solved = await QS2Pow.solve(randomData, 2, { chunkSize: 500 });
  assert.equal(solved.response, nodeSha256Hex(randomData + solved.nonce));
  assert.ok(solved.response.startsWith('00'));
});

test('solve reports progress and honors the hard timeout', async function () {
  const randomData = 'cd'.repeat(64);
  const progress = [];
  await assert.rejects(
    QS2Pow.solve(randomData, QS2Pow.MAX_DIFFICULTY, {
      timeoutMs: 30,
      chunkSize: 2000,
      onProgress: function (p) { progress.push(p); },
    }),
    function (err) { return err instanceof Error && err.message === 'pow_timeout'; },
  );
  assert.ok(progress.length > 0, 'onProgress fired before the timeout');
  assert.ok(progress.every(function (p) { return p.hashes > 0; }));
});

test('the accepted max difficulty stays within the solve timeout budget', function () {
  // Difficulty 6 is ~16.7M expected hashes, which lands at or past the 20 s
  // timeout on typical hardware; 5 is the largest difficulty a solve can
  // plausibly finish, so it is the accepted maximum.
  assert.equal(QS2Pow.MAX_DIFFICULTY, 5);
  assert.ok(QS2Pow.SOLVE_TIMEOUT_MS >= 20000);
});

test('solve rejects out-of-range difficulty/randomData up front instead of burning the timeout', async function () {
  const randomData = 'ef'.repeat(64);
  await assert.rejects(
    QS2Pow.solve(randomData, QS2Pow.MAX_DIFFICULTY + 1),
    function (err) { return err instanceof Error && err.message === 'pow_difficulty_out_of_range'; },
  );
  await assert.rejects(QS2Pow.solve(randomData, 0), /pow_difficulty_out_of_range/);
  await assert.rejects(QS2Pow.solve(randomData, 2.5), /pow_difficulty_out_of_range/);
  await assert.rejects(QS2Pow.solve(randomData, -1), /pow_difficulty_out_of_range/);
  await assert.rejects(QS2Pow.solve('', 2), /pow_random_data_out_of_range/);
  await assert.rejects(
    QS2Pow.solve('x'.repeat(QS2Pow.MAX_RANDOM_DATA_LENGTH + 1), 2),
    /pow_random_data_out_of_range/,
  );
  await assert.rejects(QS2Pow.solve(null, 2), /pow_random_data_out_of_range/);
  // An absurd chunkSize is clamped, not honored: the solve still completes.
  const solved = await QS2Pow.solve(randomData, 2, { chunkSize: 1000000000 });
  assert.equal(solved.response, nodeSha256Hex(randomData + solved.nonce));
});
