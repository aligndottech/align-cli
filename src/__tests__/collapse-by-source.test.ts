import { describe, expect, it } from 'vitest';
import { collapseBySource } from '../lib/collapse-by-source.js';

type Row = { id: string; platform: string; sourceUrl: string | null; summary: string };
const ADR = 'https://github.com/o/r/blob/main/docs/adr/0003-breaking-schema.md';
const commit = (id: string, files: string[]): Row => ({
  id, platform: 'git', sourceUrl: `https://github.com/o/r/commit/${id}`,
  summary: `subject ${id}\n\nAuthor: a\n\nDate: 2026-01-01\n\nFiles changed:\n${files.join('\n')}`,
});
const rows: Record<string, Row> = {
  adr: { id: 'adr', platform: 'docs', sourceUrl: ADR, summary: '# ADR 0003' },
  c1: commit('c1', ['docs/adr/0003-breaking-schema.md']),
  c2: commit('c2', ['docs/adr/0003-breaking-schema.md', 'docs/adr/README.md']),
  c3: commit('c3', ['docs/adr/0003-breaking-schema.md']),
  code: commit('code', ['docs/adr/0003-breaking-schema.md', 'src/schema.ts']),
  other: commit('other', ['src/unrelated.ts']),
  rulesA: { id: 'rulesA', platform: 'docs', sourceUrl: 'https://github.com/o/r/blob/main/CLAUDE.md#testing', summary: 'a' },
  rulesB: { id: 'rulesB', platform: 'docs', sourceUrl: 'https://github.com/o/r/blob/main/CLAUDE.md#naming', summary: 'b' },
};
const rowOf = (id: string) => rows[id];
const ranked = (ids: string[]) => ids.map((decisionId, i) => ({ decisionId, score: 0.9 - i * 0.01 }));

describe('collapseBySource', () => {
  // Minerva's field notes (align-cli 0.78.0): one ADR appeared four times and used up the result slots.
  it('folds the doc-only commits that edited an ADR into the ADR row, so it takes one place', () => {
    const out = collapseBySource(ranked(['c1', 'adr', 'c2', 'c3', 'other']), rowOf);
    expect(out.map((r) => r.decisionId)).toEqual(['adr', 'other']);
  });

  it('the ADR takes the best rank any member of its group had', () => {
    const out = collapseBySource(ranked(['other', 'c1', 'adr']), rowOf);
    expect(out).toEqual([{ decisionId: 'other', score: 0.9 }, { decisionId: 'adr', score: 0.89 }]);
  });

  it('a commit that also changed code is a decision of its own and stays', () => {
    expect(collapseBySource(ranked(['adr', 'code']), rowOf).map((r) => r.decisionId)).toEqual(['adr', 'code']);
  });

  it('commits stay when the ADR they edited was not retrieved', () => {
    expect(collapseBySource(ranked(['c1', 'c3']), rowOf).map((r) => r.decisionId)).toEqual(['c1', 'c3']);
  });

  it('separate sections of one rules file are separate rules and are never merged', () => {
    expect(collapseBySource(ranked(['rulesA', 'rulesB']), rowOf).map((r) => r.decisionId)).toEqual(['rulesA', 'rulesB']);
  });

  it('a doc-only commit to a sectioned rules file folds into that file\'s best-ranked section', () => {
    rows['rulesEdit'] = commit('rulesEdit', ['CLAUDE.md']);
    expect(collapseBySource(ranked(['rulesB', 'rulesEdit', 'rulesA']), rowOf).map((r) => r.decisionId)).toEqual(['rulesB', 'rulesA']);
  });

  it('a commit whose file list was cut short is not folded, since the rest of its files are unknown', () => {
    const cut = { ...commit('cut', ['docs/adr/0003-breaking-schema.md']), summary: `${commit('cut', ['docs/adr/0003-breaking-schema.md']).summary}\n+4 more files` };
    rows['cut'] = cut;
    expect(collapseBySource(ranked(['adr', 'cut']), rowOf).map((r) => r.decisionId)).toEqual(['adr', 'cut']);
  });
});
