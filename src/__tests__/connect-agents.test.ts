import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as McpSetup from '../lib/mcp-setup.js';

const detectEditors = vi.hoisted(() => vi.fn());
const writeMcpConfig = vi.hoisted(() => vi.fn());
// alignServerEntry is the REAL one: the hand-over message below is built from it,
// and a stub would make the platform assertions at the bottom of this file about the stub.
vi.mock('../lib/mcp-setup.js', async (importOriginal) => ({
  ...(await importOriginal<typeof McpSetup>()),
  detectEditors,
  writeMcpConfig,
}));

const confirm = vi.hoisted(() => vi.fn());
const multiselect = vi.hoisted(() => vi.fn());
const logged: string[] = [];
const warnings: string[] = [];
vi.mock('@clack/prompts', () => ({
  confirm,
  multiselect,
  isCancel: vi.fn().mockReturnValue(false),
  log: {
    info: (m: string) => logged.push(m),
    success: (m: string) => logged.push(m),
    warn: (m: string) => { logged.push(m); warnings.push(m); },
  },
}));

import { connectDetectedAgents } from '../commands/connect-agents.js';
import { agentConnectedLine } from '../lib/next-step.js';
import { restorePlatform, setPlatform } from './helpers/platform.js';
import { inRepoWithCommittedMcpJson } from './helpers/committed-mcp-json.js';

const CLAUDE = { name: 'Claude Desktop', configPath: '/home/d/.config/Claude/x.json', format: 'mcpServers' };
const CURSOR = { name: 'Cursor', configPath: '/home/d/.cursor/mcp.json', format: 'mcpServers' };

/**
 * Each agent's config is user-wide, so writing it needs a person's yes. Setup gets that yes
 * itself (the file list, then Continue?) and passes `approved`; most cases below are that path.
 * Any other caller gets one checklist, every agent ticked, each row naming its files.
 * Disclosure and a real undo are asserted either way.
 */
describe('connectDetectedAgents without a prior yes', () => {
  beforeEach(() => {
    logged.length = 0;
    detectEditors.mockReset();
    writeMcpConfig.mockReset().mockImplementation((t: { configPath: string }) => [t.configPath]);
    confirm.mockReset();
    multiselect.mockReset();
  });

  it('shows one checklist with every agent ticked, each naming its files; Enter connects them all', async () => {
    const CODEX = { ...CURSOR, name: 'Codex', configPath: '/home/d/.codex/config.toml', hooks: { path: '/home/d/.codex/hooks.json' } };
    detectEditors.mockReturnValue([CLAUDE, CODEX]);
    multiselect.mockImplementationOnce(async (o: { initialValues: string[] }) => o.initialValues);
    const r = await connectDetectedAgents('local', { interactive: true });
    expect(multiselect).toHaveBeenCalledOnce();
    const q = multiselect.mock.calls[0]![0] as { initialValues: string[]; message: string; options: { value: string; hint: string }[] };
    expect(q.initialValues).toEqual(['Claude Desktop', 'Codex']);
    expect(q.message).toContain('every project');
    expect(q.options.find((o) => o.value === 'Codex')!.hint).toContain('/home/d/.codex/hooks.json');
    expect(q.options.find((o) => o.value === 'Claude Desktop')!.hint).toContain(CLAUDE.configPath);
    expect(confirm).not.toHaveBeenCalled();
    expect(r).toEqual({ detected: 2, connected: 2, wired: ['Claude Desktop', 'Codex'] });
  });

  it('tells the user to approve the Codex hook once, only when the Codex hook file was written', async () => {
    const CODEX = { name: 'Codex', configPath: '/home/d/.codex/config.toml', format: 'codex', hooks: { host: 'codex', path: '/home/d/.codex/hooks.json' } };
    const CURSOR_HOOKED = { ...CURSOR, hooks: { host: 'cursor', path: '/home/d/.cursor/hooks.json' } };
    detectEditors.mockReturnValue([CODEX, CURSOR_HOOKED]);
    writeMcpConfig.mockImplementation((t: { configPath: string; hooks: { path: string } }) => [t.configPath, t.hooks.path]);
    multiselect.mockImplementationOnce(async (o: { initialValues: string[] }) => o.initialValues);
    await connectDetectedAgents('local', { interactive: true });
    expect(logged.filter((l) => l.includes('approve the Align hook'))).toHaveLength(1);
  });

  it('prints no Codex trust line when the Codex hook file was not written', async () => {
    const CODEX = { name: 'Codex', configPath: '/home/d/.codex/config.toml', format: 'codex', hooks: { host: 'codex', path: '/home/d/.codex/hooks.json' } };
    detectEditors.mockReturnValue([CODEX]);
    writeMcpConfig.mockImplementation((t: { configPath: string }) => [t.configPath]);
    multiselect.mockImplementationOnce(async (o: { initialValues: string[] }) => o.initialValues);
    await connectDetectedAgents('local', { interactive: true });
    expect(logged.some((l) => l.includes('approve the Align hook'))).toBe(false);
  });

  it('an unticked agent is left alone and said so; the rest are written', async () => {
    detectEditors.mockReturnValue([CLAUDE, CURSOR]);
    multiselect.mockResolvedValueOnce(['Cursor']);
    const r = await connectDetectedAgents('local', { interactive: true });
    expect(writeMcpConfig).toHaveBeenCalledTimes(1);
    expect(writeMcpConfig.mock.calls[0]![0]).toBe(CURSOR);
    expect(r).toEqual({ detected: 2, connected: 1, wired: ['Cursor'] });
    expect(logged).toContain('Left Claude Desktop alone.');
  });

  it('Ctrl-C writes nothing', async () => {
    const { isCancel } = await import('@clack/prompts');
    const CANCEL = Symbol('cancel');
    vi.mocked(isCancel).mockImplementation((v) => v === CANCEL);
    try {
      detectEditors.mockReturnValue([CLAUDE, CURSOR]);
      multiselect.mockResolvedValueOnce(CANCEL);
      const r = await connectDetectedAgents('local', { interactive: true });
      expect(writeMcpConfig).not.toHaveBeenCalled();
      expect(r.wired).toEqual([]);
    } finally { vi.mocked(isCancel).mockReturnValue(false); }
  });

  it('with no terminal writes nothing, asks nothing, and says how to connect one', async () => {
    detectEditors.mockReturnValue([CLAUDE, CURSOR]);
    const r = await connectDetectedAgents('local', { interactive: false });
    expect(multiselect).not.toHaveBeenCalled();
    expect(writeMcpConfig).not.toHaveBeenCalled();
    expect(r).toEqual({ detected: 2, connected: 0, wired: [] });
    expect(logged.join('\n')).toContain('align mcp --setup --env local');
  });

  it('approved by the caller: no question, every agent written', async () => {
    detectEditors.mockReturnValue([CLAUDE, CURSOR]);
    const r = await connectDetectedAgents('local', { interactive: false, approved: true });
    expect(multiselect).not.toHaveBeenCalled();
    expect(r.wired).toEqual(['Claude Desktop', 'Cursor']);
  });
});

describe('connectDetectedAgents', () => {
  beforeEach(() => {
    logged.length = 0;
    warnings.length = 0;
    detectEditors.mockReset();
    // The writer reports the files it touched - the MCP config, plus the
    // user-level hook file on the hosts that have one.
    writeMcpConfig.mockReset().mockImplementation((t: { configPath: string }) => [t.configPath]);
    confirm.mockReset();
  });

  it('wires every detected agent without asking again once the caller has approved', async () => {
    detectEditors.mockReturnValue([CLAUDE, CURSOR]);
    const r = await connectDetectedAgents('local', { approved: true });
    expect(confirm).not.toHaveBeenCalled();
    expect(writeMcpConfig).toHaveBeenCalledTimes(2);
    expect(r).toEqual({ detected: 2, connected: 2, wired: ['Claude Desktop', 'Cursor'] });
  });

  it('threads the env, or a local user\'s agent reads the cloud graph', async () => {
    detectEditors.mockReturnValue([CLAUDE]);
    await connectDetectedAgents('local', { approved: true });
    expect(writeMcpConfig).toHaveBeenCalledWith(CLAUDE, 'local', expect.any(Function), expect.any(Function));
  });

  it('passes undefined for prod, so the agent gets the default env', async () => {
    detectEditors.mockReturnValue([CLAUDE]);
    await connectDetectedAgents('prod', { approved: true });
    expect(writeMcpConfig).toHaveBeenCalledWith(CLAUDE, undefined, expect.any(Function), expect.any(Function));
  });

  describe('an existing align entry is never overwritten by the local wiring', () => {
    const skipClaude = () =>
      writeMcpConfig.mockImplementation((t: { configPath: string }, _env: string, onForeign: (f: string) => void) => {
        if (t === CLAUDE) { onForeign(t.configPath); return []; }
        return [t.configPath];
      });

    const NAMES = ['Claude Code', 'VS Code', 'Codex', 'pi', 'Gemini CLI'];
    const five = NAMES.map((name) => ({ name, configPath: `/home/d/.cfg/${name.replace(/ /g, '')}.json`, format: 'mcpServers' }));
    const skipAll = () =>
      writeMcpConfig.mockImplementation((t: { configPath: string }, _env: string, onForeign: (f: string) => void) => {
        onForeign(t.configPath);
        return [];
      });
    const keptLines = () => logged.filter((m) => m.startsWith('Kept your existing Align connection'));

    it('prints ONE calm info line for five skips, naming agents and no files or warnings', async () => {
      detectEditors.mockReturnValue(five);
      skipAll();
      await connectDetectedAgents('local', { approved: true });
      expect(keptLines()).toEqual([
        'Kept your existing Align connection in 5 agents (Claude Code, VS Code, Codex, pi, Gemini CLI). Agents opened with `align` also get the local graph.',
      ]);
      expect(warnings).toEqual([]);
      expect(logged.join('\n')).not.toContain('/home/d/.cfg');
      expect(logged.join('\n')).not.toContain('align mcp --setup --env local');
    });

    it('is singular for one skip', async () => {
      detectEditors.mockReturnValue([CLAUDE, CURSOR]);
      skipClaude();
      await connectDetectedAgents('local', { approved: true });
      expect(keptLines()).toEqual([
        'Kept your existing Align connection in Claude Desktop. Agents opened with `align` also get the local graph.',
      ]);
      expect(warnings).toEqual([]);
    });

    it('counts an agent once when both its config and its hook file are skipped', async () => {
      detectEditors.mockReturnValue([CLAUDE]);
      writeMcpConfig.mockImplementation((t: { configPath: string }, _e: string, onForeign: (f: string) => void) => {
        onForeign(t.configPath); onForeign('/home/d/.claude/hooks.json'); return [];
      });
      await connectDetectedAgents('local', { approved: true });
      expect(keptLines()).toHaveLength(1);
      expect(keptLines()[0]).toContain('in Claude Desktop.');
    });

    it('with verbose, adds one line per file with the switch command', async () => {
      detectEditors.mockReturnValue([CLAUDE, CURSOR]);
      skipAll();
      await connectDetectedAgents('local', { approved: true, verbose: true });
      const perFile = logged.filter((m) => m.includes('Left the existing align entry in'));
      expect(perFile).toHaveLength(2);
      expect(perFile[0]).toContain(CLAUDE.configPath);
      expect(perFile[1]).toContain(CURSOR.configPath);
      expect(perFile[0]).toContain('align mcp --setup --env local');
      expect(keptLines()).toHaveLength(1);
      expect(warnings).toEqual([]);
    });

    it('the connected line counts only agents actually wired, never a skipped one', async () => {
      detectEditors.mockReturnValue(five);
      skipAll();
      const none = await connectDetectedAgents('local', { approved: true });
      expect(agentConnectedLine(none.wired)).toBeUndefined();
      detectEditors.mockReturnValue([CLAUDE, CURSOR]);
      skipClaude();
      const one = await connectDetectedAgents('local', { approved: true });
      expect(agentConnectedLine(one.wired)).toBe('Your agent is connected: Cursor.');
    });

    it('does not report a skipped agent as connected or wired, and does not claim its file', async () => {
      detectEditors.mockReturnValue([CLAUDE, CURSOR]);
      skipClaude();
      const r = await connectDetectedAgents('local', { approved: true });
      expect(logged.join('\n')).not.toContain(`${CLAUDE.name}: align MCP connected`);
      expect(logged.join('\n')).toContain(`${CURSOR.name}: align MCP connected`);
      expect(logged.join('\n')).toContain(CURSOR.configPath);
      expect(r).toEqual({ detected: 2, connected: 1, wired: ['Cursor'] });
    });

    it('says nothing of the kind when nothing was skipped', async () => {
      detectEditors.mockReturnValue([CURSOR]);
      await connectDetectedAgents('local', { approved: true });
      expect(warnings).toEqual([]);
      expect(logged.join('\n')).not.toContain('Kept your existing');
    });
  });

  /**
   * The disclosure IS the consent here. Naming the agent is not enough - "Cursor: connected"
   * does not tell anyone which file changed, and this is what the user gets in place of
   * being asked.
   */
  it('names the exact files it touched and how to undo it', async () => {
    detectEditors.mockReturnValue([CLAUDE, CURSOR]);
    await connectDetectedAgents('local', { approved: true });
    const out = logged.join('\n');
    expect(out).toContain(CLAUDE.configPath);
    expect(out).toContain(CURSOR.configPath);
    expect(out).toContain('align mcp --remove');
    // and the promise that makes an unasked write acceptable
    expect(out).toMatch(/Nothing else in them was changed/);
  });

  // A host with a user-level hook file gets the advisory hook next to its MCP
  // entry, and the disclosure has to name that file too - it is the one a user would not
  // expect us to have touched.
  it('names the hook file when the host has one', async () => {
    const hooksPath = '/home/d/.cursor/hooks.json';
    detectEditors.mockReturnValue([{ ...CURSOR, hooks: { host: 'cursor', path: hooksPath } }]);
    writeMcpConfig.mockImplementation((t: { configPath: string }) => [t.configPath, hooksPath]);
    await connectDetectedAgents('local', { approved: true });
    const out = logged.join('\n');
    expect(out).toContain(CURSOR.configPath);
    expect(out).toContain(hooksPath);
    expect(out).toContain('these files');
  });

  it('agrees in number when it touched exactly one file', async () => {
    detectEditors.mockReturnValue([CLAUDE]);
    await connectDetectedAgents('local', { approved: true });
    const out = logged.join('\n');
    expect(out).toContain('this file');
    expect(out).toContain('Nothing else in it was changed');
    expect(out).not.toContain('these files');
  });

  it('says nothing about files when it wrote none', async () => {
    detectEditors.mockReturnValue([]);
    await connectDetectedAgents('local', { approved: true });
    expect(logged.join('\n')).not.toContain('align mcp --remove');
  });

  it('keeps going, and does not claim a file it failed to write', async () => {
    detectEditors.mockReturnValue([CLAUDE, CURSOR]);
    writeMcpConfig.mockImplementationOnce(() => { throw new Error('permission denied'); });
    const r = await connectDetectedAgents('local', { approved: true });
    expect(writeMcpConfig).toHaveBeenCalledTimes(2);      // did not abort on the first
    expect(r).toEqual({ detected: 2, connected: 1, wired: ['Cursor'] });
    const out = logged.join('\n');
    expect(out).toContain('permission denied');
    expect(out).not.toContain(CLAUDE.configPath);          // the one that failed
    expect(out).toContain(CURSOR.configPath);
  });

  it('hands over a portable config when no agent is installed', async () => {
    detectEditors.mockReturnValue([]);
    await connectDetectedAgents('local', { approved: true });
    expect(writeMcpConfig).not.toHaveBeenCalled();
    expect(logged.join('\n')).toMatch(/mcpServers/);
  });

  // Shane Wall's trial: `align local start` wrote no .mcp.json (no terminal, no --approve) and still printed
  // "(written above)". Only the caller that wrote the file may say so.
  it('does not say the project .mcp.json was written above when the caller wrote nothing', async () => {
    detectEditors.mockReturnValue([]);
    await connectDetectedAgents('local', { approved: true });
    expect(logged.join('\n')).not.toContain('written above');
  });

  it('still says "written above" when the caller did write the project .mcp.json', async () => {
    detectEditors.mockReturnValue([]);
    await connectDetectedAgents('local', { approved: true, projectMcpWritten: true });
    expect(logged.join('\n')).toContain('written above');
  });

  // Bare `align mcp --setup` resolves to the cloud default, so telling a local user to run it
  // would wire their agent to prod - the graph they did not just build.
  it('qualifies the manual command with the env', async () => {
    detectEditors.mockReturnValue([]);
    await connectDetectedAgents('local', { approved: true });
    expect(logged.join('\n')).toContain('align mcp --setup --env local');

    logged.length = 0;
    await connectDetectedAgents('prod', { approved: true });
    const out = logged.join('\n');
    expect(out).toContain('align mcp --setup');
    expect(out).not.toContain('--env');
  });

  it('a team destination is threaded to the writer and named in the manual command (join C6)', async () => {
    detectEditors.mockReturnValue([CLAUDE]);
    writeMcpConfig.mockClear();
    await connectDetectedAgents('acme' as never, { approved: true });
    expect(writeMcpConfig.mock.calls[0]![1]).toBe('acme');

    detectEditors.mockReturnValue([]);
    logged.length = 0;
    await connectDetectedAgents('acme' as never, { approved: true });
    expect(logged.join('\n')).toContain('align mcp --setup --env acme');
    expect(logged.join('\n')).toContain('"--env","acme"');
  });

  it('a name that is not shell-safe stops before anything is written or printed', async () => {
    detectEditors.mockReturnValue([CLAUDE]);
    writeMcpConfig.mockClear();
    await expect(connectDetectedAgents('a;b' as never, { approved: true })).rejects.toThrow(/not a safe/);
    expect(writeMcpConfig).not.toHaveBeenCalled();
  });
});


describe("connectDetectedAgents - the zero-editors message", () => {
  beforeEach(() => {
    logged.length = 0;
    detectEditors.mockReset();
    writeMcpConfig.mockReset();
    // Stated, not inherited: the sentence about .mcp.json is platform-conditional, and
    // this suite is about the POSIX wording.
    setPlatform('linux');
  });
  afterEach(restorePlatform);

  it("does not say NOTHING was detected, since .mcp.json already covers project-scoped agents", () => {
    // David, 2026-08-31: he was in an active Claude Code session - .claude/settings.json
    // in his own paste proves it - and still got "No MCP agent detected automatically".
    // That is technically true of detectEditors() (which only checks the GLOBAL
    // ~/.claude.json) and false of his actual outcome: writeAgentAlignment had already
    // written .mcp.json a few lines earlier in the SAME run, which this file's own header
    // comment says Claude Code reads. The message needs to say that, not imply nothing
    // was wired.
    detectEditors.mockReturnValue([]);
    connectDetectedAgents("local", { approved: true });
    const all = logged.join("\n");
    expect(all).toContain(".mcp.json");
    expect(all).toMatch(/claude code|pi/i);
  });

  it("setup's caller (project .mcp.json just written): no 'No agent found' lead, Claude Code and pi are connected", () => {
    // Printed directly above "Your agent is connected: Claude Code." in the same run, it read as a contradiction.
    setPlatform("linux");
    detectEditors.mockReturnValue([]);
    connectDetectedAgents("local", { approved: true, projectMcpWritten: true });
    const all = logged.join("\n");
    expect(all).not.toMatch(/no agent found/i);
    // pi loads .pi/mcp.json, not the shared .mcp.json: the line has to name the file each one reads.
    expect(all).toMatch(/^Claude Code and pi are connected through the project files written above \(\.mcp\.json for Claude Code, \.pi\/mcp\.json for pi\)/);
    expect(all).not.toMatch(/connected through the project's \.mcp\.json/);
    expect(all).toContain("only for other agents");
  });

  it("other callers (align local start writes no .mcp.json) keep the conditional wording", () => {
    setPlatform("linux");
    detectEditors.mockReturnValue([]);
    connectDetectedAgents("local", { approved: true });
    const all = logged.join("\n");
    expect(all).toMatch(/^No agent found a GLOBAL config/);
    expect(all).not.toMatch(/are connected through/);
  });

  it("on Windows the project file is not enough, so even setup's caller says per-machine entry is needed", () => {
    setPlatform("win32");
    detectEditors.mockReturnValue([]);
    connectDetectedAgents("local", { approved: true, projectMcpWritten: true });
    const all = logged.join("\n");
    expect(all).toMatch(/^No agent found a GLOBAL config/);
    expect(all).toContain("per-machine entry");
  });

  // align-cli#764 item 5: Claude Code ranks .mcp.json above the user entry, so the per-machine snippet cannot fix it there.
  it("on Windows it tells a Claude Code user to add a local-scope entry, which outranks the project file", () => {
    setPlatform("win32");
    detectEditors.mockReturnValue([]);
    connectDetectedAgents("local", { approved: true, projectMcpWritten: true });
    expect(logged.join("\n")).toContain("claude mcp add --scope local align -- cmd /c align mcp --env local");
  });
});

// mcp_wired is a funnel stage - the emitter fires from inside
// connectDetectedAgents (the single choke point every wiring path goes through)
// so setup, `align local start` and `align mcp --setup` all count without three
// separate call sites.
const recordFunnelStage = vi.hoisted(() => vi.fn());
vi.mock('../lib/usage-telemetry.js', () => ({ recordFunnelStage }));
const getEnvironment = vi.hoisted(() => vi.fn(() => ({ mode: 'local-embedded' })));
vi.mock('../lib/config.js', () => ({ createConfigStore: () => ({ getEnvironment }) }));

describe('mcp_wired funnel stage', () => {
  beforeEach(() => {
    recordFunnelStage.mockReset();
    detectEditors.mockReset();
    writeMcpConfig.mockReset().mockImplementation((t: { configPath: string }) => [t.configPath]);
  });

  it('emits once when at least one agent was wired', async () => {
    detectEditors.mockReturnValue([CLAUDE, CURSOR]);
    await connectDetectedAgents('local', { approved: true });
    expect(recordFunnelStage).toHaveBeenCalledTimes(1);
    expect(recordFunnelStage).toHaveBeenCalledWith(expect.anything(), 'mcp_wired', 'mcp');
  });

  it('emits nothing when no agent was detected', async () => {
    detectEditors.mockReturnValue([]);
    await connectDetectedAgents('local', { approved: true });
    expect(recordFunnelStage).not.toHaveBeenCalled();
  });
});

/**
 * The outro names the agent to open, so the wiring step has to say WHICH agents
 * it wired, not only how many. A count cannot be turned into "Open Cursor and ask".
 */
describe('connectDetectedAgents names what it wired', () => {
  beforeEach(() => {
    logged.length = 0;
    detectEditors.mockReset();
    // Merge-conflict resolution note: this reset had no default
    // implementation, so every call fell through to vi.fn()'s undefined return,
    // `touched.push(...undefined)` threw, and the catch swallowed it - both tests below
    // were passing by accident, on the exception path, not the one they name.
    writeMcpConfig.mockReset().mockImplementation((t: { configPath: string }) => [t.configPath]);
  });

  it('returns the wired agents by name, in detection order', async () => {
    detectEditors.mockReturnValue([CLAUDE, CURSOR]);
    const r = await connectDetectedAgents('local', { approved: true });
    expect(r.wired).toEqual(['Claude Desktop', 'Cursor']);
  });

  it('leaves out the one it failed to write - it is not connected, whatever was detected', async () => {
    detectEditors.mockReturnValue([CLAUDE, CURSOR]);
    writeMcpConfig.mockImplementationOnce(() => { throw new Error('permission denied'); });
    const r = await connectDetectedAgents('local', { approved: true });
    expect(r.wired).toEqual(['Cursor']);
  });

  it('is empty when nothing was detected', async () => {
    detectEditors.mockReturnValue([]);
    const r = await connectDetectedAgents('local', { approved: true });
    expect(r.wired).toEqual([]);
  });
});

/**
 * This message is a config the user pastes BY HAND, into a file we could not write.
 * A bare `"command": "align"` is the align.cmd shim on Windows, which no client that spawns
 * without a shell can launch - and here there is no writer left to correct it afterwards.
 *
 * Both platforms are set explicitly. Inheriting the runner's would assert one branch and
 * report a pass for both.
 */
describe('connectDetectedAgents - the hand-over config is spawnable on the reader\'s platform', () => {
  beforeEach(() => {
    logged.length = 0;
    detectEditors.mockReset().mockReturnValue([]);
    writeMcpConfig.mockReset();
  });
  afterEach(restorePlatform);

  it('wraps the command for a Windows reader', async () => {
    setPlatform('win32');
    await connectDetectedAgents('local', { approved: true });
    const all = logged.join('\n');
    expect(all).toContain('"command":"cmd"');
    expect(all).toContain('"/c","align","mcp","--env","local"');
  });

  it('leaves it bare for a macOS or Linux reader', async () => {
    setPlatform('linux');
    await connectDetectedAgents('local', { approved: true });
    const all = logged.join('\n');
    expect(all).toContain('"command":"align"');
    expect(all).not.toContain('cmd');
  });
});

/**
 * Copilot #314: the message above told a Windows user that `.mcp.json` covers Claude
 * Code and pi. It does not. That file is committed, so it keeps the portable bare `align` -
 * the one command a Windows client cannot spawn - and this branch is the only thing a user
 * with no global agent config is ever told.
 */
describe('connectDetectedAgents - what it claims .mcp.json covers', () => {
  beforeEach(() => {
    logged.length = 0;
    detectEditors.mockReset().mockReturnValue([]);
    writeMcpConfig.mockReset();
  });
  afterEach(restorePlatform);

  it('does not tell a Windows user that the project file is enough', async () => {
    setPlatform('win32');
    await connectDetectedAgents('local', { approved: true });
    const all = logged.join('\n');
    expect(all).not.toContain('need nothing further');
    expect(all).toMatch(/Windows cannot spawn/i);
    // pi takes the per-machine entry; Claude Code ranks .mcp.json above it, so it gets a local-scope command.
    expect(all).toMatch(/pi needs the per-machine entry/i);
    expect(all).toContain('claude mcp add --scope local align -- cmd /c align mcp');
  });

  it('still says the project file covers them on macOS and Linux, where it does', async () => {
    setPlatform('darwin');
    await connectDetectedAgents('local', { approved: true, projectMcpWritten: true });
    expect(logged.join('\n')).toContain('need nothing further');
  });
});

/**
 * #764: bare `align` then "keep my agent" and `align local start` end here, with no summary after them. In a folder
 * whose .mcp.json Windows cannot start, this is the only place the command can be said.
 */
describe('connectDetectedAgents - Claude Code in a folder with a committed .mcp.json', () => {
  const CLAUDE_CODE = { name: 'Claude Code', configPath: '/home/d/.claude.json', format: 'mcpServers' };
  const FIX = 'claude mcp add --scope local align -- cmd /c align mcp --env local';
  let leave: () => void;
  beforeEach(() => {
    logged.length = 0;
    detectEditors.mockReset().mockReturnValue([CLAUDE_CODE]);
    writeMcpConfig.mockReset().mockImplementation((t: { configPath: string }) => [t.configPath]);
    leave = inRepoWithCommittedMcpJson();
  });
  afterEach(() => { leave(); restorePlatform(); });

  it('on Windows does not say connected, and gives the command', async () => {
    setPlatform('win32');
    await connectDetectedAgents('local', { approved: true, projectMcpWritten: true });
    const all = logged.join('\n');
    expect(all).not.toContain('Claude Code: align MCP connected');
    expect(all).toContain('Claude Code: align added to your user config');
    expect(all).toContain(FIX);
  });

  it('gives the command when the user entry was left as it was, too', async () => {
    setPlatform('win32');
    writeMcpConfig.mockReturnValue([]);
    await connectDetectedAgents('local', { approved: true });
    expect(logged.join('\n')).toContain(FIX);
  });

  it('leaves the command to a caller that reports connections itself, and still does not say connected', async () => {
    setPlatform('win32');
    await connectDetectedAgents('local', { approved: true, callerReportsConnections: true });
    const all = logged.join('\n');
    expect(all).not.toContain('Claude Code: align MCP connected');
    expect(all).not.toContain('claude mcp add');
  });

  it('on Linux says connected and prints no Windows command', async () => {
    setPlatform('linux');
    await connectDetectedAgents('local', { approved: true, projectMcpWritten: true });
    const all = logged.join('\n');
    expect(all).toContain('Claude Code: align MCP connected');
    expect(all).not.toContain('claude mcp add');
  });
});
