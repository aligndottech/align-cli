/**
 * Retrieval embeds the raw new text, and `let cache = {}` scores far under the relates threshold
 * against a rule like "Never add module-level state outside the store" (measured with the real model: 0.10 to
 * 0.24, threshold 0.30), while a sentence about the same change scores about 0.5. So an edit that ADDS
 * module-level mutable state also asks retrieval that sentence. No model call.
 *
 * Test list:
 *  1. a new file with a top-level `let` -> the sentence; a top-level mutable container `const` -> the same
 *  2. state inside a function, a literal constant, a plain function -> null (the harmless edits)
 *  3. an Edit that adds a top-level `let` -> the sentence; one that only keeps an existing one -> null
 *  4. a Write over a file that already declared it -> null
 *  5. a test file, a Python file, a component file -> null
 *  6. a multi-file batch is judged file by file, and only over the files the hook qualified
 *  7. precision: an Edit is judged on the whole file it changes, so an indented insert is not top level; an edit that
 *     cannot be found in the file is not judged; a filled lookup table, a string and a comment are not state
 *  8. apply_patch (Codex, OpenCode): added files and located hunks, before and after it lands
 *  9. a whole-file Write that already landed cannot be compared and says nothing
 * 10. a file of another kind is not even read
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type * as Fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STATE_SENTENCE, structureIntentQuery } from '../lib/agent/structure-intent.js';

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof Fs>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'align-structure-intent-'));
  mkdirSync(join(dir, 'src'));
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const write = (content: string, file = 'src/cache.ts') => structureIntentQuery({ file_path: join(dir, file), content }, dir);

describe('structureIntentQuery: module-level mutable state', () => {
  it.each([
    ['let cache: Record<string, string> = {};\nexport function get(k: string) { return cache[k]; }\n'],
    ['export var hits = 0;\n'],
    ['const sessions = new Map<string, Session>();\n'],
    ['export const queue: Job[] = [];\n'],
  ])('a new file with %j -> the sentence', (content) => {
    expect(write(content)).toBe(STATE_SENTENCE);
  });

  it.each([
    ['export function record() {\n  let hits = 0;\n  const seen = new Set<string>();\n  return hits + seen.size;\n}\n'],
    ['const MAX_RETRIES = 3;\nexport const NAMES = ["a", "b"] as const;\nconst OPTIONS = { depth: 2 };\n'],
    ['export function shout(name: string) {\n  return name.toUpperCase();\n}\n'],
  ])('%j -> nothing', (content) => {
    expect(write(content)).toBeNull();
  });

  const onDisk = (content: string, file = 'src/a.ts') => { writeFileSync(join(dir, file), content); };
  const edit = (old_string: string, new_string: string, file = 'src/a.ts') => structureIntentQuery({ file_path: file, old_string, new_string }, dir);

  it('an Edit that adds a top-level let -> the sentence, before and after it lands', () => {
    const next = 'let calls = 0;\nexport function a() { calls++; }';
    onDisk('export function a() {}\n');
    expect(edit('export function a() {}', next)).toBe(STATE_SENTENCE);
    onDisk(`${next}\n`);
    expect(edit('export function a() {}', next)).toBe(STATE_SENTENCE);
  });

  it('an Edit that keeps a let it already had -> nothing', () => {
    onDisk('let calls = 0;\n');
    expect(edit('let calls = 0;', 'let calls = 1;')).toBeNull();
  });

  it('a Write over a file that already declared it -> nothing, and a second variable -> the sentence', () => {
    writeFileSync(join(dir, 'src/cache.ts'), 'let cache = {};\n');
    expect(write('let cache = {};\nexport const a = 1;\n')).toBeNull();
    expect(write('let cache = {};\nlet other = 1;\n')).toBe(STATE_SENTENCE);
  });

  it.each([['src/cache.test.ts'], ['src/__tests__/cache.ts'], ['src/cache.py'], ['src/Cache.svelte']])('%s -> nothing', (file) => {
    expect(write('let cache = {};\n', file)).toBeNull();
  });

  it('a Windows path into a test folder is still a test file', () => {
    expect(structureIntentQuery({ file_path: 'C:\\repo\\src\\__tests__\\cache.ts', content: 'let cache = {};\n' }, dir)).toBeNull();
  });

  it('a batch of files is read file by file, over the qualified files only', () => {
    const input = { edits: [{ file_path: 'src/a.ts', old_string: 'x', new_string: 'const y = 1;' }, { file_path: 'src/b.ts', content: 'let hits = 0;\n' }] };
    expect(structureIntentQuery(input, dir)).toBe(STATE_SENTENCE);
    expect(structureIntentQuery(input, dir, [join(dir, 'src/a.ts')])).toBeNull();
  });
});

describe('structureIntentQuery: it does not fire when it cannot tell', () => {
  const onDisk = (content: string, file = 'src/a.ts') => { writeFileSync(join(dir, file), content); };
  const edit = (old_string: string, new_string: string, file = 'src/a.ts') => structureIntentQuery({ file_path: file, old_string, new_string }, dir);
  const write = (content: string) => structureIntentQuery({ file_path: 'src/new.ts', content }, dir);

  it('an insert inside a function, where the replaced text starts after the indentation -> nothing', () => {
    onDisk('export function a() {\n  const x = 1;\n  return x;\n}\n');
    expect(edit('const x = 1;', 'let hits = 0;\n  const x = 1;')).toBeNull();
  });

  it('an edit whose text is not in the file -> nothing', () => {
    onDisk('export const a = 1;\n');
    expect(edit('export const gone = 1;', 'let hits = 0;')).toBeNull();
  });

  it('an insert inside a template string of the file -> nothing', () => {
    onDisk('export const script = `\n// body\n`;\n');
    expect(edit('// body', 'let x = 1;')).toBeNull();
  });

  it('two edits of one file apply in order', () => {
    onDisk('export function a() {\n  return 1;\n}\n');
    const edits = [{ old_string: 'export function a', new_string: '// state\nexport function a' }, { old_string: '// state', new_string: 'let hits = 0;' }];
    expect(structureIntentQuery({ file_path: 'src/a.ts', edits }, dir)).toBe(STATE_SENTENCE);
  });

  it.each([
    ["const ALLOWED = new Set(['a', 'b']);\n"],
    ['const CODES = new Map([[1, "one"]]);\n'],
    ['export const script = `\nlet x = 1;\n`;\n'],
    ['/*\nlet x = 1;\n*/\nexport const a = 1;\n'],
    ['export const t = `a ${b ? `\nlet x = 1;\n` : ""} c`;\n'],
    ['const unterminated = `\nlet x = 1;\n'],
  ])('%j -> nothing', (content) => {
    expect(write(content)).toBeNull();
  });

  it.each([
    ['const index = new Map<string, Set<string>>();\n'],
    ['const handlers: Record<string, () => void> = {};\n'],
    ['const tick = /`/;\nlet cache = {};\n'],
    ["// don't\nlet cache = {};\n"],
    ['const url = "https://x"; const t = `${"}"}`;\nlet cache = {};\n'],
  ])('%j -> the sentence', (content) => {
    expect(write(content)).toBe(STATE_SENTENCE);
  });

  it('a whole-file Write that already landed -> nothing, there is no earlier text to compare', () => {
    onDisk('let cache = {};\n', 'src/new.ts');
    expect(write('let cache = {};\n')).toBeNull();
  });

  it('a file of another kind is not read', () => {
    onDisk('x = 1\n', 'src/big.py');
    vi.mocked(readFileSync).mockClear();
    expect(structureIntentQuery({ file_path: 'src/big.py', content: 'let cache = {};\n' }, dir)).toBeNull();
    expect(readFileSync).not.toHaveBeenCalled();
  });
});

describe('structureIntentQuery: apply_patch', () => {
  const patch = (...lines: string[]) => ['*** Begin Patch', ...lines, '*** End Patch', ''].join('\n');
  const run = (content: string, file_path = 'src/a.ts') => structureIntentQuery({ file_path, content }, dir);
  const update = patch('*** Update File: src/a.ts', '@@', "+let hits = 0;", ' export function a() {', '-  return 1;', '+  return ++hits;', ' }');

  it('an added file with a top-level let -> the sentence', () => {
    expect(run(patch('*** Add File: src/a.ts', '+let cache = {};', '+export const a = 1;'))).toBe(STATE_SENTENCE);
  });

  it('an updated file, before and after the patch lands -> the sentence', () => {
    writeFileSync(join(dir, 'src/a.ts'), 'export function a() {\n  return 1;\n}\n');
    expect(run(update)).toBe(STATE_SENTENCE);
    writeFileSync(join(dir, 'src/a.ts'), 'let hits = 0;\nexport function a() {\n  return ++hits;\n}\n');
    expect(run(update)).toBe(STATE_SENTENCE);
  });

  it('a hunk inside a function, or one that is not in the file -> nothing', () => {
    writeFileSync(join(dir, 'src/a.ts'), 'export function a() {\n  return 1;\n}\n');
    expect(run(patch('*** Update File: src/a.ts', '@@', ' export function a() {', '+  let hits = 0;', '   return 1;'))).toBeNull();
    expect(run(patch('*** Update File: src/a.ts', '@@', ' export function gone() {', '+let hits = 0;'))).toBeNull();
  });

  it('the second file of a patch is read too, and a moved file is read at its old path', () => {
    writeFileSync(join(dir, 'src/old.ts'), 'export const a = 1;\n');
    const two = patch('*** Update File: README.md', '@@', '+let x = 1;', '*** Update File: src/old.ts', '*** Move to: src/new.ts', '@@', ' export const a = 1;', '+let hits = 0;');
    expect(run(two, 'README.md')).toBe(STATE_SENTENCE);
  });
});
