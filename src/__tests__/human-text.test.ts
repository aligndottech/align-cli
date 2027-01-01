import { describe, expect, it } from 'vitest';
import { countOf, keepEnd, noticeLine, previewSource, sourceLabel } from '../lib/human-text.js';

describe('countOf: a count and its noun agree', () => {
  it.each([[0, '0 decisions'], [1, '1 decision'], [2, '2 decisions']] as const)('%i', (n, out) => {
    expect(countOf(n, 'decision')).toBe(out);
  });

  it('takes an irregular plural', () => {
    expect(countOf(1, 'batch', 'batches')).toBe('1 batch');
    expect(countOf(3, 'batch', 'batches')).toBe('3 batches');
  });
});

describe('sourceLabel: a source a person can read', () => {
  it('shows the file path of a doc in a repo with no remote, not the internal scope id', () => {
    expect(sourceLabel('git://blob/local-307d122d1833/master/docs/adr/0001-use-postgres.md'))
      .toBe('docs/adr/0001-use-postgres.md');
    expect(sourceLabel('git://blob/main/CLAUDE.md#state-rule')).toBe('CLAUDE.md#state-rule');
  });

  it('keeps the branch when it cannot tell where the branch ends', () => {
    // feature/x/docs/a.md: dropping only the first part would print "x/docs/a.md", a path that does not exist.
    expect(sourceLabel('git://blob/local-307d122d1833/feature/x/docs/a.md')).toBe('feature/x/docs/a.md');
  });

  it('shows a short commit for a commit with no remote', () => {
    expect(sourceLabel('git://commit/0123456789abcdef0123456789abcdef01234567')).toBe('commit 0123456');
  });

  it('leaves a web link whole', () => {
    const url = 'https://github.com/acme/api/blob/main/docs/adr/0001-use-postgres.md';
    expect(sourceLabel(url)).toBe(url);
  });
});

describe('keepEnd: a column keeps the part that tells rows apart', () => {
  it('leaves a short value alone', () => {
    expect(keepEnd('docs/a.md', 20)).toBe('docs/a.md');
  });
  it('cuts the front, so the file name survives', () => {
    const cut = keepEnd('docs/architecture/decisions/0001-use-postgres.md', 24);
    expect(cut).toHaveLength(24);
    expect(cut.startsWith('…')).toBe(true);
    expect(cut.endsWith('0001-use-postgres.md')).toBe(true);
  });
});

describe('noticeLine: a note printed while a spinner is running', () => {
  it('clears the spinner line first on a terminal, so the note starts on its own line', () => {
    expect(noticeLine('Downloading...', true)).toBe('\r\x1b[KDownloading...\n');
  });
  it('writes a plain line to a pipe or a log', () => {
    expect(noticeLine('Downloading...', false)).toBe('Downloading...\n');
  });
});

describe('sources from two repos with no remote stay apart', () => {
  it('names the repo when asked to', () => {
    expect(sourceLabel('git://blob/local-0a1b2c/main/docs/adr/0001-db.md', { showRepo: true }))
      .toBe('docs/adr/0001-db.md (local repo 0a1b2c)');
  });
  it('adds nothing to a web link', () => {
    const url = 'https://github.com/acme/api/pull/3';
    expect(sourceLabel(url, { showRepo: true })).toBe(url);
  });
});

describe('previewSource: the import table column', () => {
  it('keeps the Linear issue key and drops the title slug', () => {
    expect(previewSource('https://linear.app/acme/issue/ENG-123/use-postgres-for-the-job-queue-instead-of-redis', 46))
      .toBe('linear.app/acme/issue/ENG-123');
  });
  it('keeps the end of any other long link', () => {
    const shown = previewSource('https://github.com/acme/a-very-long-repository-name-for-the-table/pull/123', 46);
    expect(shown).toHaveLength(46);
    expect(shown.endsWith('/pull/123')).toBe(true);
  });
});
