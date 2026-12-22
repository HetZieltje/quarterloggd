// Route tests: GET/POST/DELETE /v1/ratings* (ARCHITECTURE.md 7, 11).
// Clamped LWW, tombstones, caps, cursor pagination, since semantics,
// owner scoping.
import { describe, it, expect, beforeEach } from 'vitest';

import {
  testEnv,
  signedFetch,
  bindDevice,
  nextDeviceId,
  nextUsername,
  adminReset,
  resetRateCounters,
} from './helpers/client.js';
import { lwwWins } from '../../src/lww.js';

beforeEach(async () => {
  await adminReset();
  await resetRateCounters();
});

/** Bind a user and return the binding plus push/pull helpers. */
async function makeUser(username = nextUsername('ratings')) {
  const bound = await bindDevice({ username });
  expect(bound.verifyResponse.status).toBe(200);
  return bound;
}

function pushRatings(bound, ratings, pathAndQuery = '/v1/ratings') {
  return signedFetch({
    method: 'POST',
    pathAndQuery,
    body: { ratings },
    deviceId: bound.deviceId,
    keyPair: bound.keyPair,
  });
}

function pullRatings(bound, query = '') {
  return signedFetch({
    method: 'GET',
    pathAndQuery: `/v1/ratings${query}`,
    body: null,
    deviceId: bound.deviceId,
    keyPair: bound.keyPair,
  });
}

async function storedRow(userId, gameId) {
  return testEnv.DB
    .prepare('SELECT * FROM ratings WHERE user_id = ? AND game_id = ?')
    .bind(userId, gameId)
    .first();
}

describe('ratings push/pull', () => {
  it('pushes valid records and pulls them back owner-scoped', async () => {
    const bound = await makeUser();
    const now = Date.now();
    const res = await pushRatings(bound, [
      { gameId: '101', stars: 4.75, updatedAt: now - 5000 },
      { gameId: '102', stars: 0.5, updatedAt: now - 4000 },
      { gameId: '103', stars: 5, updatedAt: now - 3000 },
    ]);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.accepted).toBe(3);
    expect(data.rejected).toEqual([]);

    const pull = await pullRatings(bound);
    expect(pull.status).toBe(200);
    const pulled = await pull.json();
    expect(pulled.more).toBe(false);
    expect(pulled.cursor).toBeNull();
    expect(pulled.ratings).toHaveLength(3);
    const byGame = Object.fromEntries(pulled.ratings.map((r) => [r.gameId, r]));
    expect(byGame['101'].stars).toBe(4.75);
    expect(byGame['101'].updatedAt).toBe(now - 5000);
    expect(byGame['101'].deviceId).toBe(bound.deviceId);
    expect(byGame['103'].stars).toBe(5);
  });

  it('push is idempotent: re-pushing the same records changes nothing', async () => {
    const bound = await makeUser();
    const now = Date.now();
    const records = [{ gameId: '201', stars: 3.5, updatedAt: now - 1000 }];
    const first = await pushRatings(bound, records);
    expect((await first.json()).accepted).toBe(1);
    const second = await pushRatings(bound, records);
    expect((await second.json()).accepted).toBe(1);
    const row = await storedRow(bound.userId, '201');
    expect(row.stars).toBe(3.5);
    expect(row.updated_at).toBe(now - 1000);
  });

  it('rejects invalid records with reasons while accepting valid ones', async () => {
    const bound = await makeUser();
    const now = Date.now();
    const res = await pushRatings(bound, [
      { gameId: 'abc', stars: 4, updatedAt: now }, // invalid game id
      { gameId: '1234567890123', stars: 4, updatedAt: now }, // 13 digits
      { gameId: '01', stars: 4, updatedAt: now }, // non-canonical leading zero
      { gameId: '301', stars: 0.1, updatedAt: now }, // off-grid stars
      { gameId: '302', stars: 5.5, updatedAt: now }, // out of range
      { gameId: '303', stars: 4, updatedAt: 0 }, // bad timestamp
      { gameId: '304', stars: 4 }, // missing timestamp
      { gameId: '305', stars: 4, updatedAt: now - 1000 }, // valid
      null, // not an object
    ]);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.accepted).toBe(1);
    expect(data.rejected).toHaveLength(8);
    const reasons = data.rejected.map((r) => r.reason);
    expect(reasons).toContain('invalid_game_id');
    expect(reasons).toContain('invalid_stars');
    expect(reasons).toContain('invalid_updated_at');
    expect(reasons).toContain('invalid_record');
  });

  it('rejects updatedAt 0 with invalid_updated_at (server keeps rejecting non-positive stamps)', async () => {
    const bound = await makeUser();
    const res = await pushRatings(bound, [
      { gameId: '306', stars: 4, updatedAt: 0 },
      { gameId: '307', stars: 4, updatedAt: -1 },
    ]);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.accepted).toBe(0);
    expect(data.rejected).toEqual([
      { gameId: '306', reason: 'invalid_updated_at' },
      { gameId: '307', reason: 'invalid_updated_at' },
    ]);
  });

  it('accepts boundary stars: 0 (tombstone), 0.5 and 5; rejects 0.25', async () => {
    const bound = await makeUser();
    const now = Date.now();
    const res = await pushRatings(bound, [
      { gameId: '401', stars: 0, updatedAt: now - 4000 },
      { gameId: '402', stars: 0.25, updatedAt: now - 3000 },
      { gameId: '403', stars: 0.5, updatedAt: now - 2000 },
      { gameId: '404', stars: 5, updatedAt: now - 1000 },
    ]);
    const data = await res.json();
    expect(data.accepted).toBe(3);
    expect(data.rejected).toEqual([{ gameId: '402', reason: 'invalid_stars' }]);
    expect((await storedRow(bound.userId, '401')).stars).toBe(0);
    expect(await storedRow(bound.userId, '402')).toBeNull();
    expect((await storedRow(bound.userId, '403')).stars).toBe(0.5);
    expect((await storedRow(bound.userId, '404')).stars).toBe(5);
  });

  it('enforces the batch cap of 500 records', async () => {
    const bound = await makeUser();
    const now = Date.now();
    const ratings = Array.from({ length: 501 }, (_, i) => ({
      gameId: String(5000 + i),
      stars: 4,
      updatedAt: now - i,
    }));
    const res = await pushRatings(bound, ratings);
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toBe('batch_too_large');
    expect(data.cap).toBe(500);
    expect(data.received).toBe(501);
  });

  it('accepts exactly 500 records', async () => {
    const bound = await makeUser();
    const now = Date.now();
    const ratings = Array.from({ length: 500 }, (_, i) => ({
      gameId: String(6000 + i),
      stars: 4,
      updatedAt: now - i,
    }));
    const res = await pushRatings(bound, ratings);
    expect(res.status).toBe(200);
    expect((await res.json()).accepted).toBe(500);
  });
});

describe('clamped LWW', () => {
  it('older updatedAt loses to a newer one', async () => {
    const bound = await makeUser();
    const now = Date.now();
    await pushRatings(bound, [{ gameId: '701', stars: 2, updatedAt: now - 1000 }]);
    await pushRatings(bound, [{ gameId: '701', stars: 4.5, updatedAt: now - 500 }]);
    const row = await storedRow(bound.userId, '701');
    expect(row.stars).toBe(4.5);
    expect(row.updated_at).toBe(now - 500);
  });

  it('newer updatedAt loses to an older one (no resurrecting stale pushes)', async () => {
    const bound = await makeUser();
    const now = Date.now();
    await pushRatings(bound, [{ gameId: '702', stars: 4.5, updatedAt: now - 500 }]);
    await pushRatings(bound, [{ gameId: '702', stars: 1, updatedAt: now - 5000 }]);
    const row = await storedRow(bound.userId, '702');
    expect(row.stars).toBe(4.5);
    expect(row.updated_at).toBe(now - 500);
  });

  it('reports staleIds for exactly the games the LWW guard kept', async () => {
    const bound = await makeUser();
    const now = Date.now();
    await pushRatings(bound, [
      { gameId: '710', stars: 4.5, updatedAt: now - 500 },
      { gameId: '711', stars: 2, updatedAt: now - 500 },
    ]);
    const res = await pushRatings(bound, [
      { gameId: '710', stars: 1, updatedAt: now - 5000 }, // stale: older stamp
      { gameId: '711', stars: 5, updatedAt: now - 1000 }, // stale: older stamp
      { gameId: '712', stars: 3, updatedAt: now - 100 }, // fresh: accepted
    ]);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.accepted).toBe(3);
    expect(data.stale).toBe(2);
    expect(data.staleIds.sort()).toEqual(['710', '711']);
    // The kept values are untouched.
    expect((await storedRow(bound.userId, '710')).stars).toBe(4.5);
    expect((await storedRow(bound.userId, '711')).stars).toBe(2);
    expect((await storedRow(bound.userId, '712')).stars).toBe(3);
  });

  it('ties break by lexicographically greater deviceId', async () => {
    const username = nextUsername('tiebreak');
    const alpha = await bindDevice({ username, deviceId: 'dev-alpha-1' });
    // Same keypair reused here; distinct deviceIds still exercise the
    // lexicographic tie-break below.
    const zulu = await bindDevice({ username, deviceId: 'dev-zulu-1', keyPair: alpha.keyPair });
    expect(alpha.userId).toBe(zulu.userId); // same user

    const now = Date.now();
    const ts = now - 1000;
    // Zulu writes first.
    await pushRatings(zulu, [{ gameId: '703', stars: 3, updatedAt: ts }]);
    // Alpha writes the same timestamp: loses the tie.
    await pushRatings(alpha, [{ gameId: '703', stars: 1, updatedAt: ts }]);
    let row = await storedRow(alpha.userId, '703');
    expect(row.stars).toBe(3);
    expect(row.device_id).toBe('dev-zulu-1');

    // Zulu writes the same timestamp again with different stars: equal ts,
    // equal deviceId -> no-op (idempotent).
    await pushRatings(zulu, [{ gameId: '703', stars: 2.5, updatedAt: ts }]);
    row = await storedRow(alpha.userId, '703');
    expect(row.stars).toBe(3);

    // A greater timestamp wins regardless of deviceId.
    await pushRatings(alpha, [{ gameId: '703', stars: 5, updatedAt: ts + 1 }]);
    row = await storedRow(alpha.userId, '703');
    expect(row.stars).toBe(5);
    expect(row.device_id).toBe('dev-alpha-1');
  });

  it('clamps future-stamped pushes to server receive time', async () => {
    const bound = await makeUser();
    const before = Date.now();
    const res = await pushRatings(bound, [
      { gameId: '704', stars: 4, updatedAt: before + 365 * 86_400_000 }, // one year ahead
    ]);
    expect((await res.json()).accepted).toBe(1);
    const row = await storedRow(bound.userId, '704');
    const after = Date.now();
    // Clamped into the server receive window, never the future stamp.
    expect(row.updated_at).toBeGreaterThanOrEqual(before);
    expect(row.updated_at).toBeLessThanOrEqual(after);
    // received_at is the audit stamp.
    expect(row.received_at).toBeGreaterThanOrEqual(before);
    expect(row.received_at).toBeLessThanOrEqual(after);
  });

  it('a clamped future stamp cannot permanently override newer honest values', async () => {
    const bound = await makeUser();
    // Malicious device stamps one year ahead; clamped to now (T1).
    await pushRatings(bound, [{ gameId: '705', stars: 1, updatedAt: Date.now() + 365 * 86_400_000 }]);
    const clamped = await storedRow(bound.userId, '705');
    // Real time advances, then an honest device pushes its current clock:
    // strictly newer than the clamped value, so it wins.
    await new Promise((r) => setTimeout(r, 5));
    await pushRatings(bound, [{ gameId: '705', stars: 5, updatedAt: Date.now() }]);
    const row = await storedRow(bound.userId, '705');
    expect(row.stars).toBe(5);
    expect(row.updated_at).toBeGreaterThan(clamped.updated_at);
  });
});

describe('tombstones', () => {
  it('DELETE writes a stars-0 tombstone and never removes the row', async () => {
    const bound = await makeUser();
    const now = Date.now();
    await pushRatings(bound, [{ gameId: '801', stars: 4.5, updatedAt: now - 2000 }]);

    const del = await signedFetch({
      method: 'DELETE',
      pathAndQuery: '/v1/ratings/801',
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({
      ok: true,
      gameId: '801',
      stars: 0,
      tombstoneWon: true,
    });

    // The row still exists, with stars 0.
    const row = await storedRow(bound.userId, '801');
    expect(row).toBeTruthy();
    expect(row.stars).toBe(0);

    // Tombstones flow through pull like any record.
    const pull = await pullRatings(bound);
    const pulled = await pull.json();
    expect(pulled.ratings).toHaveLength(1);
    expect(pulled.ratings[0].stars).toBe(0);
  });

  it('DELETE of a never-pushed game creates a tombstone row', async () => {
    const bound = await makeUser();
    const del = await signedFetch({
      method: 'DELETE',
      pathAndQuery: '/v1/ratings/802',
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(del.status).toBe(200);
    const row = await storedRow(bound.userId, '802');
    expect(row.stars).toBe(0);
  });

  it('DELETE validates the game id', async () => {
    const bound = await makeUser();
    const res = await signedFetch({
      method: 'DELETE',
      pathAndQuery: '/v1/ratings/not-a-game-id',
      body: null,
      deviceId: bound.deviceId,
      keyPair: bound.keyPair,
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_game_id');
  });
});

describe('SQL LWW agrees with lwwWins', () => {
  // The production decision lives in the conditional upsert's WHERE; lwwWins
  // is the reference implementation the units exercise. These cases assert the
  // two agree on older/newer/tie/equal-pair so a change to one cannot split
  // the decision from the write (server audit F1).
  it('newer wins, older loses, tie goes to the greater device id', async () => {
    const username = nextUsername('ratings');
    const bound = await bindDevice({ username });
    expect(bound.verifyResponse.status).toBe(200);
    const second = await bindDevice({ username });
    expect(second.verifyResponse.status).toBe(200);

    const base = Date.now() - 10_000;
    await pushRatings(bound, [{ gameId: '950', stars: 2, updatedAt: base }]);

    const devices = [bound.deviceId, second.deviceId].sort();
    const hi = devices[1];
    const hiBound = hi === bound.deviceId ? bound : second;
    const loBound = hi === bound.deviceId ? second : bound;

    // Older loses.
    let before = await storedRow(bound.userId, '950');
    let expected = lwwWins(
      { updatedAt: base - 5000, deviceId: loBound.deviceId },
      { updatedAt: before.updated_at, deviceId: before.device_id },
    );
    await pushRatings(loBound, [{ gameId: '950', stars: 1, updatedAt: base - 5000 }]);
    let after = await storedRow(bound.userId, '950');
    expect(expected).toBe(false);
    expect(after.device_id).toBe(before.device_id);
    expect(after.updated_at).toBe(before.updated_at);

    // Newer wins.
    before = after;
    expected = lwwWins(
      { updatedAt: base + 5000, deviceId: hiBound.deviceId },
      { updatedAt: before.updated_at, deviceId: before.device_id },
    );
    await pushRatings(hiBound, [{ gameId: '950', stars: 3, updatedAt: base + 5000 }]);
    after = await storedRow(bound.userId, '950');
    expect(expected).toBe(true);
    expect(after.device_id).toBe(hiBound.deviceId);
    expect(after.updated_at).toBe(base + 5000);

    // Tie: the lexicographically greater device id wins.
    before = after;
    expected = lwwWins(
      { updatedAt: before.updated_at, deviceId: loBound.deviceId },
      { updatedAt: before.updated_at, deviceId: before.device_id },
    );
    await pushRatings(loBound, [{ gameId: '950', stars: 4, updatedAt: before.updated_at }]);
    after = await storedRow(bound.userId, '950');
    expect(expected).toBe(false);
    expect(after.device_id).toBe(hiBound.deviceId);

    // Equal pair (same device, same stamp) is a no-op.
    before = after;
    expected = lwwWins(
      { updatedAt: before.updated_at, deviceId: hiBound.deviceId },
      { updatedAt: before.updated_at, deviceId: before.device_id },
    );
    await pushRatings(hiBound, [{ gameId: '950', stars: 5, updatedAt: before.updated_at }]);
    after = await storedRow(bound.userId, '950');
    expect(expected).toBe(false);
    expect(after.device_id).toBe(hiBound.deviceId);
    expect(after.updated_at).toBe(before.updated_at);
  });
});

describe('pull semantics: since, cursor, caps', () => {
  it('since= filters on server receive time, so a skewed peer clock cannot hide a row', async () => {
    const bound = await makeUser();
    const now = Date.now();
    // Two rows with extreme client stamps but known server receive times, plus
    // one inside the since-overlap window.
    await testEnv.DB.prepare(
      `INSERT INTO ratings (user_id, game_id, stars, updated_at, received_at, device_id)
       VALUES (?, '901', 1, ?, ?, 'seed')`,
    )
      .bind(bound.userId, now + 86_400_000, now - 70_000) // future stamp, received before the overlap window
      .run();
    await testEnv.DB.prepare(
      `INSERT INTO ratings (user_id, game_id, stars, updated_at, received_at, device_id)
       VALUES (?, '902', 2, ?, ?, 'seed')`,
    )
      .bind(bound.userId, now - 86_400_000, now - 500) // old stamp, received inside the window
      .run();
    await testEnv.DB.prepare(
      `INSERT INTO ratings (user_id, game_id, stars, updated_at, received_at, device_id)
       VALUES (?, '904', 4, ?, ?, 'seed')`,
    )
      .bind(bound.userId, now - 60_000, now - 30_000) // received before since but inside the overlap window
      .run();
    await pushRatings(bound, [{ gameId: '903', stars: 3, updatedAt: now - 1000 }]);

    const mid = now - 1500;
    const res = await pullRatings(bound, `?since=${mid}`);
    const data = await res.json();
    // 901 is excluded (received before the overlap window) even though its
    // updated_at is newer; 902 is included (received after since) even though
    // its updated_at is older; 904 is included because the overlap window
    // re-delivers rows received just before since (concurrent-push race).
    expect(data.ratings.map((r) => r.gameId)).toEqual(['902', '903', '904']);
    // serverNow lets the client anchor the next since= on server time.
    expect(data.serverNow).toBeGreaterThanOrEqual(now);
    expect(data.serverNow).toBeLessThanOrEqual(Date.now());
  });

  it('since older than tombstone retention degrades to a full pull', async () => {
    const bound = await makeUser();
    const now = Date.now();
    // A row older than the 90-day tombstone retention, seeded directly.
    await testEnv.DB.prepare(
      `INSERT INTO ratings (user_id, game_id, stars, updated_at, received_at, device_id)
       VALUES (?, '905', 0, ?, ?, 'seed')`,
    )
      .bind(bound.userId, now - 91 * 86_400_000, now - 91 * 86_400_000)
      .run();
    await pushRatings(bound, [{ gameId: '906', stars: 2, updatedAt: now - 1000 }]);

    // since= is older than retention -> ignored -> full pull includes the old tombstone.
    const res = await pullRatings(bound, `?since=${now - 91 * 86_400_000}`);
    const data = await res.json();
    const games = data.ratings.map((r) => r.gameId).sort();
    expect(games).toEqual(['905', '906']);
  });

  it('a future since degrades to a full pull instead of skipping rows', async () => {
    const bound = await makeUser();
    await pushRatings(bound, [{ gameId: '907', stars: 4, updatedAt: Date.now() - 1000 }]);

    // Clamping to now would hide this row; a full pull re-delivers it.
    const res = await pullRatings(bound, `?since=${Date.now() + 3_600_000}`);
    const data = await res.json();
    expect(data.ratings.map((r) => r.gameId)).toContain('907');
  });

  it('rejects a malformed since parameter', async () => {
    const bound = await makeUser();
    const res = await pullRatings(bound, '?since=abc');
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_since');
  });

  it('paginates with cursors, 500 rows per page', async () => {
    const bound = await makeUser();
    // Seed 501 rows with same-length game ids (text order == numeric order).
    await testEnv.DB.prepare(
      `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM seq WHERE x < 501)
       INSERT INTO ratings (user_id, game_id, stars, updated_at, received_at, device_id)
       SELECT ?, printf('100%04d', x), 4, 1000, 1000, 'seed' FROM seq`,
    )
      .bind(bound.userId)
      .run();

    const first = await pullRatings(bound);
    const firstData = await first.json();
    expect(firstData.ratings).toHaveLength(500);
    expect(firstData.more).toBe(true);
    expect(firstData.cursor).toBe('1000500');
    expect(firstData.ratings[0].gameId).toBe('1000001');

    const second = await pullRatings(bound, `?cursor=${firstData.cursor}`);
    const secondData = await second.json();
    expect(secondData.ratings).toHaveLength(1);
    expect(secondData.ratings[0].gameId).toBe('1000501');
    expect(secondData.more).toBe(false);
    expect(secondData.cursor).toBeNull();
  });

  it('rejects a malformed cursor', async () => {
    const bound = await makeUser();
    const res = await pullRatings(bound, '?cursor=abc');
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_cursor');
  });

  it('enforces the 100,000-ratings per-user cap', async () => {
    const bound = await makeUser();
    // Seed exactly 100,000 rows via a recursive CTE. Migration 0013's insert
    // trigger counts every row this statement writes, so the explicit set
    // below is a floor rather than the only source of the count.
    await testEnv.DB.prepare(
      `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM seq WHERE x < 100000)
       INSERT INTO ratings (user_id, game_id, stars, updated_at, received_at, device_id)
       SELECT ?, printf('2000000%05d', x), 4, 1000, 1000, 'seed' FROM seq`,
    )
      .bind(bound.userId)
      .run();
    await testEnv.DB
      .prepare('UPDATE users SET ratings_count = 100000 WHERE id = ?')
      .bind(bound.userId)
      .run();

    // A new game is rejected by the cap...
    const res = await pushRatings(bound, [{ gameId: '3000001', stars: 4, updatedAt: Date.now() }]);
    const data = await res.json();
    expect(data.accepted).toBe(0);
    expect(data.rejected).toHaveLength(1);
    expect(data.rejected[0].reason).toBe('user_cap');

    // ...but updating an existing game still works and does not grow the
    // maintained count.
    const upd = await pushRatings(bound, [
      { gameId: '200000000001', stars: 5, updatedAt: Date.now() },
    ]);
    expect((await upd.json()).accepted).toBe(1);
    const count = await testEnv.DB
      .prepare('SELECT ratings_count FROM users WHERE id = ?')
      .bind(bound.userId)
      .first();
    expect(count.ratings_count).toBe(100_000);
  });
});

describe('owner scoping', () => {
  it('one user cannot see or touch another user ratings through /v1/ratings*', async () => {
    const a = await makeUser();
    const b = await makeUser();
    await pushRatings(a, [{ gameId: '950', stars: 4.5, updatedAt: Date.now() - 1000 }]);

    // B's pull is empty.
    const bPull = await pullRatings(b);
    expect((await bPull.json()).ratings).toHaveLength(0);

    // B's DELETE writes B's own tombstone, leaving A's row untouched.
    const bDel = await signedFetch({
      method: 'DELETE',
      pathAndQuery: '/v1/ratings/950',
      body: null,
      deviceId: b.deviceId,
      keyPair: b.keyPair,
    });
    expect(bDel.status).toBe(200);
    const aRow = await storedRow(a.userId, '950');
    expect(aRow.stars).toBe(4.5); // A's value survives
    const bRow = await storedRow(b.userId, '950');
    expect(bRow.stars).toBe(0); // B tombstoned their own (new) row
  });

  it('blocks pushes from unverified (renamed) accounts', async () => {
    const username = nextUsername('unverified');
    const bound = await makeUser(username);
    // Null the username_key the way rename detection does.
    await testEnv.DB
      .prepare('UPDATE users SET username_key = NULL WHERE id = ?')
      .bind(bound.userId)
      .run();

    const res = await pushRatings(bound, [
      { gameId: '960', stars: 4, updatedAt: Date.now() },
    ]);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('unverified_account');
  });
});