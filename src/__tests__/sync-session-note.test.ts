import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalDb } from '../lib/local-db.js';
import { localSessionSyncNote } from '../lib/sync/session-note.js';
import { beginRun, saveRun } from '../lib/sync/sync-state.js';
import type { StatusDeps } from '../lib/sync/status.js';

/**
 * ALI-2135 Test List (the session note's reach):
 * - Given a local graph with a partial source, the note names it.
 * - Given a hosted graph, no note: the local sync is not what that agent reads.
 * - Given no graph file, no note, and none is created.
 * - Given a graph that cannot be read, no note and no throw (a hook fails open).
 */
let dir: string;
let dbPath: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'align-session-note-'));
  dbPath = path.join(dir, 'graph.db');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const statusDeps = (p: string): StatusDeps => ({
  dbPath: p, isConnected: (id) => id === 'github', syncRunning: () => false, backfill: () => null, backfillAlive: () => false,
});
const partialGithub = () => {
  createLocalDb(dbPath).close();
  const key = { source: 'github', scopeKey: 'yours', scope: 'yours' as const };
  beginRun(dbPath, key, null, '2026-10-10T11:00:00.000Z');
  saveRun(dbPath, key, { attemptAt: '2026-10-10T12:00:00.000Z', status: 'partial', high_water: null, pending_until: null, items: 3, skips: [] });
};

describe('localSessionSyncNote', () => {
  it('names a partial source of the local graph', () => {
    partialGithub();
    const note = localSessionSyncNote({ env: () => ({ mode: 'local-embedded', localDbPath: dbPath }), statusDeps });
    expect(note).toContain('GitHub: the last sync read only part (run `align sync github`).');
  });

  it('says nothing for a hosted graph', () => {
    partialGithub();
    expect(localSessionSyncNote({ env: () => ({ mode: 'cloud', localDbPath: dbPath }), statusDeps })).toBeNull();
  });

  it('says nothing, and creates nothing, when there is no graph file', () => {
    expect(localSessionSyncNote({ env: () => ({ mode: 'local-embedded', localDbPath: dbPath }), statusDeps })).toBeNull();
    expect(fs.existsSync(dbPath)).toBe(false);
  });

  it('says nothing when the graph cannot be read', () => {
    fs.writeFileSync(dbPath, 'not a database, and long enough that sqlite refuses to open it as one'.repeat(4));
    expect(localSessionSyncNote({ env: () => ({ mode: 'local-embedded', localDbPath: dbPath }), statusDeps })).toBeNull();
  });
});
