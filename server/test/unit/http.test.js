// Unit tests: capped request-body reading (section 7).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { clientIp, readBodyCapped } from '../../src/http.js';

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

function ipRequest(headers) {
  return { headers: new Headers(headers) };
}

test('clientIp collapses IPv6 addresses to their /64 prefix', () => {
  // Two addresses in the same /64 must share one rate-limit bucket.
  const a = clientIp(ipRequest({ 'cf-connecting-ip': '2001:db8:1:2:3:4:5:6' }));
  const b = clientIp(ipRequest({ 'cf-connecting-ip': '2001:db8:1:2:ffff::1' }));
  assert.equal(a, '2001:db8:1:2::/64');
  assert.equal(b, '2001:db8:1:2::/64');
  // A different /64 is a different bucket.
  const c = clientIp(ipRequest({ 'cf-connecting-ip': '2001:db8:1:3::1' }));
  assert.equal(c, '2001:db8:1:3::/64');
  // Compressed and expanded forms of the same prefix agree.
  const d = clientIp(ipRequest({ 'cf-connecting-ip': '2001:0db8:0001:0002::99' }));
  assert.equal(d, '2001:db8:1:2::/64');
});

test('clientIp keeps an IPv4-mapped IPv6 address as its IPv4 caller', () => {
  // ::ffff:0:0/96 is an IPv4 address in IPv6 clothing. Collapsing it to its
  // /64 would put every IPv4 caller in that form into the one bucket
  // 0:0:0:0::/64 - the same bucket as ::1 - and throttle them all together.
  assert.equal(
    clientIp(ipRequest({ 'cf-connecting-ip': '::ffff:203.0.113.7' })),
    '203.0.113.7',
  );
  // The fully expanded hex form maps to the same caller.
  assert.equal(
    clientIp(ipRequest({ 'cf-connecting-ip': '0:0:0:0:0:ffff:cb00:7107' })),
    '203.0.113.7',
  );
  // Two different IPv4 callers stay in different buckets.
  assert.notEqual(
    clientIp(ipRequest({ 'cf-connecting-ip': '::ffff:203.0.113.7' })),
    clientIp(ipRequest({ 'cf-connecting-ip': '::ffff:198.51.100.9' })),
  );
  // ::1 is a real IPv6 host, not a mapped IPv4 one: it keeps its /64 key and
  // no longer shares it with an IPv4 caller.
  assert.equal(clientIp(ipRequest({ 'cf-connecting-ip': '::1' })), '0:0:0:0::/64');
  // The v4-compatible form (::1.2.3.4) is not the mapped form and stays a
  // /64 key.
  assert.equal(clientIp(ipRequest({ 'cf-connecting-ip': '::203.0.113.7' })), '0:0:0:0::/64');
});

test('clientIp leaves IPv4 and unparseable values untouched', () => {
  assert.equal(clientIp(ipRequest({ 'cf-connecting-ip': '203.0.113.7' })), '203.0.113.7');
  assert.equal(clientIp(ipRequest({})), 'unknown');
  // XFF fallback still takes the rightmost hop, IPv6-normalized.
  assert.equal(
    clientIp(ipRequest({ 'x-forwarded-for': '1.1.1.1, 2001:db8:9:8::1' })),
    '2001:db8:9:8::/64',
  );
});
