/** What of a diff `align look-back` reads: not lockfiles or generated files, and a large one in pieces, never cut. */
import { describe, expect, it } from 'vitest';
import { isDependencyBump, piecesOf, skippedFile } from '../lib/look-back/pieces.js';
import { changedLineTexts } from '../lib/rule-subject.js';

const file = (path: string, lines: string[]) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,${lines.length} @@ function f()\n${lines.map((l) => `+${l}`).join('\n')}\n`;

describe('files that say nothing about a decision', () => {
  it.each([
    'pnpm-lock.yaml', 'package-lock.json', 'services/brain/uv.lock', 'go.sum', 'Cargo.lock',
    'ui/src/__snapshots__/a.test.ts.snap', 'vendor/lib/x.go', 'third_party/x.c', 'dist/index.js', 'app/build/x.min.js',
    'src/api/schema.generated.ts', 'src/__tests__/fixtures/big.json', 'tests/fixtures/a.yaml', 'api/types_pb2.py',
  ])('skips %s', (path) => expect(skippedFile(path)).toBe(true));

  it.each(['package.json', 'src/lib/lockfile.ts', 'docs/build.md', 'src/__tests__/a.test.ts', 'src/build/pipeline.ts', 'gitops/prod/values.yaml', 'src/generator.ts'])(
    'reads %s',
    (path) => expect(skippedFile(path)).toBe(false),
  );
});

describe('a dependency bump', () => {
  it('is one when the title says so and only manifests and lockfiles change', () => {
    expect(isDependencyBump('chore(deps): Bump the typescript-eslint group', ['package.json', 'pnpm-lock.yaml'])).toBe(true);
    expect(isDependencyBump('Bump zod from 4.1.0 to 4.2.0', ['services/gateway/package.json'])).toBe(true);
  });

  it('is one for the GitHub Actions a workflow uses, but not for code kept under .github', () => {
    expect(isDependencyBump('chore(deps): bump actions/checkout', ['.github/workflows/ci.yml', '.github/actions/check/action.yml', '.github/dependabot.yml'])).toBe(true);
    expect(isDependencyBump('chore(deps): bump action dependencies', ['package.json', '.github/actions/check/index.js'])).toBe(false);
    expect(isDependencyBump('chore(deps): bump action dependencies', ['.github/scripts/release.sh'])).toBe(false);
  });

  it('is not one when code changes too, or the title does not say so', () => {
    expect(isDependencyBump('chore(deps): bump zod', ['package.json', 'src/parse.ts'])).toBe(false);
    expect(isDependencyBump('feat: use zod for parsing', ['package.json'])).toBe(false);
  });
});

describe('pieces of a diff', () => {
  const lines = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `const ${tag}${i} = ${i};`);

  it('keeps every changed line of a large change, each piece inside the size', () => {
    const diff = file('src/a.ts', lines('a', 40)) + file('src/b.ts', lines('b', 200)) + file('src/c.ts', lines('c', 3));
    const { pieces, unreadable } = piecesOf(diff, 1000);
    expect(unreadable).toEqual([]);
    expect(pieces.length).toBeGreaterThan(3);
    expect(Math.max(...pieces.map((p) => p.length))).toBeLessThanOrEqual(1000);
    expect(pieces.flatMap(changedLineTexts)).toEqual(changedLineTexts(diff));
    // Each piece still says which file its lines are in.
    expect(pieces.every((p) => p.startsWith('diff --git ') && p.includes('@@'))).toBe(true);
  });

  it('puts small files in one piece and leaves out skipped ones', () => {
    const { pieces, skipped } = piecesOf(file('src/a.ts', ['one']) + file('pnpm-lock.yaml', ['huge']) + file('src/b.ts', ['two']), 1000);
    expect(pieces).toHaveLength(1);
    expect(pieces.flatMap(changedLineTexts)).toEqual(['one', 'two']);
    expect(skipped).toEqual(['pnpm-lock.yaml']);
  });

  it('names a file it cannot read: binary, or one line longer than a piece', () => {
    const binary = 'diff --git a/a.db b/a.db\nBinary files a/a.db and b/a.db differ\n';
    const { pieces, unreadable } = piecesOf(binary + file('src/min.js', ['x'.repeat(2000)]) + file('src/a.ts', ['ok']), 1000);
    expect(unreadable).toEqual(['a.db', 'src/min.js']);
    expect(pieces.flatMap(changedLineTexts)).toEqual(['ok']);
  });

  it('is not one for a bumped setting', () => {
    expect(isDependencyBump('chore: bump the pool size', ['docker-compose.yml'])).toBe(false);
    expect(isDependencyBump('Bump deploy replicas', ['.github/workflows/deploy.yml'])).toBe(false);
  });
});
