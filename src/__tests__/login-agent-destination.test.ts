import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConfigStore } from '../lib/config.js';
import { registerLoginCommands } from '../commands/login.js';

/** `align login` must not put a person's own token under the destination `align connect agents` made for agents. */
let out: string[];
let home: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  out = [];
  saved = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'] };
  home = mkdtempSync(path.join(os.tmpdir(), 'align-login-agent-home-'));
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
  vi.spyOn(console, 'error').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new Error(`exit:${c}`); }) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmSync(home, { recursive: true, force: true });
});

const DEST = { gatewayUrl: 'https://api.acme.example', appUrl: 'https://app.acme.example', authToken: ['algt', 'agent', 'x'].join('_'), tenantId: 't1' };

async function login(args: string[]): Promise<string | undefined> {
  const program = new Command();
  program.exitOverride();
  registerLoginCommands(program);
  try { await program.parseAsync(['login', ...args], { from: 'user' }); } catch (e) { return (e as Error).message; }
  return undefined;
}

describe('align login on a destination align connect agents made', () => {
  it('refuses, names the undo, and leaves the agent token as it was', async () => {
    const c = createConfigStore();
    c.saveTeamDestination('prod-agent', DEST);
    c.setAgentConnect('prod-agent', { env: 'prod', gatewayUrl: DEST.gatewayUrl, clients: ['Claude Code'], connectedAt: '2026-12-07T12:00:00.000Z' });
    expect(await login(['--env', 'prod-agent', '--token', 'algt_the_persons_own_token'])).toBe('exit:1');
    expect(out.join('\n')).toContain('align connect agents --undo --env prod');
    expect(createConfigStore().getEnvironment('prod-agent').authToken).toBe(DEST.authToken);
  });

  it('whoami on a logged-out agent destination points at connect agents, not at the login it would refuse', async () => {
    const c = createConfigStore();
    c.saveTeamDestination('prod-agent', DEST);
    c.clearTeamToken('prod-agent');
    c.setAgentConnect('prod-agent', { env: 'prod', gatewayUrl: DEST.gatewayUrl, clients: ['Claude Code'], connectedAt: '2026-12-07T12:00:00.000Z' });
    const program = new Command();
    program.exitOverride();
    registerLoginCommands(program);
    try { await program.parseAsync(['whoami', '--env', 'prod-agent'], { from: 'user' }); } catch { /* exit:1 */ }
    expect(out.join('\n')).toContain('Run: align connect agents --env prod  (it asks');
    expect(out.join('\n')).not.toContain('align login --env prod-agent');
  });

  it('whoami on an agent destination whose gateway was edited points at undo, not at a reconnect that would refuse', async () => {
    const c = createConfigStore();
    c.saveTeamDestination('prod-agent', DEST);
    c.setAgentConnect('prod-agent', { env: 'prod', gatewayUrl: 'https://original.example', clients: ['Claude Code'], connectedAt: '2026-12-07T12:00:00.000Z' });
    const program = new Command();
    program.exitOverride();
    registerLoginCommands(program);
    try { await program.parseAsync(['whoami', '--env', 'prod-agent'], { from: 'user' }); } catch { /* exit:1 */ }
    expect(out.join('\n')).toContain('Run: align connect agents --undo --env prod');
    expect(out.join('\n')).not.toContain('it asks for a new agent token');
  });

  it('whoami on an ordinary logged-out destination still says to log in', async () => {
    const c = createConfigStore();
    c.saveTeamDestination('acme', DEST);
    c.clearTeamToken('acme');
    const program = new Command();
    program.exitOverride();
    registerLoginCommands(program);
    try { await program.parseAsync(['whoami', '--env', 'acme'], { from: 'user' }); } catch { /* exit:1 */ }
    expect(out.join('\n')).toContain('align login --env acme');
  });

  it('still lets a destination align join made take a new token (positive control for the refusal)', async () => {
    const c = createConfigStore();
    c.saveTeamDestination('acme', DEST);
    // It stops at the terminal check (there is none here), which comes after the agent-destination refusal under test.
    const result = await login(['--env', 'acme', '--token', 'algt_new_token_value']);
    expect(out.join('\n')).not.toContain('align connect agents --undo');
    expect(result).toBe('exit:1');
  });
});
