/**
 * Leaves Align's own setup edits out of the change `align check` judges.
 *
 * Only a file whose whole change is Align's is left out: both versions are compared with the managed block, the
 * `@.align/` import line and the `.align/` ignore lines removed. One edit of the person's own keeps the file.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { execa } from 'execa';

export type EditSource = { kind: 'staged' } | { kind: 'head' } | { kind: 'base'; ref: string };

const AGENT_FILES = new Set(['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', '.gitignore']);

function withoutAlign(file: string, text: string): string {
  const kept: string[] = [];
  let inBlock = false;
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    if (line.startsWith('<!-- align:start')) inBlock = true;
    const own = inBlock
      || (file === '.gitignore' ? line.startsWith('.align/') : /^@\.align\/\S+\.md$/.test(line));
    if (line === '<!-- align:end -->') inBlock = false;
    if (!own && line !== '') kept.push(line);
  }
  // A block with no end marker is not one Align wrote whole: judge the file as it is.
  return inBlock ? text : kept.join('\n');
}

export async function dropAlignOwnEdits(diff: string, source: EditSource, cwd = process.cwd()): Promise<{ diff: string; dropped: string[] }> {
  const sections = diff.split(/^(?=diff --git )/m);
  const dropped: string[] = [];
  const kept: string[] = [];
  let git: { top: string; before: string } | undefined;
  const show = async (spec: string) => (await execa('git', ['show', spec], { cwd, reject: false, stripFinalNewline: false })).stdout;
  for (const section of sections) {
    const file = /^diff --git a\/(.+) b\/\1$/m.exec(section.split('\n', 1)[0] ?? '')?.[1];
    if (file === undefined || !AGENT_FILES.has(path.posix.basename(file))) { kept.push(section); continue; }
    git ??= {
      top: (await execa('git', ['rev-parse', '--show-toplevel'], { cwd })).stdout,
      before: source.kind === 'base' ? (await execa('git', ['merge-base', source.ref, 'HEAD'], { cwd })).stdout : 'HEAD',
    };
    const name = path.posix.basename(file);
    const before = await show(`${git.before}:${file}`);
    const after = source.kind === 'staged' ? await show(`:${file}`)
      : source.kind === 'base' ? await show(`HEAD:${file}`)
      : await readFile(path.join(git.top, file), 'utf8').catch(() => '');
    if (withoutAlign(name, before) === withoutAlign(name, after)) dropped.push(file);
    else kept.push(section);
  }
  return { diff: kept.join(''), dropped };
}
