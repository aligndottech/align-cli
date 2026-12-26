/**
 * End-to-end local-mode repository boundary for `align check --advisory`:
 *
 * 1. An edit outside any git repo stays silent without loading embeddings or leaking other repos'
 *    or unattributed (`repo IS NULL`) decisions, while still blocking secrets.
 * 2. An edit in a brand-new unimported git repo (with or without a git remote) stays silent on both
 *    PreToolUse and PostToolUse without loading embeddings and without leaking `repo IS NULL` rows,
 *    while still blocking secrets on PreToolUse.
 * 3. A repository that HAS been added to Align (decisions stamped to its repo identity, an
 *    `import-heads.json` record for its common git dir, or an active per-repo connector scope) still
 *    surfaces both its own decisions and unattributed rows - including from a linked worktree,
 *    a symlinked checkout, a local-only repo with no remote, or a user-level hook started outside
 *    any repo whose `file_path` targets that repository.
 * 4. A `skip` per-repo scope or a machine-wide scope never marks an unimported repository as imported.
 * 5. Cloud mode (`envName !== 'local'`) is unaffected by the local-only unimported-repo gate.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import type * as HookPayload from '../lib/hook-payload.js';
import { rmDir } from './helpers/rm-dir.js';

const mockGetEmbedding = vi.hoisted(() => vi.fn(async () => new Float32Array(384).fill(0)));
const mockPayload = vi.hoisted(() => vi.fn<() => unknown>(() => null));

vi.mock('../lib/similarity/embedding-matrix.js', async () =>
  (await import('./helpers/mocked-cosine-matrix.js')).mockedCosineMatrixModule());
vi.mock('../lib/local-embeddings.js', () => ({
  getEmbedding: mockGetEmbedding,
  cosineSimilarity: vi.fn((_q: Float32Array, stored: Float32Array) => stored[0] ?? 0),
  EMBEDDING_MODEL_ID: 'Xenova/all-MiniLM-L6-v2',
}));
vi.mock('../lib/hook-payload.js', async (orig) => ({
  ...(await orig<typeof HookPayload>()),
  readHookPayload: () => Promise.resolve(mockPayload()),
}));
vi.mock('../lib/agent-use-telemetry.js', () => ({ recordAgentUse: vi.fn(() => Promise.resolve()) }));
vi.mock('../lib/usage-telemetry.js', () => ({ recordFunnelStage: vi.fn(() => Promise.resolve()) }));
vi.mock('../lib/advisory-dedup.js', () => ({
  dedupScope: (cwd: string) => cwd,
  recentlySurfaced: () => new Set<string>(),
  markSurfaced: vi.fn(),
}));
vi.mock('../lib/local-refresh.js', () => ({ startLocalRefresh: vi.fn(() => false), runLocalRefresh: vi.fn() }));

import { registerCheckCommand } from '../commands/check.js';
import { createConfigStore } from '../lib/config.js';
import { hasImportedHead, recordImportedHead } from '../lib/import-head.js';
import { createLocalDb } from '../lib/local-db.js';
import { getLocalDbPath } from '../lib/local-mode.js';
import { currentRepoIdentity } from '../lib/repo-identity.js';
import { DatabaseSync } from 'node:sqlite';

const cleanGitEnv = (): Record<string, string | undefined> => {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.toUpperCase().startsWith('GIT_')) env[k] = v;
  }
  return env;
};

const git = (cwd: string, ...args: string[]): void => {
  execFileSync('git', args, { cwd, env: cleanGitEnv(), stdio: 'ignore' });
};

const strongVector = (): Float32Array => {
  const v = new Float32Array(384).fill(0);
  v[0] = 0.9;
  return v;
};

async function runAdvisory(args: string[] = ['--advisory', '--format', 'pi', '--env', 'local']): Promise<{ stdout: string; stderr: string }> {
  const program = new Command();
  registerCheckCommand(program);
  let stdout = '';
  let stderr = '';
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: number) => {
    throw new Error(`exit(${code})`);
  });
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderr += String(chunk);
    return true;
  });
  try {
    await program.parseAsync(['node', 'align', 'check', ...args]);
  } catch {
    // process.exit throws
  } finally {
    exitSpy.mockRestore();
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
  return { stdout, stderr };
}

describe('local advisory repo boundary and unimported-repo gate', () => {
  let root: string;
  let home: string;
  let scratch: string;
  let importedRemoteRepo: string;
  let unimportedRemoteRepo: string;
  let importedLocalRepo: string;
  let importedLocalLink: string;
  let importedLocalWorktree: string;
  let unimportedLocalRepo: string;
  let headOnlyRepo: string;
  let headOnlyWorktree: string;
  let scopedOnlyRepo: string;
  let skipScopedRepo: string;
  let dbPath: string;

  const saved = {
    cwd: process.cwd(),
    HOME: process.env['HOME'],
    USERPROFILE: process.env['USERPROFILE'],
    XDG_CONFIG_HOME: process.env['XDG_CONFIG_HOME'],
    ALIGN_ENV: process.env['ALIGN_ENV'],
    ALIGN_TOKEN: process.env['ALIGN_TOKEN'],
  };

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'align-local-boundary-')));
    home = path.join(root, 'home');
    scratch = path.join(root, 'scratch');
    importedRemoteRepo = path.join(root, 'imported-remote');
    unimportedRemoteRepo = path.join(root, 'unimported-remote');
    importedLocalRepo = path.join(root, 'imported-local');
    importedLocalLink = path.join(root, 'imported-local-link');
    importedLocalWorktree = path.join(root, 'imported-local-wt');
    unimportedLocalRepo = path.join(root, 'unimported-local');
    headOnlyRepo = path.join(root, 'head-only');
    headOnlyWorktree = path.join(root, 'head-only-wt');
    scopedOnlyRepo = path.join(root, 'scoped-only');
    skipScopedRepo = path.join(root, 'skip-scoped');

    for (const d of [
      home,
      scratch,
      path.join(importedRemoteRepo, 'src'),
      path.join(unimportedRemoteRepo, 'src'),
      path.join(importedLocalRepo, 'src'),
      path.join(unimportedLocalRepo, 'src'),
      path.join(headOnlyRepo, 'src'),
      path.join(scopedOnlyRepo, 'src'),
      path.join(skipScopedRepo, 'src'),
    ]) {
      mkdirSync(d, { recursive: true });
    }

    process.env['HOME'] = home;
    process.env['USERPROFILE'] = home;
    process.env['XDG_CONFIG_HOME'] = path.join(home, '.config');
    delete process.env['ALIGN_ENV'];
    delete process.env['ALIGN_TOKEN'];

    const initCommit = (dir: string, remote?: string): void => {
      git(dir, 'init', '-q');
      if (remote) git(dir, 'remote', 'add', 'origin', remote);
      writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const app = 1;\n');
      git(dir, 'add', 'src/app.ts');
      git(dir, '-c', 'user.name=t', '-c', 'user.email=t@e.co', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init');
    };

    initCommit(importedRemoteRepo, 'git@github.com:acme/imported-api.git');
    initCommit(unimportedRemoteRepo, 'git@github.com:acme/brand-new.git');
    initCommit(importedLocalRepo);
    initCommit(unimportedLocalRepo);
    initCommit(headOnlyRepo, 'git@github.com:acme/head-only.git');
    initCommit(scopedOnlyRepo, 'git@github.com:acme/scoped-only.git');
    initCommit(skipScopedRepo, 'git@github.com:acme/skip-scoped.git');

    git(importedLocalRepo, 'worktree', 'add', '-q', importedLocalWorktree, '-b', 'wt');
    git(headOnlyRepo, 'worktree', 'add', '-q', headOnlyWorktree, '-b', 'wt');
    symlinkSync(importedLocalRepo, importedLocalLink, 'junction');

    // Configure local embedded mode in isolated home.
    dbPath = getLocalDbPath();
    const config = createConfigStore();
    config.setLocalMode(dbPath);
    config.setDefaultEnv('local');
    // Machine-wide scope must NOT cause unimported repos to be treated as imported.
    config.setConnectorScope('local', 'jira', { kind: 'yours' });
    // Active per-repo scope on scopedOnlyRepo.
    config.setConnectorScope('local', 'jira', { kind: 'team', values: ['ENG'], labels: ['ENG'] }, 'github.com/acme/scoped-only');
    // Explicit skip scope on skipScopedRepo must NOT count as active context.
    config.setConnectorScope('local', 'jira', { kind: 'skip' }, 'github.com/acme/skip-scoped');

    // Record an import head for headOnlyRepo (simulates `align connect git` finding 0 decision commits).
    await recordImportedHead(headOnlyRepo);

    // Seed local.db with:
    //  - 1 decision for importedRemoteRepo (github.com/acme/imported-api)
    //  - 1 decision for importedLocalRepo (remoteless main checkout root)
    //  - 1 unattributed (repo IS NULL) Jira decision
    const localIdentity = await currentRepoIdentity({ cwd: importedLocalRepo });
    expect(localIdentity).toBeTruthy();

    const db = createLocalDb(dbPath);
    try {
      const idRemote = db.insertDecision({
        title: 'Use Postgres for API sessions',
        summary: 'Store API session tokens in PostgreSQL rather than in-memory maps.',
        sourceUrl: 'https://github.com/acme/imported-api/commit/1111111111111111111111111111111111111111',
        platform: 'git',
        repo: 'github.com/acme/imported-api',
      });
      db.setEmbedding(idRemote, strongVector(), 'Xenova/all-MiniLM-L6-v2');

      const idLocal = db.insertDecision({
        title: 'Use SQLite WAL mode for local state',
        summary: 'Local-only service keeps state in SQLite with WAL enabled.',
        sourceUrl: 'git://commit/2222222222222222222222222222222222222222',
        platform: 'git',
        repo: localIdentity,
      });
      db.setEmbedding(idLocal, strongVector(), 'Xenova/all-MiniLM-L6-v2');

      const idUnattributed = db.insertDecision({
        title: 'Shared org logging standard',
        summary: 'Emit structured JSON logs with request ids.',
        sourceUrl: 'https://acme.atlassian.net/browse/ENG-42',
        platform: 'jira',
        repo: null,
        scopeUnit: 'jira:ENG',
      });
      db.setEmbedding(idUnattributed, strongVector(), 'Xenova/all-MiniLM-L6-v2');
    } finally {
      db.close();
    }
  });

  afterAll(() => {
    process.chdir(saved.cwd);
    if (saved.HOME === undefined) delete process.env['HOME']; else process.env['HOME'] = saved.HOME;
    if (saved.USERPROFILE === undefined) delete process.env['USERPROFILE']; else process.env['USERPROFILE'] = saved.USERPROFILE;
    if (saved.XDG_CONFIG_HOME === undefined) delete process.env['XDG_CONFIG_HOME']; else process.env['XDG_CONFIG_HOME'] = saved.XDG_CONFIG_HOME;
    if (saved.ALIGN_ENV === undefined) delete process.env['ALIGN_ENV']; else process.env['ALIGN_ENV'] = saved.ALIGN_ENV;
    if (saved.ALIGN_TOKEN === undefined) delete process.env['ALIGN_TOKEN']; else process.env['ALIGN_TOKEN'] = saved.ALIGN_TOKEN;
    rmDir(root);
  });

  beforeEach(() => {
    mockGetEmbedding.mockClear();
    mockPayload.mockReset();
    delete process.env['ALIGN_RULES_ACK'];
  });

  afterEach(() => {
    process.chdir(saved.cwd);
  });

  it('stays silent on an outside-repo file without calling getEmbedding, while still blocking secrets', async () => {
    mockPayload.mockReturnValue({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      cwd: scratch,
      tool_input: { file_path: path.join(scratch, 'resume.tex'), content: '\\section{Experience}\nPostgres and SQLite\n' },
    });
    const quiet = await runAdvisory();
    expect(quiet.stdout).toBe('');
    expect(quiet.stderr).toBe('');
    expect(mockGetEmbedding).not.toHaveBeenCalled();

    const ghToken = `ghp_${'a'.repeat(36)}`;
    mockPayload.mockReturnValue({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      cwd: scratch,
      tool_input: { file_path: path.join(scratch, 'resume.tex'), content: `GITHUB_TOKEN=${ghToken}\n` },
    });
    const blocked = await runAdvisory();
    expect(blocked.stdout).toContain('"block":true');
    expect(blocked.stdout).toContain('GitHub token');
    expect(blocked.stdout).not.toContain(ghToken);
    expect(mockGetEmbedding).not.toHaveBeenCalled();
  });

  it('stays silent in an unimported git repo (with remote or local-only) without calling getEmbedding or leaking repo-NULL rows', async () => {
    for (const dir of [unimportedRemoteRepo, unimportedLocalRepo]) {
      mockGetEmbedding.mockClear();
      mockPayload.mockReturnValue({
        hook_event_name: 'PreToolUse',
        tool_name: 'Write',
        cwd: dir,
        tool_input: { file_path: path.join(dir, 'src', 'sessions.ts'), content: 'export const store = "memory";\n' },
      });
      const { stdout, stderr } = await runAdvisory();
      expect(stdout).toBe('');
      expect(stderr).toBe('');
      expect(mockGetEmbedding).not.toHaveBeenCalled();
    }
  });

  it('still blocks secrets inside an unimported git repo without calling getEmbedding', async () => {
    const ghToken = `ghp_${'b'.repeat(36)}`;
    mockPayload.mockReturnValue({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      cwd: unimportedRemoteRepo,
      tool_input: { file_path: path.join(unimportedRemoteRepo, 'src', 'config.ts'), content: `export const t = "${ghToken}";\n` },
    });
    const { stdout } = await runAdvisory();
    expect(stdout).toContain('"block":true');
    expect(stdout).toContain('GitHub token');
    expect(stdout).not.toContain(ghToken);
    expect(mockGetEmbedding).not.toHaveBeenCalled();
  });

  it('stays silent on PostToolUse in an unimported git repo with an uncommitted diff without calling getEmbedding', async () => {
    const target = path.join(unimportedRemoteRepo, 'src', 'app.ts');
    writeFileSync(target, 'export const app = 2;\n');
    try {
      mockPayload.mockReturnValue({
        hook_event_name: 'PostToolUse',
        tool_name: 'Edit',
        cwd: unimportedRemoteRepo,
        tool_input: { file_path: target },
      });
      const { stdout, stderr } = await runAdvisory();
      expect(stdout).toBe('');
      expect(stderr).toBe('');
      expect(mockGetEmbedding).not.toHaveBeenCalled();
    } finally {
      writeFileSync(target, 'export const app = 1;\n');
    }
  });

  it('surfaces both repo-scoped and unattributed decisions in an imported repo with a hosted remote', async () => {
    mockPayload.mockReturnValue({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      cwd: importedRemoteRepo,
      tool_input: { file_path: path.join(importedRemoteRepo, 'src', 'sessions.ts'), content: 'export const store = "redis";\n' },
    });
    const { stdout } = await runAdvisory();
    expect(mockGetEmbedding).toHaveBeenCalled();
    expect(stdout).toContain('Use Postgres for API sessions');
    expect(stdout).toContain('Shared org logging standard');
    expect(stdout).not.toContain('Use SQLite WAL mode for local state');
  });

  it('recognizes an imported local-only repo (no remote) from main checkout, subfolder, symlinked checkout, and linked worktree', async () => {
    for (const [cwd, file] of [
      [importedLocalRepo, path.join(importedLocalRepo, 'src', 'store.ts')],
      [path.join(importedLocalRepo, 'src'), 'store.ts'],
      [importedLocalLink, path.join(importedLocalLink, 'src', 'store.ts')],
      [importedLocalWorktree, path.join(importedLocalWorktree, 'src', 'store.ts')],
    ] as const) {
      mockGetEmbedding.mockClear();
      mockPayload.mockReturnValue({
        hook_event_name: 'PreToolUse',
        tool_name: 'Write',
        cwd,
        tool_input: { file_path: file, content: 'export const db = "sqlite";\n' },
      });
      const { stdout } = await runAdvisory();
      expect(mockGetEmbedding).toHaveBeenCalled();
      expect(stdout).toContain('Use SQLite WAL mode for local state');
      expect(stdout).toContain('Shared org logging standard');
      expect(stdout).not.toContain('Use Postgres for API sessions');
    }
  });

  it('recognizes a repo with 0 stored decisions when import-heads.json has a record (main checkout and linked worktree)', async () => {
    for (const dir of [headOnlyRepo, headOnlyWorktree]) {
      mockGetEmbedding.mockClear();
      mockPayload.mockReturnValue({
        hook_event_name: 'PreToolUse',
        tool_name: 'Write',
        cwd: dir,
        tool_input: { file_path: path.join(dir, 'src', 'logger.ts'), content: 'console.log("hi");\n' },
      });
      const { stdout } = await runAdvisory();
      expect(mockGetEmbedding).toHaveBeenCalled();
      expect(stdout).toContain('Shared org logging standard');
    }
  });

  it('recognizes a repo with an active per-repo connector scope, and ignores skip-only or machine-wide scopes', async () => {
    mockPayload.mockReturnValue({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      cwd: scopedOnlyRepo,
      tool_input: { file_path: path.join(scopedOnlyRepo, 'src', 'logger.ts'), content: 'console.log("hi");\n' },
    });
    const active = await runAdvisory();
    expect(mockGetEmbedding).toHaveBeenCalled();
    expect(active.stdout).toContain('Shared org logging standard');

    mockGetEmbedding.mockClear();
    mockPayload.mockReturnValue({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      cwd: skipScopedRepo,
      tool_input: { file_path: path.join(skipScopedRepo, 'src', 'logger.ts'), content: 'console.log("hi");\n' },
    });
    const skipped = await runAdvisory();
    expect(skipped.stdout).toBe('');
    expect(mockGetEmbedding).not.toHaveBeenCalled();
  });

  it('anchors a user-level hook started outside any git repo (no payload.cwd) to the target file repo', async () => {
    process.chdir(scratch);
    mockPayload.mockReturnValue({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      tool_input: { file_path: path.join(importedRemoteRepo, 'src', 'sessions.ts'), content: 'export const store = "redis";\n' },
    });
    const importedOut = await runAdvisory();
    expect(mockGetEmbedding).toHaveBeenCalled();
    expect(importedOut.stdout).toContain('Use Postgres for API sessions');
    expect(importedOut.stdout).not.toContain('Use SQLite WAL mode for local state');

    // Same user-level hook pointing into an unimported repo stays silent with zero embedding calls.
    mockGetEmbedding.mockClear();
    process.chdir(scratch);
    mockPayload.mockReturnValue({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      tool_input: { file_path: path.join(unimportedRemoteRepo, 'src', 'sessions.ts'), content: 'export const store = "redis";\n' },
    });
    const unimportedOut = await runAdvisory();
    expect(unimportedOut.stdout).toBe('');
    expect(mockGetEmbedding).not.toHaveBeenCalled();
  });

  it('creates idx_decisions_repo and answers hasDecisionsForRepo and hasImportedHead accurately', async () => {
    const raw = new DatabaseSync(dbPath);
    try {
      const idx = raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_decisions_repo'`).get() as { name: string } | undefined;
      expect(idx?.name).toBe('idx_decisions_repo');
    } finally {
      raw.close();
    }

    const db = createLocalDb(dbPath);
    try {
      expect(db.hasDecisionsForRepo('github.com/acme/imported-api')).toBe(true);
      expect(db.hasDecisionsForRepo('github.com/acme/brand-new')).toBe(false);
    } finally {
      db.close();
    }

    expect(await hasImportedHead(headOnlyRepo)).toBe(true);
    expect(await hasImportedHead(headOnlyWorktree)).toBe(true);
    expect(await hasImportedHead(unimportedRemoteRepo)).toBe(false);
  });

  it('treats an explicit project .align directory in a repository as active local context', async () => {
    const dotAlignDir = path.join(unimportedRemoteRepo, '.align');
    mkdirSync(dotAlignDir, { recursive: true });
    try {
      process.chdir(unimportedRemoteRepo);
      mockPayload.mockReturnValue({
        hook_event_name: 'PreToolUse',
        tool_name: 'Write',
        tool_input: { file_path: 'src/app.ts', content: 'export const store = "redis";\n' },
      });
      const out = await runAdvisory();
      expect(mockGetEmbedding).toHaveBeenCalled();
      expect(out.stdout).toContain('Shared org logging standard');
    } finally {
      rmSync(dotAlignDir, { recursive: true, force: true });
    }
  });
});
