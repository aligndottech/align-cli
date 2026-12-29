/**
 * `align --local` shows the files it will create or modify, then asks "Continue?" before writing
 * any of them. The real binary, in a scratch repo with HOME pointed at a scratch directory (so no
 * agent is detected and nothing outside the scratch repo can be touched).
 *
 * Declining must leave the folder empty. --approve and a run with no terminal must print the same
 * list and write without asking. The PTY half runs on POSIX with python3, like share-pty.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LAUNCH_AGENTS } from '../lib/launch/agents.js';
import { canPty, childEnv, ROOT } from './helpers/share-harness.js';

vi.setConfig({ testTimeout: 120_000 });

const TSX = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const ENTRY = path.join(ROOT, 'src', 'index.ts');
const AGENT_FILES = ['.claude', '.cursor', '.gemini', '.mcp.json', '.omp', '.opencode', '.pi', 'AGENTS.md', 'CLAUDE.md'];

function rig(o: { agents?: string[] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'align-confirm-writes-'));
  const work = path.join(dir, 'work');
  mkdirSync(work);
  const env = childEnv(path.join(dir, 'home'));
  mkdirSync(path.join(dir, 'home'), { recursive: true });
  env['TERM'] = 'xterm';
  // The agent picker lists installed agents first, so Enter picks a different row on a laptop that has
  // Claude Code than on a CI runner with none (there the first row is an uninstalled agent, Enter
  // re-opens the picker forever, and the list was never reached). Pin the PATH: one fake `claude`, plus
  // only what node and the pty helper need. Set NO_FAKE_AGENT=1 to drop the fake and see the CI failure.
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  for (const name of process.env['NO_FAKE_AGENT'] ? [] : o.agents ?? ['claude']) {
    writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 0\n');
    chmodSync(path.join(bin, name), 0o755);
  }
  // node itself is linked in rather than its directory put on PATH: an npm-global agent can sit beside it.
  symlinkSync(process.execPath, path.join(bin, 'node'));
  // The system tools, minus every agent Align can open: a machine with, say, Copilot CLI in /usr/bin
  // must not change how many agents this test sees. Names come from the launch table setup itself reads.
  const sys = path.join(dir, 'sys');
  mkdirSync(sys);
  const agentBins = new Set<string>(LAUNCH_AGENTS.map((a) => a.bin));
  for (const name of readdirSync('/usr/bin')) if (!agentBins.has(name) && name !== 'node') symlinkSync(path.join('/usr/bin', name), path.join(sys, name));
  env['PATH'] = [bin, sys].join(path.delimiter);
  for (const k of Object.keys(env)) if (/^(CI|GITHUB_.*|ALIGN_TOKEN|ALIGN_ENV|ALIGN_WRAPPED|ALIGN_NO_LAUNCH)$/.test(k)) delete env[k];
  const entries = () => readdirSync(work).sort();
  return { dir, work, env, entries, close: () => rmSync(dir, { recursive: true, force: true }) };
}

function pty(r: ReturnType<typeof rig>, args: string[], steps: Array<[string, string]>): Promise<{ code: number; out: string }> {
  const cmd = [process.execPath, TSX, ENTRY, ...args];
  return new Promise((resolve) => {
    const p = spawn('python3', [path.join(__dirname, 'helpers/pty-run.py'), JSON.stringify(cmd), JSON.stringify(steps)], { cwd: r.work, env: r.env });
    let out = ''; p.stdout.on('data', (b) => (out += b));
    p.on('close', () => resolve(JSON.parse(out.trim().split('\n').pop()!)));
  });
}

function plain(r: ReturnType<typeof rig>, args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [TSX, ENTRY, ...args], { cwd: r.work, env: r.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; p.stdout.on('data', (b) => (out += b)); p.stderr.on('data', (b) => (out += b));
    p.on('close', (code) => resolve({ code, out }));
  });
}

// One fake agent on PATH, so setup asks no agent question and the first prompt is the file list's.
const SKIP_CONNECTORS: [string, string] = ['Connect more sources', '\r'];

describe.skipIf(!canPty)('setup confirms the files it will write', () => {
  it('declining at "Continue?" writes none of them', async () => {
    const r = rig();
    try {
      const { out } = await pty(r, ['--local'], [['Continue?', 'n'], SKIP_CONNECTORS]);
      expect(out).toContain('Align may create or change these files:');
      expect(out).toContain('create  CLAUDE.md');
      expect(out).toContain('align use --undo');
      expect(out).toContain('Left your agent config alone');
      expect(r.entries()).toEqual([]);
    } finally { r.close(); }
  });

  it('pressing Enter (the default, yes) writes every file the list named', async () => {
    const r = rig();
    try {
      const { out } = await pty(r, ['--local'], [['Continue?', '\r'], SKIP_CONNECTORS]);
      const listed = AGENT_FILES.filter((f) => out.includes(f === '.claude' ? '.claude/settings.json' : f));
      expect(listed.length).toBe(AGENT_FILES.length);
      expect(r.entries()).toEqual([...AGENT_FILES].sort());
    } finally { r.close(); }
  });

  // The list is the disclosure and the question is real: no means nothing is written.
  it('answering no writes nothing', async () => {
    const r = rig();
    try {
      const { out } = await pty(r, ['--local'], [['Continue?', 'n\r'], SKIP_CONNECTORS]);
      expect(out).toContain('Left your agent config alone');
      expect(r.entries()).toEqual([]);
    } finally { r.close(); }
  });

  // Two agents installed: the agent question and the file list are one screen.
  it('with two agents, one question writes the files and picks the agent', async () => {
    const r = rig({ agents: ['claude', 'codex'] });
    try {
      const { out } = await pty(r, ['--local'], [['Write these files, then open which agent?', '\r'], SKIP_CONNECTORS]);
      expect(out).toContain('Align may create or change these files:');
      expect(out).not.toContain('Continue?');
      expect(out).not.toContain('Which coding agent');
      expect(r.entries()).toEqual([...AGENT_FILES].sort());
    } finally { r.close(); }
  });

  it('with two agents, "Do not write anything" writes nothing', async () => {
    const r = rig({ agents: ['claude', 'codex'] });
    try {
      // Down twice past both agents, then Enter.
      const { out } = await pty(r, ['--local'], [['Write these files, then open which agent?', '\x1b[B\x1b[B\r'], SKIP_CONNECTORS]);
      expect(out).toContain('Left your agent config alone');
      expect(r.entries()).toEqual([]);
    } finally { r.close(); }
  });

  it('--approve on a terminal prints the list, does not ask, and writes', async () => {
    const r = rig();
    try {
      const { out } = await pty(r, ['--local', '--approve'], [SKIP_CONNECTORS]);
      expect(out).toContain('Align may create or change these files:');
      expect(out).not.toContain('Continue?');
      expect(r.entries()).toEqual([...AGENT_FILES].sort());
    } finally { r.close(); }
  });
});

describe.skipIf(!canPty)('a cloud setup run with --approve', () => {
  it('does not call the tool-call check off: it may be on from before, and this run leaves it as it was', async () => {
    const r = rig();
    const server = createServer((req, res) => {
      req.resume();
      const me = { user: { id: 'u', email: 'a@b.test', role: 'member' }, tenant: { id: 'A', name: 'Acme' } };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(req.url === '/auth/me' ? me : {}));
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    try {
      const home = path.join(r.dir, 'home');
      const gatewayUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      mkdirSync(path.join(home, '.align'));
      writeFileSync(path.join(home, '.align', 'config.json'), JSON.stringify({ defaultEnv: 'prod', environments: { prod: { mode: 'auth', gatewayUrl, authToken: 't', tenantId: 'A' } } }));
      const command = `align check --tool-call claude-code --env prod --tool-call-host ${new URL(gatewayUrl).host} --tool-call-company A`;
      const settings = path.join(home, '.claude', 'settings.json');
      mkdirSync(path.dirname(settings));
      writeFileSync(settings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'mcp__.*', hooks: [{ type: 'command', command, timeout: 3 }] }] } }));
      const { out } = await pty(r, ['--approve', '--env', 'prod'], [SKIP_CONNECTORS]);
      expect(out).toContain('align mcp --check-tool-calls');
      expect(out).not.toContain('It is off');
      expect(readFileSync(settings, 'utf8')).toContain(command);
    } finally { server.closeAllConnections(); server.close(); r.close(); }
  });
});

// an agent running `align` in its own shell has no terminal. Nobody said yes, so the
// list prints and nothing is written; --approve is the scripted yes.
// The rig fakes agents as /bin/sh scripts and links the system tools from /usr/bin, so it is POSIX only.
describe.skipIf(process.platform === 'win32')('with no terminal', () => {
  it('without --approve: prints the list, does not ask, writes nothing, and names --approve', async () => {
    const r = rig();
    try {
      const { code, out } = await plain(r, ['--local']);
      expect(code).toBe(0);
      expect(out).toContain('Align may create or change these files:');
      expect(out).toContain('create  .mcp.json');
      expect(out).not.toContain('Continue?');
      expect(out).toContain('pass --approve');
      expect(r.entries()).toEqual([]);
    } finally { r.close(); }
  });

  it('with --approve: prints the list, does not ask, and writes every file it named', async () => {
    const r = rig();
    try {
      const { code, out } = await plain(r, ['--local', '--approve']);
      expect(code).toBe(0);
      expect(out).not.toContain('Continue?');
      expect(AGENT_FILES.length).toBeGreaterThan(0); // positive control for the empty case above
      expect(r.entries()).toEqual([...AGENT_FILES].sort());
    } finally { r.close(); }
  });
});
