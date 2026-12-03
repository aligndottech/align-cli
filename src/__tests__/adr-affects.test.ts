import { describe, expect, it } from 'vitest';
import { affectsGlobs, globMatches, isCatchAll } from '../lib/adr-affects.js';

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

describe('affectsGlobs: YAML shapes the #768 review found missed', () => {
  it('reads an unindented list under affects:', () => {
    expect(affectsGlobs('---\naffects:\n- src/**\n- lib/*.ts\nstatus: accepted\n---')).toEqual(['src/**', 'lib/*.ts']);
    expect(affectsGlobs('---\naffects:\n- schemas/v1/**\n---')).toEqual(['schemas/v1/**']);
  });

  it('drops a trailing # comment from an item and from an inline value', () => {
    expect(affectsGlobs('---\naffects:\n  - src/a.ts # why this file\n  - src/b.ts\n---')).toEqual(['src/a.ts', 'src/b.ts']);
    expect(affectsGlobs('---\naffects: src/**  # the whole tree\n---')).toEqual(['src/**']);
  });

  it('keeps a brace expansion whole', () => {
    expect(affectsGlobs('---\naffects: src/{a,b}/**\n---')).toEqual(['src/{a,b}/**']);
    expect(affectsGlobs('---\naffects: [src/{a,b}/**, lib/x.ts]\n---')).toEqual(['src/{a,b}/**', 'lib/x.ts']);
  });

  it('reads an affects: holding only a comment as no globs', () => {
    expect(affectsGlobs('---\naffects: # none yet\n---')).toEqual([]);
  });
});

describe('globMatches: braces', () => {
  it('matches each alternative of a brace expansion', () => {
    expect(globMatches('src/{a,b}/**', 'src/a/x.ts')).toBe(true);
    expect(globMatches('src/{a,b}/**', 'src/b/y/z.ts')).toBe(true);
    expect(globMatches('src/{a,b}/**', 'src/c/x.ts')).toBe(false);
  });
});

describe('isCatchAll: a glob that matches every file pins nothing', () => {
  it('names the catch-all globs', () => {
    for (const g of ['**', '**/*', './**', '/**']) expect(isCatchAll(g)).toBe(true);
  });

  it('does not call a scoped glob catch-all', () => {
    for (const g of ['*', 'src/**', '**/*.sql', 'schemas/v1/**']) expect(isCatchAll(g)).toBe(false);
  });
});
