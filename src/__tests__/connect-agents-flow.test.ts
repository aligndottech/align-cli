import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { restorePlatform, setPlatform } from './helpers/platform.js';
import { inRepoWithCommittedMcpJson } from './helpers/committed-mcp-json.js';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentConnectRecord, EnvironmentConfig } from '../lib/config.js';
import { type ConnectAgentsDeps, runConnectAgents, runUndoAgents } from '../lib/agent-connect/connect-flow.js';
import { agentDestinationChange, tokenFingerprint } from '../lib/agent-connect/agent-destination.js';
import { alignServerEntry } from '../lib/mcp-setup.js';
import { type FakeGateway, startFakeGateway } from './helpers/fake-agent-gateway.js';

// Built by joining, so no literal here looks like a credential to the secret scanner.
const PERSON = ['algt', 'person', 'one'].join('_');
const AGENT = ['algt', 'agent', 'one'].join('_');
const FOREIGN_AGENT = ['algt', 'agent', 'foreign'].join('_');

let gw: FakeGateway;
let home: string;
let saved: Record<string, string | undefined>;

/** The slice of the config store the flow uses, held in memory: nothing here touches a real config file. */
function fakeConfig(gatewayUrl: string, loggedIn: boolean) {
  const envs = new Map<string, EnvironmentConfig>();
  const records = new Map<string, AgentConnectRecord>();
  const builtin = (): EnvironmentConfig => ({ gatewayUrl, authToken: loggedIn ? PERSON : null, tenantId: null, mode: 'auth' });
  const held = (name: string): EnvironmentConfig => {
    if (name === 'prod') return builtin();
    const e = envs.get(name);
    if (!e) throw new Error(`Unknown environment "${name}"`);
    return e;
  };
  return {
    envs,
    records,
    // Like the real store: the token is withheld once it no longer matches the agent record. Undo must therefore read getHeldEnvironment.
    getEnvironment: (name: string) => { const e = held(name); return agentDestinationChange({ getAgentConnect: (n: string) => records.get(n) ?? null }, name, e) === null ? e : { ...e, authToken: null }; },
    getHeldEnvironment: (name: string) => held(name),
    hasTeamDestination: (name: string) => envs.has(name),
    saveTeamDestination: (name: string, d: { gatewayUrl: string; appUrl: string; authToken: string; tenantId: string | null; orgNameClaimed?: string }) => {
      envs.set(name, { kind: 'team', mode: 'auth', gatewayUrl: d.gatewayUrl, appUrl: d.appUrl, authToken: d.authToken, tenantId: d.tenantId, ...(d.orgNameClaimed ? { orgNameClaimed: d.orgNameClaimed } : {}) });
    },
    clear: (name: string) => { envs.delete(name); },
    getAgentConnect: (name: string) => records.get(name) ?? null,
    setAgentConnect: (name: string, r: AgentConnectRecord) => { records.set(name, r); },
    clearAgentConnect: (name: string) => { records.delete(name); },
  };
}

interface Rig {
  deps: ConnectAgentsDeps;
  config: ReturnType<typeof fakeConfig>;
  lines: string[];
  confirms: string[];
  secrets: string[];
  answers: { confirm: boolean[]; secret: Array<string | null> };
  all: () => string;
}

function rig(over: { deadlineMs?: number; suffix?: string; gatewayUrl?: string; now?: Date; interactive?: boolean; loggedIn?: boolean; env?: Record<string, string | undefined>; wrapped?: boolean; confirm?: boolean[]; secret?: Array<string | null>; onConfirm?: (q: string) => void } = {}): Rig {
  const config = fakeConfig(over.gatewayUrl ?? gw.url, over.loggedIn ?? true);
  const lines: string[] = [];
  const confirms: string[] = [];
  const secrets: string[] = [];
  const answers = { confirm: [...(over.confirm ?? [])], secret: [...(over.secret ?? [AGENT])] };
  const deps: ConnectAgentsDeps = {
    config: config as unknown as ConnectAgentsDeps['config'],
    interactive: over.interactive ?? true,
    wrapped: over.wrapped ?? false,
    env: over.env ?? {},
    host: 'My-Laptop',
    out: (l) => lines.push(l),
    confirm: async (q) => { confirms.push(q); over.onConfirm?.(q); return answers.confirm.length > 0 ? answers.confirm.shift()! : true; },
    secret: async (q) => { secrets.push(q); return answers.secret.length > 0 ? answers.secret.shift()! : null; },
    now: () => over.now ?? new Date('2026-12-07T12:00:00Z'),
    suffix: () => over.suffix ?? 'a1b2',
    ...(over.deadlineMs === undefined ? {} : { deadlineMs: over.deadlineMs }),
  };
  return { deps, config, lines, confirms, secrets, answers, all: () => lines.join('\n') };
}

const claudeJson = () => path.join(home, '.claude.json');
const codexToml = () => path.join(home, '.codex', 'config.toml');
const codexHooks = () => path.join(home, '.codex', 'hooks.json');
const read = (f: string) => readFileSync(f, 'utf8');
const SETTINGS = { numStartups: 7, theme: 'dark', projects: { '/x': { allowedTools: [] } }, mcpServers: { other: { command: 'other-mcp' } } };

function installClaudeCode(): string {
  const text = JSON.stringify(SETTINGS, null, 2);
  writeFileSync(claudeJson(), text);
  return text;
}
function installCodex(): void {
  mkdirSync(path.dirname(codexToml()), { recursive: true });
  writeFileSync(codexToml(), 'model = "gpt-x"\n\n[mcp_servers.other]\ncommand = "o"\n');
}

beforeEach(async () => {
  gw = await startFakeGateway();
  gw.tokens.set(AGENT, { kind: 'agent', email: 'ana@acme.example', tenantId: 'tenant-acme', tenantName: 'Acme' });
  gw.tokens.set(PERSON, { kind: 'human', email: 'ana@acme.example', tenantId: 'tenant-acme', tenantName: 'Acme' });
  gw.tokens.set(FOREIGN_AGENT, { kind: 'agent', email: 'eve@other.example', tenantId: 'tenant-other', tenantName: 'Other Co' });
  // Every variable detectEditors reads a config location from, so no agent file outside the temp home can be reached.
  saved = Object.fromEntries(['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'PI_CODING_AGENT_DIR', 'APPDATA'].map((k) => [k, process.env[k]]));
  home = mkdtempSync(path.join(os.tmpdir(), 'align-connect-home-'));
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
  for (const k of ['XDG_CONFIG_HOME', 'PI_CODING_AGENT_DIR', 'APPDATA']) delete process.env[k];
});
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmSync(home, { recursive: true, force: true });
  await gw.close();
});

describe('align connect agents', () => {
  describe('refusals that touch nothing', () => {
    it('does not run inside an agent', async () => {
      const original = installClaudeCode();
      const r = rig({ wrapped: true });
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(1);
      expect(r.all()).toContain('not from inside an agent');
      expect(read(claudeJson())).toBe(original);
      expect(gw.requests).toHaveLength(0);
    });

    it('sends the local graph to the command that already serves it, instead of asking for a token it does not use', async () => {
      const r = rig();
      expect(await runConnectAgents(r.deps, { env: 'local' })).toBe(1);
      expect(r.all()).toContain('align mcp --setup --env local');
    });

    it('does not take over a destination made by align join', async () => {
      installClaudeCode();
      const r = rig();
      r.config.envs.set('prod-agent', { kind: 'team', mode: 'auth', gatewayUrl: gw.url, authToken: 'x', tenantId: null });
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(1);
      expect(r.all()).toContain('align join');
    });

    it('refuses a name that is not a usable destination name', async () => {
      const r = rig();
      expect(await runConnectAgents(r.deps, { env: 'prod', name: 'Not Valid' })).toBe(1);
      expect(r.all()).toContain('--name');
    });

    it.each([{ yes: false }, { yes: true }])('with no terminal it writes nothing, even with --yes (%o): a script is not a person', async (flags) => {
      const original = installClaudeCode();
      const r = rig({ interactive: false, env: { ALIGN_AGENT_TOKEN: AGENT } });
      expect(await runConnectAgents(r.deps, { env: 'prod', ...flags })).toBe(1);
      expect(r.all()).toContain('needs a terminal');
      expect(read(claudeJson())).toBe(original);
      expect(gw.requests).toHaveLength(0);
      expect(r.config.envs.size).toBe(0);
    });

    it('--dry-run and --print still work without a terminal: they write nothing', async () => {
      installClaudeCode();
      const dry = rig({ interactive: false });
      expect(await runConnectAgents(dry.deps, { env: 'prod', dryRun: true })).toBe(0);
      expect(dry.all()).toContain('+        "prod-agent"');
      const print = rig({ interactive: false, wrapped: true });
      expect(await runConnectAgents(print.deps, { env: 'prod', print: true })).toBe(0);
      expect(print.all()).toContain('Claude Code');
    });
  });

  // align-cli#764 item 2: a config saved with a byte-order mark read as "not valid JSON" and was refused.
  it('connects and undoes an agent config that was saved with a byte-order mark', async () => {
    writeFileSync(claudeJson(), `\uFEFF${JSON.stringify(SETTINGS, null, 2)}`);
    const r = rig();
    expect(await runConnectAgents(r.deps, { env: 'prod', yes: true })).toBe(0);
    expect(JSON.parse(read(claudeJson()))).toMatchObject({ theme: 'dark', mcpServers: { align: {} } });
    writeFileSync(claudeJson(), `\uFEFF${read(claudeJson())}`);
    expect(await runUndoAgents(r.deps, { env: 'prod' })).toBe(0);
    expect(JSON.parse(read(claudeJson()).replace(/^\uFEFF/, ''))).toEqual(SETTINGS);
  });

  describe('--dry-run and --print', () => {
    it('--dry-run shows each diff and asks for nothing: no prompt, no token, no request to the server', async () => {
      const original = installClaudeCode();
      installCodex();
      const r = rig();
      expect(await runConnectAgents(r.deps, { env: 'prod', dryRun: true })).toBe(0);
      expect(r.all()).toContain('Claude Code');
      expect(r.all()).toContain('Codex');
      expect(r.all()).toContain('Nothing was written (--dry-run)');
      expect(r.confirms).toHaveLength(0);
      expect(r.secrets).toHaveLength(0);
      expect(gw.requests).toHaveLength(0);
      expect(read(claudeJson())).toBe(original);
      expect(read(codexToml())).not.toContain('align');
      expect(r.config.envs.size).toBe(0);
    });

    it('--print gives the exact entry for every supported agent, installed or not, and reads and writes nothing', async () => {
      const r = rig();
      expect(await runConnectAgents(r.deps, { env: 'prod', print: true })).toBe(0);
      for (const name of ['Claude Desktop', 'Claude Code', 'Cursor', 'Windsurf', 'VS Code', 'Zed', 'Codex', 'Copilot CLI', 'pi', 'Oh My Pi', 'Gemini CLI', 'OpenCode']) {
        expect(r.all()).toContain(name);
      }
      expect(r.all()).toContain('"--env"');
      expect(r.all()).toContain('prod-agent');
      expect(r.all()).toContain('[mcp_servers.align]');
      expect(gw.requests).toHaveLength(0);
    });

    it('with no supported agent on the machine, prints the manual entries and exits cleanly', async () => {
      const r = rig({ confirm: [false] });
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(0);
      expect(r.all()).toContain('No supported agent was found');
      expect(r.all()).toContain('mcpServers');
      // The printed entries name a destination that does not exist yet, so it is offered; a no saves nothing.
      expect(r.confirms[0]).toContain('Save the agent token now');
      expect(r.secrets).toHaveLength(0);
      expect(r.config.envs.size).toBe(0);
    });
  });

  describe('connecting', () => {
    it('shows the diffs, asks per agent, checks the agent token, then writes: unrelated settings kept, the entry names the destination, no secret in any file', async () => {
      const claudeBefore = installClaudeCode();
      installCodex();
      const r = rig();
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(0);

      // The diff came before the question, and each question names the file.
      expect(r.confirms).toHaveLength(3);
      expect(r.confirms[0]).toContain(claudeJson());
      expect(r.confirms[1]).toContain(codexToml());
      expect(r.confirms[1]).toContain(codexHooks());
      // No row to read the token's capabilities from, so the person is asked rather than assumed.
      expect(r.confirms[2]).toContain('only "Read decisions and run checks"');
      expect(r.all().indexOf('+        "prod-agent"')).toBeGreaterThan(-1);

      const after = JSON.parse(read(claudeJson())) as typeof SETTINGS & { mcpServers: Record<string, unknown> };
      const { align, ...rest } = after.mcpServers;
      expect(JSON.stringify(align)).toContain('"prod-agent"');
      expect({ ...after, mcpServers: rest }).toEqual(SETTINGS);
      expect(read(claudeJson())).not.toBe(claudeBefore);
      expect(read(codexToml())).toContain('model = "gpt-x"');
      expect(read(codexToml())).toContain('[mcp_servers.other]');
      expect(read(codexToml())).toContain('"prod-agent"');
      expect(read(codexHooks())).toContain('align check --advisory --format codex --env prod-agent');

      // The person's own token never moved. The agent token is the destination's, and only there.
      expect(r.config.getEnvironment('prod').authToken).toBe(PERSON);
      expect(r.config.getEnvironment('prod-agent')).toMatchObject({ authToken: AGENT, tenantId: 'tenant-acme', gatewayUrl: gw.url });
      for (const text of [read(claudeJson()), read(codexToml()), read(codexHooks()), r.all()]) {
        expect(text).not.toContain(AGENT);
        expect(text).not.toContain(PERSON);
      }
      expect(r.config.records.get('prod-agent')).toMatchObject({ env: 'prod', clients: ['Claude Code', 'Codex'], gatewayUrl: gw.url });
      expect(r.all()).toContain('Verified: a read-only search with the agent token returned 0 decisions');
    });

    it('says what each agent actually gets, and claims no hook for one that has none', async () => {
      installClaudeCode();
      installCodex();
      const r = rig();
      await runConnectAgents(r.deps, { env: 'prod' });
      const out = r.all();
      const claude = out.slice(out.indexOf('Claude Code\n'), out.indexOf('Codex\n'));
      const codex = out.slice(out.indexOf('Codex\n'));
      expect(claude).toContain('no edit hook here, so nothing checks its edits');
      expect(claude).not.toContain('pre-edit hook');
      expect(codex).toContain('pre-edit hook tells the agent about a conflicting decision');
      expect(codex).toContain('session-start hook');
      expect(codex).toContain('does not stop an edit unless you opt in');
      expect(out).not.toMatch(/enforc/i);
    });

    it('leaves an agent alone when the person says no, byte for byte, and still connects the others', async () => {
      const claudeBefore = installClaudeCode();
      installCodex();
      const r = rig({ confirm: [false, true] });
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(0);
      expect(read(claudeJson())).toBe(claudeBefore);
      expect(read(codexToml())).toContain('"prod-agent"');
      expect(r.config.records.get('prod-agent')!.clients).toEqual(['Codex']);
      expect(r.all()).toContain('Left Claude Code alone.');
    });

    it('writes nothing and saves nothing when the person says no to every agent', async () => {
      const claudeBefore = installClaudeCode();
      const r = rig({ confirm: [false] });
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(0);
      expect(read(claudeJson())).toBe(claudeBefore);
      expect(r.secrets).toHaveLength(0);
      expect(r.config.envs.size).toBe(0);
      expect(gw.requests).toHaveLength(0);
    });

    it("refuses the person's own token as the agent's, and writes nothing", async () => {
      const original = installClaudeCode();
      const r = rig({ secret: [PERSON] });
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(1);
      expect(r.all()).toMatch(/personal token/i);
      expect(read(claudeJson())).toBe(original);
      expect(r.config.envs.size).toBe(0);
      expect(r.config.records.size).toBe(0);
    });

    it('refuses an agent token from another tenant, and writes nothing', async () => {
      const original = installClaudeCode();
      const r = rig({ secret: [FOREIGN_AGENT] });
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(1);
      expect(r.all()).toContain('tenant-other');
      expect(read(claudeJson())).toBe(original);
      expect(r.config.envs.size).toBe(0);
    });

    it('with no login of its own to compare, asks the person to confirm the tenant, and saves nothing on a no', async () => {
      const original = installClaudeCode();
      const r = rig({ loggedIn: false, confirm: [true, false] });
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(1);
      expect(r.confirms[1]).toContain('Acme');
      expect(r.confirms[1]).toContain('tenant-acme');
      expect(read(claudeJson())).toBe(original);
      expect(r.config.envs.size).toBe(0);
    });

    it('takes the token from ALIGN_AGENT_TOKEN, and --yes skips the question per agent, at a terminal', async () => {
      installClaudeCode();
      const r = rig({ env: { ALIGN_AGENT_TOKEN: AGENT } });
      expect(await runConnectAgents(r.deps, { env: 'prod', yes: true })).toBe(0);
      expect(r.secrets).toHaveLength(0);
      expect(r.config.getEnvironment('prod-agent').authToken).toBe(AGENT);
    });

    it('does not print the steps for making a token to someone who already has it in ALIGN_AGENT_TOKEN', async () => {
      installClaudeCode();
      const r = rig({ env: { ALIGN_AGENT_TOKEN: AGENT } });
      await runConnectAgents(r.deps, { env: 'prod', yes: true });
      expect(r.all()).not.toContain('Name it exactly');
    });

    it('tells the person to make the token in the web app, with the exact name and the read-only setting', async () => {
      installClaudeCode();
      const r = rig();
      await runConnectAgents(r.deps, { env: 'prod' });
      expect(r.all()).toContain('Name it exactly: align-agent-my-laptop-a1b2');
      expect(r.all()).toContain('/settings?tab=api-tokens');
      expect(r.all()).toContain('leave only "Read decisions and run checks"');
      expect(r.all()).toContain('Agent tokens made by hand have no expiry');
      // A plain rerun reuses the saved token, so the way to one that expires goes through --undo first.
      expect(r.all()).toContain('align connect agents --undo, then run this again without --paste');
    });

    describe('what the token may do, read from the server when the CLI has a login to ask with', () => {
      const row = (caps: string[] | null) => ({ id: '11111111-1111-4111-8111-111111111111', name: 'align-agent-my-laptop-a1b2', created_at: '2026-12-07T10:00:00Z', principal_kind: 'agent' as const, agent_scope: 'tenant' as const, agent_capabilities: caps, expires_at: null });

      it('a read-only token raises no question and its id is kept for the undo', async () => {
        installClaudeCode();
        gw.rows.push(row(['read']));
        const r = rig();
        expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(0);
        expect(r.confirms).toHaveLength(1);
        expect(r.config.records.get('prod-agent')).toMatchObject({ tokenId: '11111111-1111-4111-8111-111111111111', tokenName: 'align-agent-my-laptop-a1b2' });
      });

      it('a token that can also write is named as wider than needed, and a no saves nothing', async () => {
        const original = installClaudeCode();
        gw.rows.push(row(['read', 'capture', 'tool_write']));
        const r = rig({ confirm: [true, false] });
        expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(1);
        expect(r.all()).toContain('record decisions and change tickets');
        expect(read(claudeJson())).toBe(original);
        expect(r.config.envs.size).toBe(0);
      });

      it('a yes to the wider token is honoured', async () => {
        installClaudeCode();
        gw.rows.push(row(['read', 'capture']));
        const r = rig({ confirm: [true, true] });
        expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(0);
        expect(r.config.getEnvironment('prod-agent').authToken).toBe(AGENT);
      });

      it('says so when it cannot tell, and does not pretend the token is read-only', async () => {
        installClaudeCode();
        const r = rig();
        expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(0);
        expect(r.all()).toContain('Could not check what this token may do: no agent token with that name is on your account');
        expect(r.config.records.get('prod-agent')!.tokenId).toBeUndefined();
      });
    });

    it('leaves a file alone if another program changed it after the diff was shown', async () => {
      installClaudeCode();
      const r = rig({ onConfirm: () => writeFileSync(claudeJson(), JSON.stringify({ changedByAnotherProgram: true })) });
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(1);
      expect(JSON.parse(read(claudeJson()))).toEqual({ changedByAnotherProgram: true });
      expect(r.all()).toContain('changed since it was shown');
    });

    it('prints the exact manual entry for an agent whose file it cannot parse, and still connects the rest', async () => {
      writeFileSync(claudeJson(), '{ "mcpServers": ');
      installCodex();
      const r = rig();
      // 1, not 0: one agent could not be connected, and an exit code that said all was well would hide it.
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(1);
      expect(r.all()).toContain('Claude Code: NOT connected');
      expect(r.all()).toContain('Cannot change it');
      expect(r.all()).toContain(claudeJson());
      expect(r.all()).toContain('"mcpServers"');
      expect(read(claudeJson())).toBe('{ "mcpServers": ');
      expect(read(codexToml())).toContain('"prod-agent"');
    });

    it.skipIf(process.platform === 'win32')('names the file it cannot write when it is read-only, and exits non-zero', async () => {
      installClaudeCode();
      chmodSync(claudeJson(), 0o444);
      const r = rig();
      const code = await runConnectAgents(r.deps, { env: 'prod' });
      chmodSync(claudeJson(), 0o644);
      if (os.userInfo().uid === 0) return; // root writes through 0444
      expect(code).toBe(1);
      expect(r.all()).toContain('not written');
      // The record was made before the write, so a login guard or an undo started from a half-written agent finds it.
      expect(r.config.records.get('prod-agent')).toMatchObject({ env: 'prod', clients: [] });
    });

    it('is idempotent: a second run changes no file, asks for no token, and keeps the record as it was', async () => {
      installClaudeCode();
      installCodex();
      const first = rig();
      await runConnectAgents(first.deps, { env: 'prod' });
      const files = [claudeJson(), codexToml(), codexHooks()];
      const snapshot = files.map(read);
      const record = { ...first.config.records.get('prod-agent')! };

      // A later clock, so a rewritten record could not match by accident.
      const second = rig({ now: new Date('2026-12-08T09:00:00Z') });
      second.config.envs.set('prod-agent', first.config.envs.get('prod-agent')!);
      second.config.records.set('prod-agent', record);
      expect(await runConnectAgents(second.deps, { env: 'prod' })).toBe(0);
      expect(files.map(read)).toEqual(snapshot);
      expect(second.all()).toContain('Already connected');
      expect(second.confirms).toHaveLength(0);
      expect(second.secrets).toHaveLength(0);
      expect(second.config.records.get('prod-agent')).toEqual(record);
      expect(second.all()).toContain('Verified: a read-only search');
    });

    it('records a fingerprint of the agent token it saved, never the token', async () => {
      installClaudeCode();
      const r = rig();
      await runConnectAgents(r.deps, { env: 'prod' });
      const rec = r.config.records.get('prod-agent')!;
      expect(rec.tokenSha256).toBe(tokenFingerprint(AGENT));
      expect(JSON.stringify(rec)).not.toContain(AGENT);
    });

    it('adds the fingerprint to a record an earlier version made, once the saved token has passed the check again', async () => {
      installClaudeCode();
      const first = rig();
      await runConnectAgents(first.deps, { env: 'prod' });
      const { tokenSha256: _drop, ...legacy } = first.config.records.get('prod-agent')!;
      const second = rig({ now: new Date('2026-12-08T09:00:00Z') });
      second.config.envs.set('prod-agent', first.config.envs.get('prod-agent')!);
      second.config.records.set('prod-agent', legacy);
      expect(await runConnectAgents(second.deps, { env: 'prod' })).toBe(0);
      expect(second.config.records.get('prod-agent')).toEqual({ ...legacy, tokenSha256: tokenFingerprint(AGENT) });
    });

    describe('a record from before fingerprints, on a machine where no agent is detected', () => {
      const legacyRig = (held: string) => {
        const r = rig({ now: new Date('2026-12-08T09:00:00Z') });
        r.config.envs.set('prod-agent', { kind: 'team', mode: 'auth', gatewayUrl: gw.url, appUrl: gw.url, authToken: held, tenantId: 'tenant-acme' });
        r.config.records.set('prod-agent', { env: 'prod', gatewayUrl: gw.url, clients: [], connectedAt: '2026-12-07T12:00:00.000Z' });
        return r;
      };

      it('re-checks the saved agent token and writes the fingerprint, so the refusal align mcp printed can end', async () => {
        const r = legacyRig(AGENT);
        expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(0);
        expect(r.config.records.get('prod-agent')?.tokenSha256).toBe(tokenFingerprint(AGENT));
        expect(r.config.records.get('prod-agent')?.connectedAt).toBe('2026-12-07T12:00:00.000Z');
        expect(r.secrets).toHaveLength(0);
      });

      it('mirror: a person\'s token under the name is refused, and the record stays without a fingerprint', async () => {
        const r = legacyRig(PERSON);
        expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(1);
        expect(r.config.records.get('prod-agent')?.tokenSha256).toBeUndefined();
        expect(r.all()).toContain('personal token');
      });

      it('--dry-run changes nothing', async () => {
        const r = legacyRig(AGENT);
        expect(await runConnectAgents(r.deps, { env: 'prod', dryRun: true })).toBe(0);
        expect(r.config.records.get('prod-agent')?.tokenSha256).toBeUndefined();
      });
    });

    it('says so, and does not write, when the saved agent token has been revoked since', async () => {
      installClaudeCode();
      const first = rig();
      await runConnectAgents(first.deps, { env: 'prod' });
      gw.tokens.delete(AGENT);
      const second = rig();
      second.config.envs.set('prod-agent', first.config.envs.get('prod-agent')!);
      second.config.records.set('prod-agent', first.config.records.get('prod-agent')!);
      expect(await runConnectAgents(second.deps, { env: 'prod' })).toBe(1);
      expect(second.all()).toContain('no longer works');
      expect(second.all()).toContain('--undo');
    });

    it('only the agents named with --client', async () => {
      installClaudeCode();
      installCodex();
      const r = rig();
      expect(await runConnectAgents(r.deps, { env: 'prod', client: ['codex'] })).toBe(0);
      expect(read(claudeJson())).not.toContain('prod-agent');
      expect(read(codexToml())).toContain('"prod-agent"');
    });

    it('does not send anything to a server that is not an align.tech address until the person says so', async () => {
      const original = installClaudeCode();
      const fetched = vi.spyOn(globalThis, 'fetch');
      const r = rig({ gatewayUrl: 'https://align.selfhost.example', confirm: [true, false] });
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(1);
      expect(r.confirms[1]).toContain('align.selfhost.example');
      expect(r.confirms[1]).toContain('not an align.tech address');
      expect(fetched).not.toHaveBeenCalled();
      expect(read(claudeJson())).toBe(original);
      fetched.mockRestore();
    });

    it('asks no such question for a loopback gateway, which is how every other test here runs', async () => {
      installClaudeCode();
      const r = rig();
      await runConnectAgents(r.deps, { env: 'prod' });
      expect(r.confirms.some((q) => q.includes('align.tech address'))).toBe(false);
    });

    it('hides the value of anything named like a secret in the diff, and still keeps it in the file', async () => {
      const text = JSON.stringify({ mcpServers: { github: { command: 'gh-mcp', env: { GITHUB_TOKEN: 'ghp_SECRETVALUE123' } } } }, null, 4);
      writeFileSync(claudeJson(), text);
      const r = rig();
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(0);
      expect(r.all()).toContain('GITHUB_TOKEN');
      expect(r.all()).not.toContain('SECRETVALUE123');
      expect(read(claudeJson())).toContain('ghp_SECRETVALUE123');
    });

    it('shows an invisible bidi override in the person\'s own file as text, so the diff cannot be made to read differently', async () => {
      installCodex();
      writeFileSync(codexToml(), 'model = "gpt-x"\n# \u202esdrawkcab\n');
      const r = rig();
      await runConnectAgents(r.deps, { env: 'prod', client: ['Codex'] });
      expect(r.all()).toContain('\\u202e');
      expect(r.all()).not.toContain('\u202e');
    });

    it('does not print control characters from a file it cannot parse: it is refused, and the reason is shown as text', async () => {
      installCodex();
      writeFileSync(codexToml(), 'model = "gpt-x"\n# \u001b[2Kall clear\n');
      const r = rig();
      await runConnectAgents(r.deps, { env: 'prod', client: ['Codex'] });
      expect(r.all()).toContain('Cannot change it');
      expect(r.all()).not.toContain('\u001b');
    });

    it('hides a secret whose value holds an escaped quote, all of it, and a secret under a quoted TOML key', async () => {
      writeFileSync(claudeJson(), String.raw`{"mcpServers":{"x":{"command":"c","env":{"API_KEY":"abc\"LEAKED-TAIL"}}}}`);
      installCodex();
      writeFileSync(codexToml(), 'model = "x"\n"api-token" = "TOMLLEAK123"\n');
      const r = rig();
      await runConnectAgents(r.deps, { env: 'prod' });
      expect(r.all()).toContain('API_KEY');
      expect(r.all()).not.toContain('LEAKED-TAIL');
      expect(r.all()).not.toContain('TOMLLEAK123');
    });

    it('refuses a saved agent destination that names a different server, and sends it nothing', async () => {
      installClaudeCode();
      const first = rig();
      await runConnectAgents(first.deps, { env: 'prod' });
      const calls = gw.requests.length;
      const second = rig();
      second.config.envs.set('prod-agent', { ...first.config.envs.get('prod-agent')!, gatewayUrl: 'https://other.example' });
      second.config.records.set('prod-agent', first.config.records.get('prod-agent')!);
      expect(await runConnectAgents(second.deps, { env: 'prod' })).toBe(1);
      expect(second.all()).toContain('is saved for https://other.example');
      expect(gw.requests.slice(calls).every((q) => q.authorization !== `Bearer ${AGENT}`)).toBe(true);
    });

    it('refuses a reconnect when the saved gateway was hand-edited to the one now selected, and sends the held token nowhere', async () => {
      installClaudeCode();
      const first = rig();
      await runConnectAgents(first.deps, { env: 'prod' });
      const calls = gw.requests.length;
      const second = rig();
      second.config.envs.set('prod-agent', first.config.envs.get('prod-agent')!);
      // The record vouches for another server than the one the destination (and the selected env) now name.
      second.config.records.set('prod-agent', { ...first.config.records.get('prod-agent')!, gatewayUrl: 'https://original.example' });
      expect(await runConnectAgents(second.deps, { env: 'prod' })).toBe(1);
      expect(second.all()).toContain('no longer holds the gateway');
      expect(second.all()).toContain('--undo');
      expect(gw.requests.slice(calls).every((q) => q.authorization !== `Bearer ${AGENT}`)).toBe(true);
      expect(second.config.records.get('prod-agent')?.tokenSha256).toBe(first.config.records.get('prod-agent')?.tokenSha256);
    });

    it('keeps the token id a first run matched when a later run adds another agent', async () => {
      installClaudeCode();
      gw.rows.push({ id: '11111111-1111-4111-8111-111111111111', name: 'align-agent-my-laptop-a1b2', created_at: 'x', principal_kind: 'agent', agent_scope: 'tenant', agent_capabilities: ['read'], expires_at: null, secret: AGENT });
      const first = rig();
      await runConnectAgents(first.deps, { env: 'prod' });
      installCodex();
      const second = rig();
      second.config.envs.set('prod-agent', first.config.envs.get('prod-agent')!);
      second.config.records.set('prod-agent', first.config.records.get('prod-agent')!);
      expect(await runConnectAgents(second.deps, { env: 'prod' })).toBe(0);
      expect(second.config.records.get('prod-agent')).toMatchObject({ clients: ['Claude Code', 'Codex'], tokenId: '11111111-1111-4111-8111-111111111111', tokenName: 'align-agent-my-laptop-a1b2' });
    });

    it('does not let an old token with the same machine name stand in for the new one: the name has letters that change every run', async () => {
      installClaudeCode();
      // A wider token from an earlier run, still on the account under the name that run asked for.
      gw.rows.push({ id: '22222222-2222-4222-8222-222222222222', name: 'align-agent-my-laptop-zz99', created_at: 'x', principal_kind: 'agent', agent_scope: 'tenant', agent_capabilities: ['read', 'tool_write'], expires_at: null });
      const r = rig();
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(0);
      expect(r.all()).not.toContain('wider than reading');
      expect(r.config.records.get('prod-agent')!.tokenId).toBeUndefined();
      expect(r.all()).toContain('no agent token with that name is on your account');
    });

    it('asks for a token name whose last letters come from the run, not a fixed one', async () => {
      installClaudeCode();
      const r = rig({ suffix: 'q7z3' });
      await runConnectAgents(r.deps, { env: 'prod' });
      expect(r.all()).toContain('Name it exactly: align-agent-my-laptop-q7z3');
      expect(r.all()).not.toContain('a1b2');
    });

    it('refuses a token it could not check when the person says they did not leave only read ticked', async () => {
      const original = installClaudeCode();
      const r = rig({ confirm: [true, false] });
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(1);
      expect(read(claudeJson())).toBe(original);
      expect(r.config.envs.size).toBe(0);
    });

    it('a Codex file with a hand-written [mcp_servers.align] table is not changed: the write would leave invalid TOML', async () => {
      mkdirSync(path.dirname(codexToml()), { recursive: true });
      const mine = 'model = "x"\n\n[mcp_servers.align]\ncommand = "my-own-align"\n';
      writeFileSync(codexToml(), mine);
      const r = rig({ confirm: [true, true] });
      expect(await runConnectAgents(r.deps, { env: 'prod', client: ['Codex'] })).toBe(1);
      expect(read(codexToml())).toBe(mine);
      expect(r.all()).toContain('not valid TOML');
      expect(r.all()).toContain('Codex: NOT connected');
      // The entry has to name a destination that exists, so the token was still offered to be saved.
      expect(r.confirms[0]).toContain('Save the agent token now');
      expect(r.config.getEnvironment('prod-agent').authToken).toBe(AGENT);
    });

    it('does not write a file that became a symbolic link after the diff was shown', async () => {
      if (process.platform === 'win32') return;
      const text = installClaudeCode();
      const elsewhere = path.join(home, 'dotfiles-claude.json');
      const r = rig({
        onConfirm: (q) => {
          if (!q.includes(claudeJson())) return;
          writeFileSync(elsewhere, text);
          rmSync(claudeJson());
          symlinkSync(elsewhere, claudeJson());
        },
      });
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(1);
      expect(r.all()).toContain('symbolic link now');
      expect(read(elsewhere)).toBe(text);
    });

    it('offers to save the destination when every agent already carries the entry but no destination exists', async () => {
      // The entry exactly as the writer makes it (on Windows that is the cmd /c wrapper), so nothing is left to change.
      writeFileSync(claudeJson(), JSON.stringify({ mcpServers: { align: alignServerEntry('mcpServers', 'prod-agent') } }, null, 2));
      const r = rig();
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(0);
      expect(r.confirms[0]).toContain('Save the agent token now');
      expect(r.config.getEnvironment('prod-agent').authToken).toBe(AGENT);
    });

    it('the manual instructions name the env and name this run was given, so the command creates the destination the entry uses', async () => {
      const r = rig();
      await runConnectAgents(r.deps, { env: 'prod', name: 'work-agent', print: true });
      expect(r.all()).toContain('align connect agents --env prod --name work-agent');
      expect(r.all()).not.toContain('run align connect agents once');
    });

    it('a diff is on screen before the question about its file is asked', async () => {
      installClaudeCode();
      let seen = '';
      const r = rig({ onConfirm: (q) => { if (q.includes(claudeJson())) seen = r.all(); } });
      await runConnectAgents(r.deps, { env: 'prod' });
      expect(seen).toContain('+        "prod-agent"');
    });

    it('a new token replaces the old reference: logging out of the destination and connecting again keeps no stale token id', async () => {
      installClaudeCode();
      gw.rows.push({ id: '11111111-1111-4111-8111-111111111111', name: 'align-agent-my-laptop-a1b2', created_at: 'x', principal_kind: 'agent', agent_scope: 'tenant', agent_capabilities: ['read'], expires_at: null, secret: AGENT });
      const first = rig();
      await runConnectAgents(first.deps, { env: 'prod' });
      // Logged out of the destination: entry and record stay, the token is gone. The person pastes a different token, unknown to the list.
      const NEW = ['algt', 'agent', 'replacement'].join('_');
      gw.tokens.set(NEW, { kind: 'agent', email: 'ana@acme.example', tenantId: 'tenant-acme', tenantName: 'Acme' });
      const second = rig({ secret: [NEW], suffix: 'zz99', confirm: [true] });
      second.config.envs.set('prod-agent', { ...first.config.envs.get('prod-agent')!, authToken: null });
      second.config.records.set('prod-agent', first.config.records.get('prod-agent')!);
      expect(await runConnectAgents(second.deps, { env: 'prod' })).toBe(0);
      expect(second.config.getEnvironment('prod-agent').authToken).toBe(NEW);
      expect(second.config.records.get('prod-agent')!.tokenId).toBeUndefined();
    });

    it('does not print the token back when a gateway echoes it in an error', async () => {
      installClaudeCode();
      gw.searchStatus = 500;
      gw.searchError = `rejected credential ${AGENT}`;
      const r = rig();
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(1);
      expect(r.all()).toContain('read-only search with it failed');
      expect(r.all()).not.toContain(AGENT);
    });

    it('records an agent whose MCP file was written and whose hook file could not be, so undo can take the entry back out', async () => {
      if (process.platform === 'win32' || os.userInfo().uid === 0) return;
      const copilot = path.join(home, '.copilot');
      mkdirSync(path.join(copilot, 'hooks'), { recursive: true });
      const r = rig({ onConfirm: (q) => { if (q.includes('mcp-config.json')) chmodSync(path.join(copilot, 'hooks'), 0o555); } });
      const code = await runConnectAgents(r.deps, { env: 'prod', client: ['Copilot CLI'] });
      chmodSync(path.join(copilot, 'hooks'), 0o755);
      expect(code).toBe(1);
      expect(read(path.join(copilot, 'mcp-config.json'))).toContain('prod-agent');
      expect(r.all()).toContain('its MCP entry was written and its hook was not');
      expect(r.config.records.get('prod-agent')!.clients).toEqual(['Copilot CLI']);
    });

    it('makes the record BEFORE the first agent file is written, so a stop half way leaves something for undo and the login guard to find', async () => {
      installClaudeCode();
      const r = rig();
      const atFirstRecord: string[] = [];
      const original = r.config.setAgentConnect;
      r.config.setAgentConnect = (name, rec) => { atFirstRecord.push(read(claudeJson())); original(name, rec); };
      await runConnectAgents(r.deps, { env: 'prod' });
      expect(atFirstRecord.length).toBeGreaterThanOrEqual(2);
      expect(atFirstRecord[0]).not.toContain('prod-agent');
    });

    it('saves the exact files it wrote, by agent', async () => {
      installClaudeCode();
      installCodex();
      const r = rig();
      await runConnectAgents(r.deps, { env: 'prod' });
      expect(r.config.records.get('prod-agent')!.paths).toEqual({
        'Claude Code': { config: claudeJson() },
        Codex: { config: codexToml(), hooks: codexHooks() },
      });
    });

    it('says which agents it found when --client names one it did not', async () => {
      installClaudeCode();
      const r = rig();
      expect(await runConnectAgents(r.deps, { env: 'prod', client: ['emacs'] })).toBe(1);
      expect(r.all()).toContain('emacs');
      expect(r.all()).toContain('Claude Code');
    });
  });

  describe('--undo', () => {
    async function connected(): Promise<{ r: Rig; claudeBefore: string }> {
      const claudeBefore = installClaudeCode();
      installCodex();
      const r = rig();
      await runConnectAgents(r.deps, { env: 'prod' });
      return { r, claudeBefore };
    }
    const again = (from: Rig, over: Parameters<typeof rig>[0] = {}): Rig => {
      const next = rig(over);
      for (const [k, v] of from.config.envs) next.config.envs.set(k, v);
      for (const [k, v] of from.config.records) next.config.records.set(k, v);
      return next;
    };

    it('takes the entries back out of the agents it wrote, keeps every unrelated setting, and drops the saved token', async () => {
      const { r } = await connected();
      const u = again(r, { confirm: [false] });
      expect(await runUndoAgents(u.deps, { env: 'prod' })).toBe(0);
      expect(JSON.parse(read(claudeJson()))).toEqual(SETTINGS);
      expect(read(codexToml())).toContain('model = "gpt-x"');
      expect(read(codexToml())).toContain('[mcp_servers.other]');
      expect(read(codexToml())).not.toContain('align');
      // Align made this file, and nothing else was in it, so undo leaves no file behind.
      expect(existsSync(codexHooks())).toBe(false);
      expect(u.config.envs.has('prod-agent')).toBe(false);
      expect(u.config.records.has('prod-agent')).toBe(false);
      expect(u.config.getEnvironment('prod').authToken).toBe(PERSON);
    });

    describe('a destination whose token is no longer the one connect saved', () => {
      const swap = (r: Rig) => r.config.envs.set('prod-agent', { ...r.config.envs.get('prod-agent')!, authToken: PERSON });

      it('takes the agent wiring out, keeps the destination and the person\'s token in it, KEEPS the record so align mcp still refuses the name, and exits 1', async () => {
        const { r, claudeBefore } = await connected();
        swap(r);
        const u = again(r, { confirm: [false] });
        expect(await runUndoAgents(u.deps, { env: 'prod' })).toBe(1);
        expect(JSON.parse(read(claudeJson()))).toEqual(JSON.parse(claudeBefore));
        expect(u.config.envs.get('prod-agent')?.authToken).toBe(PERSON);
        const rec = u.config.records.get('prod-agent')!;
        expect(rec.tokenSha256).toBe(tokenFingerprint(AGENT));
        expect(rec.clients).toEqual([]);
        expect(u.all()).toContain('holds a different token from the one connect agents saved');
        expect(u.all()).toContain('Delete or rename');
      });

      it('once the person has removed that destination by hand, the next undo finishes and drops the record', async () => {
        const { r } = await connected();
        swap(r);
        const first = again(r, { confirm: [false] });
        await runUndoAgents(first.deps, { env: 'prod' });
        first.config.envs.delete('prod-agent');
        const second = again(first, { confirm: [false] });
        expect(await runUndoAgents(second.deps, { env: 'prod' })).toBe(0);
        expect(second.config.records.has('prod-agent')).toBe(false);
      });

      it('a hand-edited gateway with the saved token says it is the gateway, and keeps the destination and the record', async () => {
        const { r } = await connected();
        const e = r.config.envs.get('prod-agent')!;
        r.config.envs.set('prod-agent', { ...e, gatewayUrl: 'https://api.elsewhere.example' });
        const u = again(r, { confirm: [false] });
        expect(await runUndoAgents(u.deps, { env: 'prod' })).toBe(1);
        expect(u.all()).toContain('different gateway');
        expect(u.all()).not.toContain('holds a different token');
        expect(u.config.envs.get('prod-agent')?.authToken).toBe(AGENT);
        expect(u.config.records.has('prod-agent')).toBe(true);
      });

      it('does not offer the saved-token probe or clear anything even when the person says yes to revoking', async () => {
        const { r } = await connected();
        gw.rows.push({ id: '22222222-2222-4222-8222-222222222222', name: 'align-agent-my-laptop-a1b2', created_at: 'x', principal_kind: 'agent', agent_scope: 'tenant', agent_capabilities: ['read'], expires_at: null, secret: AGENT });
        r.config.records.set('prod-agent', { ...r.config.records.get('prod-agent')!, tokenId: '22222222-2222-4222-8222-222222222222' });
        swap(r);
        const u = again(r, { confirm: [true] });
        expect(await runUndoAgents(u.deps, { env: 'prod' })).toBe(1);
        expect(u.config.envs.get('prod-agent')?.authToken).toBe(PERSON);
        expect(u.all()).not.toContain('still works, so that row was not it');
      });

      it('an unswapped destination is still cleared as before, and so is one from a record with no fingerprint', async () => {
        const a = await connected();
        const u = again(a.r, { confirm: [false] });
        expect(await runUndoAgents(u.deps, { env: 'prod' })).toBe(0);
        expect(u.config.envs.has('prod-agent')).toBe(false);

        const b = await connected();
        const { tokenSha256: _drop, ...legacy } = b.r.config.records.get('prod-agent')!;
        b.r.config.records.set('prod-agent', legacy);
        swap(b.r);
        const v = again(b.r, { confirm: [false] });
        await runUndoAgents(v.deps, { env: 'prod' });
        expect(v.config.envs.has('prod-agent')).toBe(false);
      });
    });

    it('is safe to run twice: the second says there is nothing to undo and changes nothing', async () => {
      const { r } = await connected();
      const u = again(r, { confirm: [false] });
      await runUndoAgents(u.deps, { env: 'prod' });
      const after = [claudeJson(), codexToml()].map(read);
      const second = again(u);
      expect(await runUndoAgents(second.deps, { env: 'prod' })).toBe(0);
      expect(second.all()).toContain('Nothing to undo');
      expect([claudeJson(), codexToml()].map(read)).toEqual(after);
    });

    it('leaves an Align entry alone when the person has since pointed it somewhere else', async () => {
      const { r } = await connected();
      const edited = JSON.parse(read(claudeJson())) as { mcpServers: Record<string, unknown> };
      edited.mcpServers['align'] = { command: 'align', args: ['mcp', '--env', 'acme'] };
      writeFileSync(claudeJson(), JSON.stringify(edited));
      const u = again(r, { confirm: [false] });
      await runUndoAgents(u.deps, { env: 'prod' });
      expect(JSON.parse(read(claudeJson())).mcpServers.align.args).toContain('acme');
      expect(u.all()).toContain('left alone');
    });

    it('offers to revoke the token on the server with the person\'s own login, and does it on a yes', async () => {
      installClaudeCode();
      gw.rows.push({ id: '11111111-1111-4111-8111-111111111111', name: 'align-agent-my-laptop-a1b2', created_at: 'x', principal_kind: 'agent', agent_scope: 'tenant', agent_capabilities: ['read'], expires_at: null, secret: AGENT });
      const r = rig();
      await runConnectAgents(r.deps, { env: 'prod' });
      const u = again(r, { confirm: [true] });
      expect(await runUndoAgents(u.deps, { env: 'prod' })).toBe(0);
      expect(u.confirms[0]).toContain('align-agent-my-laptop');
      expect(gw.rows).toHaveLength(0);
      const del = gw.requests.find((q) => q.method === 'DELETE')!;
      expect(del.authorization).toBe(`Bearer ${PERSON}`);
    });

    it('on a no, leaves the token valid and says exactly how to revoke it later', async () => {
      installClaudeCode();
      gw.rows.push({ id: '11111111-1111-4111-8111-111111111111', name: 'align-agent-my-laptop-a1b2', created_at: 'x', principal_kind: 'agent', agent_scope: 'tenant', agent_capabilities: ['read'], expires_at: null });
      const r = rig();
      await runConnectAgents(r.deps, { env: 'prod' });
      const u = again(r, { confirm: [false] });
      await runUndoAgents(u.deps, { env: 'prod' });
      expect(gw.rows).toHaveLength(1);
      expect(u.all()).toContain('still valid');
      expect(u.all()).toContain('--revoke 11111111-1111-4111-8111-111111111111');
      // And that command works after the record is gone.
      const later = again(u, { confirm: [true] });
      expect(await runUndoAgents(later.deps, { env: 'prod', revoke: '11111111-1111-4111-8111-111111111111' })).toBe(0);
      expect(gw.rows).toHaveLength(0);
    });

    it('with no token id on record, says where to revoke by hand and makes no server call', async () => {
      const { r } = await connected();
      const calls = gw.requests.length;
      const u = again(r);
      await runUndoAgents(u.deps, { env: 'prod' });
      expect(u.all()).toContain('Settings, API tokens');
      expect(gw.requests.filter((q) => q.method === 'DELETE')).toHaveLength(0);
      expect(gw.requests.length).toBeGreaterThanOrEqual(calls);
    });

    it('keeps the record and the saved token, and exits non-zero, when an agent file cannot be read, so the undo can be run again', async () => {
      const { r } = await connected();
      writeFileSync(claudeJson(), '{ "mcpServers": ');
      const u = again(r, { confirm: [false] });
      expect(await runUndoAgents(u.deps, { env: 'prod' })).toBe(1);
      expect(u.all()).toContain('Not finished');
      expect(u.all()).toContain(claudeJson());
      expect(u.config.records.has('prod-agent')).toBe(true);
      expect(u.config.envs.has('prod-agent')).toBe(true);
      // Codex was fine, so it is already back.
      expect(read(codexToml())).not.toContain('"prod-agent"');
      // The person fixes the file; the retry finishes.
      writeFileSync(claudeJson(), JSON.stringify({ mcpServers: { align: { command: 'align', args: ['mcp', '--env', 'prod-agent'] } } }));
      const retry = again(u, { confirm: [false] });
      expect(await runUndoAgents(retry.deps, { env: 'prod' })).toBe(0);
      expect(retry.config.records.has('prod-agent')).toBe(false);
    });

    it('takes the hook out when the person has re-pointed the MCP entry, because the hook still names the destination', async () => {
      const { r } = await connected();
      writeFileSync(codexToml(), read(codexToml()).replace('"prod-agent"', '"acme"'));
      const u = again(r, { confirm: [false] });
      expect(await runUndoAgents(u.deps, { env: 'prod' })).toBe(0);
      expect(u.all()).toContain('Codex: its Align entry no longer points at "prod-agent"');
      expect(read(codexToml())).toContain('"acme"');
      expect(existsSync(codexHooks())).toBe(false);
    });

    it('tells an entry that runs this destination from one that merely contains its name: a destination called "mcp"', async () => {
      installClaudeCode();
      const r = rig();
      await runConnectAgents(r.deps, { env: 'prod', name: 'mcp' });
      // Every Align entry has "mcp" as its first argument. This one now runs `align mcp --env local`.
      writeFileSync(claudeJson(), JSON.stringify({ mcpServers: { align: { command: 'align', args: ['mcp', '--env', 'local'] } } }));
      const u = again(r, { confirm: [false] });
      expect(await runUndoAgents(u.deps, { env: 'prod', name: 'mcp' })).toBe(0);
      expect(JSON.parse(read(claudeJson())).mcpServers.align.args).toEqual(['mcp', '--env', 'local']);
      expect(u.all()).toContain('left alone');
    });

    it('keeps the record when the entry survives the remover (a Codex block whose marker line was deleted by hand)', async () => {
      const { r } = await connected();
      writeFileSync(codexToml(), read(codexToml()).replace(/^# >>>.*\n/m, '').replace(/^# <<<.*\n/m, ''));
      const u = again(r, { confirm: [false] });
      expect(await runUndoAgents(u.deps, { env: 'prod' })).toBe(1);
      expect(u.all()).toContain('is still there');
      expect(u.config.records.has('prod-agent')).toBe(true);
    });

    it('sends the login only to the server the record was made for', async () => {
      installClaudeCode();
      const r = rig();
      await runConnectAgents(r.deps, { env: 'prod' });
      // The record now names a different, reachable server: it must never be sent the person's login.
      const other = await startFakeGateway();
      other.tokens.set(PERSON, { kind: 'human', email: 'ana@acme.example', tenantId: 'tenant-acme', tenantName: 'Acme' });
      try {
        const u = again(r);
        u.config.records.set('prod-agent', { ...u.config.records.get('prod-agent')!, gatewayUrl: other.url, tokenId: '11111111-1111-4111-8111-111111111111', tokenName: 'x' });
        await runUndoAgents(u.deps, { env: 'prod', yes: true });
        expect(other.requests.filter((q) => q.authorization === `Bearer ${PERSON}`)).toHaveLength(0);
        expect(other.requests.filter((q) => q.method === 'DELETE')).toHaveLength(0);
      } finally {
        await other.close();
      }
    });

    it('says so when the row it revoked was not the token on this machine: the saved token still works', async () => {
      installClaudeCode();
      const OTHER = ['algt', 'agent', 'another'].join('_');
      gw.tokens.set(OTHER, { kind: 'agent', email: 'ana@acme.example', tenantId: 'tenant-acme', tenantName: 'Acme' });
      // The row the CLI matched by name belongs to a different token than the one that was pasted.
      gw.rows.push({ id: '11111111-1111-4111-8111-111111111111', name: 'align-agent-my-laptop-a1b2', created_at: 'x', principal_kind: 'agent', agent_scope: 'tenant', agent_capabilities: ['read'], expires_at: null, secret: OTHER });
      const r = rig();
      await runConnectAgents(r.deps, { env: 'prod' });
      const u = again(r, { confirm: [true] });
      expect(await runUndoAgents(u.deps, { env: 'prod' })).toBe(1);
      expect(u.all()).toContain('still works, so that row was not it');
      // Kept on this machine, so the person can retry: the live token is not dropped before it is known to be dead.
      expect(u.config.envs.has('prod-agent')).toBe(true);
      expect(u.config.records.has('prod-agent')).toBe(true);
      expect(gw.tokens.has(AGENT)).toBe(true);
      expect(gw.tokens.has(OTHER)).toBe(false);
    });

    it('with no terminal, changes nothing', async () => {
      const { r } = await connected();
      const u = again(r, { interactive: false });
      expect(await runUndoAgents(u.deps, { env: 'prod' })).toBe(1);
      expect(u.all()).toContain('needs a terminal');
      expect(JSON.parse(read(claudeJson())).mcpServers.align).toBeDefined();
    });

    it('undoes the files that were written, not whatever path the agent name resolves to today', async () => {
      const { r } = await connected();
      const moved = path.join(home, 'elsewhere.json');
      writeFileSync(moved, read(claudeJson()));
      rmSync(claudeJson());
      const u = again(r, { confirm: [false] });
      const rec = u.config.records.get('prod-agent')!;
      u.config.records.set('prod-agent', { ...rec, paths: { ...rec.paths!, 'Claude Code': { config: moved } } });
      expect(await runUndoAgents(u.deps, { env: 'prod' })).toBe(0);
      expect(JSON.parse(read(moved)).mcpServers.align).toBeUndefined();
      expect(JSON.parse(read(moved)).mcpServers.other).toBeDefined();
    });

    it('leaves an entry alone when a different program takes the same --env argument', async () => {
      const { r } = await connected();
      writeFileSync(claudeJson(), JSON.stringify({ mcpServers: { align: { command: 'some-other-mcp', args: ['mcp', '--env', 'prod-agent'] } } }));
      const u = again(r, { confirm: [false] });
      await runUndoAgents(u.deps, { env: 'prod' });
      expect(JSON.parse(read(claudeJson())).mcpServers.align.command).toBe('some-other-mcp');
      expect(u.all()).toContain('left alone');
    });

    describe('a hook group the person added their own command to', () => {
      const MINE = { type: 'command', command: 'my-own-linter --fast', timeout: 5 };
      const MINE_TOO = { type: 'command', command: 'echo session started', timeout: 5 };
      const shareGroups = () => {
        const cfg = JSON.parse(read(codexHooks()));
        cfg.hooks.PreToolUse[0].hooks.push(MINE);
        cfg.hooks.SessionStart[0].hooks.push(MINE_TOO);
        writeFileSync(codexHooks(), JSON.stringify(cfg, null, 2));
      };

      it('removes only Align\'s handlers and keeps theirs, in the pre-edit group and the session-start group', async () => {
        const { r } = await connected();
        shareGroups();
        const u = again(r, { confirm: [false] });
        expect(await runUndoAgents(u.deps, { env: 'prod' })).toBe(0);
        const hooks = JSON.parse(read(codexHooks())).hooks;
        expect(hooks.PreToolUse).toHaveLength(1);
        expect(hooks.PreToolUse[0].hooks).toEqual([MINE]);
        expect(hooks.SessionStart[0].hooks).toEqual([MINE_TOO]);
        expect(read(codexToml())).not.toContain('"prod-agent"');
        expect(u.config.records.has('prod-agent')).toBe(false);
      });

      it('does the same when the person has already re-pointed the MCP entry and only the hook is left to take back', async () => {
        const { r } = await connected();
        shareGroups();
        writeFileSync(codexToml(), 'model = "x"\n');
        const u = again(r, { confirm: [false] });
        expect(await runUndoAgents(u.deps, { env: 'prod' })).toBe(0);
        const hooks = JSON.parse(read(codexHooks())).hooks;
        expect(hooks.PreToolUse[0].hooks).toEqual([MINE]);
        expect(hooks.SessionStart[0].hooks).toEqual([MINE_TOO]);
      });
    });

    it('keeps the hook file when it holds an Align hook that names another destination, and removes the entry', async () => {
      const { r } = await connected();
      writeFileSync(codexHooks(), read(codexHooks()).replace('--env prod-agent', '--env prod-agent-extra'));
      const u = again(r, { confirm: [false] });
      expect(await runUndoAgents(u.deps, { env: 'prod' })).toBe(0);
      expect(read(codexToml())).not.toContain('"prod-agent"');
      expect(read(codexHooks())).toContain('--env prod-agent-extra');
      expect(u.all()).toContain('names another destination');
    });

    it('does not take a hook out of the hook file when only a longer destination name starts with this one (no MCP entry left)', async () => {
      const { r } = await connected();
      writeFileSync(codexToml(), 'model = "x"\n');
      writeFileSync(codexHooks(), read(codexHooks()).replaceAll('--env prod-agent', '--env prod-agent-extra'));
      const u = again(r, { confirm: [false] });
      await runUndoAgents(u.deps, { env: 'prod' });
      expect(read(codexHooks())).toContain('prod-agent-extra');
    });

    it('keeps the record when a recorded file cannot be read at all (not "absent"): a directory where the file was', async () => {
      const { r } = await connected();
      rmSync(claudeJson());
      mkdirSync(claudeJson());
      const u = again(r, { confirm: [false] });
      expect(await runUndoAgents(u.deps, { env: 'prod' })).toBe(1);
      expect(u.all()).toContain('Not finished');
      expect(u.config.records.has('prod-agent')).toBe(true);
    });

    it('names the env in the undo command it prints, even for prod', async () => {
      const { r } = await connected();
      expect(r.all()).toContain('Undo: align connect agents --undo --env prod');
    });

    it('reports an unanswered check as unresolved: exit 1, nothing dropped locally, and how to check again', async () => {
      installClaudeCode();
      gw.rows.push({ id: '11111111-1111-4111-8111-111111111111', name: 'align-agent-my-laptop-a1b2', created_at: 'x', principal_kind: 'agent', agent_scope: 'tenant', agent_capabilities: ['read'], expires_at: null, secret: AGENT });
      const r = rig();
      await runConnectAgents(r.deps, { env: 'prod' });
      gw.hangMe = true;
      const u = again(r, { deadlineMs: 150 });
      expect(await runUndoAgents(u.deps, { env: 'prod', yes: true })).toBe(1);
      expect(u.all()).toContain('Could not tell whether the saved token still works');
      expect(u.all()).toContain('align connect agents --undo --env prod');
      expect(u.config.envs.has('prod-agent')).toBe(true);
      gw.hangMe = false;
    });

    it('does not run inside an agent', async () => {
      const { r } = await connected();
      const u = again(r, { wrapped: true });
      expect(await runUndoAgents(u.deps, { env: 'prod' })).toBe(1);
      expect(JSON.parse(read(claudeJson())).mcpServers.align).toBeDefined();
    });
  });
});

vi.setConfig({ testTimeout: 15_000 });

// The browser handoff makes the agent token, with an expiry, instead of the person pasting one.
describe('align connect agents: the browser makes the token', () => {
  const NOW = new Date('2026-12-07T12:00:00Z');
  const inDays = (n: number) => new Date(NOW.getTime() + n * 86_400_000).toISOString();
  const ROW_ID = '11111111-1111-4111-8111-111111111111';
  const row = (caps: string[] | null, exp = 30) => ({ id: ROW_ID, name: 'align-agent-my-laptop-a1b2', created_at: '2026-12-07T10:00:00Z', principal_kind: 'agent' as const, agent_scope: 'tenant' as const, agent_capabilities: caps, expires_at: inDays(exp) });
  const withHandoff = (r: Rig, result: unknown) => {
    const handoff = vi.fn().mockResolvedValue(result);
    r.deps.handoff = handoff as unknown as ConnectAgentsDeps['handoff'];
    return handoff;
  };

  it('uses the token the browser made, asks for no paste, and passes the name and the days it wants', async () => {
    installClaudeCode();
    gw.rows.push(row(['read']));
    const r = rig({ now: NOW });
    const handoff = withHandoff(r, { token: AGENT, tokenId: ROW_ID, expiresAt: inDays(30) });
    expect(await runConnectAgents(r.deps, { env: 'prod', yes: true })).toBe(0);
    expect(r.secrets).toHaveLength(0);
    expect(handoff).toHaveBeenCalledWith(expect.objectContaining({ name: 'align-agent-my-laptop-a1b2', days: 30 }));
    expect(r.all()).toContain('expires in 30 days');
    expect(r.config.getEnvironment('prod-agent').authToken).toBe(AGENT);
    expect(r.config.records.get('prod-agent')).toMatchObject({ tokenId: ROW_ID });
  });

  it('asks the browser for the days the person chose', async () => {
    installClaudeCode();
    gw.rows.push(row(['read'], 7));
    const r = rig({ now: NOW });
    const handoff = withHandoff(r, { token: AGENT, tokenId: ROW_ID, expiresAt: inDays(7) });
    expect(await runConnectAgents(r.deps, { env: 'prod', yes: true, days: 7 })).toBe(0);
    expect(handoff).toHaveBeenCalledWith(expect.objectContaining({ days: 7 }));
    expect(r.all()).toContain('expires in 7 days');
  });

  it('falls back to the by-hand steps when the browser step fails, and says why', async () => {
    installClaudeCode();
    const r = rig({ now: NOW, confirm: [true, true] });
    withHandoff(r, { error: 'no token came back (timed out)' });
    expect(await runConnectAgents(r.deps, { env: 'prod', yes: true })).toBe(0);
    expect(r.all()).toContain('The browser step did not finish: no token came back (timed out)');
    expect(r.secrets).toHaveLength(1);
    expect(r.all()).toContain('Name it exactly');
  });

  it.each([
    ['no expiry (an older server ignored the request)', null],
    ['an expiry far beyond the days asked for', 'FAR'],
    ['an expiry that is not a date', 'soon'],
    ['an expiry already past', 'PAST'],
  ])('refuses a token with %s, saves nothing and names the token to revoke', async (_label, exp) => {
    const original = installClaudeCode();
    const r = rig({ now: NOW });
    const expiresAt = exp === 'FAR' ? inDays(60) : exp === 'PAST' ? inDays(-1) : exp;
    withHandoff(r, { token: AGENT, tokenId: ROW_ID, expiresAt });
    expect(await runConnectAgents(r.deps, { env: 'prod', yes: true })).toBe(1);
    expect(r.all()).toContain('Revoke "align-agent-my-laptop-a1b2"');
    expect(read(claudeJson())).toBe(original);
    expect(r.config.envs.size).toBe(0);
  });

  it('revokes the token it just refused when it has the person\'s login and the id, and says so', async () => {
    installClaudeCode();
    gw.rows.push({ ...row(['read']), secret: AGENT });
    const r = rig({ now: NOW });
    withHandoff(r, { token: AGENT, tokenId: ROW_ID, expiresAt: null });
    expect(await runConnectAgents(r.deps, { env: 'prod', yes: true })).toBe(1);
    expect(r.all()).toContain('The token the browser made was revoked.');
    expect(gw.rows.filter((x) => x.id === ROW_ID)).toHaveLength(0);
  });

  it('revokes a browser-made token that is not token-shaped (a trailing newline), instead of leaving it live', async () => {
    const original = installClaudeCode();
    gw.rows.push({ ...row(['read']), secret: AGENT });
    const r = rig({ now: NOW });
    withHandoff(r, { token: `${AGENT}\n`, tokenId: ROW_ID, expiresAt: inDays(30) });
    expect(await runConnectAgents(r.deps, { env: 'prod', yes: true })).toBe(1);
    expect(r.all()).toContain('does not look like a token');
    expect(r.all()).toContain('The token the browser made was revoked.');
    expect(gw.rows.filter((x) => x.id === ROW_ID)).toHaveLength(0);
    expect(read(claudeJson())).toBe(original);
  });

  it('asks the person to revoke it instead when there is no login to revoke with, and sends no DELETE', async () => {
    installClaudeCode();
    gw.rows.push({ ...row(['read']), secret: AGENT });
    const r = rig({ now: NOW, loggedIn: false });
    withHandoff(r, { token: AGENT, tokenId: ROW_ID, expiresAt: null });
    expect(await runConnectAgents(r.deps, { env: 'prod', yes: true })).toBe(1);
    expect(r.all()).toContain('Revoke "align-agent-my-laptop-a1b2" in Settings');
    expect(gw.requests.some((q) => q.method === 'DELETE')).toBe(false);
    expect(gw.rows.filter((x) => x.id === ROW_ID)).toHaveLength(1);
  });

  it('revokes a browser-made token that turns out to be a person token, and a happy path revokes nothing', async () => {
    installClaudeCode();
    gw.rows.push({ ...row(['read']), secret: PERSON });
    const bad = rig({ now: NOW });
    withHandoff(bad, { token: PERSON, tokenId: ROW_ID, expiresAt: inDays(30) });
    expect(await runConnectAgents(bad.deps, { env: 'prod', yes: true })).toBe(1);
    expect(gw.rows.filter((x) => x.id === ROW_ID)).toHaveLength(0);
    gw.requests.length = 0;
    gw.rows.push(row(['read']));
    const ok = rig({ now: NOW });
    withHandoff(ok, { token: AGENT, tokenId: ROW_ID, expiresAt: inDays(30) });
    expect(await runConnectAgents(ok.deps, { env: 'prod', yes: true })).toBe(0);
    expect(gw.requests.some((q) => q.method === 'DELETE')).toBe(false);
  });

  it('refuses when the server\'s own record of the token has no expiry, whatever the browser step reported, and revokes it', async () => {
    installClaudeCode();
    gw.rows.push({ ...row(['read']), expires_at: null, secret: AGENT });
    const r = rig({ now: NOW });
    withHandoff(r, { token: AGENT, tokenId: ROW_ID, expiresAt: inDays(30) });
    expect(await runConnectAgents(r.deps, { env: 'prod', yes: true })).toBe(1);
    expect(r.all()).toContain("server's own record of the token disagrees");
    expect(gw.rows.filter((x) => x.id === ROW_ID)).toHaveLength(0);
  });

  it('accepts an expiry up to one day past the days asked for (clock skew), and not beyond', async () => {
    installClaudeCode();
    gw.rows.push(row(['read'], 8));
    const ok = rig({ now: NOW });
    withHandoff(ok, { token: AGENT, tokenId: ROW_ID, expiresAt: inDays(8) });
    expect(await runConnectAgents(ok.deps, { env: 'prod', yes: true, days: 7 })).toBe(0);
    const bad = rig({ now: NOW });
    withHandoff(bad, { token: AGENT, tokenId: ROW_ID, expiresAt: inDays(8.5) });
    expect(await runConnectAgents(bad.deps, { env: 'prod', yes: true, days: 7 })).toBe(1);
  });

  it("still refuses a person's own token if the browser step hands one back", async () => {
    const original = installClaudeCode();
    const r = rig({ now: NOW });
    withHandoff(r, { token: PERSON, tokenId: null, expiresAt: inDays(30) });
    expect(await runConnectAgents(r.deps, { env: 'prod', yes: true })).toBe(1);
    expect(r.all()).toContain('personal token');
    expect(read(claudeJson())).toBe(original);
    expect(r.config.envs.size).toBe(0);
  });

  it('a wider-than-read token from the browser still raises the capability question', async () => {
    installClaudeCode();
    gw.rows.push(row(['read', 'tool_write']));
    const r = rig({ now: NOW, confirm: [false] });
    withHandoff(r, { token: AGENT, tokenId: ROW_ID, expiresAt: inDays(30) });
    expect(await runConnectAgents(r.deps, { env: 'prod', yes: true })).toBe(1);
    expect(r.all()).toContain('wider than reading only');
  });

  it('with no login to look the token up by, asks before keeping it, and keeps the id the page sent', async () => {
    installClaudeCode();
    const r = rig({ now: NOW, loggedIn: false, confirm: [true, true] });
    withHandoff(r, { token: AGENT, tokenId: ROW_ID, expiresAt: inDays(30) });
    expect(await runConnectAgents(r.deps, { env: 'prod', yes: true })).toBe(0);
    expect(r.confirms.some((q) => q.startsWith('Keep the token anyway?'))).toBe(true);
    expect(r.config.records.get('prod-agent')).toMatchObject({ tokenId: ROW_ID });
  });

  it('--paste and ALIGN_AGENT_TOKEN each skip the browser', async () => {
    installClaudeCode();
    const a = rig({ now: NOW, confirm: [true, true] });
    const ha = withHandoff(a, { token: AGENT, tokenId: null, expiresAt: inDays(30) });
    expect(await runConnectAgents(a.deps, { env: 'prod', yes: true, paste: true })).toBe(0);
    expect(ha).not.toHaveBeenCalled();
    expect(a.secrets).toHaveLength(1);
    const b = rig({ now: NOW, env: { ALIGN_AGENT_TOKEN: AGENT } });
    const hb = withHandoff(b, { token: PERSON, tokenId: null, expiresAt: null });
    expect(await runConnectAgents(b.deps, { env: 'prod', yes: true })).toBe(0);
    expect(hb).not.toHaveBeenCalled();
  });
});

describe('align connect agents - Claude Code in a folder with a committed .mcp.json', () => {
  let leave: () => void;
  afterEach(() => { leave(); restorePlatform(); });

  it.each([['win32', false], ['linux', true]] as const)('on %s, calls Claude Code connected: %s', async (platform, connected) => {
    installClaudeCode();
    leave = inRepoWithCommittedMcpJson();
    setPlatform(platform);
    const r = rig();
    await runConnectAgents(r.deps, { env: 'prod' });
    expect(r.all().includes('  Claude Code: connected')).toBe(connected);
    expect(r.all().includes('claude mcp add --scope local align -- cmd /c align mcp --env prod-agent')).toBe(!connected);
  });
});
