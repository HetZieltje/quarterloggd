// Anubis proof-of-work solver (release 2.3.0 "two-reader verify").
//
// Anubis v1.28.2 difficulty N means: find a nonce (decimal string) such that
// sha256(randomData + nonce) starts with N zero HEX digits, and the response
// is the FULL sha256 hex. The worker redeems the solution server-side (see
// server/src/anubis.js); this module only computes it.
//
// Runs where the extension needs it: the service worker imports it directly
// (QS2Pow). The solve loop is CHUNKED: it yields to the event loop between
// batches, so the service worker keeps answering messages while solving and
// no page UI is ever blocked (workers run off the UI thread anyway). The
// sha256 is a synchronous pure-JS implementation because ~1M awaited
// crypto.subtle.digest calls are orders of magnitude too slow (measured:
// per-hash awaits cost microseconds of scheduling each, the whole budget).
//
// Fast path: randomData is 128 hex chars (128 UTF-8 bytes, exactly two whole
// 64-byte blocks), so the message is block1+block2 (constant) + block3 (nonce
// + padding). The constant head blocks' compression is computed ONCE; every
// candidate hashes only the tail block from that midstate - roughly half the
// work of a naive per-hash implementation.
//
// Plain script (no bundler): QS2Pow in the service worker, CommonJS in tests.

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.QS2Pow = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Difficulty 5 = ~16^5 = ~1.05M expected hashes. The hard timeout bounds a
  // runaway solve (e.g. a server-side difficulty bump) so the wizard can show
  // an error instead of spinning forever.
  const SOLVE_TIMEOUT_MS = 20000;
  // Candidates per event-loop chunk: large enough to amortize the yield,
  // small enough that the SW stays responsive between chunks.
  var CHUNK_SIZE = 20000;
  // Server-supplied bounds. The real Anubis challenge carries 128 hex chars
  // of randomData at difficulty ~5, which is also the largest accepted
  // difficulty: difficulty 6 is ~16.7M expected hashes and lands at or past
  // SOLVE_TIMEOUT_MS on typical hardware, so it would reliably end in
  // pow_timeout and strand the wizard. Anything higher is rejected up front
  // instead of spinning. randomData is capped at 4x the real challenge size.
  var MAX_DIFFICULTY = 5;
  var MAX_RANDOM_DATA_LENGTH = 512;

  var K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
    0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
    0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
    0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  var H0 = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);

  function utf8(text) {
    return new TextEncoder().encode(String(text));
  }

  function hexOf(digestWords, outLen) {
    var out = '';
    for (var i = 0; i < outLen; i++) {
      var word = digestWords[i >> 2];
      var shift = 24 - (i & 3) * 8;
      var byte = (word >>> shift) & 0xff;
      out += (byte < 16 ? '0' : '') + byte.toString(16);
    }
    return out;
  }

  // One sha256 compression: expands the 16 message words into scratch (64
  // words, caller-provided so the hot loop can reuse one buffer) and mixes.
  function compress(state, w, scratch) {
    for (var j = 0; j < 16; j++) scratch[j] = w[j] | 0;
    for (var i = 16; i < 64; i++) {
      var x = scratch[i - 15];
      var s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      var y = scratch[i - 2];
      var s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      scratch[i] = (scratch[i - 16] + s0 + scratch[i - 7] + s1) | 0;
    }
    var h0 = state[0], h1 = state[1], h2 = state[2], h3 = state[3];
    var h4 = state[4], h5 = state[5], h6 = state[6], h7 = state[7];
    for (var r = 0; r < 64; r++) {
      var S1 = ((h4 >>> 6) | (h4 << 26)) ^ ((h4 >>> 11) | (h4 << 21)) ^ ((h4 >>> 25) | (h4 << 7));
      var ch = (h4 & h5) ^ (~h4 & h6);
      var temp1 = (h7 + S1 + ch + K[r] + scratch[r]) | 0;
      var S0 = ((h0 >>> 2) | (h0 << 30)) ^ ((h0 >>> 13) | (h0 << 19)) ^ ((h0 >>> 22) | (h0 << 10));
      var maj = (h0 & h1) ^ (h0 & h2) ^ (h1 & h2);
      var temp2 = (S0 + maj) | 0;
      h7 = h6; h6 = h5; h5 = h4; h4 = (h3 + temp1) | 0;
      h3 = h2; h2 = h1; h1 = h0;
      h0 = (temp1 + temp2) | 0;
    }
    var out = new Uint32Array(8);
    out[0] = (h0 + state[0]) | 0;
    out[1] = (h1 + state[1]) | 0;
    out[2] = (h2 + state[2]) | 0;
    out[3] = (h3 + state[3]) | 0;
    out[4] = (h4 + state[4]) | 0;
    out[5] = (h5 + state[5]) | 0;
    out[6] = (h6 + state[6]) | 0;
    out[7] = (h7 + state[7]) | 0;
    return out;
  }

  // General sha256 of arbitrary bytes -> lowercase hex. Correctness anchor
  // for the fast path (and used directly by the fallback).
  function sha256HexOfBytes(bytes) {
    var len = bytes.length;
    var bitLenHi = Math.floor(len / 536870912); // len*8 bits, high 32
    var bitLenLo = (len << 3) >>> 0;
    var padded = new Uint8Array((((len + 8) >> 6) + 1) << 6);
    padded.set(bytes);
    padded[len] = 0x80;
    var dv = new DataView(padded.buffer);
    dv.setUint32(padded.length - 8, bitLenHi);
    dv.setUint32(padded.length - 4, bitLenLo);
    var state = new Uint32Array(H0);
    var w = new Uint32Array(16);
    var scratch = new Uint32Array(64);
    for (var off = 0; off < padded.length; off += 64) {
      for (var j = 0; j < 16; j++) w[j] = dv.getUint32(off + j * 4);
      state = compress(state, w, scratch);
    }
    return hexOf(state, 32);
  }

  function sha256HexOfText(text) {
    return sha256HexOfBytes(utf8(text));
  }

  // Count of leading '0' hex digits (the Anubis difficulty measure).
  function leadingZeroHexCount(hex) {
    var n = 0;
    while (n < hex.length && hex.charAt(n) === '0') n++;
    return n;
  }

  /**
   * Solve sha256(randomData + decimalNonce) with `difficulty` leading zero
   * hex digits.
   *
   * @param {string} randomData  the challenge's random data (hex string)
   * @param {number} difficulty  leading zero hex digits required
   * @param {object} [opts] { timeoutMs, onProgress({hashes, elapsedMs}),
   *                          yieldFn (default setTimeout 0), chunkSize }
   * @returns {Promise<{nonce: string, response: string, hashes: number}>}
   *   response is the FULL sha256 hex.
   */
  function solve(randomData, difficulty, opts) {
    var o = opts || {};
    // Bound the server-supplied inputs before any hashing: an out-of-range
    // difficulty/randomData fails loud immediately (rejected promise, same
    // surface as a timeout) instead of burning the full solve timeout.
    if (
      typeof randomData !== 'string' || !randomData ||
      randomData.length > MAX_RANDOM_DATA_LENGTH
    ) {
      return Promise.reject(new Error('pow_random_data_out_of_range'));
    }
    // Fail fast on a malformed challenge: randomData is hex by contract, and
    // hashing non-hex input just burns the solve timeout on a solution the
    // server's parsing will reject.
    if (!/^[0-9a-fA-F]+$/.test(randomData)) {
      return Promise.reject(new Error('pow_random_data_invalid_hex'));
    }
    if (
      typeof difficulty !== 'number' || !isFinite(difficulty) ||
      Math.floor(difficulty) !== difficulty ||
      difficulty < 1 || difficulty > MAX_DIFFICULTY
    ) {
      return Promise.reject(new Error('pow_difficulty_out_of_range'));
    }
    var timeoutMs = (
      typeof o.timeoutMs === 'number' && isFinite(o.timeoutMs) && o.timeoutMs > 0
    ) ? Math.min(o.timeoutMs, SOLVE_TIMEOUT_MS) : SOLVE_TIMEOUT_MS;
    var chunkSize = (
      typeof o.chunkSize === 'number' && isFinite(o.chunkSize) && o.chunkSize > 0
    ) ? Math.min(Math.floor(o.chunkSize), CHUNK_SIZE) : CHUNK_SIZE;
    if (chunkSize < 1) chunkSize = 1;
    var yieldFn = o.yieldFn || function (fn) { setTimeout(fn, 0); };
    var prefix = new Array(difficulty + 1).join('0');

    var head = utf8(randomData);
    var startedAt = Date.now();

    return new Promise(function (resolve, reject) {
      var nonce = 0;
      var hashes = 0;
      var headMidstate = null;
      var headLenMod = head.length % 64;

      // Midstate over the constant head blocks (valid whenever the head ends
      // on a block boundary; the real challenge's 128-hex randomData does).
      if (headLenMod === 0 && head.length > 0) {
        var dvHead = new DataView(head.buffer, head.byteOffset, head.byteLength);
        var state = new Uint32Array(H0);
        var w = new Uint32Array(16);
        var headScratch = new Uint32Array(64);
        for (var off = 0; off < head.length; off += 64) {
          for (var j = 0; j < 16; j++) w[j] = dvHead.getUint32(off + j * 4);
          state = compress(state, w, headScratch);
        }
        headMidstate = state;
      }

      function fail(message) {
        reject(new Error(message));
      }

      // Decimal digits of n as ASCII bytes into buf (little helper so the
      // hot loop never allocates a TextEncoder pass per candidate).
      function nonceInto(n, buf) {
        var len = 0;
        var x = n;
        do { len++; x = (x / 10) | 0; } while (x > 0);
        for (var i = len - 1; i >= 0; i--) {
          buf[i] = 48 + (n % 10);
          n = (n / 10) | 0;
        }
        return len;
      }

      // Leading-zero-hex-digit check directly on the digest words (no string
      // building in the hot loop): difficulty*4 zero bits are required.
      var zeroBits = (difficulty | 0) * 4;
      function meetsTarget(words) {
        var bits = 0;
        for (var i = 0; i < 8; i++) {
          var word = words[i] >>> 0;
          if (word === 0) { bits += 32; continue; }
          if (word < 0x10000) { bits += 16; word <<= 16; }
          if (word < 0x1000000) { bits += 8; word <<= 8; }
          if (word < 0x10000000) { bits += 4; word <<= 4; }
          if (word < 0x40000000) { bits += 2; word <<= 2; }
          if (word < 0x80000000) { bits += 1; }
          break;
        }
        return bits >= zeroBits;
      }

      function chunk() {
        var w2 = new Uint32Array(16);
        var scratch = new Uint32Array(64);
        var tail = new Uint8Array(20); // nonces stay well under 20 digits
        var block = new Uint8Array(64);
        var dv = new DataView(block.buffer);
        var deadlineChunk = nonce + chunkSize;
        for (; nonce < deadlineChunk; nonce++) {
          var tailLen = nonceInto(nonce, tail);
          var totalLen = head.length + tailLen;
          var digest;
          if (headMidstate !== null && tailLen <= 55) {
            // Fast path: one compression for the tail block.
            block.set(tail.subarray(0, tailLen));
            block[tailLen] = 0x80;
            for (var z = tailLen + 1; z < 56; z++) block[z] = 0;
            // randomData is capped at 512 bytes, so totalLen * 8 stays below 2^32.
            dv.setUint32(56, 0);
            dv.setUint32(60, (totalLen * 8) >>> 0);
            for (var k = 0; k < 16; k++) w2[k] = dv.getUint32(k * 4);
            digest = compress(headMidstate, w2, scratch);
          } else {
            // General path (odd head lengths, huge nonces): full hash.
            var full = sha256HexOfBytes(concat(head, tail.subarray(0, tailLen)));
            hashes++;
            if (full.slice(0, prefix.length) === prefix) {
              resolve({ nonce: String(nonce), response: full, hashes: hashes });
              return;
            }
            continue;
          }
          hashes++;
          if (meetsTarget(digest) && hexOf(digest, 32).slice(0, prefix.length) === prefix) {
            resolve({ nonce: String(nonce), response: hexOf(digest, 32), hashes: hashes });
            return;
          }
        }
        if (Date.now() - startedAt > timeoutMs) {
          fail('pow_timeout');
          return;
        }
        if (typeof o.onProgress === 'function') {
          o.onProgress({ hashes: hashes, elapsedMs: Date.now() - startedAt });
        }
        yieldFn(chunk);
      }

      chunk();
    });
  }

  function concat(a, b) {
    var out = new Uint8Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  }

  return {
    SOLVE_TIMEOUT_MS: SOLVE_TIMEOUT_MS,
    CHUNK_SIZE: CHUNK_SIZE,
    MAX_DIFFICULTY: MAX_DIFFICULTY,
    MAX_RANDOM_DATA_LENGTH: MAX_RANDOM_DATA_LENGTH,
    sha256HexOfBytes: sha256HexOfBytes,
    sha256HexOfText: sha256HexOfText,
    leadingZeroHexCount: leadingZeroHexCount,
    solve: solve,
  };
});
