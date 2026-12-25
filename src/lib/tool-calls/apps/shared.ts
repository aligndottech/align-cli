import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Machine } from '../types.js';

/** The date the vendors' hook pages were read for these records. */
export const READ_ON = '2026-12-24';

/** Align's own limit, in seconds, after which an app stops waiting for the hook. The question itself gives up after one second. */
export const HOOK_SECONDS = 3;

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** A folder an environment variable can move, else its usual place under the home folder. */
export const dirFrom = (m: Machine, variable: string, ...usual: string[]): string => {
  const set = m.env[variable];
  return set && path.isAbsolute(set) ? set : path.join(m.home, ...usual);
};

/** The folder and those above it, to the top of its git repository. An agent that moved into a subfolder still uses the project's files. */
export function foldersUp(m: Machine, cwd: string | undefined): string[] {
  const out: string[] = [];
  for (let dir = cwd; dir && dir !== m.home && out.length < 20; dir = path.dirname(dir)) {
    out.push(dir);
    if (existsSync(path.join(dir, '.git'))) return out;
    if (path.dirname(dir) === dir) break;
  }
  // Not in a repository: only the folder itself is the project.
  return out.slice(0, 1);
}

/** `mcp__<server>__<tool>`, the name several apps give an MCP tool. */
export function splitMcpName(name: string, servers: () => string[]): { server: string; tool: string } | null {
  if (!name.startsWith('mcp__')) return null;
  return splitAfterServer(name.slice(5), '__', servers);
}

/** `<server><separator><tool>`. The configured names decide where the server ends, because either half can hold the separator. */
export function splitAfterServer(name: string, separator: string, servers: () => string[]): { server: string; tool: string } | null {
  const known = servers().filter((s) => name.startsWith(`${s}${separator}`)).sort((a, b) => b.length - a.length)[0];
  const at = known !== undefined ? known.length : name.indexOf(separator);
  if (at <= 0 || at + separator.length >= name.length) return null;
  return { server: name.slice(0, at), tool: name.slice(at + separator.length) };
}
