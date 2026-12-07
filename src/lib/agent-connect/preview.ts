import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasAlignEntry, mcpConfigFiles, type EditorTarget, writeMcpConfig } from '../mcp-setup.js';
import { hasSymlinkOnPath, withoutWriteRecorder } from '../safe-config-write.js';
import { unifiedDiff } from './line-diff.js';

export interface FilePreview {
  path: string;
  /** What is on disk now, or null when the file does not exist. */
  before: string | null;
  /** What the real writer would leave there. Null only when it would not create the file at all. */
  after: string | null;
  changed: boolean;
  diff: string | null;
}

export type ClientPreview =
  | {
      ok: true;
      files: FilePreview[];
      /** The agent already has an `align` entry and this write would change it, so the person is replacing something. */
      replacesExisting: boolean;
      /** Hook files that carry an edited Align entry the writer will leave as the person wrote it. */
      keptEditedHooks: string[];
    }
  | { ok: false; reason: string };

function readIfThere(file: string): string | null | Error {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    return (err as { code?: string }).code === 'ENOENT' ? null : (err as Error);
  }
}

/**
 * What `writeMcpConfig` WOULD write for one agent, computed by running that same writer against a
 * scratch copy of the agent's files. There is one writer of the entry's shape: a second, "preview
 * only" renderer is exactly how the diff a person approves comes to differ from the file that lands.
 *
 * Nothing real is touched: the scratch copy lives in the OS temp dir, and the write ledger (what
 * `align use --undo` reads) is switched off for the duration so the scratch paths never reach it.
 * `emptyBefore` previews against files that do not exist, which is what the manual fallback prints.
 */
export function previewClient(target: EditorTarget, envArg: string | undefined, opts: { emptyBefore?: boolean } = {}): ClientPreview {
  const real = mcpConfigFiles(target);
  const before: Array<string | null> = [];
  for (const file of real) {
    // The shared writer refuses a link for Cursor and follows it for the rest; a dotfile-managed link is
    // the person's own arrangement, so this command writes through none of them.
    if (!opts.emptyBefore && (isLink(file) || hasSymlinkOnPath(file, os.homedir()))) {
      return { ok: false, reason: `${file} is, or sits inside, a symbolic link. Align does not write through links.` };
    }
    const text = opts.emptyBefore ? null : readIfThere(file);
    if (text instanceof Error) return { ok: false, reason: `${file} could not be read: ${text.message}` };
    before.push(text);
  }

  // realpath: on macOS the temp dir is itself behind a link, which the writer would (rightly) refuse.
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'align-connect-preview-')));
  try {
    const scratchPaths = real.map((file, i) => path.join(scratch, String(i), path.basename(file)));
    scratchPaths.forEach((file, i) => {
      const text = before[i];
      if (text === null || text === undefined) return;
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text, 'utf8');
    });
    const scratchTarget: EditorTarget = {
      ...target,
      configPath: scratchPaths[0]!,
      ...(target.hooks ? { hooks: { ...target.hooks, path: scratchPaths[1]! } } : {}),
    };
    const keptEditedHooks: string[] = [];
    const toReal = (file: string): string => real[scratchPaths.indexOf(file)] ?? file;
    const hadEntry = !opts.emptyBefore && hasAlignEntry(target);
    try {
      withoutWriteRecorder(() => writeMcpConfig(scratchTarget, envArg, undefined, (file) => keptEditedHooks.push(toReal(file))));
    } catch (err) {
      // The writer names the file it was handed. Name the real one.
      const message = scratchPaths.reduce((m, file, i) => m.split(file).join(real[i]!), (err as Error).message);
      return { ok: false, reason: message };
    }
    const files: FilePreview[] = real.map((file, i) => {
      const after = existsSync(scratchPaths[i]!) ? readFileSync(scratchPaths[i]!, 'utf8') : null;
      const diff = after === null ? null : unifiedDiff(file, before[i] ?? null, after);
      return { path: file, before: before[i] ?? null, after, changed: diff !== null, diff };
    });
    return { ok: true, files, replacesExisting: hadEntry && files[0]!.changed, keptEditedHooks };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function isLink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}
