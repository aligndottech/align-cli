/**
 * Test list: `align ask <path>` answers with the decisions about that FILE, not a text search for its path.
 *  1. The decisions that wrote the file come first (git blame), then the ones related to its content.
 *  2. The related search reads the file's content (not its path string), and never repeats a writer.
 *  3. A routine-typed writer (docs) is not a writer; a file nobody decided anything about gives the related list only.
 *  4. The limit holds across both lists.
 *  5. A related search that throws still leaves the writers (blame is the deterministic half).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { decisionsForFile } from '../lib/file-decisions.js';
import { createLocalDb } from '../lib/local-db.js';

let dir: string;
const db = createLocalDb(':memory:');
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (...a: string[]): string => execFileSync('git', a, { cwd: dir, env, encoding: 'utf8' }).trim();
const decide = (file: string, content: string, title: string): void => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), content);
  git('add', file);
  git('commit', '-q', '-m', title);
  db.insertDecision({ title, summary: `why: ${title}`, sourceUrl: `https://github.com/acme/w/commit/${git('rev-parse', 'HEAD')}`, platform: 'git' });
};

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'align-filedec-'));
  git('init', '-q', '-b', 'main');
  decide('src/retry.ts', 'export const RETRIES = 3;\n', 'fix: cap retries at 3 to stop thundering herds');
  decide('src/docs-only.ts', 'export {};\n', 'docs: tidy');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const related = (hits: Array<{ id: string; title: string }>) => vi.fn((_text: string, _ctx: string) => Promise.resolve(hits.map((h) => ({ ...h, summary: 's', similarity: 0.5 }))));

describe('decisionsForFile', () => {
  it('puts the decisions that wrote the file first, then the related ones, with no repeat', async () => {
    const writer = db.listDecisions().find((d) => d.title.startsWith('fix: cap retries'))!;
    const search = related([{ id: 'r1', title: 'Retry policy for outbound calls' }, { id: writer.id, title: writer.title }]);
    const got = await decisionsForFile(path.join(dir, 'src/retry.ts'), dir, { db, related: search }, 8);
    expect(got.results.map((r) => r.title)).toEqual(['fix: cap retries at 3 to stop thundering herds', 'Retry policy for outbound calls']);
    expect(search.mock.calls[0]![0]).toContain('export const RETRIES = 3;');
    expect(search.mock.calls[0]![0]).not.toBe(path.join(dir, 'src/retry.ts'));
  });

  it('a file whose only writer is routine gives the related list alone', async () => {
    const got = await decisionsForFile(path.join(dir, 'src/docs-only.ts'), dir, { db, related: related([{ id: 'r2', title: 'Module layout' }]) }, 8);
    expect(got.results.map((r) => r.title)).toEqual(['Module layout']);
  });

  it('holds the limit across both lists', async () => {
    const many = related(Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, title: `related ${i}` })));
    const got = await decisionsForFile(path.join(dir, 'src/retry.ts'), dir, { db, related: many }, 3);
    expect(got.results).toHaveLength(3);
    expect(got.results[0]!.title).toBe('fix: cap retries at 3 to stop thundering herds');
  });

  it('keeps the writers when the related search fails', async () => {
    const failing = vi.fn(() => Promise.reject(new Error('down')));
    const got = await decisionsForFile(path.join(dir, 'src/retry.ts'), dir, { db, related: failing }, 8);
    expect(got.results.map((r) => r.title)).toEqual(['fix: cap retries at 3 to stop thundering herds']);
  });
});
