import { WINDOWS_SHELL_SOURCE } from '../../windows-shell.js';
import { HOOK_SECONDS } from './shared.js';

/** The first line of every file Align writes whole. A file without it is somebody else's, and is never replaced or removed. */
export const OWNED = '// Align tool-call check - managed by `align mcp`, do not edit.';

/**
 * The part both plugin files share: hand one call to `align` and read its one-line answer. Any failure at all, a missing align,
 * a crash, a slow answer or odd output, lets the call go ahead. It is said once, so a machine without align is not told on every call.
 *
 * It decides the platform when it runs, not when it is written, because these files can be copied between machines.
 */
export const askAlign = (app: string, targetArgs: readonly string[]): string => `${OWNED}
// Asks Align before a tool call such as a Linear or Jira write. If Align does not answer, the call goes ahead.
// Take it out with: align mcp --remove
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";

const WINDOWS = process.platform === "win32";
const ARGS = ${JSON.stringify(['check', '--tool-call', app, ...targetArgs])};

// On Windows, neither a cmd.exe nor an align.cmd lying in the project folder may run.
${WINDOWS_SHELL_SOURCE}
const BIN = WINDOWS ? windowsShell() : "align";

let told = false;
const broken = () => {
  if (told) return null;
  told = true;
  return { note: "Align: not checked (align did not run)." };
};

function askAlign(call) {
  return new Promise((resolve) => {
    try {
      const child = execFile(BIN, WINDOWS ? ["/c", "align", ...ARGS] : ARGS, { timeout: ${HOOK_SECONDS * 1000}, env: { ...process.env, NoDefaultCurrentDirectoryInExePath: "1" } }, (err, stdout) => {
        try {
          resolve(err ? broken() : !stdout.trim() ? null : JSON.parse(stdout.trim().split("\\n").pop()));
        } catch {
          resolve(broken());
        }
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(JSON.stringify(call));
    } catch {
      resolve(broken());
    }
  });
}

// What Align said, held until the result the agent will read comes back.
const notes = new Map();
const keep = (key, note) => {
  if (key && note) notes.set(key, [...new Set([...(notes.get(key) ?? []), note])]);
};
const take = (key) => {
  const held = notes.get(key);
  notes.delete(key);
  return held?.join("\\n");
};
`;
