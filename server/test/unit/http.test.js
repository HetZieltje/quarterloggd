// Unit tests: capped request-body reading (section 7).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { readBodyCapped } from '../../src/http.js';

function streamOf(...chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

test('readBodyCapped rejects a declared Content-Length over the cap', async () => {
  const request = { headers: new Headers({ 'content-length': '2048' }), body: null };
  assert.deepEqual(await readBodyCapped(request, 1024), { ok: false, tooLarge: true });
});

test('readBodyCapped accepts a declared Content-Length under the cap', async () => {
  const request = { headers: new Headers({ 'content-length': '3' }), body: streamOf('abc') };
  const read = await readBodyCapped(request, 1024);
  assert.equal(read.ok, true);
  assert.deepEqual(read.bytes, new TextEncoder().encode('abc'));
});

test('readBodyCapped counts the stream when Content-Length is absent', async () => {
  const request = { headers: new Headers(), body: streamOf('{"a":', '1}') };
  const read = await readBodyCapped(request, 1024);
  assert.equal(read.ok, true);
  assert.deepEqual(read.bytes, new TextEncoder().encode('{"a":1}'));
});

test('readBodyCapped fails once the streamed bytes exceed the cap', async () => {
  const request = { headers: new Headers(), body: streamOf('x'.repeat(600), 'y'.repeat(600)) };
  assert.deepEqual(await readBodyCapped(request, 1024), { ok: false, tooLarge: true });
});

test('readBodyCapped treats a bodyless request as empty', async () => {
  const request = { headers: new Headers(), body: null };
  assert.deepEqual(await readBodyCapped(request, 1024), { ok: true, bytes: new Uint8Array(0) });
});
