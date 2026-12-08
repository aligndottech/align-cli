import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerImportCommand } from '../commands/import.js';
import { buildProgram } from '../cli.js';

/** `align connect agents`, through the real Commander tree and the real config store (in the isolated test home). */
let out: string[];
let home: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  out = [];
  saved = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'], ALIGN_GATEWAY_URL: process.env['ALIGN_GATEWAY_URL'], ALIGN_ENV: process.env['ALIGN_ENV'] };
  home = mkdtempSync(path.join(os.tmpdir(), 'align-connect-cmd-home-'));
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
  // A self-hosted address, so the "Align is not set up" gate that guards the hosted default does not fire.
  process.env['ALIGN_GATEWAY_URL'] = 'http://127.0.0.1:9';
  delete process.env['ALIGN_ENV'];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { out.push(a.join(' ')); });
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmSync(home, { recursive: true, force: true });
  process.exitCode = undefined;
});

async function run(args: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerImportCommand(program);
  await program.parseAsync(['connect', 'agents', ...args], { from: 'user' });
}

describe('align connect agents (command wiring)', () => {
  it('is a subcommand of connect, with the flags the flow reads', () => {
    const connect = buildProgram().commands.find((c) => c.name() === 'connect')!;
    const agents = connect.commands.find((c) => c.name() === 'agents')!;
    expect(agents.options.map((o) => o.long).sort()).toEqual(['--client', '--dry-run', '--env', '--expires-in', '--name', '--paste', '--print', '--revoke', '--undo', '--yes']);
  });

  it.each(['0', '91', 'abc'])('--expires-in %s is refused with exit 2 before anything runs', async (v) => {
    await run(['--expires-in', v]);
    expect(out.join('\n')).toContain('whole number of days from 1 to 90');
    expect(process.exitCode).toBe(2);
  });

  it('--expires-in and --paste together are refused: one sets the browser token expiry, the other skips the browser', async () => {
    await run(['--expires-in', '7', '--paste']);
    expect(out.join('\n')).toContain('Use one');
    expect(process.exitCode).toBe(2);
  });

  it('--print reaches the flow and prints every supported agent, with the self-hosted address already accepted', async () => {
    await run(['--print']);
    const text = out.join('\n');
    expect(text).toContain('Entries for every supported agent');
    expect(text).toContain('Claude Code');
    expect(text).toContain('prod-agent');
    expect(process.exitCode).toBeUndefined();
  });

  it('--undo needs a terminal, so under the test runner it refuses and says why (the terminal path is connect-agents-pty.test.ts)', async () => {
    await run(['--undo']);
    expect(out.join('\n')).toContain('needs a terminal');
    expect(process.exitCode).toBe(1);
  });

  it('--undo with --dry-run or --print is refused before anything runs: undo changes files and those two promise not to', async () => {
    for (const flag of ['--dry-run', '--print']) {
      out = [];
      process.exitCode = undefined;
      await run(['--undo', flag]);
      expect(out.join('\n')).toContain('cannot be combined');
      expect(process.exitCode).toBe(2);
    }
  });

  it('--dry-run reaches the flow on a machine with no login, where the connect group would otherwise stop with "Align is not set up"', async () => {
    delete process.env['ALIGN_GATEWAY_URL'];
    await run(['--dry-run']);
    expect(out.join('\n')).not.toContain('not set up');
    expect(out.join('\n')).toContain('Instance: https://api.align.tech');
    expect(process.exitCode).toBeUndefined();
  });

  it('a name that is not an environment stops with the list of real ones and exit code 2', async () => {
    await run(['--env', 'nowhere', '--print']);
    expect(out.join('\n')).toContain('Unknown environment "nowhere"');
    expect(process.exitCode).toBe(2);
  });

  it('does not shadow the source connectors: `connect git` is still the git import', () => {
    const connect = buildProgram().commands.find((c) => c.name() === 'connect')!;
    expect(connect.commands.map((c) => c.name())).toEqual(expect.arrayContaining(['git', 'docs', 'github', 'agents']));
  });
});
