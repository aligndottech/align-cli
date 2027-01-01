/**
 * Setup edits CLAUDE.md, AGENTS.md and .gitignore. Judged as part of the person's change, they crowded a real
 * conflict out of the five candidates and produced a finding about a removed line of Align's own block.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dropAlignOwnEdits } from '../lib/align-own-edits.js';

const START = '<!-- align:start (managed by `align setup` - do not edit) -->';
const END = '<!-- align:end -->';
const claude = (block: string, extra = '') => `# Rules\n\nUse npm.\n${extra}\n${START}\n${block}\n${END}\n`;

let repo: string;
let home: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
const put = (file: string, text: string) => writeFileSync(join(repo, file), text);
const drop = (...diffArgs: string[]) => {
  const source = diffArgs[0] === '--staged' ? { kind: 'staged' as const } : { kind: 'head' as const };
  return dropAlignOwnEdits(git('diff', ...diffArgs), source, repo);
};

beforeEach(() => {
  home = process.cwd();
  repo = mkdtempSync(join(tmpdir(), 'align-own-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  put('CLAUDE.md', claude('old block'));
  put('.gitignore', 'node_modules/\n');
  put('app.ts', 'export const a = 1;\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
});
afterEach(() => { process.chdir(home); rmSync(repo, { recursive: true, force: true }); });

describe('dropAlignOwnEdits', () => {
  it('drops a rewritten Align block, the import line and the .align ignore line, and keeps the code', async () => {
    put('CLAUDE.md', `${claude('new block')}\n@.align/decisions.md\n`);
    put('.gitignore', 'node_modules/\n.align/decisions.md\n');
    put('app.ts', 'export const a = 2;\n');

    const out = await drop('HEAD');

    expect(out.diff).toContain('app.ts');
    expect(out.diff).not.toContain('CLAUDE.md');
    expect(out.diff).not.toContain('.gitignore');
    expect(out.dropped).toEqual(['.gitignore', 'CLAUDE.md']);
  });

  it('keeps a file when the person changed something outside the block too', async () => {
    put('CLAUDE.md', claude('new block', 'Use pnpm instead.'));
    put('.gitignore', 'node_modules/\n.align/decisions.md\nsecrets.env\n');

    const out = await drop('HEAD');

    expect(out.diff).toContain('Use pnpm instead.');
    expect(out.diff).toContain('secrets.env');
    expect(out.dropped).toEqual([]);
  });

  it('judges a staged change by the index, not the working tree', async () => {
    put('CLAUDE.md', claude('new block'));
    git('add', 'CLAUDE.md');
    put('CLAUDE.md', claude('new block', 'Not staged.'));

    expect((await drop('--staged')).dropped).toEqual(['CLAUDE.md']);
  });

  it('drops a new AGENTS.md that holds only the Align block, and keeps one with rules of its own', async () => {
    put('AGENTS.md', `${START}\nblock\n${END}\n`);
    git('add', 'AGENTS.md');
    expect((await drop('--staged')).dropped).toEqual(['AGENTS.md']);

    put('AGENTS.md', `Never log tokens.\n${START}\nblock\n${END}\n`);
    git('add', 'AGENTS.md');
    expect((await drop('--staged')).dropped).toEqual([]);
  });
});
