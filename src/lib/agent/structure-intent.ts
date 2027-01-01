import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { HookToolEdit, HookToolInput } from '../hook-payload.js';
import { isApplyPatch, patchChanges } from '../patch-targets.js';
import { maskNonCode } from './code-mask.js';
import { beforeAfter } from './dependency-intent.js';

/**
 * A plain-words description of what an edit does to the shape of a file, for the advisory hook's retrieval.
 *
 * Retrieval embeds the raw new text, and `let cache = {}` scores far under the relates threshold against a rule like
 * "Never add module-level state outside the store": 0.10 to 0.24 with the real embedding model, threshold 0.30. The
 * sentence below scores 0.45 to 0.51 against the same rules, and under 0.15 against unrelated ones. So an edit that
 * adds module-level mutable state also asks retrieval that sentence. No model call and no new threshold.
 *
 * Read from the whole file, before and after the edit: a declaration at column 0 outside strings and comments is
 * taken as module level. JS and TS only, and not test files, where a top-level `let` is the normal shape. NOT covered:
 * other languages, component files, new exports, removed functions, and a whole-file write that already landed.
 * It says nothing whenever it cannot tell.
 */
export const STATE_SENTENCE = 'Adds module-level mutable state, a global variable';

const MODULE_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']);
const TEST_PATH = /(?:^|\/)__tests__\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;
// `let`/`var`, or a `const` holding an empty or new container: the things that change while the program runs.
// Column 0 only, and a container only when it starts EMPTY: a filled `new Set([...])` is a lookup table.
const STATE_RE = /^(?:export\s+)?(?:(?:let|var)\s+([A-Za-z_$][\w$]*)|const\s+([A-Za-z_$][\w$]*)(?:[^=\n]|=>)*=(?!>)\s*(?:new\s+(?:Map|Set|WeakMap|WeakSet|Array)\b(?:\s*<[^\n]*>)?\s*\(\s*\)|\[\s*\]|\{\s*\})(?=[ \t]*(?:;|,|$|\/\/|satisfies\b|as\b(?!\s+const\b))))/gm;

/** The names declared as module-level state, or null when the text cannot be read as code. */
function declared(text: string): Set<string> | null {
  const code = maskNonCode(text);
  return code === null ? null : new Set([...code.matchAll(STATE_RE)].map((m) => (m[1] ?? m[2])!));
}

function onDisk(file: string): string | null {
  try {
    const text: unknown = readFileSync(file, 'utf8');
    return typeof text === 'string' ? text : null;
  } catch {
    return null;
  }
}

interface Texts { before: string; after: string }
/** One file the edit changes, and its whole text before and after, or null when that cannot be told. */
interface Change { file: string; texts(): Texts | null }

/** Fragments are applied to the file, so a line is top level only when it is top level THERE. */
function applied(read: string[], edits: HookToolEdit[]): Texts | null {
  const disk = read.map(onDisk).find((t) => t !== null) ?? null;
  const [first] = edits;
  if (disk === null) return edits.length === 1 && !first!.old_string ? { before: '', after: first!.new_string ?? '' } : null;
  return beforeAfter(disk, { edits });
}

function patchedFiles(patch: string, cwd: string): Change[] {
  return patchChanges(patch).map((c) => {
    const file = path.resolve(cwd, c.to);
    const added = c.added;
    return { file, texts: () => (added !== undefined ? { before: '', after: added } : applied([path.resolve(cwd, c.from), file], c.hunks)) };
  });
}

function changesOf(input: HookToolInput, cwd: string): Change[] {
  const items: HookToolEdit[] = Array.isArray(input.edits) ? input.edits : [input as HookToolEdit];
  const out: Change[] = [];
  const fragments = new Map<string, HookToolEdit[]>();
  for (const item of items) {
    if (typeof item.content === 'string' && isApplyPatch(item.content)) {
      out.push(...patchedFiles(item.content, cwd));
      continue;
    }
    const target = item.file_path || input.file_path;
    if (!target) continue;
    const file = path.resolve(cwd, target);
    const { content } = item;
    if (typeof content === 'string') {
      // A whole-file write that already landed reads as unchanged: there is no earlier text to compare.
      out.push({ file, texts: () => ({ before: onDisk(file) ?? '', after: content }) });
    } else if (typeof item.new_string === 'string') {
      const group = fragments.get(file);
      if (group) group.push(item);
      else fragments.set(file, [item]);
    }
  }
  for (const [file, edits] of fragments) out.push({ file, texts: () => applied([file], edits) });
  return out;
}

function addsState({ before, after }: Texts): boolean {
  const now = declared(after);
  if (!now?.size) return false;
  const had = declared(before);
  return had !== null && [...now].some((name) => !had.has(name));
}

/** The plain-words query for module-level state this edit adds, or null when it adds none or that cannot be told. */
export function structureIntentQuery(input: HookToolInput | undefined, cwd: string, allowedPaths?: string[]): string | null {
  try {
    if (!input) return null;
    const allowed = allowedPaths?.length ? new Set(allowedPaths.map((p) => path.resolve(cwd, p))) : null;
    for (const { file, texts } of changesOf(input, cwd)) {
      if (allowed && !allowed.has(file)) continue;
      if (!MODULE_EXT.has(path.extname(file)) || TEST_PATH.test(file.replaceAll('\\', '/'))) continue;
      const read = texts();
      if (read && addsState(read)) return STATE_SENTENCE;
    }
    return null;
  } catch {
    return null;
  }
}
