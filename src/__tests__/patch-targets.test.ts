/**
 * Test list: in a multi-file apply_patch, the FIRST file alone must not decide whether the hook
 * runs or what it asks (#768 review). The path used is the first one that qualifies.
 *
 *  1. A scratch file outside the repo first, an in-repo file second: the in-repo file is kept.
 *  2. A gitignored file first, a tracked file second: the tracked file is kept.
 *  3. No file qualifies: nothing is kept, so the caller keeps today's behaviour.
 *  4. The intent path is the first source file: CHANGELOG.md first, src/schema.ts second.
 *  5. A lockfile first, a Go file second: the Go file.
 *  6. Only non-source files: no intent path.
 */
import { describe, expect, it } from 'vitest';
import { inputTargetPaths, intentPathOf, qualifyingPaths } from '../lib/patch-targets.js';

describe('qualifyingPaths', () => {
  it('skips a scratch file outside the repo that comes first', async () => {
    const inRepo = async (p: string) => !p.startsWith('/tmp/');
    expect(await qualifyingPaths(['/tmp/scratch.ts', 'src/a.ts'], inRepo)).toEqual(['src/a.ts']);
  });

  it('skips a gitignored file that comes first', async () => {
    const notIgnored = async (p: string) => !p.startsWith('dist/');
    expect(await qualifyingPaths(['dist/out.js', 'src/b.ts', 'src/c.ts'], notIgnored)).toEqual(['src/b.ts', 'src/c.ts']);
  });

  it('keeps nothing when no file qualifies', async () => {
    expect(await qualifyingPaths(['/tmp/x.ts', '/tmp/y.ts'], async () => false)).toEqual([]);
  });
});

describe('intentPathOf', () => {
  it('takes the first source file, not a changelog that comes first', () => {
    expect(intentPathOf(['CHANGELOG.md', 'src/schema.ts'])).toBe('src/schema.ts');
  });

  it('takes the first source file, not a lockfile that comes first', () => {
    expect(intentPathOf(['go.sum', 'cmd/main.go'])).toBe('cmd/main.go');
  });

  it('has none when every file is non-source', () => {
    expect(intentPathOf(['README.md', 'package-lock.json'])).toBeUndefined();
  });
});

describe('inputTargetPaths', () => {
  it('extracts unique ordered paths from a multi-file apply_patch', () => {
    const content = [
      '*** Begin Patch',
      '*** Update File: README.md',
      '@@',
      '-a',
      '+b',
      '*** Update File: src/a.ts',
      '@@',
      '-c',
      '+d',
      '*** Update File: src/a.ts',
      '@@',
      '-e',
      '+f',
      '*** Add File: src/b.ts',
      '+g',
      '*** End Patch',
    ].join('\n');
    expect(inputTargetPaths({ file_path: 'README.md', content })).toEqual(['README.md', 'src/a.ts', 'src/b.ts']);
    expect(inputTargetPaths({ content })).toEqual(['README.md', 'src/a.ts', 'src/b.ts']);
    // Explicit host-supplied file_path overriding patch[0] stays authoritative.
    expect(inputTargetPaths({ file_path: 'override.ts', content })).toEqual(['override.ts']);
  });

  it('extracts unique ordered paths from multi-file edits[] and falls back to top-level file_path', () => {
    expect(
      inputTargetPaths({
        edits: [
          { file_path: 'README.md', old_string: 'a', new_string: 'b' },
          { file_path: 'src/a.ts', old_string: 'c', new_string: 'd' },
          { file_path: 'src/a.ts', old_string: 'e', new_string: 'f' },
          { file_path: 'src/b.ts', content: 'full' },
        ],
      }),
    ).toEqual(['README.md', 'src/a.ts', 'src/b.ts']);

    expect(
      inputTargetPaths({
        file_path: 'src/single.ts',
        edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }],
      }),
    ).toEqual(['src/single.ts']);
  });
});
