import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentConnectRecord } from '../lib/config.js';
import { createConfigStore } from '../lib/config.js';
import { joinRefusalForAgentName, loginRefusalForAgentName, mcpRefusalForSwappedToken, tokenFingerprint } from '../lib/agent-connect/agent-destination.js';
import { loginInteractive, saveTeamToken } from '../lib/login-flow.js';
import { registerLoginCommands } from '../commands/login.js';
import { registerMcpCommand } from '../commands/mcp.js';

// Built by joining, so no literal here looks like a credential to the secret scanner.
const AGENT = ['algt', 'agent', 'one'].join('_');
const PERSON = ['algt', 'person', 'one'].join('_');
const GW = 'https://api.acme.example';
const OTHER_GW = 'https://api.elsewhere.example';
const dest = (token: string, gatewayUrl = GW) => ({ gatewayUrl, appUrl: 'https://app.acme.example', authToken: token, tenantId: 't1' });
const record = (over: Partial<AgentConnectRecord> = {}): AgentConnectRecord => ({
  env: 'prod', gatewayUrl: GW, clients: ['Codex'], connectedAt: '2026-12-07T12:00:00.000Z', tokenSha256: tokenFingerprint(AGENT), ...over,
});

let home: string;
let saved: Record<string, string | undefined>;
const KEYS = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'PI_CODING_AGENT_DIR', 'APPDATA', 'ALIGN_TOKEN', 'ALIGN_ENV', 'ALIGN_GATEWAY_URL'];
let err: string[];
let log: string[];
beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  home = mkdtempSync(path.join(os.tmpdir(), 'align-agent-choke-home-'));
  for (const k of ['XDG_CONFIG_HOME', 'PI_CODING_AGENT_DIR', 'APPDATA']) { process.env[k] = path.join(home, k); mkdirSync(process.env[k]!, { recursive: true }); }
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
  for (const k of ['ALIGN_TOKEN', 'ALIGN_ENV', 'ALIGN_GATEWAY_URL']) delete process.env[k];
  err = [];
  log = [];
  vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => { err.push(String(s)); return true; }) as never);
  vi.spyOn(console, 'error').mockImplementation(((...a: unknown[]) => { err.push(a.join(' ')); }) as never);
  vi.spyOn(console, 'log').mockImplementation(((...a: unknown[]) => { log.push(a.join(' ')); }) as never);
  vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new Error(`exit:${c}`); }) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmSync(home, { recursive: true, force: true });
});

function agentDest(token = AGENT, gatewayUrl = GW, rec: Partial<AgentConnectRecord> = {}) {
  const c = createConfigStore();
  c.saveTeamDestination('prod-agent', dest(token, gatewayUrl));
  c.setAgentConnect('prod-agent', record(rec));
  return c;
}

describe('getEnvironment: every command given --env <agent destination> (align check hooks included) reads through the guard', () => {
  it('hands the saved agent token to a caller, and the same destination holding any other token gets none (two different tokens)', () => {
    expect(agentDest().getEnvironment('prod-agent').authToken).toBe(AGENT);
    expect(agentDest(PERSON).getEnvironment('prod-agent').authToken).toBeNull();
    expect(agentDest(`${AGENT}-edited`).getEnvironment('prod-agent').authToken).toBeNull();
  });
  it('a hand-edited gateway URL gets no token even when the token is the saved one, and a trailing slash is not an edit', () => {
    expect(agentDest(AGENT, OTHER_GW).getEnvironment('prod-agent').authToken).toBeNull();
    const c = createConfigStore();
    c.saveTeamDestination('prod-agent', dest(AGENT));
    c.setAgentConnect('prod-agent', record({ gatewayUrl: `${GW}/` }));
    expect(c.getEnvironment('prod-agent').authToken).toBe(AGENT);
  });
  it('a URL edit is caught on a record from before fingerprints, which still holds a gateway URL', () => {
    const { tokenSha256: _gone, ...legacy } = record();
    const c = createConfigStore();
    c.saveTeamDestination('prod-agent', dest(AGENT, OTHER_GW));
    c.setAgentConnect('prod-agent', legacy);
    expect(c.getEnvironment('prod-agent').authToken).toBeNull();
    c.saveTeamDestination('prod-agent', dest(AGENT));
    expect(c.getEnvironment('prod-agent').authToken).toBe(AGENT);
  });
  it('getHeldEnvironment is the unguarded read connect and undo compare against', () => {
    expect(agentDest(PERSON).getHeldEnvironment('prod-agent').authToken).toBe(PERSON);
  });
  it('a destination with no agent record is untouched', () => {
    const c = createConfigStore();
    c.saveTeamDestination('acme', dest(PERSON));
    expect(c.getEnvironment('acme').authToken).toBe(PERSON);
  });
});

describe('the login choke point: loginInteractive and saveTeamToken refuse an agent destination', () => {
  it('loginInteractive returns false before any network call and writes nothing', async () => {
    const c = agentDest();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const ok = await loginInteractive(c.getHeldEnvironment('prod-agent'), 'prod-agent', c);
    expect(ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(c.getHeldEnvironment('prod-agent').authToken).toBe(AGENT);
  });
  it('saveTeamToken refuses with the same sentence and keeps the agent token', async () => {
    const c = agentDest();
    const r = await saveTeamToken(c.getHeldEnvironment('prod-agent'), 'prod-agent', PERSON, c, { wrapped: false, tty: true });
    expect(r).toBe(loginRefusalForAgentName(c, 'prod-agent'));
    expect(c.getHeldEnvironment('prod-agent').authToken).toBe(AGENT);
  });
  it('a destination that is not an agent one still logs in through saveTeamToken (the guard is not a blanket refusal)', async () => {
    const c = createConfigStore();
    c.saveTeamDestination('acme', dest(PERSON));
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    const r = await saveTeamToken(c.getEnvironment('acme'), 'acme', AGENT, c, { wrapped: false, tty: true });
    // It got as far as asking the gateway, which is what the refusal would have prevented.
    expect(r).toContain('api.acme.example');
    expect(r).not.toContain('agent token that align connect agents saved');
  });
});

describe('align logout on an agent destination', () => {
  async function run(args: string[]): Promise<string | undefined> {
    const program = new Command();
    program.exitOverride();
    registerLoginCommands(program);
    try { await program.parseAsync(args, { from: 'user' }); } catch (e) { return (e as Error).message; }
    return undefined;
  }
  it('refuses, points at undo, and leaves the agent token in place', async () => {
    const c = agentDest();
    expect(await run(['logout', '--env', 'prod-agent'])).toBe('exit:1');
    expect(err.join('')).toContain('align connect agents --undo');
    expect(c.getHeldEnvironment('prod-agent').authToken).toBe(AGENT);
    expect(log.join('')).not.toContain('Logged out');
  });
  it('still logs a plain team destination out', async () => {
    const c = createConfigStore();
    c.saveTeamDestination('acme', dest(PERSON));
    expect(await run(['logout', '--env', 'acme'])).toBeUndefined();
    expect(c.getEnvironment('acme').authToken).toBeNull();
  });
});

describe('align mcp: the gateway URL is part of what the record vouches for', () => {
  async function runMcp(): Promise<string | undefined> {
    const program = new Command();
    program.exitOverride();
    registerMcpCommand(program);
    try { await program.parseAsync(['mcp', '--env', 'prod-agent'], { from: 'user' }); } catch (e) { return (e as Error).message; }
    return undefined;
  }
  it('refuses the saved agent token under a different gateway, naming the URL and not the token', async () => {
    agentDest(AGENT, OTHER_GW);
    expect(await runMcp()).toBe('exit:1');
    expect(err.join('')).toContain('gateway');
    expect(err.join('')).not.toContain(AGENT);
  });
});

describe('refusal texts never paste record.env from the config file unvalidated', () => {
  const EVIL = 'prod; touch /tmp/pwned';
  const store = (r: AgentConnectRecord) => ({ getAgentConnect: () => r });
  it('join, login and mcp texts drop the --env flag for an unsafe value and keep it for a safe one', () => {
    const bad = record({ env: EVIL });
    for (const t of [joinRefusalForAgentName(store(bad), 'prod-agent')!, loginRefusalForAgentName(store(bad), 'prod-agent')!, mcpRefusalForSwappedToken(store(bad), 'prod-agent', PERSON)!]) {
      expect(t).not.toContain('touch');
      expect(t).not.toContain(';');
      expect(t).toContain('align connect agents --undo');
    }
    expect(loginRefusalForAgentName(store(record({ env: 'preview' })), 'prod-agent')).toContain('--undo --env preview');
    expect(loginRefusalForAgentName(store(record({ env: 'acme-team' })), 'work')).toContain('--undo --env acme-team --name work');
  });
});
