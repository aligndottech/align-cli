/**
 * align-cli#764 item 5: on Windows, Claude Code cannot start the bare `align` a committed .mcp.json holds, and ranks
 * that file above the user's own entry. Whether that is so is read from the files, whoever wrote them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeBlockedByProjectFile, claudeLocalScopeCommand, claudeWindowsStep } from '../lib/claude-windows.js';

let repo: string;
let config: string;
beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-win-repo-'));
  config = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-win-config-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', config);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(config, { recursive: true, force: true });
});

const BARE = { command: 'align', args: ['mcp'] };
const WRAPPED = { command: 'cmd', args: ['/c', 'align', 'mcp'] };
const project = (entry: unknown, lead = '') => fs.writeFileSync(path.join(repo, '.mcp.json'), `${lead}${JSON.stringify({ mcpServers: { align: entry } })}`);
const claudeJson = (value: unknown, lead = '') => fs.writeFileSync(path.join(config, '.claude.json'), `${lead}${JSON.stringify(value)}`);

describe('claudeBlockedByProjectFile', () => {
  it('is true on Windows when the project file holds a bare align, whoever wrote it', () => {
    project(BARE);
    expect(claudeBlockedByProjectFile(repo, 'win32')).toBe(true);
  });

  it.each(['linux', 'darwin'])('is false on %s, which can start it', (platform) => {
    project(BARE);
    expect(claudeBlockedByProjectFile(repo, platform)).toBe(false);
  });

  it('is false with no project file, and with one Windows can start', () => {
    expect(claudeBlockedByProjectFile(repo, 'win32')).toBe(false);
    project(WRAPPED);
    expect(claudeBlockedByProjectFile(repo, 'win32')).toBe(false);
  });

  it('is false once a local-scope entry outranks the file, however Windows spelt the folder', () => {
    project(BARE);
    claudeJson({ projects: { [repo.replace(/\//g, '\\').toUpperCase()]: { mcpServers: { align: WRAPPED } } } });
    expect(claudeBlockedByProjectFile(repo, 'win32')).toBe(false);
  });

  it('finds the local-scope entry recorded against the repository root when run from a folder inside it', () => {
    fs.mkdirSync(path.join(repo, '.git'));
    const sub = path.join(repo, 'pkg');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, '.mcp.json'), JSON.stringify({ mcpServers: { align: BARE } }));
    expect(claudeBlockedByProjectFile(sub, 'win32')).toBe(true);
    claudeJson({ projects: { [fs.realpathSync(repo)]: { mcpServers: { align: WRAPPED } } } });
    expect(claudeBlockedByProjectFile(sub, 'win32')).toBe(false);
  });

  it('is still true when only the user-level entry is wrapped, because the project file ranks above it', () => {
    project(BARE);
    claudeJson({ mcpServers: { align: WRAPPED } });
    expect(claudeBlockedByProjectFile(repo, 'win32')).toBe(true);
  });

  it('reads both files when they start with a byte-order mark', () => {
    project(BARE, '\uFEFF');
    expect(claudeBlockedByProjectFile(repo, 'win32')).toBe(true);
    claudeJson({ projects: { [repo]: { mcpServers: { align: WRAPPED } } } }, '\uFEFF');
    expect(claudeBlockedByProjectFile(repo, 'win32')).toBe(false);
  });
});

describe('what Windows is told to run', () => {
  it('names the local scope, cmd /c, and the env unless it is prod', () => {
    expect(claudeLocalScopeCommand('prod')).toBe('claude mcp add --scope local align -- cmd /c align mcp');
    expect(claudeLocalScopeCommand('local')).toBe('claude mcp add --scope local align -- cmd /c align mcp --env local');
    expect(claudeWindowsStep('local')).toContain(claudeLocalScopeCommand('local'));
  });

  it('says to remove a bare local-scope entry first, because Claude Code will not add over one', () => {
    claudeJson({ projects: { [repo]: { mcpServers: { align: BARE } } } });
    const step = claudeWindowsStep('local', repo);
    expect(step).toContain(`claude mcp remove align --scope local, then: ${claudeLocalScopeCommand('local')}`);
  });

  it('says nothing about removing when there is no local-scope entry', () => {
    claudeJson({ mcpServers: { align: BARE } });
    expect(claudeWindowsStep('local', repo)).not.toContain('mcp remove');
  });

  it('refuses to put a name that is not shell-safe into the command', () => {
    expect(() => claudeLocalScopeCommand('a; rm -rf /' as never)).toThrow(/not a safe environment name/);
  });
});
