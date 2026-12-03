/**
 * Test list: blame for an apply_patch edit (Codex, OpenCode) names only the commits that wrote the
 * lines the patch removes or replaces. The patch text is NOT the new file, so reading it as one
 * credited every line of the file (the #768 review repro).
 *
 *  1. A patch that edits only line6 names the commit that wrote line6, not the one that wrote line7.
 *  2. A patch that edits only line7 names the line7 commit, not the line1-6 one.
 *  3. A multi-file patch: only the hunks of file_path count.
 *  4. A hunk whose old lines are not in the file: no blame (never guess).
 *  5. A hunk that only adds lines: nothing removed, so no blame.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { findLineWriters } from '../lib/blame-attribution.js';

let dir: string;
const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
const commit = (file: string, content: string, subject: string): string => {
  writeFileSync(path.join(dir, file), content);
  git('add', file);
  git('commit', '-q', '-m', subject);
  return git('rev-parse', 'HEAD');
};

let pinSha: string;
let line7Sha: string;
let otherSha: string;

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'align-blame-patch-'));
  git('init', '-q', '-b', 'main');
  mkdirSync(path.join(dir, 'src'));
  pinSha = commit('src/a.ts', 'line1\nline2\nline3\nline4\nline5\nline6\n', 'feat: pin line2 (#12)');
  line7Sha = commit('src/a.ts', 'line1\nline2\nline3\nline4\nline5\nline6\nline7\n', 'fix: line7 unrelated (#99)');
  otherSha = commit('src/b.ts', 'b1\nb2\n', 'feat: b file');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const patch = (...body: string[]): string => ['*** Begin Patch', ...body, '*** End Patch'].join('\n');

describe('findLineWriters on an apply_patch', () => {
  it('names only the commit that wrote the line the patch replaces (line6)', async () => {
    const content = patch('*** Update File: src/a.ts', '@@', ' line5', '-line6', '+line6b', ' line7');
    const got = await findLineWriters({ file_path: 'src/a.ts', content }, dir);
    expect(got?.commitShas).toEqual([pinSha]);
  });

  it('names only the commit that wrote the line the patch replaces (line7)', async () => {
    const content = patch('*** Update File: src/a.ts', '@@', ' line6', '-line7', '+line7b');
    const got = await findLineWriters({ file_path: 'src/a.ts', content }, dir);
    expect(got?.commitShas).toEqual([line7Sha]);
  });

  it('reads only the hunks of file_path in a multi-file patch', async () => {
    const content = patch('*** Update File: src/b.ts', '@@', '-b1', '+b1x', '*** Update File: src/a.ts', '@@', ' line5', '-line6', '+line6b');
    const got = await findLineWriters({ file_path: 'src/a.ts', content }, dir);
    expect(got?.commitShas).toEqual([pinSha]);
    const gotB = await findLineWriters({ file_path: 'src/b.ts', content }, dir);
    expect(gotB?.commitShas).toEqual([otherSha]);
  });

  it('does not guess when a hunk does not match the file', async () => {
    const content = patch('*** Update File: src/a.ts', '@@', ' not in file', '-also not in file', '+new');
    expect(await findLineWriters({ file_path: 'src/a.ts', content }, dir)).toBeNull();
  });

  it('blames nothing for a hunk that only adds lines', async () => {
    const content = patch('*** Update File: src/a.ts', '@@', ' line3', '+inserted', ' line4');
    expect(await findLineWriters({ file_path: 'src/a.ts', content }, dir)).toBeNull();
  });
});
