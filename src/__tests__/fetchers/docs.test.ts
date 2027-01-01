import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';

vi.mock('execa', () => ({ execa: vi.fn() }));

// Wraps the real readFile (still calls through - readdir/readFile fixtures below are on a
// real temp dir, not a fake fs) so the "skips reading agent-rules files" test can assert on
// which paths were actually opened, not just on what the final array contains.
const readFileSpy = vi.hoisted(() => vi.fn());
const readdirSpy = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  readFileSpy.mockImplementation((actual as { readFile: typeof readFileSpy }).readFile);
  readdirSpy.mockImplementation((actual as { readdir: typeof readdirSpy }).readdir);
  return { ...actual, readFile: readFileSpy, readdir: readdirSpy };
});

import { fetchDocsItems } from '../../lib/fetchers/docs.js';

/**
 * Read what the repo already wrote down - ADR directories (the common naming
 * conventions) and the user's own CLAUDE.md/AGENTS.md content, minus the marker block and
 * import line Align itself wrote there (align-cli#116: Align owns `.align/` outright and
 * must never re-ingest its own output).
 *
 * Real filesystem, no mocked fs - readFile/readdir over a throwaway temp repo is cheap and
 * catches path-join bugs a mocked fs cannot. `execa` is mocked because these tests don't
 * need real git, only a stable remote/branch answer to exercise buildBlobUrl (git.test.ts
 * already pins that function's own behaviour).
 */
function mockGit(remoteUrl: string | null, branch = 'main'): void {
  vi.mocked(execa).mockImplementation(async (_cmd, args) => {
    const a = args as string[];
    if (a[0] === 'remote') {
      if (remoteUrl === null) throw new Error('no remote');
      return { stdout: remoteUrl } as Awaited<ReturnType<typeof execa>>;
    }
    if (a[0] === 'rev-parse') return { stdout: branch } as Awaited<ReturnType<typeof execa>>;
    throw new Error(`unexpected git invocation: ${a.join(' ')}`);
  });
}

describe('fetchDocsItems - ADR directories', () => {
  let repo: string;
  afterEach(() => {
    vi.clearAllMocks();
    if (repo) rmSync(repo, { recursive: true, force: true });
  });

  it('reads an ADR from docs/adr, using the H1 heading as the title', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-793-'));
    mkdirSync(join(repo, 'docs', 'adr'), { recursive: true });
    writeFileSync(
      join(repo, 'docs', 'adr', '0001-use-postgres.md'),
      '# 1. Use Postgres\n\nStatus: Accepted\n\nWe need a relational store with strong consistency.',
    );
    mockGit('https://github.com/org/repo.git');

    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ title: '1. Use Postgres', platform: 'docs' });
    expect(items[0].raw_text).toContain('Status: Accepted');
    expect(items[0].source_url).toBe('https://github.com/org/repo/blob/main/docs/adr/0001-use-postgres.md');
  });

  it('also reads doc/adr (the singular-doc convention), alongside docs/adr in the same repo', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-793-'));
    mkdirSync(join(repo, 'docs', 'adr'), { recursive: true });
    mkdirSync(join(repo, 'doc', 'adr'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'adr', '0001-a.md'), '# Decision A\n\nBecause reasons that are long enough.');
    writeFileSync(join(repo, 'doc', 'adr', '0002-b.md'), '# Decision B\n\nBecause other reasons, also long enough.');
    mockGit(null);

    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });

    expect(items.map((i) => i.title).sort()).toEqual(['Decision A', 'Decision B']);
  });

  it('reads docs/decisions and root-level adr/', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-793-'));
    mkdirSync(join(repo, 'docs', 'decisions'), { recursive: true });
    mkdirSync(join(repo, 'adr'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'decisions', '1.md'), '# Decisions dir ADR\n\nLong enough body text here.');
    writeFileSync(join(repo, 'adr', '1.md'), '# Root adr dir ADR\n\nLong enough body text here too.');
    mockGit(null);

    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });

    expect(items.map((i) => i.title).sort()).toEqual(['Decisions dir ADR', 'Root adr dir ADR']);
  });

  it.each([
    ['docs/adrs'], ['src/docs/adrs'], ['src/docs/adr'], ['docs/architecture/adr'], ['docs/architecture/decisions'], ['docs/architecture-decisions'],
  ])('reads ADRs from %s', async (dir) => {
    repo = mkdtempSync(join(tmpdir(), 'align-2109-'));
    mkdirSync(join(repo, ...dir.split('/')), { recursive: true });
    writeFileSync(join(repo, ...dir.split('/'), '0001-x.md'), `# Decision in ${dir}\n\nLong enough body text here.`);
    mockGit(null);

    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });

    expect(items.map((i) => i.title)).toEqual([`Decision in ${dir}`]);
  });

  it('reads AsciiDoc ADRs, titled from the first "= " heading and not a "== " section', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-2109-'));
    mkdirSync(join(repo, 'docs', 'architecture', 'adr'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'architecture', 'adr', '0002-queue.adoc'),
      '== Not the title\n= Use a queue\n\n== Status\nAccepted\n\n== Decision\nWe use a queue between services.');
    writeFileSync(join(repo, 'docs', 'architecture', 'adr', '0003-cache.asciidoc'),
      '= Cache reads\n\nLong enough body text for a decision here.');
    writeFileSync(join(repo, 'docs', 'architecture', 'adr', '0004-no-heading.adoc'), 'Body text only, long enough to keep.');
    mockGit(null);

    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });

    expect(items.map((i) => i.title).sort()).toEqual(['Cache reads', 'No Heading', 'Use a queue']);
  });

  it('does not import a file twice when one ADR dir is a symlink to another', async (ctx) => {
    repo = mkdtempSync(join(tmpdir(), 'align-2109-'));
    mkdirSync(join(repo, 'docs', 'adr'), { recursive: true });
    mkdirSync(join(repo, 'src', 'docs'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'adr', '0001-a.md'), '# Decision A\n\nLong enough body text here.');
    try {
      symlinkSync(join(repo, 'docs', 'adr'), join(repo, 'src', 'docs', 'adr'), 'junction');
    } catch {
      ctx.skip(); // symlink creation needs elevation here
    }
    mockGit(null);

    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });

    expect(items.map((i) => i.title)).toEqual(['Decision A']);
  });

  it('returns no ADR items, without throwing, when the repo has no ADR directory', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-793-'));
    mockGit(null);

    await expect(fetchDocsItems({ limit: 100, cwd: repo })).resolves.toMatchObject({ items: [] });
  });

  it('falls back to a humanized filename when the ADR has no H1 heading', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-793-'));
    mkdirSync(join(repo, 'docs', 'adr'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'adr', '0007-use-cockroachdb.md'), 'Status: Proposed\n\nNo heading in this one.');
    mockGit(null);

    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });

    expect(items[0].title).toBe('Use Cockroachdb');
  });

  it('preserves a "Superseded by" status line verbatim, so the graph can pick up the supersession from the text', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-793-'));
    mkdirSync(join(repo, 'docs', 'adr'), { recursive: true });
    writeFileSync(
      join(repo, 'docs', 'adr', '0001-old.md'),
      '# 1. Old approach\n\nStatus: Superseded by 0007-use-cockroachdb.md\n\nWe once decided this, no longer current.',
    );
    mockGit(null);

    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });

    expect(items[0].raw_text).toContain('Superseded by 0007-use-cockroachdb.md');
  });

  it('falls back to a stable git:// identifier when there is no known remote (never throws, never calls the network)', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-793-'));
    mkdirSync(join(repo, 'docs', 'adr'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'adr', '0001-a.md'), '# Decision A\n\nBecause reasons that are long enough.');
    mockGit(null, 'main');

    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });

    expect(items[0].source_url).toBe('git://blob/main/docs/adr/0001-a.md');
  });
});

describe('fetchDocsItems - CLAUDE.md / AGENTS.md', () => {
  let repo: string;
  afterEach(() => {
    vi.clearAllMocks();
    if (repo) rmSync(repo, { recursive: true, force: true });
  });

  it('imports a real section of CLAUDE.md as a decision candidate', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-793-'));
    writeFileSync(
      join(repo, 'CLAUDE.md'),
      [
        '# My Project',
        '',
        '## Database',
        '',
        'We use Postgres with row-level security for every tenant-scoped table.',
      ].join('\n'),
    );
    mockGit(null);

    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });

    const dbItem = items.find((i) => i.title === 'Database');
    expect(dbItem).toBeDefined();
    expect(dbItem!.raw_text).toContain('row-level security');
    expect(dbItem!.platform).toBe('docs');
  });

  it('excludes the Align-managed marker block and the .align/ import line from what it imports', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-793-'));
    writeFileSync(
      join(repo, 'CLAUDE.md'),
      [
        '# My Project',
        '',
        '## Database',
        '',
        'We use Postgres with row-level security for every tenant-scoped table.',
        '',
        '<!-- align:start (managed by `align setup` - do not edit) -->',
        '## Align',
        'Some nudge text the CLI wrote, not the user.',
        '<!-- align:end -->',
        '',
        '@.align/decisions.md',
      ].join('\n'),
    );
    mockGit(null);

    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });
    const combined = items.map((i) => i.raw_text).join('\n');

    expect(combined).not.toContain('Some nudge text the CLI wrote');
    expect(combined).not.toContain('align:start');
    expect(combined).not.toContain('@.align/decisions.md');
  });

  it('a CLAUDE.md carrying ONLY the Align marker block must not round-trip into any item', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-793-'));
    writeFileSync(
      join(repo, 'CLAUDE.md'),
      [
        '<!-- align:start (managed by `align setup` - do not edit) -->',
        '## Align',
        'Some nudge text the CLI wrote, not the user.',
        '<!-- align:end -->',
        '',
      ].join('\n'),
    );
    mockGit(null);

    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });

    expect(items).toEqual([]);
  });

  it('splits multiple sections into separate items, each with its own title', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-793-'));
    writeFileSync(
      join(repo, 'CLAUDE.md'),
      [
        '# My Project',
        '',
        '## Database',
        '',
        'We use Postgres with row-level security for every tenant-scoped table.',
        '',
        '## Deployment',
        '',
        'We deploy via Helm to a single shared EKS cluster for prod and preview.',
      ].join('\n'),
    );
    mockGit(null);

    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });

    expect(items.map((i) => i.title).sort()).toEqual(['Database', 'Deployment']);
  });

  it('drops a trivial section (a bare heading with no real content) as noise', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-793-'));
    writeFileSync(
      join(repo, 'CLAUDE.md'),
      ['# My Project', '', '## TODO', '', 'tbd', '', '## Database', '', 'We use Postgres for the decision store.'].join('\n'),
    );
    mockGit(null);

    const { items, report } = await fetchDocsItems({ limit: 100, cwd: repo });

    expect(items.map((i) => i.title)).toEqual(['Database']);
    // Copilot on #240: the drop is a real, measured skip, so the capture report
    // names it. The headingless "# My Project" preamble is dropped too and NOT counted -
    // nobody wrote that as a section. scanned = the two headed sections.
    expect(report).toEqual({
      scanned: 2,
      // No ADR anywhere is said once, plainly, rather than left for the reader to infer from a count.
      scopeNote: expect.stringMatching(/^no ADRs found/),
      noteStandsAlone: true,
      skips: [{ count: 1, detail: 'sections under 20 characters (a bare heading or a one-line pointer)' }],
    });
  });

  it('reads both CLAUDE.md and AGENTS.md when both exist', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-793-'));
    writeFileSync(join(repo, 'CLAUDE.md'), '# Proj\n\n## Database\n\nWe use Postgres for the decision store.');
    writeFileSync(join(repo, 'AGENTS.md'), '# Proj\n\n## Testing\n\nWe require a failing test before any fix lands.');
    mockGit(null);

    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });

    expect(items.map((i) => i.title).sort()).toEqual(['Database', 'Testing']);
  });

  // code-conductor (github.com/yeisonrestrepo/code-conductor) keeps a committed team memory at
  // .claude/memory/project.md: one `##` section per checkpoint, holding decisions and conventions.
  // Its template ships with empty sections that hold only an HTML comment.
  it('reads code-conductor\'s .claude/memory/project.md, one item per checkpoint section', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-ccmem-'));
    mkdirSync(join(repo, '.claude', 'memory'), { recursive: true });
    writeFileSync(join(repo, '.claude', 'memory', 'project.md'), [
      '# Project Memory',
      '',
      'Shared team memory. Committed to git. Updated automatically by /checkpoint.',
      '',
      '## Architecture Decisions',
      '<!-- Append by /checkpoint. Never delete entries. -->',
      '',
      '## Technical Debt',
      '<!-- Known shortcuts, limitations, and deferred work -->',
      '',
      '## Checkpoint 2026-06-10 07:23',
      '',
      '### Decisions',
      '- Spec read budget: a 30-line cap on source file reads during the spec phase',
      '',
      '## Checkpoint 2026-06-11',
      '',
      '### Conventions',
      '- Plans must include task IDs on every checkbox line',
    ].join('\n'));
    mockGit(null);

    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });

    expect(items.map((i) => i.title).sort()).toEqual(['Checkpoint 2026-06-10 07:23', 'Checkpoint 2026-06-11']);
    expect(items.find((i) => i.title === 'Checkpoint 2026-06-10 07:23')!.raw_text).toContain('30-line cap');
  });

  // Release batch landing notes ("## Release: 1.43.0 batch landing 2026-11-07") are history, not
  // decisions. They are the same release entries the changelog filter already drops.
  it('does not import "## Release: x.y.z" sections of project.md, and counts them as skipped', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-ccrel-'));
    mkdirSync(join(repo, '.claude', 'memory'), { recursive: true });
    writeFileSync(join(repo, '.claude', 'memory', 'project.md'), [
      '# Project Memory',
      '',
      '## Release: 1.43.0 batch landing 2026-11-07',
      '',
      '- Landed the export fix and the retry budget change for the worker pool',
      '',
      '## Release: 1.52.4 batch landing 2026-11-19',
      '',
      '- Landed the checkpoint pruning change and the new default branch rule',
      '',
      '## Release: 1.52.1',
      '',
      '- Landed a patch release with no date in the heading at all, just notes',
      '',
      '## Releasing the installer',
      '',
      '- Installer builds are signed on the release machine, never in CI',
      '',
      '## Checkpoint 2026-06-11',
      '',
      '### Conventions',
      '- Plans must include task IDs on every checkbox line',
    ].join('\n'));
    mockGit(null);

    const { items, report } = await fetchDocsItems({ limit: 100, cwd: repo });

    expect(items.map((i) => i.title).sort()).toEqual(['Checkpoint 2026-06-11', 'Releasing the installer']);
    expect(report.skips.find((s) => s.detail.includes('release entries'))?.count).toBe(3);
  });

  it('returns no agent-rules items, without throwing, when neither file exists', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-793-'));
    mockGit(null);

    await expect(fetchDocsItems({ limit: 100, cwd: repo })).resolves.toMatchObject({ items: [] });
  });
});

describe('fetchDocsItems - limit and combination', () => {
  let repo: string;
  afterEach(() => {
    vi.clearAllMocks();
    if (repo) rmSync(repo, { recursive: true, force: true });
  });

  it('caps the combined ADR + agent-rules item count at the given limit', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-793-'));
    mkdirSync(join(repo, 'docs', 'adr'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'adr', '1.md'), '# ADR One\n\nBecause reasons that are long enough here.');
    writeFileSync(
      join(repo, 'CLAUDE.md'),
      '# Proj\n\n## Database\n\nWe use Postgres.\n\n## Testing\n\nWe require a failing test before any fix.',
    );
    mockGit(null);

    const { items } = await fetchDocsItems({ limit: 1, cwd: repo });

    expect(items).toHaveLength(1);
  });

  it('picks ADRs in a deterministic (sorted) order, independent of readdir order', async () => {
    // The combined array was sliced to the limit AFTER building it
    // from readdir's order, which the filesystem does not guarantee is sorted or stable
    // across platforms - so which ADR "won" when there were more than the limit could vary
    // run to run. A real temp dir cannot pin this (this filesystem already happens to return
    // sorted order, so a fixture built from real writes cannot fail without the fix) - force
    // readdir to hand back the unsorted order explicitly, so this test can actually fail.
    repo = mkdtempSync(join(tmpdir(), 'align-793-'));
    mkdirSync(join(repo, 'docs', 'adr'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'adr', '0001-first.md'), '# First ADR\n\nSorts first by filename.');
    writeFileSync(join(repo, 'docs', 'adr', '0002-second.md'), '# Second ADR\n\nSorts second by filename.');
    mockGit(null);

    const dirent = (name: string) => ({ name, isFile: () => true }) as unknown as Dirent;
    readdirSpy.mockImplementationOnce(async () => [dirent('0002-second.md'), dirent('0001-first.md')]);

    const { items } = await fetchDocsItems({ limit: 1, cwd: repo });

    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('First ADR');
  });

  // The capture report's cap rule. `requested` is echoed only when the limit
  // bound the read; on a repo with three sections and a limit of 500 "of up to 500" would
  // print on every run and mean nothing.
  it('reports the cap when the limit bound the read, counting everything it saw as scanned', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-827-'));
    mkdirSync(join(repo, 'docs', 'adr'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'adr', '1.md'), '# ADR One\n\nBecause reasons that are long enough here.');
    writeFileSync(
      join(repo, 'CLAUDE.md'),
      '# Proj\n\n## Database\n\nWe use Postgres for the decision store.\n\n## Testing\n\nWe require a failing test before any fix.',
    );
    mockGit(null);

    const { items, report } = await fetchDocsItems({ limit: 2, cwd: repo });

    expect(items).toHaveLength(2);
    expect(report).toEqual({ scanned: 3, requested: 2, skips: [] });
  });

  it('names the cap at the exact boundary too: the ADRs alone filled it and CLAUDE.md was never opened', async () => {
    // scanned == limit is the case a `>` would miss. It is a real cap: the agent-rules
    // file was never read BECAUSE the limit was already full, so how many more sections
    // exist is unknown, and the cap is the one true thing to say about that.
    repo = mkdtempSync(join(tmpdir(), 'align-827-'));
    mkdirSync(join(repo, 'docs', 'adr'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'adr', '1.md'), '# ADR One\n\nBecause reasons that are long enough here.');
    writeFileSync(join(repo, 'CLAUDE.md'), '# Proj\n\n## Database\n\nWe use Postgres for the decision store.');
    mockGit(null);

    const { items, report } = await fetchDocsItems({ limit: 1, cwd: repo });

    expect(items).toHaveLength(1);
    expect(report).toEqual({ scanned: 1, requested: 1, skips: [] });
  });

  it('leaves the cap out at exact equality on the full read: everything was read and nothing was cut', async () => {
    // One ADR and one section against a limit of 2. Unlike the ADRs-fill-it case above,
    // CLAUDE.md WAS opened, so there is nothing unread and "of up to 2" would be false.
    repo = mkdtempSync(join(tmpdir(), 'align-827-'));
    mkdirSync(join(repo, 'docs', 'adr'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'adr', '1.md'), '# ADR One\n\nBecause reasons that are long enough here.');
    writeFileSync(join(repo, 'CLAUDE.md'), '# Proj\n\n## Database\n\nWe use Postgres for the decision store.');
    mockGit(null);

    const { items, report } = await fetchDocsItems({ limit: 2, cwd: repo });

    expect(items).toHaveLength(2);
    expect(report).toEqual({ scanned: 2, skips: [] });
  });

  it('leaves the cap out when the repo ran out before the limit did', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-827-'));
    mkdirSync(join(repo, 'docs', 'adr'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'adr', '1.md'), '# ADR One\n\nBecause reasons that are long enough here.');
    writeFileSync(join(repo, 'CLAUDE.md'), '# Proj\n\n## Database\n\nWe use Postgres for the decision store.');
    mockGit(null);

    const { items, report } = await fetchDocsItems({ limit: 100, cwd: repo });

    expect(items).toHaveLength(2);
    expect(report).toEqual({ scanned: 2, skips: [] });
    expect('requested' in report).toBe(false);
  });

  it('skips reading CLAUDE.md/AGENTS.md entirely once the ADRs alone already fill the limit', async () => {
    // Reading and parsing the agent-rules files is wasted work once
    // there is no room left for their items - assert it on the actual filesystem call, not
    // just on the returned array (which would look identical either way).
    repo = mkdtempSync(join(tmpdir(), 'align-793-'));
    mkdirSync(join(repo, 'docs', 'adr'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'adr', '1.md'), '# ADR One\n\nBecause reasons that are long enough here.');
    writeFileSync(join(repo, 'CLAUDE.md'), '# Proj\n\n## Database\n\nWe use Postgres for the decision store.');
    mockGit(null);

    const { items } = await fetchDocsItems({ limit: 1, cwd: repo });

    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('ADR One');
    const readPaths = readFileSpy.mock.calls.map((c) => String(c[0]));
    expect(readPaths.some((p) => p.endsWith('CLAUDE.md'))).toBe(false);
  });

  it('still reads CLAUDE.md/AGENTS.md when the ADRs do not already fill the limit', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-793-'));
    mkdirSync(join(repo, 'docs', 'adr'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'adr', '1.md'), '# ADR One\n\nBecause reasons that are long enough here.');
    writeFileSync(join(repo, 'CLAUDE.md'), '# Proj\n\n## Database\n\nWe use Postgres for the decision store.');
    mockGit(null);

    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });

    expect(items.map((i) => i.title).sort()).toEqual(['ADR One', 'Database']);
  });
});

describe('fetchDocsItems - duplicate headings', () => {
  let repo: string;
  afterEach(() => {
    vi.clearAllMocks();
    if (repo) rmSync(repo, { recursive: true, force: true });
  });

  it('disambiguates two ## sections sharing the same heading text, so their source_urls do not collide', async () => {
    // Two sections with the same heading previously got the same
    // `#slug` anchor, so their source_url (the dedup/identity key downstream) collided and
    // one of the two items would be silently lost.
    repo = mkdtempSync(join(tmpdir(), 'align-793-'));
    writeFileSync(
      join(repo, 'CLAUDE.md'),
      [
        '# Proj',
        '',
        '## Database',
        '',
        'The gateway service uses Postgres for the decision store, tenant-scoped.',
        '',
        '## Database',
        '',
        'The brain service ALSO talks to its own Postgres instance for embeddings.',
      ].join('\n'),
    );
    mockGit(null);

    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });

    expect(items).toHaveLength(2);
    const urls = items.map((i) => i.source_url);
    expect(new Set(urls).size).toBe(2);
  });
});

/**
 * Tenets, architecture docs and RFC folders.
 *
 * Test List:
 * 1. tenets.md at the root: one item per `##` section (the CLAUDE.md behaviour)
 * 2. docs/tenets.md, same
 * 3. architecture.md / ARCHITECTURE.md at root and in docs/
 * 4. an RFC file in docs/rfcs, one item for the file, titled by its H1
 * 5. each other RFC folder name (docs/rfc, rfcs, rfc) is read
 * 6. `.align/` is never read, even when it holds a tenets.md
 * 7. a repo with none of these files imports exactly its ADR and CLAUDE.md items
 */
describe('fetchDocsItems - tenets, architecture and RFCs', () => {
  let repo: string;
  afterEach(() => {
    vi.clearAllMocks();
    if (repo) rmSync(repo, { recursive: true, force: true });
  });
  const write = (rel: string, body: string) => {
    mkdirSync(join(repo, rel, '..'), { recursive: true });
    writeFileSync(join(repo, rel), body);
  };
  const TENETS = '# Tenets\n\n## Prefer boring tech\n\nWe always pick the boring option over the novel one.\n\n## Own your data\n\nEvery service must own its tables outright.\n';

  it('reads tenets.md at the root, one item per section', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-tenets-'));
    mockGit('https://github.com/acme/app.git');
    write('tenets.md', TENETS);
    const { items } = await fetchDocsItems({ limit: 50, cwd: repo });
    expect(items.map((i) => i.title)).toEqual(['Prefer boring tech', 'Own your data']);
    expect(items[0].source_url).toBe('https://github.com/acme/app/blob/main/tenets.md#prefer-boring-tech');
  });

  it('reads docs/TENETS.md', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-tenets-'));
    mockGit('https://github.com/acme/app.git');
    write('docs/TENETS.md', TENETS);
    const { items } = await fetchDocsItems({ limit: 50, cwd: repo });
    expect(items.map((i) => i.source_url)).toContain('https://github.com/acme/app/blob/main/docs/TENETS.md#own-your-data');
  });

  it.each(['architecture.md', 'ARCHITECTURE.md', 'docs/architecture.md', 'docs/ARCHITECTURE.md'])('reads %s', async (file) => {
    repo = mkdtempSync(join(tmpdir(), 'align-arch-'));
    mockGit('https://github.com/acme/app.git');
    write(file, '# Architecture\n\n## Layers\n\nThe domain layer never imports from infrastructure.\n');
    const { items } = await fetchDocsItems({ limit: 50, cwd: repo });
    expect(items.map((i) => i.title)).toEqual(['Layers']);
  });

  it.each(['docs/rfcs', 'docs/rfc', 'rfcs', 'rfc'])('reads an RFC file in %s as one item', async (dir) => {
    repo = mkdtempSync(join(tmpdir(), 'align-rfc-'));
    mockGit('https://github.com/acme/app.git');
    write(`${dir}/0001-queue-events.md`, '# RFC 1: Queue events\n\nStatus: Accepted\n\nWe will publish events to a queue.\n\n## Detail\n\nMore text.');
    const { items } = await fetchDocsItems({ limit: 50, cwd: repo });
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('RFC 1: Queue events');
    expect(items[0].source_url).toBe(`https://github.com/acme/app/blob/main/${dir}/0001-queue-events.md`);
  });

  it('never reads under .align/', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-skip-'));
    mockGit('https://github.com/acme/app.git');
    write('.align/tenets.md', TENETS);
    write('.align/rfcs/0001-x.md', '# RFC\n\nA decision that Align wrote itself.');
    write('docs/.align/architecture.md', '# A\n\n## S\n\nAlign wrote this section itself, long enough.');
    const { items } = await fetchDocsItems({ limit: 50, cwd: repo });
    expect(items).toEqual([]);
  });

  it('a repo with none of these files imports what it did before (pair)', async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-pair-'));
    mockGit('https://github.com/acme/app.git');
    write('docs/adr/0001-use-postgres.md', '# 1. Use Postgres\n\nStatus: Accepted\n\nWe need a relational store.');
    write('CLAUDE.md', '# Rules\n\n## Testing\n\nAlways write the failing test first.\n');
    const { items, report } = await fetchDocsItems({ limit: 50, cwd: repo });
    expect(items.map((i) => i.title)).toEqual(['1. Use Postgres', 'Testing']);
    expect(report.scanned).toBe(2);
  });
});
