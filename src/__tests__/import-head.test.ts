/**
 * Test list: telling the person the graph is behind the repo it describes.
 *  1. Nothing recorded for this repo: no line (we cannot know, so we say nothing).
 *  2. Recorded at HEAD: zero behind, no line.
 *  3. Recorded, then commits land: the count is exact, and the line names it and the fix, once it reaches the threshold.
 *  4. One below the threshold: no line. At the threshold: a line.
 *  5. A linked worktree shares the main checkout's record (one repository).
 *  6. A recorded commit git no longer knows (rewritten history): no line, no throw.
 *  7. Recording outside any repository does nothing and does not throw.
 *  8. Two repositories keep separate records.
 *  9. After an import: recorded only when every batch landed and the current branch was read.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterGitImport, commitsBehind, recordImportedHead, STALE_AFTER_COMMITS, staleGraphLine } from '../lib/import-head.js';

let root: string;
let repo: string;
let other: string;
let wt: string;
let store: string;
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, env, encoding: 'utf8' }).trim();
const commit = (cwd: string, n = 1): void => {
  for (let i = 0; i < n; i++) git(cwd, 'commit', '-q', '--allow-empty', '-m', `c${Date.now()}${i}`);
};

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'align-head-'));
  repo = path.join(root, 'repo');
  other = path.join(root, 'other');
  wt = path.join(root, 'wt');
  store = path.join(root, 'import-heads.json');
  for (const d of [repo, other]) {
    execFileSync('git', ['init', '-q', '-b', 'main', d]);
    commit(d);
  }
  git(repo, 'worktree', 'add', '-q', wt, '-b', 'side');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('import head', () => {
  it('says nothing for a repo that was never recorded', async () => {
    expect(await commitsBehind(other, { store })).toBeNull();
  });

  it('is zero behind right after recording', async () => {
    await recordImportedHead(repo, { store });
    expect(await commitsBehind(repo, { store })).toBe(0);
  });

  it('counts the commits that landed since, and names the fix only from the threshold', async () => {
    await recordImportedHead(repo, { store });
    commit(repo, STALE_AFTER_COMMITS - 1);
    const below = await commitsBehind(repo, { store });
    expect(below).toBe(STALE_AFTER_COMMITS - 1);
    expect(staleGraphLine(below)).toBeNull();
    commit(repo, 1);
    const at = await commitsBehind(repo, { store });
    expect(at).toBe(STALE_AFTER_COMMITS);
    expect(staleGraphLine(at)).toBe(`Align's graph is ${STALE_AFTER_COMMITS} commits behind this repo. Run align up to bring it up to date.`);
  });

  it('a linked worktree reads the same record as its main checkout', async () => {
    await recordImportedHead(repo, { store });
    expect(await commitsBehind(wt, { store })).not.toBeNull();
  });

  it('keeps separate records per repository', async () => {
    await recordImportedHead(repo, { store });
    await recordImportedHead(other, { store });
    commit(other, 3);
    expect(await commitsBehind(repo, { store })).toBe(0);
    expect(await commitsBehind(other, { store })).toBe(3);
  });

  it('a recorded commit git no longer knows gives no answer, not an error', async () => {
    await recordImportedHead(repo, { store });
    const data = JSON.parse(readFileSync(store, 'utf8')) as Record<string, { sha: string }>;
    for (const k of Object.keys(data)) data[k]!.sha = 'f'.repeat(40);
    writeFileSync(store, JSON.stringify(data));
    expect(await commitsBehind(repo, { store })).toBeNull();
  });

  it('recording outside any repository does nothing', async () => {
    const before = readFileSync(store, 'utf8');
    await expect(recordImportedHead(root, { store })).resolves.toBeUndefined();
    expect(readFileSync(store, 'utf8')).toBe(before);
  });

  it('no line for null or zero', () => {
    expect(staleGraphLine(null)).toBeNull();
    expect(staleGraphLine(0)).toBeNull();
  });
});

describe('after a git import', () => {
  it('records when every batch landed and the current branch was read', async () => {
    await recordImportedHead(repo, { store });
    commit(repo, 2);
    expect(await commitsBehind(repo, { store })).toBe(2);
    await afterGitImport(repo, { failedBatches: 0 }, { store });
    expect(await commitsBehind(repo, { store })).toBe(0);
  });

  it('does not record when a batch failed, when the count is unknown, or when another branch was read', async () => {
    await recordImportedHead(repo, { store });
    commit(repo, 2);
    await afterGitImport(repo, { failedBatches: 1 }, { store });
    await afterGitImport(repo, {}, { store });
    await afterGitImport(repo, { failedBatches: 0, branch: 'release' }, { store });
    expect(await commitsBehind(repo, { store })).toBe(2);
  });
});
