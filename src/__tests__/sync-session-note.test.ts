import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createConfigStore } from '../lib/config.js';
import { configScopeStore, scopeRepoKey } from '../lib/scope-real.js';
import { createTokenVault, selectBackend, type TokenVault } from '../lib/token-store.js';
import { fakeTool, type FakeTool } from './helpers/fake-os-secret-tools.js';
import { createLocalDb } from '../lib/local-db.js';
import { localSessionSyncNote, noteStatusDeps } from '../lib/sync/session-note.js';
import { beginRun, saveRun } from '../lib/sync/sync-state.js';
import type { StatusDeps } from '../lib/sync/status.js';

/**
 * Test List (the session note's reach):
 * - Given a local graph with a partial source, the note names it.
 * - Given a hosted graph, no note: the local sync is not what that agent reads.
 * - Given no graph file, no note, and none is created.
 * - Given a graph that cannot be read, no note and no throw (a hook fails open).
 * - The note never reads a token: no keychain call, no plaintext copy moved, and a keychain or environment token still counts as connected.
 * - A source skipped in the session's repo is left out, and only in that repo.
 * - A graph another process holds locked costs well under the hook's ten seconds.
 */
// In-memory conf: the real config store, with nothing of the developer's read or written.
const disk = vi.hoisted(() => ({ data: {} as Record<string, unknown> }));
vi.mock('conf', () => ({
  default: class {
    constructor(opts: Record<string, unknown>) {
      const defaults = JSON.parse(JSON.stringify(opts['defaults'] ?? {})) as Record<string, unknown>;
      for (const [k, v] of Object.entries(defaults)) if (!(k in disk.data)) disk.data[k] = v;
    }
    get(k: string) { return disk.data[k]; }
    set(k: string, v: unknown) { disk.data[k] = JSON.parse(JSON.stringify(v)); }
    has(k: string) { return k in disk.data; }
  },
}));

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

describe('the note the hook really builds', () => {
  let tool: FakeTool;
  let vault: TokenVault;
  const open = () => createConfigStore({ vault });
  const noteFor = (repoDir?: string) => localSessionSyncNote({
    env: () => ({ mode: 'local-embedded', localDbPath: dbPath }),
    statusDeps: (p, root) => noteStatusDeps(p, root, open()),
  }, repoDir);

  beforeEach(() => {
    disk.data = {};
    for (const k of ['ALIGN_GITHUB_TOKEN', 'ALIGN_SYNC_REPO']) vi.stubEnv(k, undefined);
    tool = fakeTool('secret-tool');
    vault = createTokenVault({ selection: selectBackend({ platform: 'linux', run: tool.run }), notify: () => {} });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('counts a plaintext token as connected without moving or reading it', () => {
    partialGithub();
    disk.data = { connectorTokens: { 'local:github': 'ghp_plain' } };
    const callsBefore = tool.calls.length;

    expect(noteFor()).toContain('GitHub: the last sync read only part');
    expect(tool.calls.slice(callsBefore)).toEqual([]);
    expect(disk.data['connectorTokens']).toEqual({ 'local:github': 'ghp_plain' });
  });

  it('counts a keychain token as connected without asking the keychain', () => {
    partialGithub();
    open().saveConnectorFields('local', 'github', { token: 'ghp_in_keychain' });
    const callsBefore = tool.calls.length;

    expect(noteFor()).toContain('GitHub: the last sync read only part');
    expect(tool.calls.slice(callsBefore)).toEqual([]);
  });

  it('counts a token from the environment as connected', () => {
    partialGithub();
    vi.stubEnv('ALIGN_GITHUB_TOKEN', 'ghp_from_env');
    expect(noteFor()).toContain('GitHub: the last sync read only part');
  });

  it('leaves out a source skipped in the session repo, and only there', () => {
    partialGithub();
    disk.data = { connectorTokens: { 'local:github': 'ghp_plain' } };
    const repo = (name: string): string => {
      const at = path.join(dir, name);
      execFileSync('git', ['init', '-q', at]);
      return fs.realpathSync(at);
    };
    const skipping = repo('skipping');
    const other = repo('other');
    configScopeStore(open(), () => scopeRepoKey({}, skipping)).saveScope('github', { kind: 'skip' });

    expect(noteFor(skipping)).toBeNull();
    expect(noteFor(other)).toContain('GitHub: the last sync read only part');
  });

  it('gives up on a locked graph in well under the hook timeout', () => {
    partialGithub();
    disk.data = { connectorTokens: { 'local:github': 'ghp_plain' } };
    const holder = new DatabaseSync(dbPath);
    try {
      holder.exec('PRAGMA locking_mode = EXCLUSIVE');
      holder.exec("BEGIN IMMEDIATE; UPDATE source_sync SET items_last_run = 4; COMMIT");
      const started = Date.now();

      expect(noteFor()).toBeNull();
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      holder.close();
    }
  }, 60_000);
});
