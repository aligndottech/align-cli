/**
 * Claude Code on Windows and the committed .mcp.json (#764). That file holds a bare `align`, so one file works for the
 * whole team, and Windows cannot spawn it. Claude Code takes a local-scope entry first, then the project file, then the
 * user entry, so only a local-scope entry gets past it. Whether a folder is in that state is read from the files, since
 * a teammate's file blocks Claude Code just as much as one written in this run.
 */
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { repoRoot } from './agent/trusted-folder.js';
import { stripBom } from './bom.js';
import type { EnvName } from './config.js';
import { envFlag } from './destination-name.js';

/** Claude Code's own command for a local-scope entry, run in the project folder. */
export function claudeLocalScopeCommand(envName: EnvName): string {
  return `claude mcp add --scope local align -- cmd /c align mcp${envFlag(envName)}`;
}

/** What a person in a blocked folder is told. The one writer of these words. */
export function claudeWindowsStep(envName: EnvName, cwd: string = process.cwd()): string {
  // `claude mcp add` refuses a name the local scope already holds.
  const remove = localScopeEntry(cwd)?.command === 'align' ? 'claude mcp remove align --scope local, then: ' : '';
  return (
    "Claude Code needs one more step on Windows. This project's .mcp.json starts a bare `align`, which Windows " +
    'cannot start, and Claude Code uses that file ahead of your user config. Unless you have done it already, ' +
    `run this once in this folder: ${remove}${claudeLocalScopeCommand(envName)}`
  );
}

type Servers = { mcpServers?: { align?: { command?: unknown } } };

function readJson<T>(file: string): T | undefined {
  try { return JSON.parse(stripBom(readFileSync(file, 'utf8'))) as T; } catch { return undefined; }
}

/** One spelling for a folder: Claude Code may record it with either separator, and Windows ignores case. */
const folderKey = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** The align entry Claude Code keeps for this folder or its repository root (`claude mcp add --scope local`). */
function localScopeEntry(cwd: string): { command?: unknown } | undefined {
  const dir = process.env['CLAUDE_CONFIG_DIR'] || os.homedir();
  const projects = readJson<{ projects?: Record<string, Servers> }>(path.join(dir, '.claude.json'))?.projects ?? {};
  const wanted = new Set([cwd, repoRoot(cwd)].map(folderKey));
  return Object.entries(projects).find(([key, v]) => wanted.has(folderKey(key)) && v?.mcpServers?.align)?.[1].mcpServers?.align;
}

/** True when Claude Code in `cwd` would try to start a bare `align` on Windows. */
export function claudeBlockedByProjectFile(cwd: string = process.cwd(), platform: string = process.platform): boolean {
  if (platform !== 'win32') return false;
  const project = readJson<Servers>(path.join(cwd, '.mcp.json'))?.mcpServers?.align;
  if (!project) return false;
  return (localScopeEntry(cwd) ?? project).command === 'align';
}
