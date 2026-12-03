import { describe, expect, it } from 'vitest';
import { buildRelatedOutput } from '../commands/check.js';

/**
 * Minerva's field notes (0.78.0): shared words ("share", "test", "token") pulled unrelated history into the hook,
 * and false positives outnumbered hits in most sessions. A related row is kept (the corpus puts 4 of 8 related
 * pairs between 0.30 and 0.45 and no unrelated one), but a match under the weak-match line `align ask` already uses
 * is said to be weak, so the agent weighs it. Local scores only: a team graph's scores are on another scale.
 * An ADR shown because its `affects:` names the edited file says so instead.
 */
const NOW = Date.UTC(2026, 11, 3);
const local = { pre: true, format: 'claude', blockOnCritical: false, now: NOW, localScores: true } as const;
const cloud = { pre: true, format: 'claude', blockOnCritical: false, now: NOW } as const;
const ctx = (out: unknown): string => (out as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
const line = (d: Parameters<typeof buildRelatedOutput>[0], o: Parameters<typeof buildRelatedOutput>[1] = local): string =>
  ctx(buildRelatedOutput(d, o)).split('\n').find((l) => l.startsWith('- ')) as string;
const dated = { decided_at: '2026-11-01T00:00:00Z' };

describe('match labels in the hook output', () => {
  it('calls a match under the weak-match line weak', () => {
    expect(line([{ id: 'a', title: 'Share links expire', similarity: 0.33, ...dated }])).toContain('(weak match)');
    expect(line([{ id: 'a', title: 'Share links expire', similarity: 0.449, ...dated }])).toContain('(weak match)');
  });

  it('says nothing for a match at or over the line', () => {
    expect(line([{ id: 'b', title: 'Rule', similarity: 0.45, ...dated }])).not.toContain('weak');
    expect(line([{ id: 'b', title: 'Rule', similarity: 0.7, ...dated }])).not.toContain('weak');
  });

  it('says nothing about a team graph score, or a row with no score', () => {
    expect(line([{ id: 'c', title: 'Rule', similarity: 0.33, ...dated }], cloud)).not.toContain('weak');
    expect(line([{ id: 'c', title: 'Rule', ...dated }])).not.toContain('weak');
  });

  it('never calls a "replaces" row weak: it has no retrieval score (#768 review)', () => {
    expect(line([{ id: 'r', title: 'Newer rule replaces REST rule', similarity: 0, ...dated }])).not.toContain('weak');
    expect(line([{ id: 'r2', title: 'Queue rule replaced', similarity: 0, decided_at: '2026-10-01T00:00:00Z' }])).not.toContain('weak');
  });

  it('names an ADR found by its affects: globs, and never calls it weak', () => {
    const l = line([{ id: 'd', title: 'ADR 0003', similarity: 0, found_by: 'affects', ...dated }]);
    expect(l).toContain('(its affects: covers this file)');
    expect(l).not.toContain('weak');
  });
});

describe('an ADR found by its affects: globs, as listed', () => {
  const governing = {
    id: 'g', title: 'v1 compatibility policy', similarity: 0, found_by: 'affects',
    decided_at: '2026-05-19T00:00:00Z',
    summary: '---\naffects:\n  - schemas/v1/**\n---\n# v1 compatibility policy\n\nRenaming required fields requires a major version.',
  };
  const newer = { id: 'n', title: 'Newer commit', similarity: 0.6, decided_at: '2026-05-20T00:00:00Z' };

  it('comes first, though a related decision is newer', () => {
    const bullets = ctx(buildRelatedOutput([newer, governing], local)).split('\n').filter((l) => l.startsWith('- '));
    expect(bullets[0]).toContain('v1 compatibility policy');
    expect(bullets[1]).toContain('Newer commit');
  });

  it('quotes its rule, not its front matter', () => {
    const out = ctx(buildRelatedOutput([governing], local));
    expect(out).toContain('Renaming required fields requires a major version.');
    expect(out).not.toContain('affects: -');
    expect(out).not.toContain('---');
  });
});
