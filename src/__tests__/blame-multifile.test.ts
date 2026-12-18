/**
 * Multi-file git blame line-writer attribution:
 *  1. Multi-file apply_patch starting with README.md skips prose and blames all later source files,
 *     deduplicating commits in first-seen order and resolving origin PR URLs in a single git remote call.
 *  2. Multi-file edits[] blames per-edit targets (both old_string edits and whole-file content writes)
 *     and honors opts.paths filtering so excluded files are never read or blamed.
 *  3. Add File (missing on disk), untracked file (NOTHING_TO_BLAME), and unlocatable hunks skip cleanly
 *     without surfacing couldNotLook, and restore the line budget for later tracked files.
 *  4. Move-and-update hunks resolve back to the on-disk source path for git blame.
 *  5. Shared MAX_BLAME_LINES cap (400 total across all files) and MAX_BLAME_FILES cap (8 files).
 *  6. Shared wall-clock deadline across files: a late timeout preserves earlier attributed commits
 *     and surfaces couldNotLook: 'timed out' within one budget window.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { findLineWriters, MAX_BLAME_FILES, MAX_BLAME_LINES } from '../lib/blame-attribution.js';

let dir: string;
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'tester',
  GIT_AUTHOR_EMAIL: 'tester@example.com',
  GIT_COMMITTER_NAME: 'tester',
  GIT_COMMITTER_EMAIL: 'tester@example.com',
};
const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: gitEnv }).trim();
const commit = (file: string, content: string, subject: string): string => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), content);
  git('add', file);
  git('commit', '-q', '-m', subject);
  return git('rev-parse', 'HEAD');
};

let shaA: string;
let shaB: string;
let shaMoved: string;
let bigLines: string;
const manyFiles: string[] = [];

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'align-blame-multi-'));
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/Acme/Widgets.git');
  commit('README.md', '# Docs\nintro line\n', 'docs: initial readme');
  shaA = commit('src/auth/a.ts', 'export const a1 = 1;\nexport const a2 = 2;\n', 'feat: enforce auth check (#101)');
  shaB = commit('packages/billing/b.ts', 'export const b1 = 10;\nexport const b2 = 20;\n', 'fix: round invoice cents (#202)');
  commit('src/shared/c.ts', 'export const c1 = 100;\n', 'feat: rate limit bucket (#303)');
  shaMoved = commit('src/legacy/old.ts', 'export const legacy = true;\n', 'feat: keep legacy flag (#404)');
  bigLines = `${Array.from({ length: 300 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n')}\n`;
  commit('src/big1.ts', bigLines, 'feat: big file one');
  commit('src/big2.ts', bigLines, 'feat: big file two');
  commit('src/big3.ts', 'const small = 1;\n', 'feat: big file three');
  for (let i = 0; i < MAX_BLAME_FILES + 2; i++) {
    const f = `src/many/f${i}.ts`;
    manyFiles.push(f);
    commit(f, `export const v${i} = ${i};\n`, `feat: file ${i}`);
  }
  writeFileSync(path.join(dir, 'src/untracked.ts'), bigLines);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const patch = (...body: string[]): string => ['*** Begin Patch', ...body, '*** End Patch'].join('\n');

describe('multi-file findLineWriters', () => {
  it('skips leading README.md and blames all later source files across subdirectories', async () => {
    const content = patch(
      '*** Update File: README.md',
      '@@',
      '-intro line',
      '+updated intro',
      '*** Update File: src/auth/a.ts',
      '@@',
      '-export const a1 = 1;',
      '+export const a1 = 99;',
      '*** Update File: packages/billing/b.ts',
      '@@',
      '-export const b2 = 20;',
      '+export const b2 = 25;',
    );
    const got = await findLineWriters(
      { file_path: 'README.md', content },
      dir,
      { paths: ['README.md', 'src/auth/a.ts', 'packages/billing/b.ts'] },
    );
    expect(got).toEqual({
      commitShas: [shaA, shaB],
      prUrls: [
        'https://github.com/acme/widgets/pull/101',
        'https://github.com/acme/widgets/pull/202',
      ],
    });
  });

  it('calls git remote get-url origin at most once across three blamed files', async () => {
    const remoteCalls: string[][] = [];
    const blameCalls: string[][] = [];
    const shaByFile: Record<string, { sha: string; subject: string }> = {
      'a.ts': { sha: '1'.repeat(40), subject: 'feat: first (#11)' },
      'b.ts': { sha: '2'.repeat(40), subject: 'fix: second (#22)' },
      'c.ts': { sha: '3'.repeat(40), subject: 'feat: third (#33)' },
    };
    const runGit = async (args: string[]): Promise<{ stdout: string }> => {
      if (args[0] === 'remote') {
        remoteCalls.push(args);
        return { stdout: 'https://github.com/Acme/Widgets.git\n' };
      }
      blameCalls.push(args);
      const base = args[args.length - 1]!;
      const info = shaByFile[base]!;
      return { stdout: `${info.sha} 1 1 1\nsummary ${info.subject}\ncommitter-time 1700000000\n\tline\n` };
    };

    const got = await findLineWriters(
      {
        edits: [
          { file_path: 'README.md', old_string: 'intro line', new_string: 'x' },
          { file_path: 'src/auth/a.ts', old_string: 'export const a1 = 1;', new_string: 'x' },
          { file_path: 'packages/billing/b.ts', old_string: 'export const b1 = 10;', new_string: 'x' },
          { file_path: 'src/shared/c.ts', old_string: 'export const c1 = 100;', new_string: 'x' },
        ],
      },
      dir,
      { runGit },
    );
    expect(blameCalls).toHaveLength(3);
    expect(remoteCalls).toHaveLength(1);
    expect(got).toEqual({
      commitShas: ['1'.repeat(40), '2'.repeat(40), '3'.repeat(40)],
      prUrls: [
        'https://github.com/acme/widgets/pull/11',
        'https://github.com/acme/widgets/pull/22',
        'https://github.com/acme/widgets/pull/33',
      ],
    });
  });

  it('supports multi-file edits[] with both old_string edits and whole-file content writes, honoring opts.paths', async () => {
    const got = await findLineWriters(
      {
        edits: [
          { file_path: 'src/shared/c.ts', old_string: 'export const c1 = 100;', new_string: 'export const c1 = 0;' },
          { file_path: 'src/auth/a.ts', old_string: 'export const a2 = 2;', new_string: 'export const a2 = 9;' },
          { file_path: 'packages/billing/b.ts', content: 'export const b1 = 10;\nexport const b2 = 999;\n' },
        ],
      },
      dir,
      { paths: ['src/auth/a.ts', 'packages/billing/b.ts'] },
    );
    expect(got).toEqual({
      commitShas: [shaA, shaB],
      prUrls: [
        'https://github.com/acme/widgets/pull/101',
        'https://github.com/acme/widgets/pull/202',
      ],
    });
  });

  it('skips Add File, untracked files (restoring line budget), and unlocatable hunks without failing later files', async () => {
    const content = patch(
      '*** Add File: src/brand-new.ts',
      '+export const fresh = 1;',
      '*** Update File: src/untracked.ts',
      '@@',
      '-const line1 = 1;',
      '+const line1 = 9;',
      '*** Update File: src/shared/c.ts',
      '@@',
      '-text not present on disk',
      '+replacement',
      '*** Update File: src/auth/a.ts',
      '@@',
      '-export const a1 = 1;',
      '+export const a1 = 2;',
    );
    const got = await findLineWriters(
      { content },
      dir,
      { paths: ['src/brand-new.ts', 'src/untracked.ts', 'src/shared/c.ts', 'src/auth/a.ts'] },
    );
    expect(got).toEqual({
      commitShas: [shaA],
      prUrls: ['https://github.com/acme/widgets/pull/101'],
    });
  });

  it('resolves a Move to: destination back to its Update File: source for git blame', async () => {
    const content = patch(
      '*** Update File: src/legacy/old.ts',
      '*** Move to: src/current/new.ts',
      '@@',
      '-export const legacy = true;',
      '+export const legacy = false;',
    );
    const got = await findLineWriters({ content }, dir, { paths: ['src/current/new.ts'] });
    expect(got).toEqual({
      commitShas: [shaMoved],
      prUrls: ['https://github.com/acme/widgets/pull/404'],
    });
  });

  it('enforces one shared MAX_BLAME_LINES cap across all files in a batch', async () => {
    const blamedRangesByFile: Array<{ file: string; lines: number }> = [];
    const runGit = async (args: string[]): Promise<{ stdout: string }> => {
      if (args[0] !== 'blame') return { stdout: '' };
      let lines = 0;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '-L') {
          const [s, e] = args[i + 1]!.split(',').map(Number);
          lines += e! - s! + 1;
        }
      }
      blamedRangesByFile.push({ file: args[args.length - 1]!, lines });
      const sha = `${blamedRangesByFile.length}`.repeat(40);
      return { stdout: `${sha} 1 1 1\nsummary feat: big\ncommitter-time 1700000000\n\tx\n` };
    };

    const rewritten = `${Array.from({ length: 300 }, (_, i) => `const line${i + 1} = ${i + 999};`).join('\n')}\n`;
    await findLineWriters(
      {
        edits: [
          { file_path: 'src/big1.ts', content: rewritten },
          { file_path: 'src/big2.ts', content: rewritten },
          { file_path: 'src/big3.ts', content: 'const small = 2;\n' },
        ],
      },
      dir,
      { runGit },
    );
    expect(blamedRangesByFile).toEqual([
      { file: 'big1.ts', lines: 300 },
      { file: 'big2.ts', lines: MAX_BLAME_LINES - 300 },
    ]);
  });

  it('caps blamed files at MAX_BLAME_FILES', async () => {
    let blameCalls = 0;
    const runGit = async (args: string[]): Promise<{ stdout: string }> => {
      if (args[0] !== 'blame') return { stdout: '' };
      blameCalls++;
      const sha = blameCalls.toString(16).padStart(40, '0');
      return { stdout: `${sha} 1 1 1\nsummary feat: file\ncommitter-time 1700000000\n\tx\n` };
    };
    const got = await findLineWriters(
      {
        edits: manyFiles.map((f, i) => ({ file_path: f, old_string: `export const v${i} = ${i};`, new_string: 'x' })),
      },
      dir,
      { runGit },
    );
    expect(blameCalls).toBe(MAX_BLAME_FILES);
    expect(got && 'commitShas' in got ? got.commitShas : []).toHaveLength(MAX_BLAME_FILES);
  });

  it('enforces one shared wall-clock deadline and preserves earlier commits when a later file times out', async () => {
    const sha1 = 'a'.repeat(40);
    const seenTimeouts: number[] = [];
    const runGit = async (args: string[], _cwd: string, timeoutMs: number): Promise<{ stdout: string }> => {
      seenTimeouts.push(timeoutMs);
      if (args[args.length - 1] === 'a.ts') {
        await new Promise((r) => setTimeout(r, 40));
        return { stdout: `${sha1} 1 1 1\nsummary feat: auth\ncommitter-time 1700000000\n\tx\n` };
      }
      // Second file hangs forever; must be cut off inside the remaining shared budget.
      return new Promise(() => {});
    };

    const started = Date.now();
    const got = await findLineWriters(
      {
        edits: [
          { file_path: 'src/auth/a.ts', old_string: 'export const a1 = 1;', new_string: 'x' },
          { file_path: 'packages/billing/b.ts', old_string: 'export const b1 = 10;', new_string: 'x' },
        ],
      },
      dir,
      { timeoutMs: 90, runGit },
    );
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(300);
    expect(seenTimeouts).toHaveLength(2);
    expect(seenTimeouts[1]!).toBeLessThan(seenTimeouts[0]!);
    expect(got).toEqual({ commitShas: [sha1], prUrls: [], couldNotLook: 'timed out' });
  });

  it('preserves writers from a later file when an earlier file hits a real git error', async () => {
    const sha2 = 'b'.repeat(40);
    const runGit = async (args: string[]): Promise<{ stdout: string }> => {
      if (args[args.length - 1] === 'a.ts') throw new Error('fatal: unable to read tree 0f0f');
      if (args[0] === 'blame') return { stdout: `${sha2} 1 1 1\nsummary fix: billing\ncommitter-time 1700000000\n\tx\n` };
      return { stdout: '' };
    };
    const got = await findLineWriters(
      {
        edits: [
          { file_path: 'src/auth/a.ts', old_string: 'export const a1 = 1;', new_string: 'x' },
          { file_path: 'packages/billing/b.ts', old_string: 'export const b1 = 10;', new_string: 'x' },
        ],
      },
      dir,
      { timeoutMs: 2000, runGit },
    );
    expect(got).toEqual({ commitShas: [sha2], prUrls: [], couldNotLook: 'git failed' });
  });
});
