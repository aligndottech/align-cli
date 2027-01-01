import { stripBom } from '../bom.js';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { type EditorTarget, hasAlignEntry, jsonTopKey, mcpConfigFiles, writeMcpConfig } from '../mcp-setup.js';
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
    if (!opts.emptyBefore && pathIsLinked(file)) {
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
    // The writer can report success and still leave a file that does not mean what the diff says: a hand-written
    // `[mcp_servers.align]` table beside Align's block is invalid TOML, and a servers key that is not an object loses the entry.
    const problem = entryProblem(scratchTarget, readIfThere(scratchPaths[0]!)) ?? (scratchTarget.hooks ? hookProblem(readIfThere(scratchPaths[1]!)) : null);
    if (problem) return { ok: false, reason: `${real[0]!} would not hold a working Align setup after this change: ${problem}.` };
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

/** Why the file the writer produced would not carry a usable `align` entry, or null when it would. */
function entryProblem(target: EditorTarget, text: string | null | Error): string | null {
  if (text === null || text instanceof Error) return 'the file was not written';
  try {
    if (target.format === 'codex') {
      const entry = (parseToml(text) as { mcp_servers?: Record<string, unknown> }).mcp_servers?.['align'];
      return typeof entry === 'object' && entry !== null ? null : 'no [mcp_servers.align] table';
    }
    const servers = (JSON.parse(stripBom(text)) as Record<string, unknown>)[jsonTopKey(target.format)];
    const entry = typeof servers === 'object' && servers !== null && !Array.isArray(servers) ? (servers as Record<string, unknown>)['align'] : undefined;
    return typeof entry === 'object' && entry !== null ? null : `"${jsonTopKey(target.format)}" is not an object that can hold it`;
  } catch (err) {
    return target.format === 'codex'
      ? `it is not valid TOML (${(err as Error).message.split('\n')[0]}). An [mcp_servers.align] table written by hand, outside Align's markers, causes this: remove it or convert it by hand`
      : 'it is not valid JSON';
  }
}

/** The hook file the writer produced must be a JSON object: the writer adds keys to an array and serialises it back as `[]`, installing nothing. */
function hookProblem(text: string | null | Error): string | null {
  if (text === null || text instanceof Error) return 'the hook file was not written';
  try {
    const root = JSON.parse(stripBom(text)) as unknown;
    return typeof root === 'object' && root !== null && !Array.isArray(root) && typeof (root as { hooks?: unknown }).hooks === 'object' ? null : 'its hook file does not hold a hooks object';
  } catch {
    return 'its hook file is not valid JSON';
  }
}

/** The file is a link, or sits inside one. The shared writer follows links for most agents; this command writes through none. */
export function pathIsLinked(file: string): boolean {
  return isLink(file) || hasSymlinkOnPath(file, os.homedir());
}

function isLink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}
