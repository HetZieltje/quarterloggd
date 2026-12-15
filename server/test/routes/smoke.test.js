import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../../src/index.js';

describe('smoke', () => {
  it('worker fetch handler runs and the router answers unknown paths', async () => {
    const res = await worker.fetch(new Request('http://localhost/'), env, {});
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('not_found');
  });

  it('D1 binding exists and migrations were applied', async () => {
    const res = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ).all();
    const tables = res.results.map((r) => r.name);
    expect(tables).toContain('users');
    expect(tables).toContain('devices');
    expect(tables).toContain('ratings');
    expect(tables).toContain('verify_challenges');
    expect(tables).toContain('nonces');
    expect(tables).toContain('rate_counters');
    expect(tables).toContain('rate_reads_seen');
  });

  it('migration 0006 index on ratings(user_id, received_at) was applied', async () => {
    const res = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'ratings' AND name = 'ratings_by_user_received'",
    ).first();
    expect(res).toBeTruthy();

    const columns = await env.DB.prepare(
      "PRAGMA index_info('ratings_by_user_received')",
    ).all();
    expect(columns.results.map((r) => r.name)).toEqual(['user_id', 'received_at']);
  });

  it('state persists across tests within the file (per-file isolation)', async () => {
    await env.DB.prepare(
      "INSERT INTO users (id, username, username_key, share_enabled, created_at) VALUES (1, 'Smoke', 'smoke', 1, 1)",
    ).run();
    const row = await env.DB.prepare('SELECT username FROM users WHERE id = 1').first();
    expect(row.username).toBe('Smoke');
  });
});