import { describe, expect, it } from 'vitest';
import { countOf, keepEnd, noticeLine, sourceLabel } from '../lib/human-text.js';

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
