import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { HookToolInput } from '../hook-payload.js';

/**
 * A plain-words description of what an edit does to the shape of a file, for the advisory hook's retrieval (ALI-2092).
 *
 * Retrieval embeds the raw new text, and `let cache = {}` scores far under the relates threshold against a rule like
 * "Never add module-level state outside the store": 0.10 to 0.24 with the real embedding model, threshold 0.30. The
 * sentence below scores 0.45 to 0.51 against the same rules, and under 0.15 against unrelated ones. So an edit that
 * adds module-level mutable state also asks retrieval that sentence. No model call and no new threshold.
 *
 * Read from the text alone: a declaration at column 0 is taken as module level. JS and TS only, and not test files,
 * where a top-level `let` is the normal shape. NOT covered: other languages, component files, new exports and removed
 * functions. Fails open to null on any read or parse problem.
 */
export const STATE_SENTENCE = 'Adds module-level mutable state, a global variable';

const MODULE_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']);
const TEST_PATH = /(?:^|\/)__tests__\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;
// `let`/`var`, or a `const` holding an empty or new container: the things that change while the program runs.
const STATE_RE = /^(?:export\s+)?(?:(?:let|var)\s+([A-Za-z_$][\w$]*)|const\s+([A-Za-z_$][\w$]*)[^=\n]*=\s*(?:new\s+(?:Map|Set|WeakMap|WeakSet|Array)\b|\[\s*\]|\{\s*\})(?![^\n]*\bas const\b))/gm;

const declared = (text: string): Set<string> => new Set([...text.matchAll(STATE_RE)].map((m) => (m[1] ?? m[2])!));

function onDisk(file: string): string {
  try {
    const text: unknown = readFileSync(file, 'utf8');
    return typeof text === 'string' ? text : '';
  } catch {
    return '';
  }
}

/** One file's change as the text before and after: what the edit replaces, or the file a Write overwrites. */
interface Change { file: string; before: string; after: string }

function changesOf(input: HookToolInput, cwd: string): Change[] {
  const items = Array.isArray(input.edits) ? input.edits : [input];
  return items.flatMap((item) => {
    const target = ('file_path' in item && typeof item.file_path === 'string' && item.file_path) || input.file_path;
    if (!target) return [];
    const file = path.resolve(cwd, target);
    if (typeof item.content === 'string') return [{ file, before: onDisk(file), after: item.content }];
    return typeof item.new_string === 'string' ? [{ file, before: item.old_string ?? '', after: item.new_string }] : [];
  });
}

export function structureIntentQuery(input: HookToolInput | undefined, cwd: string, allowedPaths?: string[]): string | null {
  try {
    if (!input) return null;
    const allowed = allowedPaths?.length ? new Set(allowedPaths.map((p) => path.resolve(cwd, p))) : null;
    const adds = changesOf(input, cwd).some(({ file, before, after }) => {
      if (allowed && !allowed.has(file)) return false;
      if (!MODULE_EXT.has(path.extname(file)) || TEST_PATH.test(file.replace(/\\/g, '/'))) return false;
      const had = declared(before);
      return [...declared(after)].some((name) => !had.has(name));
    });
    return adds ? STATE_SENTENCE : null;
  } catch {
    return null;
  }
}
