import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseToml } from 'smol-toml';
import { detectEditors, type EditorTarget, writeMcpConfig } from '../mcp-setup.js';
import { previewClient } from '../agent-connect/preview.js';
import { safeWriteText, setWriteRecorder, withoutWriteRecorder } from '../safe-config-write.js';

const isWin = process.platform === 'win32';
let home: string;
let realHome: string | undefined;
let realProfile: string | undefined;
let realPi: string | undefined;
let realXdg: string | undefined;

beforeEach(() => {
  realHome = process.env['HOME'];
  realProfile = process.env['USERPROFILE'];
  realPi = process.env['PI_CODING_AGENT_DIR'];
  realXdg = process.env['XDG_CONFIG_HOME'];
  // Both name a config location that would otherwise win over HOME, so no write can leave the temp folder.
  delete process.env['PI_CODING_AGENT_DIR'];
  delete process.env['XDG_CONFIG_HOME'];
  home = mkdtempSync(path.join(os.tmpdir(), 'align-preview-home-'));
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
});
afterEach(() => {
  setWriteRecorder(undefined);
  if (realHome === undefined) delete process.env['HOME']; else process.env['HOME'] = realHome;
  if (realProfile === undefined) delete process.env['USERPROFILE']; else process.env['USERPROFILE'] = realProfile;
  if (realPi === undefined) delete process.env['PI_CODING_AGENT_DIR']; else process.env['PI_CODING_AGENT_DIR'] = realPi;
  if (realXdg === undefined) delete process.env['XDG_CONFIG_HOME']; else process.env['XDG_CONFIG_HOME'] = realXdg;
  rmSync(home, { recursive: true, force: true });
});

/** Every supported agent with its real config path under the temp home, installed or not. */
const everyClient = (): EditorTarget[] => detectEditors(() => true);
const client = (name: string): EditorTarget => everyClient().find((t) => t.name === name)!;
const put = (file: string, text: string) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text, 'utf8'); };
const tree = (dir: string): string[] => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort();

/** Unrelated settings under every top-level key any format uses, so none can be lost unnoticed. */
const UNRELATED_JSON = {
  theme: 'dark',
  nested: { keep: [1, 2, 3] },
  mcpServers: { other: { command: 'other-mcp', args: ['--x'] } },
  servers: { other: { type: 'stdio', command: 'other-mcp' } },
  context_servers: { other: { source: 'custom', command: 'other-mcp' } },
  mcp: { other: { type: 'local', command: ['other-mcp'] } },
};

describe('previewClient: what the real writer would do, shown without doing it', () => {
  // Names only: paths are read inside each test, after beforeEach has pointed HOME at a fresh folder.
  it.each(everyClient().filter((t) => t.format !== 'codex').map((t) => t.name))(
    '%s: adds one align entry, keeps every unrelated setting, points it at the named destination, and writes no token',
    (name) => {
      const target = client(name);
      put(target.configPath, JSON.stringify(UNRELATED_JSON, null, 2));
      const out = previewClient(target, 'prod-agent');
      if (!out.ok) throw new Error(out.reason);
      const file = out.files[0]!;
      const after = JSON.parse(file.after!) as Record<string, Record<string, unknown>>;
      const holders = Object.entries(after).filter(([, v]) => typeof v === 'object' && v !== null && 'align' in v);
      expect(holders.map(([k]) => k)).toHaveLength(1);
      const [topKey, servers] = holders[0]!;
      const { align, ...rest } = servers as Record<string, unknown>;
      expect(JSON.stringify(align)).toContain('prod-agent');
      expect(JSON.stringify(align)).not.toMatch(/algt|token/i);
      // Everything that was there is still there, byte for byte in value.
      expect({ ...after, [topKey!]: rest }).toEqual(UNRELATED_JSON);
      expect(file.changed).toBe(true);
      expect(file.diff).toContain('+');
    },
  );

  it('Codex: appends one managed block and leaves every other table and line as it was', () => {
    const codex = client('Codex');
    const seed = 'model = "gpt-x"\n\n[mcp_servers.other]\ncommand = "o"\n';
    put(codex.configPath, seed);
    const out = previewClient(codex, 'prod-agent');
    if (!out.ok) throw new Error(out.reason);
    const after = out.files[0]!.after!;
    expect(after.startsWith(seed.trimEnd())).toBe(true);
    const parsed = parseToml(after) as { model: string; mcp_servers: Record<string, { args?: string[] }> };
    expect(parsed.model).toBe('gpt-x');
    expect(parsed.mcp_servers['other']).toEqual({ command: 'o' });
    expect(parsed.mcp_servers['align']!.args).toContain('prod-agent');
  });

  it.each(['Cursor', 'Codex', 'Copilot CLI'])('%s: previews its hook file too, and keeps the hooks that are not ours', (name) => {
    const target = client(name);
    put(target.hooks!.path, JSON.stringify({ userKey: true, hooks: { SomethingElse: [{ command: 'echo mine' }] } }, null, 2));
    const out = previewClient(target, 'prod-agent');
    if (!out.ok) throw new Error(out.reason);
    expect(out.files.map((f) => f.path)).toEqual([target.configPath, target.hooks!.path]);
    const hook = out.files[1]!;
    expect(hook.changed).toBe(true);
    expect(hook.after).toContain('echo mine');
    expect(hook.after).toContain('"userKey": true');
    expect(hook.after).toContain('align check --advisory');
    expect(hook.after).toContain('prod-agent');
  });

  it('touches nothing real: the files and the folder around them are byte-identical, and the write ledger is not called', () => {
    const cursor = client('Cursor');
    put(cursor.configPath, JSON.stringify(UNRELATED_JSON));
    put(cursor.hooks!.path, '{"version":1,"hooks":{}}');
    const recorded = vi.fn();
    setWriteRecorder(recorded);
    const snapshot = (): Record<string, string> => Object.fromEntries(tree(home).map((f) => [f, readFileSync(f, 'utf8')]));
    const before = snapshot();
    const out = previewClient(cursor, 'prod-agent');
    expect(out.ok).toBe(true);
    expect(snapshot()).toEqual(before);
    expect(recorded).not.toHaveBeenCalled();
  });

  it('puts the write ledger back after a preview, including one that throws', () => {
    const recorded = vi.fn();
    setWriteRecorder(recorded);
    const file = path.join(home, 'x', 'f.txt');
    withoutWriteRecorder(() => safeWriteText(file, () => 'a'));
    expect(recorded).not.toHaveBeenCalled();
    expect(() => withoutWriteRecorder(() => { throw new Error('boom'); })).toThrow('boom');
    safeWriteText(file, () => 'b');
    expect(recorded).toHaveBeenCalledOnce();
  });

  it('is idempotent: after the entry is written, a second preview has nothing to change', () => {
    const claude = client('Claude Code');
    put(claude.configPath, JSON.stringify(UNRELATED_JSON, null, 2));
    writeMcpConfig(claude, 'prod-agent');
    const again = previewClient(claude, 'prod-agent');
    if (!again.ok) throw new Error(again.reason);
    expect(again.files[0]!.changed).toBe(false);
    expect(again.files[0]!.diff).toBeNull();
    expect(again.replacesExisting).toBe(false);
  });

  it('says so when it would replace an align entry that points somewhere else, and shows the old one in the diff', () => {
    const claude = client('Claude Code');
    put(claude.configPath, JSON.stringify({ mcpServers: { align: { command: 'align', args: ['mcp', '--env', 'acme'] } } }, null, 2));
    const out = previewClient(claude, 'prod-agent');
    if (!out.ok) throw new Error(out.reason);
    expect(out.replacesExisting).toBe(true);
    expect(out.files[0]!.diff).toContain('-        "acme"');
    expect(out.files[0]!.diff).toContain('+        "prod-agent"');
  });

  it('refuses a config it cannot parse and names the real file, not the scratch copy', () => {
    const claude = client('Claude Code');
    put(claude.configPath, '{ "mcpServers": ');
    const out = previewClient(claude, 'prod-agent');
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.reason).toContain(claude.configPath);
    expect(out.reason).not.toContain('align-connect-preview');
    expect(readFileSync(claude.configPath, 'utf8')).toBe('{ "mcpServers": ');
  });

  it.skipIf(isWin)('refuses a config that is a symbolic link, because the real writer would write through it', () => {
    const claude = client('Claude Code');
    const target = path.join(home, 'dotfiles', 'claude.json');
    put(target, '{}');
    symlinkSync(target, claude.configPath);
    const out = previewClient(claude, 'prod-agent');
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toContain('symbolic link');
  });

  it('refuses a Codex file whose hand-written [mcp_servers.align] table would end up beside Align\'s block, which is invalid TOML', () => {
    const codex = client('Codex');
    put(codex.configPath, 'model = "x"\n\n[mcp_servers.align]\ncommand = "mine"\n');
    const out = previewClient(codex, 'prod-agent');
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.reason).toContain(codex.configPath);
      expect(out.reason).toContain('not valid TOML');
    }
  });

  it('refuses a JSON file whose servers key is not an object, where the writer would drop the entry and still report success', () => {
    const claude = client('Claude Code');
    put(claude.configPath, JSON.stringify({ mcpServers: [] }));
    const out = previewClient(claude, 'prod-agent');
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toContain('"mcpServers" is not an object');
  });

  it('refuses a hook file whose root is an array: the writer would serialise it back as [] and install nothing', () => {
    const copilot = client('Copilot CLI');
    put(copilot.hooks!.path, '[]');
    const out = previewClient(copilot, 'prod-agent');
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toContain('hooks object');
  });

  it('can preview against an empty file, for the manual instructions of an agent that is not installed', () => {
    const zed = client('Zed');
    const out = previewClient(zed, 'prod-agent', { emptyBefore: true });
    if (!out.ok) throw new Error(out.reason);
    expect(JSON.parse(out.files[0]!.after!)).toEqual({ context_servers: { align: expect.objectContaining({ source: 'custom' }) } });
    expect(out.files[0]!.before).toBeNull();
  });
});
