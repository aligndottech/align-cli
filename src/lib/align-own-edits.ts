/**
 * Leaves Align's own setup edits out of the change `align check` judges.
 *
 * This is a gate, so it only skips text it can account for: the block exactly as setup writes it today, the one
 * `@.align/` import line and the `.align/` ignore lines. Anything else keeps the whole file. Never for a diff
 * against a base branch: that may be someone else's pull request. Text removed from inside the old block is not
 * judged either way: its markers say setup owns it.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { execa } from 'execa';
import { managedNudgeBlocks } from './agent-rules.js';
import { ALIGN_IMPORT_LINE } from './decisions-context.js';
import { unquoteGitPath } from './git.js';

export type EditSource = { kind: 'staged' } | { kind: 'head' } | { kind: 'base'; ref: string };

const AGENT_FILES = new Set(['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', '.gitignore']);

const IGNORE_LINES = new Set(['.align/', '.align/decisions.md']);
const ANY_BLOCK = /^<!-- align:start[\s\S]*?^<!-- align:end -->/m;

const lines = (file: string, text: string) => text.split('\n')
  // Trailing space is part of a .gitignore pattern; in markdown it is not a change.
  .map((line) => (file === '.gitignore' ? line : line.trimEnd()))
  .filter((line) => line !== '');

/** True when `is` is `was` with nothing but Align's own lines put in: none removed, changed or moved. */
function onlyAlignAdded(file: string, was: string[], is: string[]): boolean {
  let next = 0;
  for (const line of is) {
    if (line === was[next]) next += 1;
    else if (!(file === '.gitignore' ? IGNORE_LINES.has(line) : line === ALIGN_IMPORT_LINE)) return false;
  }
  return next === was.length;
}

function isOnlyAlign(file: string, before: string, after: string): boolean {
  let was = before.replace(/\r\n/g, '\n');
  let is = after.replace(/\r\n/g, '\n');
  // The old block is ignored only when the new one is setup's own text, whatever version wrote the old one.
  const current = file === '.gitignore' ? undefined : managedNudgeBlocks().find((block) => is.includes(block));
  if (current) {
    is = is.replace(current, '');
    was = was.replace(ANY_BLOCK, '');
  }
  return onlyAlignAdded(file, lines(file, was), lines(file, is));
}

export async function dropAlignOwnEdits(diff: string, source: EditSource, cwd = process.cwd()): Promise<{ diff: string; dropped: string[] }> {
  if (source.kind === 'base') return { diff, dropped: [] };
  // Only `\n` ends a line: a source line holding U+2028 or a lone CR must not start a fake file section.
  const sections = diff.split(/(?<=\n)(?=diff --git )/);
  const dropped: string[] = [];
  const kept: string[] = [];
  let top: string | undefined;
  /** The file's text, or undefined when git cannot show it. */
  const show = async (spec: string) => {
    const r = await execa('git', ['show', spec], { cwd, reject: false, stripFinalNewline: false });
    return r.exitCode === 0 ? r.stdout : undefined;
  };
  for (const section of sections) {
    // Only the header speaks for the file: content lines can hold text that looks like a status line.
    const header = section.split('\n@@', 1)[0]!.split('\n');
    const says = (status: string) => header.some((line) => line.startsWith(status));
    const quoted = /^diff --git ("(?:\\.|[^"\\])*") ("(?:\\.|[^"\\])*")$/.exec(header[0] ?? '');
    const names = quoted ? `${unquoteGitPath(quoted[1]!)} ${unquoteGitPath(quoted[2]!)}` : (header[0] ?? '').slice('diff --git '.length);
    const file = /^a\/(.+) b\/\1$/.exec(names)?.[1];
    // A mode change is a change of its own, whatever the text says, and so is a symlink (mode 120000).
    if (file === undefined || !AGENT_FILES.has(path.posix.basename(file)) || says('old mode ') || header.some((line) => line.endsWith('120000'))) {
      kept.push(section);
      continue;
    }
    top ??= (await execa('git', ['rev-parse', '--show-toplevel'], { cwd })).stdout;
    const before = says('new file mode ') ? '' : await show(`HEAD:${file}`);
    const after = says('deleted file mode ') ? ''
      : source.kind === 'staged' ? await show(`:${file}`)
      : await readFile(path.join(top, file), 'utf8').catch(() => undefined);
    if (before !== undefined && after !== undefined && isOnlyAlign(path.posix.basename(file), before, after)) dropped.push(file);
    else kept.push(section);
  }
  return { diff: kept.join(''), dropped };
}
