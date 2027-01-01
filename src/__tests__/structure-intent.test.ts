/**
 * ALI-2092: retrieval embeds the raw new text, and `let cache = {}` scores far under the relates threshold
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
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STATE_SENTENCE, structureIntentQuery } from '../lib/agent/structure-intent.js';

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

  it('an Edit that adds a top-level let -> the sentence', () => {
    expect(structureIntentQuery({ file_path: 'src/a.ts', old_string: 'export function a() {}', new_string: 'let calls = 0;\nexport function a() { calls++; }' }, dir)).toBe(STATE_SENTENCE);
  });

  it('an Edit that keeps a let it already had -> nothing', () => {
    expect(structureIntentQuery({ file_path: 'src/a.ts', old_string: 'let calls = 0;', new_string: 'let calls = 1;' }, dir)).toBeNull();
  });

  it('a Write over a file that already declared it -> nothing, and a second variable -> the sentence', () => {
    writeFileSync(join(dir, 'src/cache.ts'), 'let cache = {};\n');
    expect(write('let cache = {};\nexport const a = 1;\n')).toBeNull();
    expect(write('let cache = {};\nlet other = 1;\n')).toBe(STATE_SENTENCE);
  });

  it.each([['src/cache.test.ts'], ['src/__tests__/cache.ts'], ['src/cache.py'], ['src/Cache.svelte']])('%s -> nothing', (file) => {
    expect(write('let cache = {};\n', file)).toBeNull();
  });

  it('a batch of files is read file by file, over the qualified files only', () => {
    const input = { edits: [{ file_path: 'src/a.ts', old_string: 'x', new_string: 'const y = 1;' }, { file_path: 'src/b.ts', content: 'let hits = 0;\n' }] };
    expect(structureIntentQuery(input, dir)).toBe(STATE_SENTENCE);
    expect(structureIntentQuery(input, dir, [join(dir, 'src/a.ts')])).toBeNull();
  });
});
