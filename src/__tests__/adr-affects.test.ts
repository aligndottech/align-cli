import { describe, expect, it } from 'vitest';
import { affectsGlobs, globMatches } from '../lib/adr-affects.js';

describe('affectsGlobs', () => {
  it('reads a YAML list under affects: in the front matter', () => {
    expect(affectsGlobs('---\ntitle: x\naffects:\n  - schemas/v1/**\n  - "config/*.yml"\n---\n# ADR')).toEqual(['schemas/v1/**', 'config/*.yml']);
  });

  it('reads an inline list and a comma-separated value', () => {
    expect(affectsGlobs('---\naffects: [src/a/**, src/b.ts]\n---')).toEqual(['src/a/**', 'src/b.ts']);
    expect(affectsGlobs('---\naffects: src/a/**, src/b.ts\n---')).toEqual(['src/a/**', 'src/b.ts']);
  });

  it('reads nothing outside the front matter, and nothing from a document without one', () => {
    expect(affectsGlobs('# ADR\n\naffects:\n  - src/**')).toEqual([]);
    expect(affectsGlobs('---\ntitle: x\n---\naffects: src/**')).toEqual([]);
  });
});

describe('globMatches', () => {
  it('** spans folders, * stays inside one, ? is one character', () => {
    expect(globMatches('schemas/v1/**', 'schemas/v1/agenda-brief.schema.json')).toBe(true);
    expect(globMatches('schemas/v1/**', 'schemas/v1/deep/x.json')).toBe(true);
    expect(globMatches('schemas/*.json', 'schemas/v1/x.json')).toBe(false);
    expect(globMatches('schemas/*.json', 'schemas/x.json')).toBe(true);
    expect(globMatches('src/a?.ts', 'src/ab.ts')).toBe(true);
    expect(globMatches('src/a?.ts', 'src/abc.ts')).toBe(false);
    expect(globMatches('**/*.schema.json', 'schemas/v1/x.schema.json')).toBe(true);
  });

  it('treats regex characters in a path literally', () => {
    expect(globMatches('src/(app).ts', 'src/(app).ts')).toBe(true);
    expect(globMatches('src/a.ts', 'src/abts')).toBe(false);
  });

  it('matches a path written with a leading ./ or Windows separators', () => {
    expect(globMatches('src/**', './src/x.ts')).toBe(true);
    expect(globMatches('src/**', 'src\\x.ts')).toBe(true);
  });
});
