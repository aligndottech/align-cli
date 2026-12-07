import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentConnectRecord } from '../lib/config.js';
import { createConfigStore } from '../lib/config.js';
import { agentTokenSwapped, joinRefusalForAgentName, mcpRefusalForSwappedToken, tokenFingerprint } from '../lib/agent-connect/agent-destination.js';
import { registerMcpCommand } from '../commands/mcp.js';

// Built by joining, so no literal here looks like a credential to the secret scanner.
const AGENT = ['algt', 'agent', 'one'].join('_');
const PERSON = ['algt', 'person', 'one'].join('_');

const record = (over: Partial<AgentConnectRecord> = {}): AgentConnectRecord => ({
  env: 'prod', gatewayUrl: 'https://api.acme.example', clients: ['Codex'], connectedAt: '2026-12-07T12:00:00.000Z', tokenSha256: tokenFingerprint(AGENT), ...over,
});
const store = (r: AgentConnectRecord | null) => ({ getAgentConnect: () => r });

describe('agentTokenSwapped: what the destination holds now, against what connect saved', () => {
  it('is false for the token connect saved, and true for any other token (two different ones)', () => {
    expect(agentTokenSwapped(store(record()), 'prod-agent', AGENT)).toBe(false);
    expect(agentTokenSwapped(store(record()), 'prod-agent', PERSON)).toBe(true);
    expect(agentTokenSwapped(store(record()), 'prod-agent', `${AGENT}x`)).toBe(true);
  });
  it('says nothing for a destination that is not an agent one, a record with no fingerprint, or no token held', () => {
    expect(agentTokenSwapped(store(null), 'acme', PERSON)).toBe(false);
    const { tokenSha256: _gone, ...legacy } = record();
    expect(agentTokenSwapped(store(legacy), 'prod-agent', PERSON)).toBe(false);
    expect(agentTokenSwapped(store(record()), 'prod-agent', null)).toBe(false);
  });
});

describe('the refusal texts', () => {
  it('join: names the agent token, the undo with the right flags, and the other-name way out', () => {
    const t = joinRefusalForAgentName(store(record()), 'prod-agent')!;
    expect(t).toContain('agent token');
    expect(t).toContain('align connect agents --undo --env prod');
    expect(t).not.toContain('--name prod-agent');
    expect(t).toContain('--name <name>');
    expect(joinRefusalForAgentName(store(record()), 'work')).toContain('--undo --env prod --name work');
    expect(joinRefusalForAgentName(store(null), 'prod-agent')).toBeNull();
  });
  it('mcp: refuses a swapped token, and starts for the saved one', () => {
    expect(mcpRefusalForSwappedToken(store(record()), 'prod-agent', PERSON)).toContain('not the one that was saved');
    expect(mcpRefusalForSwappedToken(store(record()), 'prod-agent', AGENT)).toBeNull();
  });
  it('mcp: a record with no fingerprint cannot vouch for the token, so it refuses and says to connect again (records only exist on builds from main)', () => {
    const { tokenSha256: _gone, ...legacy } = record();
    const t = mcpRefusalForSwappedToken(store(legacy), 'prod-agent', AGENT)!;
    expect(t).toContain('align connect agents --env prod');
    expect(t).toContain('no fingerprint');
    expect(mcpRefusalForSwappedToken(store(legacy), 'prod-agent', null)).toBeNull();
    expect(mcpRefusalForSwappedToken(store(null), 'acme', PERSON)).toBeNull();
  });
});

describe('align mcp on a destination whose token was swapped', () => {
  let home: string;
  let saved: Record<string, string | undefined>;
  const KEYS = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'PI_CODING_AGENT_DIR', 'APPDATA', 'ALIGN_TOKEN', 'ALIGN_ENV', 'ALIGN_GATEWAY_URL'];
  let err: string[];
  let out: string[];
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    home = mkdtempSync(path.join(os.tmpdir(), 'align-mcp-swap-home-'));
    for (const k of ['XDG_CONFIG_HOME', 'PI_CODING_AGENT_DIR', 'APPDATA']) { process.env[k] = path.join(home, k); mkdirSync(process.env[k]!, { recursive: true }); }
    process.env['HOME'] = home;
    process.env['USERPROFILE'] = home;
    delete process.env['ALIGN_TOKEN'];
    delete process.env['ALIGN_ENV'];
    delete process.env['ALIGN_GATEWAY_URL'];
    err = [];
    out = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => { err.push(String(s)); return true; }) as never);
    vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out.push(String(s)); return true; }) as never);
    vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new Error(`exit:${c}`); }) as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(home, { recursive: true, force: true });
  });

  async function runMcp(): Promise<string | undefined> {
    const program = new Command();
    program.exitOverride();
    registerMcpCommand(program);
    try { await program.parseAsync(['mcp', '--env', 'prod-agent'], { from: 'user' }); } catch (e) { return (e as Error).message; }
    return undefined;
  }
  const dest = (token: string) => ({ gatewayUrl: 'https://api.acme.example', appUrl: 'https://app.acme.example', authToken: token, tenantId: 't1' });

  it('refuses before the server starts, names why, and prints nothing on stdout (the protocol channel)', async () => {
    const c = createConfigStore();
    c.saveTeamDestination('prod-agent', dest(PERSON));
    c.setAgentConnect('prod-agent', record());
    expect(await runMcp()).toBe('exit:1');
    expect(err.join('')).toContain('not the one that was saved');
    expect(err.join('')).toContain('align connect agents --undo --env prod');
    expect(err.join('')).not.toContain('align mcp server started');
    expect(out).toEqual([]);
    expect(err.join('')).not.toContain(PERSON);
  });

  it('a hand edit is the same: the saved agent token replaced by another one in the file', async () => {
    const c = createConfigStore();
    c.saveTeamDestination('prod-agent', dest(AGENT));
    c.setAgentConnect('prod-agent', record());
    c.saveTeamDestination('prod-agent', dest(`${AGENT}-edited`));
    expect(await runMcp()).toBe('exit:1');
  });
});
