import { spawn } from 'node:child_process';
import path from 'node:path';

/**
 * The file list behind ADR discovery in a git repo: `git ls-files`, streamed. It respects every .gitignore (nested ones too),
 * never walks a directory, never follows a symlink (git lists a symlink as one entry) and never descends into a submodule,
 * so it has no loop to guard against and no directory budget to run out of.
 *
 * Paths are read NUL-separated (`-z`), so a name holding a newline, a carriage return or a quote arrives intact. A name that
 * is not valid UTF-8 cannot be opened through a string path reliably, so it is handed to `onBadName` to be counted and named,
 * never dropped in silence.
 */

/** A path from git (always `/`) or from the OS, as the forward-slash form the rest of discovery uses. `sep` is the OS separator. */
export function toPosixRel(p: string, sep: string): string {
  return sep === '\\' ? p.split('\\').join('/') : p;
}

const PINNING_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX'];

function gitEnv(): Record<string, string | undefined> {
  const env = { ...process.env };
  for (const k of PINNING_ENV) delete env[k];
  return env;
}

/**
 * Run `git <args>` in `cwd` and hand each NUL-terminated path to `onPath` as it arrives, so a repo with a million files is
 * never held in memory at once. Resolves false when git is missing or fails (not a repo), true when the list is complete.
 */
export function streamGitPaths(
  cwd: string,
  args: readonly string[],
  onPath: (rel: string) => void,
  onBadName: (shown: string) => void,
): Promise<boolean> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('git', ['-c', 'core.quotepath=off', ...args], { cwd, env: gitEnv(), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      resolve(false);
      return;
    }
    // ignoreBOM: a name that starts with U+FEFF must keep it, or the path no longer opens.
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const emit = (bytes: Buffer): void => {
      if (bytes.length === 0) return;
      try {
        onPath(toPosixRel(decoder.decode(bytes), path.sep));
      } catch {
        onBadName(bytes.toString('utf8'));
      }
    };
    let pending = Buffer.alloc(0);
    child.stdout.on('data', (chunk: Buffer) => {
      const buf = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
      let start = 0;
      for (let i = buf.indexOf(0, start); i !== -1; i = buf.indexOf(0, start)) {
        emit(buf.subarray(start, i));
        start = i + 1;
      }
      pending = Buffer.from(buf.subarray(start));
    });
    child.on('error', () => resolve(false));
    child.on('close', (code) => {
      emit(pending);
      resolve(code === 0);
    });
  });
}

/** Every file in and under `cwd` that git tracks or would track (untracked, not ignored) and that matches `pathspecs`. */
export function lsFiles(
  cwd: string,
  pathspecs: readonly string[],
  onPath: (rel: string) => void,
  onBadName: (shown: string) => void,
): Promise<boolean> {
  return streamGitPaths(cwd, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...pathspecs], onPath, onBadName);
}

/** Where `cwd` sits in its work tree: the top folder and `cwd`'s prefix inside it (`''` at the top, else ending in `/`). Null outside git. */
export async function workTreeOf(cwd: string): Promise<{ top: string; prefix: string } | null> {
  const lines: string[] = [];
  const ok = await streamGitPaths(cwd, ['rev-parse', '--show-toplevel', '--show-prefix'], (out) => { lines.push(...out.split('\n')); }, () => {});
  if (!ok || !lines[0]) return null;
  return { top: lines[0], prefix: lines[1] ?? '' };
}

/** Whether git ignores `cwd` itself. Inside an ignored folder ls-files lists no untracked file, so its empty answer means nothing. */
export function isIgnoredByGit(cwd: string): Promise<boolean> {
  return streamGitPaths(cwd, ['check-ignore', '-q', '.'], () => {}, () => {});
}

/**
 * Untracked folders that are git repos of their own (not submodules). ls-files lists each as one `dir/` entry and never
 * enters it, so the caller reports them rather than leaving their ADRs out in silence.
 */
export async function nestedRepoPaths(cwd: string): Promise<string[]> {
  const out: string[] = [];
  await lsUntracked(cwd, (rel) => { if (rel.endsWith('/')) out.push(rel.slice(0, -1)); });
  return out.sort();
}

function lsUntracked(cwd: string, onPath: (rel: string) => void): Promise<boolean> {
  return streamGitPaths(cwd, ['ls-files', '-z', '--others', '--exclude-standard'], onPath, () => {});
}

/**
 * The submodules declared in the work tree's `.gitmodules` that sit under `cwd`, relative to `cwd`. ls-files lists a
 * submodule as one entry and never enters it.
 */
export async function submodulePaths(tree: { top: string; prefix: string }): Promise<string[]> {
  const out: string[] = [];
  await streamGitPaths(tree.top, ['config', '-z', '--file', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'], (entry) => {
    // `-z` gives "key\nvalue" per entry; the value is relative to the top of the work tree.
    const value = entry.slice(entry.indexOf('\n') + 1);
    if (value && value.startsWith(tree.prefix)) out.push(value.slice(tree.prefix.length));
  }, () => {});
  return out.sort();
}
