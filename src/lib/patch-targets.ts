/**
 * Which of an apply_patch's files the pre-edit hook works from. A patch can name several files, and
 * reading only the first let a changelog or a scratch file outside the repo decide whether the code
 * edit after it was checked at all (#768 review). The first file that qualifies is used instead.
 */
import { isNonSource } from './edit-intent-line.js';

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
