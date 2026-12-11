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
    const decoder = new TextDecoder('utf-8', { fatal: true });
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

/** The submodule paths declared in `.gitmodules` at `cwd`, which ls-files lists as one entry and never enters. */
export async function submodulePaths(cwd: string): Promise<string[]> {
  const out: string[] = [];
  await streamGitPaths(cwd, ['config', '-z', '--file', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'], (entry) => {
    // `-z` gives "key\nvalue" per entry.
    const value = entry.slice(entry.indexOf('\n') + 1);
    if (value) out.push(value);
  }, () => {});
  return out.sort();
}
