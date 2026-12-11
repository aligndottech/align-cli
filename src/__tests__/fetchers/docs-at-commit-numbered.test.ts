import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fetchDocsItemsAtCommit } from '../../lib/fetchers/docs.js';

/**
 * The refresh path reads changed docs at a commit, and must agree with the import about what an ADR folder is.
 * Test List:
 *  R1 a folder that is not ADR-named but holds ADR-numbered records: a changed ADR-numbered file is read, a changed
 *     plain doc beside it is not
 *  R2 one ADR-numbered file alone does not make its folder an ADR folder, even beside a plain-numbered record
 */
describe('fetchDocsItemsAtCommit - folders qualified by ADR-numbered file names', () => {
  let repo: string;
  afterEach(() => { if (repo) rmSync(repo, { recursive: true, force: true }); });

  const RECORD = (t: string) => `# ${t}\n\nStatus: Accepted\n\n## Decision\nUse the queue because it fits the load we measured.\n`;
  function put(rel: string, body: string): void {
    mkdirSync(join(repo, dirname(rel)), { recursive: true });
    writeFileSync(join(repo, rel), body);
  }
  function commit(): string {
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...a], { cwd: repo, encoding: 'utf8' });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'init', '--no-verify');
    return git('rev-parse', 'HEAD').trim();
  }

  it('R1 reads a changed ADR-numbered file and skips the plain doc beside it', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-atcommit-'));
    put('packages/api/docs/architecture/ADR-0001-use-queue.md', RECORD('Use queue'));
    put('packages/api/docs/architecture/ADR-0002-use-db.md', RECORD('Use db'));
    put('packages/api/docs/architecture/overview.md', '# Overview\n\nThe system has three parts and a long description.\n');
    const ref = commit();
    const { items, incomplete } = await fetchDocsItemsAtCommit({
      cwd: repo, ref, limit: 10,
      paths: ['packages/api/docs/architecture/ADR-0002-use-db.md', 'packages/api/docs/architecture/overview.md'],
    });
    expect(incomplete).toBe(false);
    expect(items.map((i) => i.title)).toEqual(['Use db']);
  });

  it('R2 one ADR-numbered file alone does not qualify its folder', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-atcommit-'));
    put('packages/api/notes/ADR-0001-use-queue.md', RECORD('Use queue'));
    // A plain-numbered record beside it does not count towards the folder: only ADR-numbered names do.
    put('packages/api/notes/0002-plain.md', RECORD('Plain'));
    const ref = commit();
    const { items } = await fetchDocsItemsAtCommit({ cwd: repo, ref, limit: 10, paths: ['packages/api/notes/ADR-0001-use-queue.md'] });
    expect(items).toEqual([]);
  });
});
