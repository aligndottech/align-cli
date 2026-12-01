import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { locateSessionFilesUnder as locatePi } from '../../lib/sessions/adapters/pi.js';
import { locateSessionFilesUnder as locateClaude } from '../../lib/sessions/adapters/claude-code.js';
import { locateSessionFilesUnder as locateCodex } from '../../lib/sessions/adapters/codex.js';
import { locateSessionFilesUnder as locateOpencode } from '../../lib/sessions/adapters/opencode.js';
import { rmDir } from '../helpers/rm-dir.js';

/**
 * All four session adapters match transcripts belonging to the same git repository
 * across the main checkout, linked worktrees, subdirectories, pruned in-repo worktrees
 * and symlinked paths, while excluding unrelated repositories (including prefix-colliding
 * names, nested repos, and bare repos named `.git`).
 */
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

let root: string;
let repo: string;
let repoSubdir: string;
let repoLink: string;
let worktreeA: string;
let worktreeB: string;
let worktreeBSubdir: string;
let siblingPrefixRepo: string;
let nestedOtherRepo: string;
let plainDir: string;
let plainSubdir: string;

// Bare repo named `.git` with two worktrees beside it (#633 trap)
let bareParent: string;
let bareGitDir: string;
let bareTreeA: string;
let bareTreeB: string;
let bareSiblingOther: string;

// Repo with explicit core.worktree separate from its .git dir
let cwMeta: string;
let cwMain: string;
let cwLinked: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'align-ws-match-')));
  repo = path.join(root, 'repo');
  repoSubdir = path.join(repo, 'packages', 'api');
  repoLink = path.join(root, 'repo-symlink');
  worktreeA = path.join(root, 'wt-a');
  worktreeB = path.join(root, 'wt-b');
  siblingPrefixRepo = path.join(root, 'repo-2');
  nestedOtherRepo = path.join(repo, 'vendor', 'other');
  plainDir = path.join(root, 'plain');
  plainSubdir = path.join(plainDir, 'sub');

  for (const d of [repoSubdir, siblingPrefixRepo, nestedOtherRepo, plainSubdir]) {
    mkdirSync(d, { recursive: true });
  }

  const commit = ['-c', 'user.name=t', '-c', 'user.email=t@e.co', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'init'];
  git(repo, 'init', '-q');
  git(repo, ...commit);
  git(repo, 'worktree', 'add', '-q', '--detach', worktreeA);
  git(repo, 'worktree', 'add', '-q', '--detach', worktreeB);
  worktreeBSubdir = path.join(worktreeB, 'src');
  mkdirSync(worktreeBSubdir, { recursive: true });
  symlinkSync(repo, repoLink, 'junction');

  git(siblingPrefixRepo, 'init', '-q');
  git(siblingPrefixRepo, ...commit);

  git(nestedOtherRepo, 'init', '-q');
  git(nestedOtherRepo, ...commit);

  bareParent = path.join(root, 'bare-host');
  bareGitDir = path.join(bareParent, '.git');
  bareTreeA = path.join(bareParent, 'tree-a');
  bareTreeB = path.join(bareParent, 'tree-b');
  bareSiblingOther = path.join(bareParent, 'unrelated');
  mkdirSync(bareSiblingOther, { recursive: true });
  git(root, 'clone', '-q', '--bare', repo, bareGitDir);
  git(bareGitDir, 'worktree', 'add', '-q', '--detach', bareTreeA);
  git(bareGitDir, 'worktree', 'add', '-q', '--detach', bareTreeB);

  cwMeta = path.join(root, 'cw-meta');
  cwMain = path.join(root, 'cw-main');
  cwLinked = path.join(root, 'cw-linked');
  const cwGitDir = path.join(cwMeta, '.git');
  mkdirSync(cwGitDir, { recursive: true });
  mkdirSync(cwMain, { recursive: true });
  git(root, '--git-dir', cwGitDir, 'init', '-q');
  git(root, '--git-dir', cwGitDir, 'config', 'core.bare', 'false');
  git(root, '--git-dir', cwGitDir, 'config', 'core.worktree', cwMain);
  git(root, '--git-dir', cwGitDir, '--work-tree', cwMain, ...commit);
  git(root, '--git-dir', cwGitDir, 'worktree', 'add', '-q', '--detach', cwLinked);
});

afterAll(() => {
  rmDir(root);
});

function writePiTranscript(dir: string, name: string, cwd: string): string {
  const file = path.join(dir, `${name}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: 'session', version: 3, id: name, cwd })}\n`);
  return file;
}

function writeClaudeTranscript(dir: string, name: string, cwd: string): string {
  const file = path.join(dir, `${name}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: 'user', sessionId: name, cwd, message: { role: 'user', content: 'hi' } })}\n`);
  return file;
}

function writeCodexTranscript(dir: string, name: string, cwd: string): string {
  const file = path.join(dir, `${name}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: 'session_meta', payload: { session_id: name, cwd } })}\n`);
  return file;
}

function createOpencodeDb(dbPath: string, entries: Array<{ id: string; cwd: string; ts: number }>): void {
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER);');
  const stmt = db.prepare('INSERT INTO session (id, directory, time_created) VALUES (?, ?, ?)');
  for (const e of entries) stmt.run(e.id, e.cwd, e.ts);
  db.close();
}

describe('all 4 session adapters match worktrees, subdirectories, pruned in-repo worktrees and symlinks', () => {
  it('pi, claude-code, codex and opencode agree across main, worktrees, subdirs and exclusions', () => {
    const store = mkdtempSync(path.join(root, 'store-'));
    const piDir = path.join(store, 'pi');
    const claudeDir = path.join(store, 'claude');
    const codexDir = path.join(store, 'codex');
    mkdirSync(piDir, { recursive: true });
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(codexDir, { recursive: true });

    const prunedInRepoWt = path.join(repo, '.claude', 'worktrees', 'pruned-feat');
    const deletedSubdir = path.join(repo, 'packages', 'deleted-pkg');
    const prefixNonExistent = path.join(root, 'repo-other');

    const cases: Array<{ id: string; cwd: string; expected: boolean }> = [
      { id: 'main', cwd: repo, expected: true },
      { id: 'main-subdir', cwd: repoSubdir, expected: true },
      { id: 'main-symlink', cwd: repoLink, expected: true },
      { id: 'wt-a', cwd: worktreeA, expected: true },
      { id: 'wt-b-subdir', cwd: worktreeBSubdir, expected: true },
      { id: 'pruned-in-repo', cwd: prunedInRepoWt, expected: true },
      { id: 'deleted-subdir', cwd: deletedSubdir, expected: true },
      { id: 'sibling-prefix', cwd: siblingPrefixRepo, expected: false },
      { id: 'sibling-prefix-gone', cwd: prefixNonExistent, expected: false },
      { id: 'nested-other-repo', cwd: nestedOtherRepo, expected: false },
      { id: 'plain-dir', cwd: plainDir, expected: false },
    ];

    for (const c of cases) {
      writePiTranscript(piDir, c.id, c.cwd);
      writeClaudeTranscript(claudeDir, c.id, c.cwd);
      writeCodexTranscript(codexDir, c.id, c.cwd);
    }
    const ocDb = path.join(store, 'opencode.db');
    createOpencodeDb(ocDb, cases.map((c, i) => ({ id: c.id, cwd: c.cwd, ts: i + 1 })));

    const expectedIds = cases.filter(c => c.expected).map(c => c.id).sort();
    const stem = (f: string) => path.basename(f, '.jsonl');
    const ocId = (f: string) => f.slice(f.indexOf('#') + 1);

    for (const queryCwd of [repo, repoSubdir, worktreeA, worktreeBSubdir, repoLink]) {
      expect(locatePi(piDir, queryCwd).map(stem).sort()).toEqual(expectedIds);
      expect(locateClaude(claudeDir, queryCwd).map(stem).sort()).toEqual(expectedIds);
      expect(locateCodex(codexDir, queryCwd).map(stem).sort()).toEqual(expectedIds);
      expect(locateOpencode(ocDb, queryCwd).map(ocId).sort()).toEqual(expectedIds);
    }
  }, 30_000);

  it('handles a bare repo named .git without leaking sibling folders under its parent', () => {
    const store = mkdtempSync(path.join(root, 'bare-store-'));
    writePiTranscript(store, 'tree-a', bareTreeA);
    writePiTranscript(store, 'tree-b', bareTreeB);
    writePiTranscript(store, 'sibling-existing', bareSiblingOther);
    writePiTranscript(store, 'sibling-gone', path.join(bareParent, 'ghost-folder'));

    const found = locatePi(store, bareTreeA).map(f => path.basename(f, '.jsonl')).sort();
    expect(found).toEqual(['tree-a', 'tree-b']);
  });

  it('respects core.worktree instead of treating the .git parent folder as the checkout root', () => {
    const store = mkdtempSync(path.join(root, 'cw-store-'));
    writePiTranscript(store, 'cw-main', cwMain);
    writePiTranscript(store, 'cw-main-deleted-sub', path.join(cwMain, 'removed-dir'));
    writePiTranscript(store, 'cw-linked', cwLinked);
    writePiTranscript(store, 'cw-meta-unrelated', path.join(cwMeta, 'not-a-worktree'));

    const found = locatePi(store, cwLinked).map(f => path.basename(f, '.jsonl')).sort();
    expect(found).toEqual(['cw-linked', 'cw-main', 'cw-main-deleted-sub']);
  });

  it('matches only exact canonical path for a non-git directory', () => {
    const store = mkdtempSync(path.join(root, 'plain-store-'));
    writePiTranscript(store, 'exact', plainDir);
    writePiTranscript(store, 'subdir', plainSubdir);
    writePiTranscript(store, 'sibling', path.join(root, 'plain-2'));

    const found = locatePi(store, plainDir).map(f => path.basename(f, '.jsonl'));
    expect(found).toEqual(['exact']);
  });

  it('ignores inherited GIT_DIR when probing candidate session directories', () => {
    const store = mkdtempSync(path.join(root, 'env-store-'));
    writePiTranscript(store, 'this-repo', repo);
    writePiTranscript(store, 'other-repo', siblingPrefixRepo);

    const prevGitDir = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(repo, '.git');
    try {
      const found = locatePi(store, repo).map(f => path.basename(f, '.jsonl'));
      expect(found).toEqual(['this-repo']);
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
    }
  });
});
