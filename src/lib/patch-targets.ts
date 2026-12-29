/**
 * Target-file extraction and filtering for multi-file edits (apply_patch and multi-file edits[]).
 * Reading only the first path let a leading README, changelog, or outside-repo scratch file hide
 * source edits that follow (#768 review).
 */
import { isNonSource } from './edit-intent-line.js';
import type { HookToolInput } from './hook-payload.js';

const PATCH_BEGIN = /^\*\*\* Begin Patch\s*$/m;
// Greedy, then trimmed: `(.+?)\s*$` took seconds on a long run of spaces inside a path.
const PATCH_FILE_LINE = /^\*\*\* (Update|Add|Delete) File: (.+)$/;
const PATCH_MOVE_LINE = /^\*\*\* Move to: (.+)$/;
const TAGGED = /^\[([^]+)#[0-9A-Fa-f]{4}\]$/;

/** A header's path, without the `[...#TAG]` a model may copy from a read. */
const headerPath = (raw: string): string => raw.trimEnd().replace(TAGGED, '$1');

/** True when `content` is an apply_patch blob (Codex, OpenCode), not the new text of one file. */
export function isApplyPatch(content: string): boolean {
  return PATCH_BEGIN.test(content);
}

/**
 * The files an apply_patch blob edits, in patch order. Codex's apply_patch (and OpenCode's, the same
 * format) names the file only inside the patch text, so without this the pre-edit check had the diff
 * and no path - and a path is what ties a change to the file a decision governs. A move counts as
 * its destination. Header lines only: a `+` line that quotes a header is content, not a target.
 */
export function patchTargetPaths(patch: string): string[] {
  const out: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const file = PATCH_FILE_LINE.exec(line);
    if (file) {
      out.push(headerPath(file[2]!));
      continue;
    }
    const move = PATCH_MOVE_LINE.exec(line);
    if (move && out.length) out[out.length - 1] = headerPath(move[1]!);
  }
  return out;
}

/**
 * Every distinct target file path an edit tool input names, in order:
 *  - apply_patch: all patch target headers (unless the host explicitly sent a different file_path);
 *  - edits[]: per-edit file_path entries (falling back to top-level file_path when omitted);
 *  - single-file Edit/Write: [file_path].
 */
export function inputTargetPaths(input: HookToolInput | undefined): string[] {
  if (!input) return [];
  const seen = new Set<string>();
  const add = (p: string | undefined): void => {
    if (typeof p === 'string' && p && !seen.has(p)) seen.add(p);
  };
  if (typeof input.content === 'string' && isApplyPatch(input.content)) {
    const patchPaths = patchTargetPaths(input.content);
    // A path the host explicitly sent wins over the patch headers (#768).
    if (input.file_path && patchPaths.length && input.file_path !== patchPaths[0]) {
      add(input.file_path);
    } else if (patchPaths.length) {
      for (const p of patchPaths) add(p);
    } else {
      add(input.file_path);
    }
    return [...seen];
  }
  if (Array.isArray(input.edits) && input.edits.length) {
    let anyPerEdit = false;
    for (const e of input.edits) {
      if (typeof e?.file_path === 'string' && e.file_path) {
        anyPerEdit = true;
        add(e.file_path);
      } else {
        add(input.file_path);
      }
    }
    if (anyPerEdit || seen.size) return [...seen];
  }
  add(input.file_path);
  return [...seen];
}

/** The paths that pass `qualifies`, in patch order. */
export async function qualifyingPaths(paths: string[], qualifies: (p: string) => Promise<boolean>): Promise<string[]> {
  const out: string[] = [];
  for (const p of paths) if (await qualifies(p)) out.push(p);
  return out;
}

/** The first source file, the one the second retrieval question is built from. */
export function intentPathOf(paths: string[]): string | undefined {
  return paths.find((p) => !isNonSource(p));
}
