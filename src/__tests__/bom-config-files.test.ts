/**
 * align-cli#764 item 2: Windows PowerShell 5.1 saves UTF-8 with a byte-order mark, and JSON.parse
 * refuses it. Every JSON file a person can own or hand-edit must read the same with one. One case
 * per reader: a control per member, never in a lump.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { previewClient } from '../lib/agent-connect/preview.js';
import { dependencyIntentQuery } from '../lib/agent/dependency-intent.js';
import { folderTrust } from '../lib/agent/trusted-folder.js';
import { setupAgentAlignment } from '../lib/agent-rules.js';
import { createConfigStore } from '../lib/config.js';
import { readAdrGuardExport } from '../lib/fetchers/adr-guard.js';
import { readMirsadFile } from '../lib/fetchers/mirsad.js';
import { readNightshift } from '../lib/fetchers/nightshift.js';
import { readAmpState } from '../lib/launch/amp-state.js';
import { readAuggieState } from '../lib/launch/auggie-state.js';
import { configWriteWouldChange } from '../lib/launch/config-writes.js';
import { readCursorState } from '../lib/launch/cursor-state.js';
import { readOpenCodeState } from '../lib/launch/opencode-state.js';
import { readPiState } from '../lib/launch/pi-state.js';
import { readProjectState } from '../lib/launch/project-state.js';
import { parseJsonc, parseJsoncTrailingCommas } from '../lib/launch/strict-entry.js';
import { alignServerEntry, type EditorTarget, hasAlignEntry, projectMcpAgents, removeMcpConfig, writeMcpConfig } from '../lib/mcp-setup.js';
import { safeWriteJson, setWriteRecorder, undoWrittenConfigs, type WrittenConfig } from '../lib/safe-config-write.js';
import { locateMemoryDirs } from '../lib/sessions/memory-files.js';
import { isAlignSetUp } from '../lib/setup-state.js';
import { APPS } from '../lib/tool-calls/apps/index.js';
import { hasHook, installHook, removeHook } from '../lib/tool-calls/install.js';
import { writeUserHooks } from '../lib/user-hooks.js';

const BOM = '\uFEFF';
let home = '';
let repo = '';
let manifest: Record<string, WrittenConfig> = {};

const put = (file: string, value: unknown): string => {
  mkdirSync(path.dirname(file), { recursive: true });
  const text = BOM + (typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  writeFileSync(file, text, 'utf8');
  return text;
};
const read = (file: string): string => readFileSync(file, 'utf8');
const json = (file: string): Record<string, never> => JSON.parse(read(file)) as Record<string, never>;
const LOCAL_SERVER = { command: 'align', args: ['mcp', '--env', 'local'] };

beforeEach(() => {
  manifest = {};
  setWriteRecorder((file, entry) => { manifest[file] = entry; }, (file) => manifest[file]);
  home = mkdtempSync(path.join(tmpdir(), 'align-bom-home-'));
  repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'align-bom-repo-')));
  mkdirSync(path.join(repo, '.git'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'APPDATA', 'LOCALAPPDATA', 'CLAUDE_CONFIG_DIR', 'ALIGN_ENV', 'ALIGN_TOKEN']) vi.stubEnv(k, undefined);
});
afterEach(() => {
  setWriteRecorder(undefined);
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

const claude = (): EditorTarget => ({ name: 'Claude Code', configPath: path.join(home, '.claude.json'), format: 'mcpServers' });

describe('an agent config saved with a byte-order mark', () => {
  it('is wired without losing what it holds, and is written back without the mark', () => {
    put(claude().configPath, { theme: 'dark', mcpServers: { other: { command: 'o' } } });
    expect(writeMcpConfig(claude(), 'local')).toEqual([claude().configPath]);
    expect(read(claude().configPath).startsWith(BOM)).toBe(false);
    expect(json(claude().configPath)).toMatchObject({ theme: 'dark', mcpServers: { other: {}, align: {} } });
  });

  it('is seen as wired, and `align mcp --remove` takes the entry out', () => {
    put(claude().configPath, { mcpServers: { align: LOCAL_SERVER, other: { command: 'o' } } });
    expect(hasAlignEntry(claude())).toBe(true);
    expect(removeMcpConfig(claude())).toBe(true);
    expect(json(claude().configPath)).toEqual({ mcpServers: { other: { command: 'o' } } });
  });

  it('is not rewritten just to drop the mark', () => {
    const file = path.join(repo, 'a.json');
    const before = put(file, { a: 1 });
    expect(safeWriteJson(file, (c) => c)).toBe('unchanged');
    expect(read(file)).toBe(before);
  });

  it('gets its mark back from undo, byte for byte', () => {
    const file = path.join(repo, 'b.json');
    const before = put(file, { a: 1 });
    expect(safeWriteJson(file, (c) => ({ ...c, align: true }))).toBe('written');
    undoWrittenConfigs(manifest);
    expect(read(file)).toBe(before);
  });

  it('lets undo take out only align\'s entry when an editor added the mark afterwards', () => {
    const file = path.join(repo, 'c.json');
    writeFileSync(file, JSON.stringify({ a: 1 }, null, 2));
    safeWriteJson(file, (c) => ({ ...c, align: true }));
    put(file, { a: 2, align: true });
    const report = undoWrittenConfigs(manifest);
    expect(report.skipped).toEqual([]);
    expect(json(file)).toEqual({ a: 2 });
  });

  it('previews `connect agents` on an entry that is already right', () => {
    const entry = alignServerEntry('mcpServers', 'prod-agent');
    put(claude().configPath, { mcpServers: { align: entry } });
    expect(previewClient(claude(), 'prod-agent')).toMatchObject({ ok: true });
  });

  it('is read for the project server list', () => {
    put(path.join(repo, '.mcp.json'), { mcpServers: { align: LOCAL_SERVER } });
    expect(projectMcpAgents(repo)).toEqual(['Claude Code']);
  });

  it('takes the advisory hook in the Copilot hook file', () => {
    const hooks = { host: 'copilot' as const, path: path.join(home, '.copilot', 'hooks', 'align.json') };
    put(hooks.path, { version: 1, hooks: {} });
    expect(writeUserHooks(hooks, 'local')).toBe(true);
    expect(read(hooks.path)).toContain('align check --advisory');
  });

  it.each(APPS.filter((a) => a.hook.kind === 'json').map((a) => [a.capabilities.id, a] as const))('keeps the tool-call hook readable and removable: %s', (_id, app) => {
    const machine = { home, env: {} };
    const file = app.hook.path(machine);
    put(file, {});
    expect(installHook(app, machine, { host: 'api.align.tech', env: 'prod' })).toBe('written');
    put(file, json(file));
    expect(hasHook(app, machine)).toBe(true);
    expect(removeHook(app, machine)).toBe(true);
    expect(hasHook(app, machine)).toBe(false);
  });

  it('keeps the team destination from the shared .mcp.json in an agent\'s own project file', () => {
    put(path.join(repo, '.mcp.json'), { mcpServers: { align: { command: 'align', args: ['mcp', '--env', 'prod'] } } });
    setupAgentAlignment({ cwd: repo, env: 'local', agent: 'pi', onForeign: () => undefined });
    expect(json(path.join(repo, '.pi', 'mcp.json'))).toMatchObject({ mcpServers: { align: { args: ['mcp', '--env', 'prod'] } } });
  });
});

describe('what an agent already has, read from files with a byte-order mark', () => {
  const opts = { localIsDefault: false };

  it('Claude Code', () => {
    put(path.join(repo, '.mcp.json'), { mcpServers: { align: LOCAL_SERVER } });
    expect(readProjectState(repo, home, opts).projectHasMcp).toBe(true);
  });

  it('Cursor', () => {
    put(path.join(repo, '.cursor', 'mcp.json'), { mcpServers: { align: LOCAL_SERVER } });
    expect(readCursorState(repo, home, opts).projectHasMcp).toBe(true);
  });

  it('pi', () => {
    put(path.join(home, '.pi', 'agent', 'mcp.json'), { mcpServers: { align: LOCAL_SERVER } });
    expect(readPiState(repo, home, opts).projectHasMcp).toBe(true);
  });

  it('OpenCode', () => {
    put(path.join(repo, 'opencode.json'), { mcp: { align: { type: 'local', command: ['align', 'mcp', '--env', 'local'] } } });
    expect(readOpenCodeState(repo, home, opts).projectHasMcp).toBe(true);
  });

  it('Amp: present, and not mistaken for a commented file that must not be rewritten', () => {
    put(path.join(home, '.config', 'amp', 'settings.json'), { 'amp.mcpServers': { align: LOCAL_SERVER } });
    expect(readAmpState(repo, home, opts, {}, 'linux', [])).toMatchObject({ present: true, commented: false });
  });

  it('Auggie: present, and not mistaken for a commented file', () => {
    put(path.join(home, '.augment', 'settings.json'), { mcpServers: { align: LOCAL_SERVER } });
    expect(readAuggieState(repo, home, opts, {}, 'linux', [])).toMatchObject({ present: true, commented: false });
  });

  it('the JSONC readers', () => {
    expect(parseJsonc(`${BOM}{"a":1} // note`)).toEqual({ a: 1 });
    expect(parseJsoncTrailingCommas(`${BOM}{"a":1,}`)).toEqual({ a: 1 });
  });

  it('the launcher does not ask to change a config that already has the entry', () => {
    const file = path.join(repo, 'w.json');
    put(file, { mcpServers: { align: LOCAL_SERVER } });
    expect(configWriteWouldChange({ kind: 'json-mcp-entry', file, topKey: 'mcpServers', name: 'align', entry: LOCAL_SERVER })).toBe(false);
  });
});

describe('other hand-edited JSON with a byte-order mark', () => {
  it('a folder Claude Code trusts', () => {
    put(path.join(home, '.claude.json'), { projects: { [repo]: { hasTrustDialogAccepted: true } } });
    expect(folderTrust(repo, { home, env: {}, platform: process.platform, alignDir: path.join(home, '.align') })).toMatchObject({ by: 'Claude Code' });
  });

  it('package.json, for the new-dependency check', () => {
    put(path.join(repo, 'package.json'), { name: 'x', dependencies: {} });
    expect(dependencyIntentQuery({ file_path: 'a.ts', content: "import pad from 'left-pad';\n" }, repo)).toContain('left-pad');
  });

  it('the memory folder setting', () => {
    const memory = path.join(home, 'memory');
    put(path.join(home, '.claude', 'settings.json'), { autoMemoryDirectory: memory });
    expect(locateMemoryDirs(repo)).toEqual([memory]);
  });

  it('an ADR Guard export', async () => {
    const file = path.join(repo, 'r.json');
    put(file, { schemaVersion: '1.0', relationships: [] });
    await expect(readAdrGuardExport(file)).resolves.toMatchObject({ replacements: [] });
  });

  it('a MIRSAD export', async () => {
    const file = path.join(repo, 'm.json');
    put(file, [{ id: 1, title: 'Use Postgres', description: 'd', status: 'accepted', made_by: 'o', made_at: '2026-11-16 17:14' }]);
    await expect(readMirsadFile(file)).resolves.toMatchObject({ skipped: 0 });
  });

  it('nightshift rules', async () => {
    put(path.join(repo, '.nightshift', 'rules.json'), { archive: { root: 'history', layout: 'date' } });
    const filed = path.join(repo, '.nightshift', 'history', '2026-01-02', 'parking-lot.md');
    mkdirSync(path.dirname(filed), { recursive: true });
    writeFileSync(filed, '# Parking Lot\n\n---\n\n- Bump Node? · moved to 22 · 20 is ending\n');
    // An archived copy's open entry is history: it counts only if the archive folder was not recognised.
    expect((await readNightshift(repo)).open).toBe(0);
  });

  it('Align\'s own config.json, read before and by the config store', () => {
    put(path.join(home, '.align', 'config.json'), { environments: { local: { mode: 'local-embedded' } }, defaultEnv: 'local' });
    expect(isAlignSetUp(repo)).toBe(true);
    expect(createConfigStore().getEnvironment('local').mode).toBe('local-embedded');
  });
});
