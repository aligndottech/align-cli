/**
 * The local-embedded client needs listDecisions, or `align context
 * sync --env local` - the no-account cold path, the launch story - dies with
 * "listDecisions is not a function" while the graph sits on disk.
 *
 * Test List:
 * 1. returns rows from the local DB with title and source_url
 * 2. respects the limit param
 * 3. rows carry the derived cite, matching what searchDecisions already does
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createLocalDb } from '../lib/local-db.js';
import { createLocalGatewayClient } from '../lib/local-gateway-client.js';

let dir: string;
let dbPath: string;
// Held so afterEach can close it: Windows refuses to unlink an open SQLite
// file (EBUSY), so a test that leaks the handle fails only on that OS - the
// exact shape the cross-platform job exists to catch, and did.
let client: ReturnType<typeof createLocalGatewayClient> | undefined;

beforeEach(() => {
  client = undefined;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ali602-local-'));
  dbPath = path.join(dir, 'graph.db');
  const db = createLocalDb(dbPath);
  db.insertDecision({
    title: 'Use Postgres 16 for new services',
    summary: 'summary a',
    sourceUrl: 'https://github.com/acme/api/pull/1441',
    platform: 'github',
  });
  db.insertDecision({
    title: 'Synchronous gRPC for service calls',
    summary: 'summary b',
    sourceUrl: null,
    platform: 'cli',
  });
  db.close();
});

afterEach(() => {
  client?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('local client listDecisions', () => {
  it('returns rows from the local DB with title and source_url', async () => {
    client = createLocalGatewayClient(dbPath);
    const rows = await client.listDecisions();
    expect(rows).toHaveLength(2);
    const titles = rows.map((r: { title: string }) => r.title);
    expect(titles).toContain('Use Postgres 16 for new services');
    const pg = rows.find((r: { title: string }) => r.title.startsWith('Use Postgres'));
    expect(pg?.source_url).toBe('https://github.com/acme/api/pull/1441');
  });

  it('respects the limit param', async () => {
    client = createLocalGatewayClient(dbPath);
    const rows = await client.listDecisions({ limit: 1 });
    expect(rows).toHaveLength(1);
  });

  it('rows carry the derived cite, matching searchDecisions', async () => {
    client = createLocalGatewayClient(dbPath);
    const rows = await client.listDecisions();
    const pg = rows.find((r: { title: string }) => r.title.startsWith('Use Postgres'));
    expect(pg?.cite).toBe('api#1441');
    // And a row with no source_url must not fabricate one (absent beats wrong).
    const grpc = rows.find((r: { title: string }) => r.title.startsWith('Synchronous'));
    expect(grpc?.cite).toBeUndefined();
  });
});

// Each listed row reads its links to say whether it is superseded or conflicted, so rows the caller can never be
// given (another platform, past the limit) must not be read at all: `--limit 20` on a 4,421-row graph read every row's links.
describe('local client listDecisions reads links only for rows it can return', () => {
  function seedRows(n: number): void {
    const db = createLocalDb(dbPath);
    for (let i = 0; i < n; i++) {
      db.insertDecision({ title: `Commit ${i}`, summary: `body ${i}`, sourceUrl: `https://github.com/acme/api/commit/c0ffee${i}`, platform: 'git' });
    }
    db.close();
  }
  async function linkReads(params: Parameters<ReturnType<typeof createLocalGatewayClient>['listDecisions']>[0]) {
    client = createLocalGatewayClient(dbPath, { cwd: dir });
    const spy = vi.spyOn(DatabaseSync.prototype, 'prepare');
    try {
      const rows = await client.listDecisions(params);
      return { rows, reads: spy.mock.calls.filter((a) => String(a[0]).includes('FROM decision_links')).length };
    } finally {
      spy.mockRestore();
    }
  }

  it('a limit of 2 reads the links of 2 rows', async () => {
    seedRows(10);
    const { rows, reads } = await linkReads({ all: true, limit: 2 });
    expect(rows).toHaveLength(2);
    expect(reads).toBe(2);
  });

  it('a limit of 0 returns nothing and reads nothing', async () => {
    seedRows(10);
    expect(await linkReads({ all: true, limit: 0 })).toEqual({ rows: [], reads: 0 });
  });

  it('rows of another platform are skipped before their links are read', async () => {
    seedRows(10);
    const { rows, reads } = await linkReads({ all: true, platform: 'cli', limit: 5 });
    expect(rows.map((r) => r.title)).toEqual(['Synchronous gRPC for service calls']);
    expect(reads).toBe(1);
  });

  it('status still filters before the limit: a superseded newest row is passed over, not counted', async () => {
    const db = createLocalDb(dbPath);
    const old = db.insertDecision({ title: 'Use REST', summary: 'r', sourceUrl: null, platform: 'cli' });
    const next = db.insertDecision({ title: 'Use GraphQL', summary: 'g', sourceUrl: null, platform: 'cli' });
    db.insertLink({ sourceId: next, targetId: old, relation: 'supersedes', confidence: 1 });
    db.close();
    const raw = new DatabaseSync(dbPath);
    raw.prepare(`UPDATE decisions SET created_at = '2030-01-02 00:00:00' WHERE id = ?`).run(old);
    raw.prepare(`UPDATE decisions SET created_at = '2030-01-01 00:00:00' WHERE id = ?`).run(next);
    raw.close();
    expect((await linkReads({ all: true, status: 'active', limit: 1 })).rows.map((r) => r.title)).toEqual(['Use GraphQL']);
    client?.close();
    const superseded = await linkReads({ all: true, status: 'superseded', limit: 1 });
    expect(superseded.rows.map((r) => [r.title, r.status])).toEqual([['Use REST', 'superseded']]);
  });

  it('keeps the earliest conflict when an incoming conflict was inserted before an outgoing one', async () => {
    const db = createLocalDb(dbPath);
    const a = db.insertDecision({ title: 'First conflict', summary: 'a', sourceUrl: null, platform: 'cli' });
    const b = db.insertDecision({ title: 'Second conflict', summary: 'b', sourceUrl: null, platform: 'cli' });
    const d = db.insertDecision({ title: 'Target decision', summary: 'd', sourceUrl: null, platform: 'cli' });
    db.insertLink({ sourceId: a, targetId: d, relation: 'contradicts', confidence: 0.9 });
    db.insertLink({ sourceId: d, targetId: b, relation: 'contradicts', confidence: 0.9 });
    db.close();
    const { rows } = await linkReads({ all: true, limit: 10 });
    const target = rows.find((r) => r.id === d);
    expect(target?.status).toBe('conflicted');
    expect(target?.conflicts_with?.id).toBe(a);
  });
});
