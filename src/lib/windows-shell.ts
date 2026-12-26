import { realpathSync } from 'node:fs';
import path from 'node:path';

/**
 * cmd.exe by absolute path. Windows looks for a bare `cmd` in the current folder before PATH, so a cmd.exe in a cloned repository
 * would run instead.
 *
 * The folder is not read from SystemRoot or ComSpec: a project's own environment can reach the process that asks. Windows is asked
 * through a name only the system can set. If it gives no answer the usual place is used, and if nothing is there the start fails.
 */
const ASK_WINDOWS = '\\\\?\\GLOBALROOT\\SystemRoot\\System32';
const USUAL = 'C:\\Windows\\System32';

export function windowsShell(realpath: (p: string) => string = realpathSync.native): string {
  let folder = USUAL;
  try {
    const found = realpath(ASK_WINDOWS);
    if (/^[A-Za-z]:\\/.test(found)) folder = found;
  } catch {
    // The usual place.
  }
  return path.win32.join(folder, 'cmd.exe');
}

/** The same, for the plugin files Align writes: they run inside an agent and can import nothing of Align's. Needs `realpathSync` from node:fs. */
export const WINDOWS_SHELL_SOURCE = `const windowsShell = () => {
  let folder = ${JSON.stringify(USUAL)};
  try {
    const found = realpathSync.native(${JSON.stringify(ASK_WINDOWS)});
    if (/^[A-Za-z]:\\\\/.test(found)) folder = found;
  } catch {}
  return folder + "\\\\cmd.exe";
};`;
