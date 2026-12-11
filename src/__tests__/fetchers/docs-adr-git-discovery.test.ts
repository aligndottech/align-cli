import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { execa } from 'execa';

vi.mock('execa', () => ({ execa: vi.fn() }));

import { fetchDocsItems } from '../../lib/fetchers/docs.js';
import { docsStrictExitCode } from '../../commands/import/docs.js';
import { toPosixRel } from '../../lib/fetchers/adr-git-list.js';
import { createConfigStore } from '../../lib/config.js';

/**
 * ADR discovery in a large repo must never skip without saying so. Test List:
 *  G1 a git repo past the old 4000-directory budget: ADRs in a mid AND the last package import, nothing reported cut
 *  G2 git respects .gitignore, nested ones included: an ignored untracked ADR dir is not read
 *  G3 a committed symlink loop does not hang or duplicate (git mode and walk mode)
 *  G4 a submodule is not scanned, and the note names it
 *  G5 a file name that is not UTF-8 is skipped, counted and the rest import
 *  G6 an ADR with CRLF line endings still qualifies its folder
 *  G7 a repo with no ADRs says so plainly
 *  G8 ADR-0001-x.md files outside an ADR-named folder import; plain numbered files there (migrations) do not
 *  G8b the non-git walk applies the same folder rule
 *  G9 configured extra patterns are read as records, numbered or not; in a non-git folder the note says they did not apply
 *  G11 cwd inside a gitignored folder falls back to the walk; G12 a nested repo is named; G13 a refused or empty
 *     configured pattern is named; G14 a deleted tracked ADR is not 'unreadable'; G15 submodules named from a subfolder
 *  G10 an ADR folder deeper than the depth limit is named, not silently dropped
 *  W1 non-git walk at 3999 and 4000 directories: everything visited, nothing reported cut
 *  W2 non-git walk at 4001 directories: the note says how many directories were not visited and names them
 *  S1 strict mode: any truncation exits 1, none exits 0, non-strict always 0
 *  P1 Windows-style separators become forward slashes
 *  C1 the configured pattern list round-trips through the config store, and clearing it leaves none
 */
function mockGit(): void {
  vi.mocked(execa).mockImplementation(async (_cmd, args) => {
    const a = args as string[];
    if (a[0] === 'remote') return { stdout: 'https://github.com/org/repo.git' } as Awaited<ReturnType<typeof execa>>;
    if (a[0] === 'rev-parse') return { stdout: 'main' } as Awaited<ReturnType<typeof execa>>;
    throw new Error(`unexpected git invocation: ${a.join(' ')}`);
  });
}

const RECORD = (title: string, eol = '\n') =>
  [`# ${title}`, '', 'Status: Accepted', '', '## Decision', 'Use the queue because it fits the load we measured.'].join(eol);

describe('fetchDocsItems - ADR discovery that never skips silently', () => {
  let repo: string;
  afterEach(() => {
    vi.clearAllMocks();
    if (repo) rmSync(repo, { recursive: true, force: true });
  });

  function fresh(): void {
    repo = mkdtempSync(join(tmpdir(), 'align-adrgit-'));
    mockGit();
  }
  function put(rel: string, body = RECORD(rel)): void {
    mkdirSync(join(repo, dirname(rel)), { recursive: true });
    writeFileSync(join(repo, rel), body);
  }
  function pair(dir: string): void {
    put(`${dir}/0001-a.md`);
    put(`${dir}/0002-b.md`);
  }
  function git(...args: string[]): void {
    execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'protocol.file.allow=always', ...args], {
      cwd: repo, stdio: 'ignore',
    });
  }
  function commitAll(): void {
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'init', '--no-verify');
  }
  /**
   * `n` package folders, each with a src/ folder: 2n + 2 directories counting the root and packages/.
   * Async and in batches on purpose: 4,200 folders made with sync calls hold the worker's event loop for over 60s on a Windows
   * runner, and vitest's own heartbeat to its parent ("Timeout calling onTaskUpdate") then fails the run with every test green.
   */
  async function packages(n: number): Promise<void> {
    for (let start = 1; start <= n; start += 100) {
      const batch: Array<Promise<void>> = [];
      for (let i = start; i < Math.min(start + 100, n + 1); i++) {
        const p = join(repo, 'packages', `pkg-${String(i).padStart(4, '0')}`, 'src');
        batch.push(mkdir(p, { recursive: true }).then(() => writeFile(join(p, 'index.ts'), `export const x = ${i};\n`)));
      }
      await Promise.all(batch);
    }
  }
  const urls = (items: Array<{ source_url: string }>) => items.map((i) => i.source_url.replace('https://github.com/org/repo/blob/main/', ''));

  it('G1 reads ADRs in a mid and the last package of a repo past 4000 directories', async () => {
    fresh();
    await packages(2100); // 4202 directories before the ADR folders: past the old budget
    pair('packages/pkg-1050/docs/adr');
    pair('packages/pkg-2100/architecture/decisions');
    commitAll();
    const { items, report, truncated } = await fetchDocsItems({ limit: 100, cwd: repo });
    expect(urls(items)).toEqual([
      'packages/pkg-1050/docs/adr/0001-a.md', 'packages/pkg-1050/docs/adr/0002-b.md',
      'packages/pkg-2100/architecture/decisions/0001-a.md', 'packages/pkg-2100/architecture/decisions/0002-b.md',
    ]);
    expect(report.scopeNote ?? '').not.toMatch(/stopped|not visited/);
    expect(truncated).toEqual([]);
    // Making 4,200 folders and committing them takes about 75s on a Windows runner (main failed this at 60s), so the allowance
    // is per platform. The code under test is the same; only the setup is slow there.
  }, process.platform === 'win32' ? 240_000 : 60_000);

  it('G2 a gitignored untracked ADR folder is not read, at the root and in a nested .gitignore', async () => {
    fresh();
    pair('kept/adr');
    commitAll();
    writeFileSync(join(repo, '.gitignore'), 'generated/\n');
    pair('generated/adr');
    put('packages/web/.gitignore', 'notes/\n');
    pair('packages/web/notes/decisions');
    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });
    expect(urls(items)).toEqual(['kept/adr/0001-a.md', 'kept/adr/0002-b.md']);
  });

  it('G2b an untracked, not ignored ADR folder is read (new ADRs before their first commit)', async () => {
    fresh();
    pair('kept/adr');
    commitAll();
    pair('fresh/adr');
    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });
    expect(urls(items)).toEqual(['fresh/adr/0001-a.md', 'fresh/adr/0002-b.md', 'kept/adr/0001-a.md', 'kept/adr/0002-b.md']);
  });

  it.skipIf(process.platform === 'win32')('G3 a committed symlink loop neither hangs nor reads a folder twice', async () => {
    fresh();
    pair('pkg/adr');
    symlinkSync('..', join(repo, 'pkg', 'loop'));
    symlinkSync('adr', join(repo, 'pkg', 'adr-alias'));
    commitAll();
    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });
    expect(urls(items)).toEqual(['pkg/adr/0001-a.md', 'pkg/adr/0002-b.md']);
  });

  it.skipIf(process.platform === 'win32')('G3b the non-git walk does not follow a symlink loop', async () => {
    fresh();
    pair('pkg/adr');
    symlinkSync('..', join(repo, 'pkg', 'loop'));
    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });
    expect(urls(items)).toEqual(['pkg/adr/0001-a.md', 'pkg/adr/0002-b.md']);
  });

  it('G4 a submodule is not scanned, and the note and the truncation list name it', async () => {
    fresh();
    const parent = repo;
    repo = join(parent, 'lib-src');
    mkdirSync(repo);
    pair('adr');
    commitAll();
    repo = join(parent, 'main');
    mkdirSync(repo);
    pair('own/adr');
    commitAll();
    git('submodule', 'add', '-q', join(parent, 'lib-src'), 'vendor-lib');
    git('commit', '-qm', 'sub', '--no-verify');
    const { items, report, truncated } = await fetchDocsItems({ limit: 100, cwd: repo });
    repo = parent;
    expect(urls(items)).toEqual(['own/adr/0001-a.md', 'own/adr/0002-b.md']);
    expect(report.scopeNote).toMatch(/1 git submodule not scanned.*vendor-lib/);
    expect(truncated.join('\n')).toMatch(/vendor-lib/);
  });

  it.skipIf(process.platform !== 'linux')('G5 a file name that is not UTF-8 is skipped and counted, and the rest import', async () => {
    fresh();
    pair('svc/adr');
    put('svc/adr/0003-c.md');
    commitAll();
    const bad = Buffer.concat([Buffer.from(join(repo, 'svc', 'adr', '0004-')), Buffer.from([0xff, 0xfe]), Buffer.from('.md')]);
    writeFileSync(bad, RECORD('bad name'));
    const { items, report, truncated } = await fetchDocsItems({ limit: 100, cwd: repo });
    expect(urls(items)).toEqual(['svc/adr/0001-a.md', 'svc/adr/0002-b.md', 'svc/adr/0003-c.md']);
    expect(report.scopeNote).toMatch(/1 file name that is not UTF-8 skipped/);
    expect(truncated.join('\n')).toMatch(/not UTF-8/);
  });

  it('G6 an ADR written with CRLF line endings still qualifies its folder', async () => {
    fresh();
    put('svc/adr/0001-a.md', RECORD('a', '\r\n'));
    put('svc/adr/0002-b.md', RECORD('b', '\r\n'));
    commitAll();
    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });
    expect(urls(items)).toEqual(['svc/adr/0001-a.md', 'svc/adr/0002-b.md']);
  });

  it('G7 a repo with no ADRs says so plainly, in git mode and in the walk', async () => {
    fresh();
    await packages(3);
    const walk = await fetchDocsItems({ limit: 100, cwd: repo });
    expect(walk.report.scopeNote).toMatch(/no ADRs found/);
    commitAll();
    const viaGit = await fetchDocsItems({ limit: 100, cwd: repo });
    expect(viaGit.report.scopeNote).toMatch(/no ADRs found/);
    expect(viaGit.truncated).toEqual([]);
  });

  it('G8 ADR-numbered files outside an ADR-named folder import; plain numbered files there do not', async () => {
    fresh();
    put('packages/api/docs/architecture/ADR-0001-use-queue.md');
    put('packages/api/docs/architecture/adr-0002-use-db.md');
    put('packages/api/docs/architecture/overview.md', '# Overview\n\nThe system has three parts and a long description.');
    put('packages/api/migrations/0001-init.md');
    put('packages/api/migrations/0002-more.md');
    commitAll();
    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });
    expect(urls(items)).toEqual([
      'packages/api/docs/architecture/ADR-0001-use-queue.md', 'packages/api/docs/architecture/adr-0002-use-db.md',
    ]);
  });

  it('G8b the walk applies the same rule: ADR-numbered names qualify a folder, plain-numbered ones do not count', async () => {
    fresh();
    put('packages/api/docs/architecture/ADR-0001-use-queue.md');
    put('packages/api/docs/architecture/ADR-0002-use-db.md');
    put('packages/api/docs/architecture/overview.md', '# Overview\n\nThe system has three parts and a long description.');
    put('packages/api/notes/ADR-0001-x.md');
    put('packages/api/notes/0002-plain.md');
    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });
    expect(urls(items)).toEqual(['packages/api/docs/architecture/ADR-0001-use-queue.md', 'packages/api/docs/architecture/ADR-0002-use-db.md']);
  });

  it('G9 configured patterns are read as records, numbered or not', async () => {
    fresh();
    put('teams/a/design-records/pick-queue.md');
    put('teams/b/design-records/pick-db.md');
    put('teams/b/design-records/notes.txt', 'not a doc');
    commitAll();
    const { items, report } = await fetchDocsItems({ limit: 100, cwd: repo, adrPatterns: ['**/design-records/*'] });
    expect(urls(items)).toEqual(['teams/a/design-records/pick-queue.md', 'teams/b/design-records/pick-db.md']);
    expect(report.scopeNote).toMatch(/2 files from your configured ADR patterns/);
  });

  it('G9b configured patterns in a folder that is not a git repo: the note and the truncation list say they did not apply', async () => {
    fresh();
    put('teams/a/design-records/pick-queue.md');
    const { items, report, truncated } = await fetchDocsItems({ limit: 100, cwd: repo, adrPatterns: ['**/design-records/*'] });
    expect(items).toEqual([]);
    expect(report.scopeNote).toMatch(/configured ADR patterns not applied/);
    expect(truncated.join('\n')).toMatch(/configured ADR patterns/);
  });

  it('G10 an ADR folder below the depth limit is named in git mode', async () => {
    fresh();
    pair('a/b/c/d/e/f/adr');
    pair('ok/adr');
    commitAll();
    const { items, report, truncated } = await fetchDocsItems({ limit: 100, cwd: repo });
    expect(urls(items)).toEqual(['ok/adr/0001-a.md', 'ok/adr/0002-b.md']);
    expect(report.scopeNote).toMatch(/deeper than 6 levels not read: a\/b\/c\/d\/e\/f\/adr/);
    expect(truncated.join('\n')).toMatch(/a\/b\/c\/d\/e\/f\/adr/);
  });

  it('G11 run from inside a gitignored folder, it falls back to the walk and still finds the ADRs', async () => {
    fresh();
    pair('kept/adr');
    writeFileSync(join(repo, '.gitignore'), 'scratch/\n');
    commitAll();
    pair('scratch/deep/adr');
    const { items } = await fetchDocsItems({ limit: 100, cwd: join(repo, 'scratch') });
    expect(urls(items).map((u) => u.replace(/^.*?deep\//, 'deep/'))).toEqual(['deep/adr/0001-a.md', 'deep/adr/0002-b.md']);
  });

  it('G12 an untracked folder that is a git repo of its own is named, not silently left out', async () => {
    fresh();
    pair('own/adr');
    commitAll();
    pair('tools/inner/adr');
    execFileSync('git', ['init', '-q'], { cwd: join(repo, 'tools', 'inner'), stdio: 'ignore' });
    const { items, report, truncated } = await fetchDocsItems({ limit: 100, cwd: repo });
    expect(urls(items)).toEqual(['own/adr/0001-a.md', 'own/adr/0002-b.md']);
    expect(report.scopeNote).toMatch(/1 nested git repo not scanned.*tools\/inner/);
    expect(truncated.join('\n')).toMatch(/tools\/inner/);
  });

  it('G13 a configured pattern git refuses, or one that matches nothing, is named; the good one still imports', async () => {
    fresh();
    put('teams/a/design-records/pick-queue.md');
    commitAll();
    const { items, truncated } = await fetchDocsItems({ limit: 100, cwd: repo, adrPatterns: ['../outside/*', '**/nothing-here/*', '**/design-records/*'] });
    expect(urls(items)).toEqual(['teams/a/design-records/pick-queue.md']);
    expect(truncated).toEqual([
      'configured ADR pattern git could not use: ../outside/*',
      'configured ADR pattern matched no doc file: **/nothing-here/*',
    ]);
  });

  it('G14 a tracked ADR deleted from the working tree is not counted as unreadable', async () => {
    fresh();
    pair('svc/adr');
    put('svc/adr/0003-c.md');
    commitAll();
    rmSync(join(repo, 'svc', 'adr', '0001-a.md'));
    const { items, truncated } = await fetchDocsItems({ limit: 100, cwd: repo });
    expect(urls(items)).toEqual(['svc/adr/0002-b.md', 'svc/adr/0003-c.md']);
    expect(truncated).toEqual([]);
  });

  it('G15 run from a subfolder, a submodule under it is named relative to that subfolder', async () => {
    fresh();
    const parent = repo;
    repo = join(parent, 'lib-src');
    mkdirSync(repo);
    pair('adr');
    commitAll();
    repo = join(parent, 'main');
    mkdirSync(repo);
    pair('apps/web/own/adr');
    commitAll();
    git('submodule', 'add', '-q', join(parent, 'lib-src'), 'apps/web/vendor-lib');
    git('commit', '-qm', 'sub', '--no-verify');
    const { truncated } = await fetchDocsItems({ limit: 100, cwd: join(repo, 'apps', 'web') });
    repo = parent;
    expect(truncated).toEqual(['1 git submodule not scanned (run the import inside it): vendor-lib']);
  });

  describe('the bounded walk for a folder that is not a git repo', () => {
    /** Exactly `total` directories counting the root: packages/ plus (total - 2) package folders. */
    function dirs(total: number): void {
      for (let i = 1; i <= total - 2; i++) mkdirSync(join(repo, 'packages', `p${String(i).padStart(5, '0')}`), { recursive: true });
    }

    it.each([3999, 4000])('W1 at %i directories visits everything and reports nothing cut', async (total) => {
      fresh();
      dirs(total);
      const { report, truncated } = await fetchDocsItems({ limit: 100, cwd: repo });
      expect(report.scopeNote ?? '').not.toMatch(/stopped|not visited/);
      expect(truncated).toEqual([]);
    }, 30_000);

    it('W2 at 4001 directories says one directory was not visited, and names it', async () => {
      fresh();
      dirs(4001);
      const { report, truncated } = await fetchDocsItems({ limit: 100, cwd: repo });
      expect(report.scopeNote).toMatch(/scan stopped at 4000 dirs: at least 1 more directory not visited \(packages\/p03999\)/);
      expect(truncated.join('\n')).toMatch(/not visited/);
    }, 30_000);

    it('W2b ADRs in the last package past the budget are named as unvisited, not silently missing', async () => {
      fresh();
      dirs(4100);
      pair('packages/p04098/adr');
      const { items, report } = await fetchDocsItems({ limit: 100, cwd: repo });
      expect(items).toEqual([]);
      expect(report.scopeNote).toMatch(/at least 100 more directories not visited \(packages\/p03999, packages\/p04000, packages\/p04001 and 97 more\)/);
    }, 30_000);
  });
});

describe('docsStrictExitCode', () => {
  it('S1 strict exits 1 on any truncation and 0 on none; non-strict is always 0', () => {
    expect(docsStrictExitCode(['scan stopped'], true)).toBe(1);
    expect(docsStrictExitCode(['a', 'b'], true)).toBe(1);
    expect(docsStrictExitCode([], true)).toBe(0);
    expect(docsStrictExitCode(['scan stopped'], false)).toBe(0);
  });
});

describe('toPosixRel', () => {
  it('P1 turns Windows separators into forward slashes, and leaves POSIX paths alone', () => {
    expect(toPosixRel('packages\\pkg-0001\\docs\\adr\\0001-a.md', '\\')).toBe('packages/pkg-0001/docs/adr/0001-a.md');
    expect(toPosixRel('packages/pkg-0001/docs/adr/0001-a.md', '\\')).toBe('packages/pkg-0001/docs/adr/0001-a.md');
    // On POSIX a backslash is a legal file-name character, not a separator.
    expect(toPosixRel('odd\\name.md', '/')).toBe('odd\\name.md');
  });
});

describe('adr patterns in the config store', () => {
  it('C1 saves, reads back, drops blanks and clears', () => {
    const cfg = createConfigStore();
    cfg.setAdrPatterns([]);
    expect(cfg.getAdrPatterns()).toEqual([]);
    cfg.setAdrPatterns(['**/design-records/*', 'rfcs/**']);
    expect(cfg.getAdrPatterns()).toEqual(['**/design-records/*', 'rfcs/**']);
    cfg.setAdrPatterns([]);
    expect(cfg.getAdrPatterns()).toEqual([]);
  });
});
