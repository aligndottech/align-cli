import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createLocalDb, SCHEMA_VERSION } from '../lib/local-db.js';
import { rmDir } from './helpers/rm-dir.js';

describe('local-db', () => {
  let dbPath: string;
  let db: ReturnType<typeof createLocalDb> | undefined;

  beforeEach(() => {
    dbPath = path.join(os.tmpdir(), `align-test-${Date.now()}.db`);
  });

  afterEach(() => {
    db?.close(); // release the SQLite handle so Windows can unlink the file (EBUSY otherwise)
    db = undefined;
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  });

  it('creates schema on init and returns empty decisions list', () => {
    db = createLocalDb(dbPath);
    expect(db.listDecisions()).toEqual([]);
  });

  it('inserts and retrieves a decision', () => {
    db = createLocalDb(dbPath);
    const id = db.insertDecision({
      title: 'Use Postgres for production',
      summary: 'We decided to use PostgreSQL as the primary database',
      sourceUrl: null,
      platform: 'cli',
    });
    const decisions = db.listDecisions();
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.id).toBe(id);
    expect(decisions[0]!.title).toBe('Use Postgres for production');
  });

  it('stores and retrieves an embedding blob', () => {
    db = createLocalDb(dbPath);
    const id = db.insertDecision({ title: 'T', summary: 'S', sourceUrl: null, platform: 'cli' });
    const embedding = new Float32Array(384).fill(0.5);
    db.setEmbedding(id, embedding);
    const retrieved = db.getEmbedding(id);
    expect(retrieved).not.toBeNull();
    expect(retrieved!.length).toBe(384);
    expect(retrieved![0]).toBeCloseTo(0.5);
  });

  it('stores an embedding that is a view into a larger buffer (offset != 0)', () => {
    db = createLocalDb(dbPath);
    const id = db.insertDecision({ title: 'T', summary: 'S', sourceUrl: null, platform: 'cli' });
    // Simulate a pooled tensor: a 384-element view starting partway into a bigger buffer
    const backing = new Float32Array(1000);
    for (let i = 0; i < 1000; i++) backing[i] = i;
    const view = backing.subarray(100, 484); // length 384, byteOffset 400
    expect(view.length).toBe(384);
    db.setEmbedding(id, view);
    const retrieved = db.getEmbedding(id);
    expect(retrieved).not.toBeNull();
    expect(retrieved!.length).toBe(384);
    expect(retrieved![0]).toBeCloseTo(100);
    expect(retrieved![383]).toBeCloseTo(483);
  });

  it('inserts and lists conflict links', () => {
    db = createLocalDb(dbPath);
    const id1 = db.insertDecision({ title: 'Use Postgres', summary: 'Postgres', sourceUrl: null, platform: 'cli' });
    const id2 = db.insertDecision({ title: 'Use MySQL', summary: 'MySQL instead', sourceUrl: null, platform: 'cli' });
    db.insertLink({ sourceId: id1, targetId: id2, relation: 'conflicts_with', confidence: 0.82 });
    const links = db.listLinks({ relation: 'conflicts_with' });
    expect(links).toHaveLength(1);
    expect(links[0]!.sourceId).toBe(id1);
    expect(links[0]!.targetId).toBe(id2);
    expect(links[0]!.relation).toBe('conflicts_with');
  });

  it('getStats returns counts', () => {
    db = createLocalDb(dbPath);
    db.insertDecision({ title: 'T', summary: 'S', sourceUrl: null, platform: 'cli' });
    const stats = db.getStats();
    expect(stats.decisions).toBe(1);
    expect(stats.embeddings).toBe(0);
  });
});

// getAllRefs is the graph-wide read the gap resolver needs - one row per
// (decision, ref), across every decision, so unresolvedGaps can count DISTINCT
// decisions per platform without a per-decision round trip.
describe('getAllRefs', () => {
  it('returns every ref across every decision, with the decision it belongs to', () => {
    const db = createLocalDb(':memory:');
    const a = db.insertDecision({ title: 'A', summary: '', sourceUrl: null, platform: 'git' });
    const b = db.insertDecision({ title: 'B', summary: '', sourceUrl: null, platform: 'git' });
    db.replaceRefs(a, [{ ref: 'APP-123', platform: 'tracker' }]);
    db.replaceRefs(b, [{ ref: '#45', platform: 'code' }]);
    const all = db.getAllRefs();
    db.close();

    expect(all).toContainEqual({ decisionId: a, ref: 'APP-123', platform: 'tracker' });
    expect(all).toContainEqual({ decisionId: b, ref: '#45', platform: 'code' });
    expect(all).toHaveLength(2);
  });

  it('returns empty for a graph with no refs', () => {
    const db = createLocalDb(':memory:');
    db.insertDecision({ title: 'A', summary: '', sourceUrl: null, platform: 'git' });
    expect(db.getAllRefs()).toEqual([]);
    db.close();
  });
});

// The payoff half of the gap-driven pull - once the missing source is
// imported, resolve the pre-existing ref into a real graph link.
describe('resolveRefs', () => {
  it('links a citing decision to the newly-ingested decision it names', () => {
    const db = createLocalDb(':memory:');
    const citer = db.insertDecision({ title: 'Switch to JWT', summary: 'Refs APP-123', sourceUrl: null, platform: 'git' });
    db.replaceRefs(citer, [{ ref: 'APP-123', platform: 'tracker' }]);

    const jiraDecision = db.insertDecision({
      title: 'APP-123', summary: '', sourceUrl: 'https://acme.atlassian.net/browse/APP-123', platform: 'jira',
    });
    db.resolveRefs(jiraDecision, [
      { ref: 'https://acme.atlassian.net/browse/APP-123', platform: 'jira' },
      { ref: 'APP-123', platform: 'tracker' },
    ]);

    const links = db.listLinks({ decisionId: jiraDecision });
    db.close();

    expect(links).toContainEqual(
      expect.objectContaining({ sourceId: citer, targetId: jiraDecision, relation: 'relates' }),
    );
  });

  it('does nothing when no existing ref names the candidate identity', () => {
    const db = createLocalDb(':memory:');
    const citer = db.insertDecision({ title: 'Switch to JWT', summary: 'Refs APP-999', sourceUrl: null, platform: 'git' });
    db.replaceRefs(citer, [{ ref: 'APP-999', platform: 'tracker' }]);

    const jiraDecision = db.insertDecision({
      title: 'APP-123', summary: '', sourceUrl: 'https://acme.atlassian.net/browse/APP-123', platform: 'jira',
    });
    db.resolveRefs(jiraDecision, [
      { ref: 'https://acme.atlassian.net/browse/APP-123', platform: 'jira' },
      { ref: 'APP-123', platform: 'tracker' },
    ]);

    expect(db.listLinks({ decisionId: jiraDecision })).toEqual([]);
    db.close();
  });

  it('does not link a decision to itself when its own ref shape happens to match', () => {
    const db = createLocalDb(':memory:');
    const jiraDecision = db.insertDecision({
      title: 'APP-123', summary: 'Refs APP-123', sourceUrl: 'https://acme.atlassian.net/browse/APP-123', platform: 'jira',
    });
    db.replaceRefs(jiraDecision, [{ ref: 'APP-123', platform: 'tracker' }]);
    db.resolveRefs(jiraDecision, [
      { ref: 'https://acme.atlassian.net/browse/APP-123', platform: 'jira' },
      { ref: 'APP-123', platform: 'tracker' },
    ]);

    expect(db.listLinks({ decisionId: jiraDecision })).toEqual([]);
    db.close();
  });

  it('is idempotent: resolving twice does not create a duplicate link', () => {
    const db = createLocalDb(':memory:');
    const citer = db.insertDecision({ title: 'Switch to JWT', summary: 'Refs APP-123', sourceUrl: null, platform: 'git' });
    db.replaceRefs(citer, [{ ref: 'APP-123', platform: 'tracker' }]);
    const jiraDecision = db.insertDecision({
      title: 'APP-123', summary: '', sourceUrl: 'https://acme.atlassian.net/browse/APP-123', platform: 'jira',
    });
    const candidates = [
      { ref: 'https://acme.atlassian.net/browse/APP-123', platform: 'jira' },
      { ref: 'APP-123', platform: 'tracker' },
    ];
    db.resolveRefs(jiraDecision, candidates);
    db.resolveRefs(jiraDecision, candidates);

    const links = db.listLinks({ decisionId: jiraDecision }).filter((l) => l.relation === 'relates');
    db.close();
    expect(links).toHaveLength(1);
  });
});

// Every row a read shows asks for its links on either end (`source_id = ? OR target_id = ?`), and the classify
// estimate asks for typed links on either end of every row. Only source_id led an index, so each such lookup read
// the whole link table.
describe('decision_links lookup by target', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'align-links-target-')); });
  afterEach(() => rmDir(dir));

  const planFor = (dbPath: string): string[] => {
    const raw = new DatabaseSync(dbPath);
    try {
      return (raw.prepare('EXPLAIN QUERY PLAN SELECT id FROM decision_links WHERE source_id = ? OR target_id = ? ORDER BY rowid').all('a', 'b') as Array<{ detail: string }>)
        .map((r) => r.detail);
    } finally {
      raw.close();
    }
  };
  const userVersion = (dbPath: string): number => {
    const raw = new DatabaseSync(dbPath);
    try { return (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version; } finally { raw.close(); }
  };

  it('a new graph finds a link by either end without reading the whole table', () => {
    const dbPath = path.join(dir, 'graph.db');
    createLocalDb(dbPath).close();
    const plan = planFor(dbPath);
    expect(plan.join('\n')).not.toMatch(/SCAN decision_links/);
    expect(plan.join('\n')).toMatch(/\(target_id=\?\)/);
  });

  it('a graph written before the index gets it on open, with no schema version bump', () => {
    const dbPath = path.join(dir, 'graph.db');
    createLocalDb(dbPath).close();
    const raw = new DatabaseSync(dbPath);
    const targetIndexes = () => (raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'decision_links'`).all() as Array<{ name: string }>)
      .map((r) => r.name)
      .filter((name) => (raw.prepare(`SELECT name FROM pragma_index_info(?)`).all(name) as Array<{ name: string }>)[0]?.name === 'target_id');
    for (const name of targetIndexes()) raw.exec(`DROP INDEX "${name}"`);
    raw.close();
    expect(planFor(dbPath).join('\n')).toMatch(/SCAN decision_links/);

    createLocalDb(dbPath).close();
    expect(planFor(dbPath).join('\n')).not.toMatch(/SCAN decision_links/);
    expect(userVersion(dbPath)).toBe(SCHEMA_VERSION);
  });

  it('listLinks keeps insertion order when an incoming link precedes an outgoing link', () => {
    const dbPath = path.join(dir, 'graph.db');
    const db = createLocalDb(dbPath);
    try {
      const a = db.insertDecision({ title: 'A', summary: 'a', sourceUrl: null, platform: 'cli' });
      const b = db.insertDecision({ title: 'B', summary: 'b', sourceUrl: null, platform: 'cli' });
      const d = db.insertDecision({ title: 'D', summary: 'd', sourceUrl: null, platform: 'cli' });
      db.insertLink({ sourceId: a, targetId: d, relation: 'contradicts', confidence: 0.9 });
      db.insertLink({ sourceId: d, targetId: b, relation: 'contradicts', confidence: 0.9 });
      expect(db.listLinks({ decisionId: d }).map((l) => [l.sourceId, l.targetId])).toEqual([[a, d], [d, b]]);
    } finally {
      db.close();
    }
  });
});
