import * as childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmDir } from '../helpers/rm-dir.js';

/**
 * Workspace matching caches git lookups per unique session cwd, so scanning hundreds
 * of transcripts across a handful of directories spawns git O(unique cwds), not O(files).
 */
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

const { locateSessionFilesUnder: locatePi } = await import('../../lib/sessions/adapters/pi.js');

const cleanGitEnv = (): Record<string, string | undefined> => {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.toUpperCase().startsWith('GIT_')) env[k] = v;
  }
  return env;
};

let root: string;
let repo: string;
let worktree: string;
let otherRepo: string;
let sessionsDir: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'align-ws-cache-')));
  repo = path.join(root, 'repo');
  worktree = path.join(root, 'worktree');
  otherRepo = path.join(root, 'other');
  sessionsDir = path.join(root, 'sessions');
  mkdirSync(repo, { recursive: true });
  mkdirSync(otherRepo, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });

  const git = (cwd: string, ...args: string[]) =>
    childProcess.execFileSync('git', args, { cwd, env: cleanGitEnv(), stdio: 'ignore' });
  const commit = ['-c', 'user.name=t', '-c', 'user.email=t@e.co', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'init'];
  git(repo, 'init', '-q');
  git(repo, ...commit);
  git(repo, 'worktree', 'add', '-q', '--detach', worktree);
  git(otherRepo, 'init', '-q');
  git(otherRepo, ...commit);

  // 20 transcripts in worktree + 20 transcripts in otherRepo + 20 in a non-existent folder = 60 transcripts, 3 unique cwds
  for (let i = 0; i < 20; i++) {
    writeFileSync(path.join(sessionsDir, `wt-${i}.jsonl`), `${JSON.stringify({ type: 'session', version: 3, id: `wt-${i}`, cwd: worktree })}\n`);
    writeFileSync(path.join(sessionsDir, `other-${i}.jsonl`), `${JSON.stringify({ type: 'session', version: 3, id: `other-${i}`, cwd: otherRepo })}\n`);
    writeFileSync(path.join(sessionsDir, `gone-${i}.jsonl`), `${JSON.stringify({ type: 'session', version: 3, id: `gone-${i}`, cwd: path.join(root, 'gone-elsewhere') })}\n`);
  }
});

afterAll(() => {
  rmDir(root);
});

beforeEach(() => {
  vi.mocked(childProcess.execFileSync).mockClear();
});

describe('workspace matching caches git lookups per unique session cwd', () => {
  it('spawns git O(unique existing cwds) rather than O(total transcripts)', () => {
    const found = locatePi(sessionsDir, repo);
    expect(found).toHaveLength(20);
    // 1 target call + 2 unique existing candidate cwds (worktree + otherRepo); gone dir makes 0 git calls
    const gitCalls = vi.mocked(childProcess.execFileSync).mock.calls.filter(c => c[0] === 'git');
    expect(gitCalls.length).toBeLessThanOrEqual(4);
  });
});
