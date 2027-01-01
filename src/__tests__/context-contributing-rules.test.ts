/**
 * ALI-2301: "Rules written in this repo" printed CONTRIBUTING lead-ins cut mid-sentence. The fixture is the shape of
 * fastify/fastify CONTRIBUTING.md (hard-wrapped, a numbered list under "## Rules" with a subsection after it, and a
 * second `#` chapter inside the last `##` section).
 *
 * Test List:
 * 1. a rules section's list is imported one rule per row, although a `###` subsection with prose follows it
 * 2. a wrapped list item is one rule, printed whole
 * 3. no lead-in ending ":" and no line cut mid-sentence is printed
 * 4. the subsection after the list stays in the graph
 * 5. a graph written by the old importer prints none of the three lead-ins either
 * 6. pair: a README or CONTRIBUTING section whose wrapped prose states a rule is printed as that whole sentence
 * 7. pair: one whose prose states no rule is not printed, and a sentence too long to print whole is not printed
 * 8. a section that states a "same PR" co-change rule stays one row, so the rule is not attached twice
 * 9. a paragraph wholly in italics is printed without its closing mark, and an identifier keeps its underscores
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { execa } from 'execa';

vi.mock('execa', () => ({ execa: vi.fn() }));

import { fetchDocsItems } from '../lib/fetchers/docs.js';
import { type ListedDecision, selectForFile } from '../lib/context-from-graph.js';
import { committableFromRepo } from '../lib/context-local-only.js';

const CONTRIBUTING = `# Fastify is an OPEN Open Source Project

## Rules

There are a few basic ground rules for contributors:

1. **No \`--force\` pushes** on \`main\` or modifying the Git history in any way
   after a PR has been merged.
1. **Non-main branches** ought to be used for ongoing work.
1. At least two contributors, or one core member, must approve pull requests
   before merging.
1. Pure-AI contributions with no human in the loop are not welcome. Pull
requests ***MUST*** be opened by a human.

### Fastify previous versions

Every version of Fastify has its own branch. All Fastify related
changes should be based on the corresponding branch.

## Plugins

Contributors to Fastify plugins must follow the same rules as the main Fastify repository,
 with a few adjustments:

1. Any member can publish a release.
1. The Node.js compatibility must match with Fastify's main branch.

## Changes to this arrangement

This is an experiment and feedback is welcome! This document may also be subject
to pull requests or changes by contributors where you believe you have something
valuable to add or change.

# Fastify Organization Structure

The Fastify structure is detailed in the [GOVERNANCE](GOVERNANCE.md) document.

### Onboarding Collaborators

Welcome to the team! You should set up 2 factor authentication before you start.
`;

const URL_BASE = 'https://github.com/fastify/fastify/blob/main/CONTRIBUTING.md';

let repo: string;
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'align-2301-'));
  vi.mocked(execa).mockImplementation(async (_cmd, args) => {
    const a = args as string[];
    if (a[0] === 'remote') return { stdout: 'https://github.com/fastify/fastify' } as Awaited<ReturnType<typeof execa>>;
    return { stdout: 'main' } as Awaited<ReturnType<typeof execa>>;
  });
});
afterEach(() => {
  vi.clearAllMocks();
  rmSync(repo, { recursive: true, force: true });
});

const write = (rel: string, content: string) => {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), content);
};
/** The rows as the graph holds them: the title cut at 80 characters, the text as the summary. */
const imported = async (): Promise<ListedDecision[]> =>
  (await fetchDocsItems({ limit: 100, cwd: repo })).items.map((i) => ({ title: i.title!.slice(0, 80), platform: 'docs', summary: i.raw_text, source_url: i.source_url }));
const printed = (rows: ListedDecision[]) => selectForFile(rows, 30).decisions.filter((d) => d.kind === 'rule').map((d) => d.title);
const row = (anchor: string, title: string, summary: string, file = URL_BASE): ListedDecision => ({ title, platform: 'docs', summary, source_url: `${file}#${anchor}` });

describe('CONTRIBUTING rules in the decisions file', () => {
  it('prints each item of the rules list whole, and no lead-in', async () => {
    write('CONTRIBUTING.md', CONTRIBUTING);
    const titles = printed(await imported());
    expect(titles).toContain('No `--force` pushes on `main` or modifying the Git history in any way after a PR has been merged.');
    expect(titles).toContain('Non-main branches ought to be used for ongoing work.');
    expect(titles).toContain('At least two contributors, or one core member, must approve pull requests before merging.');
    expect(titles).toContain('Pure-AI contributions with no human in the loop are not welcome. Pull requests *MUST* be opened by a human.');
    for (const t of titles) {
      expect(t).not.toMatch(/:$/);
      expect(t).not.toMatch(/ground rules for contributors|a few adjustments|experiment and feedback|,$/);
    }
  });

  it('keeps the subsection that follows the list', async () => {
    write('CONTRIBUTING.md', CONTRIBUTING);
    const rows = await imported();
    expect(rows.find((r) => r.source_url === `${URL_BASE}#fastify-previous-versions`)?.summary).toContain('based on the corresponding branch');
    expect(printed(rows)).toContain('Fastify previous versions: All Fastify related changes should be based on the corresponding branch.');
  });

  it('does not read the next `#` chapter as part of the section before it', async () => {
    write('CONTRIBUTING.md', CONTRIBUTING);
    const rows = await imported();
    expect(rows.some((r) => r.source_url === `${URL_BASE}#changes-to-this-arrangement`)).toBe(false);
    expect(rows.find((r) => r.source_url === `${URL_BASE}#fastify-organization-structure`)?.summary).toContain('2 factor authentication');
  });

  it('prints none of the old rows an earlier import stored as lead-ins', () => {
    const titles = printed([
      row('rules', 'Rules', 'There are a few basic ground rules for contributors:\n\n1. **No `--force` pushes** on `main`\n   after a PR has been merged.'),
      row('plugins', 'Plugins', 'Contributors to Fastify plugins must follow the same rules as the main Fastify repository,\n with a few adjustments:\n\n1. Any member can publish a release.'),
      row('changes-to-this-arrangement', 'Changes to this arrangement', 'This is an experiment and feedback is welcome! This document may also be subject\nto pull requests.\n\n# Fastify Organization Structure\n\nMake sure to add your name in the proper order.'),
    ]);
    expect(titles).toEqual(['Rules: No `--force` pushes on `main` after a PR has been merged.']);
  });

  it('prints a wrapped sentence that states a rule, and reads past one that states none', () => {
    expect(printed([
      row('testing', 'Testing', 'Thanks for helping out with the project. Every change to the parser must come with a test\nthat fails without it.'),
      row('releases', 'Releases', 'Releases are cut from the main branch. Every release gets a changelog entry.'),
    ])).toEqual(['Testing: Every change to the parser must come with a test that fails without it.', 'Releases: Every release gets a changelog entry.']);
  });

  it('splits a sentence from the bold one that follows it', () => {
    expect(printed([
      row('loading', 'Loading', 'Every agent reads this file first.\n**Other agents do not, and those rules are most of the harness.** Read these:', 'https://github.com/o/r/blob/main/CLAUDE.md'),
    ])).toEqual(['Loading: Every agent reads this file first.']);
  });

  it('does not print a section with no rule sentence, or one too long to print whole', () => {
    const long = `You must ${'keep going and '.repeat(25)}stop.`;
    expect(printed([
      row('welcome', 'Welcome', 'This is an experiment and feedback is welcome!'),
      row('long', 'Long', long),
    ])).toEqual([]);
  });

  it('drops the marks of a paragraph wholly in italics, and keeps the ones in an identifier', () => {
    expect(printed([
      row('shells', 'Shells', '_Note: on Windows the shell differs. You should run the build from an elevated shell._'),
      row('names', 'Names', 'Private helpers must be named with a leading underscore, like `_load_`.'),
      row('packages', 'Packages', 'You must export public names from `__init__.py` only.'),
    ])).toEqual([
      'Shells: You should run the build from an elevated shell.',
      'Names: Private helpers must be named with a leading underscore, like `_load_`.',
      'Packages: You must export public names from `__init__.py` only.',
    ]);
  });

  it('keeps a dunder file name in a one-line rule row, and still drops bold marks', () => {
    expect(printed([
      row('python~exports', 'Always export', '**Always** export public names from `__init__.py` only.\n\nFrom the "Python" section.', 'https://github.com/o/r/blob/main/CLAUDE.md'),
    ])).toEqual(['Always export public names from `__init__.py` only.']);
  });

  it('keeps a section with a same-PR co-change rule as one row', async () => {
    write('README.md', '## Changelog rules\n\n- Never skip the entry in `docs/changelog.md` in the same PR as the `api/` change.\n- Always name the ticket in the entry.\n- Do not reorder older entries.\n');
    const items = (await fetchDocsItems({ limit: 100, cwd: repo })).items;
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toBe('Changelog rules');
  });

  it('passes the committed-file check for a wrapped sentence inside a quote', () => {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('remote', 'add', 'origin', 'https://github.com/fastify/fastify.git');
    write('CONTRIBUTING.md', '## Security\n\n> You must report a vulnerability privately and\n> never open a public issue for it.\n');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'docs');
    const picked = selectForFile([row('security', 'Security', '> You must report a vulnerability privately and\n> never open a public issue for it.')], 30);
    expect(picked.decisions[0]!.title).toBe('Security: You must report a vulnerability privately and never open a public issue for it.');
    expect(committableFromRepo(picked.selected as Array<{ platform: string; title: string; source_url: string }>, repo)).toBe(true);
  });
});
