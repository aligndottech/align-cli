/**
 * committableFromRepo reads a document path out of a source URL and asks git whether it is tracked.
 * Each case below is an input where a sloppy read would let private text into a committed file, or abort the sync.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { committableFromRepo, removeGitignoreLine } from '../lib/context-local-only.js';
import { writeDecisionsContext } from '../lib/decisions-context.js';

let repo: string;
const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' }).toString().trim();
const commit = () => git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'x');
const put = (rel: string, text = '# x\n') => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
beforeEach(() => { repo = fs.mkdtempSync(path.join(os.tmpdir(), 'align-paths-')); git('init', '-q', '-b', 'main'); });
afterEach(() => { fs.rmSync(repo, { recursive: true, force: true }); });

describe('with a hosted remote', () => {
  beforeEach(() => { git('remote', 'add', 'origin', 'https://github.com/acme/api.git'); });

  it('reads the path after a branch name that contains a slash', () => {
    put('docs/adr/1.md'); git('add', '.'); commit(); git('checkout', '-q', '-b', 'feature/rules');
    expect(committableFromRepo([{ platform: 'docs', title: 'x', source_url: 'https://github.com/acme/api/blob/feature/rules/docs/adr/1.md' }], repo)).toBe(true);
  });

  it('matches the path literally, so [ab].md is not a.md', () => {
    put('docs/adr/a.md'); git('add', '.'); commit(); put('docs/adr/[ab].md');
    expect(committableFromRepo([{ platform: 'docs', title: 'x', source_url: 'https://github.com/acme/api/blob/main/docs/adr/[ab].md' }], repo)).toBe(false);
  });

  it('keeps a tracked doc private while it has uncommitted changes, since the file is read from the working tree', () => {
    put('docs/adr/1.md'); git('add', '.'); commit();
    const row = [{ platform: 'docs', title: 'x', source_url: 'https://github.com/acme/api/blob/main/docs/adr/1.md' }];
    expect(committableFromRepo(row, repo)).toBe(true);
    fs.appendFileSync(path.join(repo, 'docs/adr/1.md'), 'private draft\n');
    expect(committableFromRepo(row, repo)).toBe(false);
  });

  it("Align's own import line in CLAUDE.md is not an uncommitted edit, so a rerun before committing still writes the file", () => {
    put('CLAUDE.md', '# Rules\n\n## Tests for EO objects\n\nKeep the test inside the object.\n'); git('add', '.'); commit();
    const row = [{ platform: 'docs', title: 'Tests for EO objects', source_url: 'https://github.com/acme/api/blob/main/CLAUDE.md#tests-for-eo-objects' }];
    fs.appendFileSync(path.join(repo, 'CLAUDE.md'), '\n@DECISIONS.md\n');
    expect(committableFromRepo(row, repo)).toBe(true);
    fs.appendFileSync(path.join(repo, 'CLAUDE.md'), 'A private note about the acquisition\n');
    expect(committableFromRepo(row, repo)).toBe(false);
  });

  it('keeps a row private, rather than throwing, when its path has a bare %', () => {
    put('docs/adr/100%-coverage.md'); git('add', '.'); commit();
    expect(() => committableFromRepo([{ platform: 'docs', title: 'x', source_url: 'https://github.com/acme/api/blob/main/docs/adr/100%-coverage.md' }], repo)).not.toThrow();
  });
});

describe('a docs row is committable only when its own text is in the committed file', () => {
  beforeEach(() => { git('remote', 'add', 'origin', 'https://github.com/acme/api.git'); });
  const url = (p: string, ref = 'main') => `https://github.com/acme/api/blob/${ref}/${p}`;

  it('the title must be in the committed version, not only the path tracked (an import taken before the file was committed)', () => {
    put('docs/adr/1.md', '# Use Postgres for events\n'); git('add', '.'); commit();
    expect(committableFromRepo([{ platform: 'docs', title: 'Use Postgres for events', source_url: url('docs/adr/1.md') }], repo)).toBe(true);
    expect(committableFromRepo([{ platform: 'docs', title: 'Acquire Initech in Q3', source_url: url('docs/adr/1.md') }], repo)).toBe(false);
  });

  it('a %61 path that decodes onto a tracked a.md does not lend it a private title', () => {
    put('docs/adr/a.md', '# Public rule\n'); git('add', '.'); commit(); put('docs/adr/%61.md', '# Acquire Initech in Q3\n');
    expect(committableFromRepo([{ platform: 'docs', title: 'Acquire Initech in Q3', source_url: url('docs/adr/%61.md') }], repo)).toBe(false);
  });

  it('a branch renamed so the stored ref splits onto another tracked file does not lend it a private title', () => {
    put('adr/1.md', '# Public rule\n'); git('add', '.'); commit(); git('branch', '-m', 'main', 'saved'); git('checkout', '-q', '-b', 'main/docs');
    expect(committableFromRepo([{ platform: 'docs', title: 'Acquire Initech in Q3', source_url: url('docs/adr/1.md') }], repo)).toBe(false);
  });

  // Align cuts a long line it prints and marks the cut with "..." (context-from-graph.ts). The cut text is a prefix of
  // the committed line, so it is the repo's own text, and the export must not refuse it (agenda-intelligence-md README).
  it('a line Align cut and marked with ... counts when the text before the mark is in the committed file', () => {
    put('README.md', '## Contributing\n\nFound a missed mismatch? [Open an issue](https://x.test/new) with a minimal, sanitized packet.\n'); git('add', '.'); commit();
    expect(committableFromRepo([{ platform: 'docs', title: 'Found a missed mismatch? [Open an issue](https://x.test/new) with a...', source_url: url('README.md#contributing') }], repo)).toBe(true);
    put('docs/adr/3.md', '# v1 policy\n\nRenaming required fields\nrequires a major version.\n'); git('add', '.'); commit();
    expect(committableFromRepo([{ platform: 'docs', title: 'Renaming required fields requires a...', source_url: url('docs/adr/3.md') }], repo)).toBe(true);
  });

  it('a cut line whose text before the mark is not in the committed file stays private', () => {
    put('README.md', '## Contributing\n\nOpen an issue.\n'); git('add', '.'); commit();
    expect(committableFromRepo([{ platform: 'docs', title: 'Acquire Initech in Q3 before the...', source_url: url('README.md#contributing') }], repo)).toBe(false);
    expect(committableFromRepo([{ platform: 'docs', title: '...', source_url: url('README.md#contributing') }], repo)).toBe(false);
  });

  it('a title taken from the filename of a committed file with no heading counts', () => {
    put('docs/adr/0007-use-cockroachdb.md', 'We picked it for the multi-region writes.\n'); git('add', '.'); commit();
    expect(committableFromRepo([{ platform: 'docs', title: 'Use Cockroachdb', source_url: url('docs/adr/0007-use-cockroachdb.md') }], repo)).toBe(true);
  });
});

describe('with no hosted remote', () => {
  it("keeps a document private: a git:// URL does not say which repo it came from", () => {
    put('docs/adr/1.md'); git('add', '.'); commit();
    expect(committableFromRepo([{ platform: 'docs', title: 'x', source_url: 'git://blob/main/docs/adr/1.md' }], repo)).toBe(false);
  });

  it("accepts a commit that is in this repo's history, and not one that is not", () => {
    put('a.md'); git('add', '.'); commit();
    const sha = git('rev-parse', 'HEAD');
    expect(committableFromRepo([{ platform: 'git', source_url: `git://commit/${sha}` }], repo)).toBe(true);
    expect(committableFromRepo([{ platform: 'git', source_url: 'git://commit/0123456789abcdef0123456789abcdef01234567' }], repo)).toBe(false);
  });

  it('refuses a commit that exists in the object store but is not in the checked-out history (an unmerged branch, a deleted one)', () => {
    put('a.md'); git('add', '.'); commit();
    git('checkout', '-q', '-b', 'side'); put('private.md', 'secret\n'); git('add', '.'); commit();
    const onSide = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
    const row = [{ platform: 'git', source_url: `git://commit/${onSide}` }];
    expect(committableFromRepo(row, repo)).toBe(false);
    // The commit is still there after its branch is deleted (until git prunes it), and still not in history.
    git('branch', '-D', 'side');
    expect(git('cat-file', '-t', onSide)).toBe('commit');
    expect(committableFromRepo(row, repo)).toBe(false);
    // Control: the same commit counts once HEAD contains it.
    git('merge', '-q', '--ff-only', onSide);
    expect(committableFromRepo(row, repo)).toBe(true);
  });
});

describe('a failed write leaves no temporary file behind to be committed', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  it('removeGitignoreLine', () => {
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n.align/decisions.md\n');
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(() => removeGitignoreLine(repo, '.align/decisions.md')).toThrow('disk full');
    expect(fs.readdirSync(repo).filter((f) => f.includes('align-tmp'))).toEqual([]);
  });
  it('writeDecisionsContext', async () => {
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk full'); });
    await expect(writeDecisionsContext(repo, [{ title: 'Use Postgres' }])).rejects.toThrow('disk full');
    expect(fs.readdirSync(path.join(repo, '.align')).filter((f) => f.includes('align-tmp'))).toEqual([]);
  });
});

describe('a section over 30 rules', () => {
  it('still lets the committed DECISIONS.md be written: the overflow row is graph-only', async () => {
    const { fetchDocsItems } = await import('../lib/fetchers/docs.js');
    const { selectForFile } = await import('../lib/context-from-graph.js');
    git('remote', 'add', 'origin', 'https://github.com/acme/api.git');
    put('AGENTS.md', `## Big rules\n\n${Array.from({ length: 35 }, (_, i) => `- Never touch file number ${i} directly.`).join('\n')}\n`);
    git('add', '.'); commit();
    const { items } = await fetchDocsItems({ limit: 100, cwd: repo });
    expect(items).toHaveLength(31);
    // The graph stores 80 characters of a title and the whole text as the summary.
    const rows = items.map((i) => ({ title: (i.title ?? '').slice(0, 80), platform: 'docs', summary: i.raw_text, source_url: i.source_url }));
    const picked = selectForFile(rows, 40);
    expect(picked.decisions).toHaveLength(30);
    expect(committableFromRepo(picked.selected.map((r) => ({ platform: r.platform ?? '', title: r.title, source_url: r.source_url })), repo)).toBe(true);
  }, 30_000);
});

describe('a heading row printed with prose (#723)', () => {
  beforeEach(() => { git('remote', 'add', 'origin', 'https://github.com/acme/api.git'); });
  const url = 'https://github.com/acme/api/blob/main/CLAUDE.md#testing';

  it('is committable only when the printed prose is in the committed file too', () => {
    put('CLAUDE.md', '# R\n\n## Testing\n\nRun **all** tests.\n'); git('add', '.'); commit();
    const rows = (prose: string) => [{ platform: 'docs', title: 'Testing', source_url: url }, { platform: 'docs', title: prose, source_url: url }];
    expect(committableFromRepo(rows('Run **all** tests.'), repo)).toBe(true);
    expect(committableFromRepo(rows('Run all tests.'), repo)).toBe(true);
    expect(committableFromRepo(rows('Private prose that was never committed.'), repo)).toBe(false);
  });
});
