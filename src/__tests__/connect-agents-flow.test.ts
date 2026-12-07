import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentConnectRecord, EnvironmentConfig } from '../lib/config.js';
import { type ConnectAgentsDeps, runConnectAgents, runUndoAgents } from '../lib/agent-connect/connect-flow.js';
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
  return {
    envs,
    records,
    getEnvironment: (name: string) => {
      if (name === 'prod') return builtin();
      const e = envs.get(name);
      if (!e) throw new Error(`Unknown environment "${name}"`);
      return e;
    },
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

function rig(over: { now?: Date; interactive?: boolean; loggedIn?: boolean; env?: Record<string, string | undefined>; wrapped?: boolean; confirm?: boolean[]; secret?: Array<string | null>; onConfirm?: (q: string) => void } = {}): Rig {
  const config = fakeConfig(gw.url, over.loggedIn ?? true);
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
  saved = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'] };
  home = mkdtempSync(path.join(os.tmpdir(), 'align-connect-home-'));
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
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

    it('with no terminal and no --yes, shows the diff and writes nothing', async () => {
      const original = installClaudeCode();
      const r = rig({ interactive: false });
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(1);
      expect(r.all()).toContain('+        "prod-agent"');
      expect(r.all()).toContain('needs your yes');
      expect(read(claudeJson())).toBe(original);
      expect(gw.requests).toHaveLength(0);
    });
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
      for (const name of ['Claude Desktop', 'Claude Code', 'Cursor', 'Windsurf', 'VS Code', 'Zed', 'Codex', 'Copilot CLI', 'pi', 'Gemini CLI', 'OpenCode']) {
        expect(r.all()).toContain(name);
      }
      expect(r.all()).toContain('"--env"');
      expect(r.all()).toContain('prod-agent');
      expect(r.all()).toContain('[mcp_servers.align]');
      expect(gw.requests).toHaveLength(0);
    });

    it('with no supported agent on the machine, prints the manual entries and exits cleanly', async () => {
      const r = rig();
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(0);
      expect(r.all()).toContain('No supported agent was found');
      expect(r.all()).toContain('mcpServers');
      expect(r.secrets).toHaveLength(0);
    });
  });

  describe('connecting', () => {
    it('shows the diffs, asks per agent, checks the agent token, then writes: unrelated settings kept, the entry names the destination, no secret in any file', async () => {
      const claudeBefore = installClaudeCode();
      installCodex();
      const r = rig();
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(0);

      // The diff came before the question, and each question names the file.
      expect(r.confirms).toHaveLength(2);
      expect(r.confirms[0]).toContain(claudeJson());
      expect(r.confirms[1]).toContain(codexToml());
      expect(r.confirms[1]).toContain(codexHooks());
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

    it('with no login of its own and no terminal, refuses rather than skip the tenant check', async () => {
      installClaudeCode();
      const r = rig({ loggedIn: false, interactive: false, env: { ALIGN_AGENT_TOKEN: AGENT } });
      expect(await runConnectAgents(r.deps, { env: 'prod', yes: true })).toBe(1);
      expect(r.config.envs.size).toBe(0);
    });

    it('takes the token from ALIGN_AGENT_TOKEN, so a script with --yes needs no terminal', async () => {
      installClaudeCode();
      const r = rig({ interactive: false, env: { ALIGN_AGENT_TOKEN: AGENT } });
      expect(await runConnectAgents(r.deps, { env: 'prod', yes: true })).toBe(0);
      expect(r.secrets).toHaveLength(0);
      expect(r.config.getEnvironment('prod-agent').authToken).toBe(AGENT);
    });

    it('does not print the steps for making a token to someone who already has it in ALIGN_AGENT_TOKEN', async () => {
      installClaudeCode();
      const r = rig({ interactive: false, env: { ALIGN_AGENT_TOKEN: AGENT } });
      await runConnectAgents(r.deps, { env: 'prod', yes: true });
      expect(r.all()).not.toContain('Name it exactly');
    });

    it('with --yes but no token and no terminal, stops before writing anything', async () => {
      const original = installClaudeCode();
      const r = rig({ interactive: false });
      expect(await runConnectAgents(r.deps, { env: 'prod', yes: true })).toBe(1);
      expect(r.all()).toContain('ALIGN_AGENT_TOKEN');
      expect(read(claudeJson())).toBe(original);
    });

    it('tells the person to make the token in the web app, with the exact name and the read-only setting', async () => {
      installClaudeCode();
      const r = rig();
      await runConnectAgents(r.deps, { env: 'prod' });
      expect(r.all()).toContain('Name it exactly: align-agent-my-laptop');
      expect(r.all()).toContain('/settings?tab=api-tokens');
      expect(r.all()).toContain('leave only "Read decisions and run checks"');
      expect(r.all()).toContain('Agent tokens have no expiry');
    });

    describe('what the token may do, read from the server when the CLI has a login to ask with', () => {
      const row = (caps: string[] | null) => ({ id: '11111111-1111-4111-8111-111111111111', name: 'align-agent-my-laptop', created_at: '2026-12-07T10:00:00Z', principal_kind: 'agent' as const, agent_scope: 'tenant' as const, agent_capabilities: caps, expires_at: null });

      it('a read-only token raises no question and its id is kept for the undo', async () => {
        installClaudeCode();
        gw.rows.push(row(['read']));
        const r = rig();
        expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(0);
        expect(r.confirms).toHaveLength(1);
        expect(r.config.records.get('prod-agent')).toMatchObject({ tokenId: '11111111-1111-4111-8111-111111111111', tokenName: 'align-agent-my-laptop' });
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
      expect(await runConnectAgents(r.deps, { env: 'prod' })).toBe(0);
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
      gw.rows.push({ id: '11111111-1111-4111-8111-111111111111', name: 'align-agent-my-laptop', created_at: 'x', principal_kind: 'agent', agent_scope: 'tenant', agent_capabilities: ['read'], expires_at: null });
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
      gw.rows.push({ id: '11111111-1111-4111-8111-111111111111', name: 'align-agent-my-laptop', created_at: 'x', principal_kind: 'agent', agent_scope: 'tenant', agent_capabilities: ['read'], expires_at: null });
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

    it('does not run inside an agent', async () => {
      const { r } = await connected();
      const u = again(r, { wrapped: true });
      expect(await runUndoAgents(u.deps, { env: 'prod' })).toBe(1);
      expect(JSON.parse(read(claudeJson())).mcpServers.align).toBeDefined();
    });
  });
});

vi.setConfig({ testTimeout: 15_000 });
