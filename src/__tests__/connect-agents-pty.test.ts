import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type FakeGateway, startFakeGateway } from './helpers/fake-agent-gateway.js';
import { canPty, childEnv, productPaths, ROOT } from './helpers/share-harness.js';

/**
 * The real `align connect agents` on a real pseudo-terminal, against a fake gateway on loopback. The
 * confirm is a readline question and the token is a masked clack prompt, and a test that injects its
 * own prompts cannot see either of them break (the same reason join-pty.test.ts exists). Nothing is
 * faked here but the server; every file it touches is under a temp HOME.
 */
vi.setConfig({ testTimeout: 90_000 });
const posix = process.platform !== 'win32';

const PERSON = ['algt', 'person', 'pty'].join('_');
const AGENT = ['algt', 'agent', 'pty'].join('_');

let gw: FakeGateway;
let dir: string;
let env: Record<string, string | undefined>;
let configFile: string;

beforeAll(async () => {
  if (!posix || !canPty) return;
  gw = await startFakeGateway();
  gw.tokens.set(PERSON, { kind: 'human', email: 'ana@acme.example', tenantId: 'tenant-acme', tenantName: 'Acme' });
  gw.tokens.set(AGENT, { kind: 'agent', email: 'ana@acme.example', tenantId: 'tenant-acme', tenantName: 'Acme' });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'align-connect-pty-'));
  env = { ...childEnv(dir), ALIGN_GATEWAY_URL: gw.url, ALIGN_TOKEN: PERSON, ALIGN_ENV: undefined, ALIGN_NO_SYNC: '1', ALIGN_NO_LAUNCH: '1' };
  delete env['ALIGN_WRAPPED'];
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  configFile = path.join(productPaths(env).configDir, 'config.json');
});
afterAll(async () => {
  await gw?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

function pty(args: string[], steps: Array<[string, string]>): Promise<{ code: number; out: string }> {
  const cmd = [path.join(ROOT, 'node_modules/.bin/tsx'), path.join(ROOT, 'src/index.ts'), ...args];
  return new Promise((resolve) => {
    const p = spawn('python3', [path.join(import.meta.dirname, 'helpers', 'pty-run.py'), JSON.stringify(cmd), JSON.stringify(steps)], { env });
    let out = '';
    p.stdout.on('data', (b) => { out += b; });
    p.on('close', () => resolve(JSON.parse(out.trim().split('\n').pop()!)));
  });
}

describe.skipIf(!posix || !canPty)('align connect agents at a terminal, nothing faked', () => {
  const claudeJson = () => path.join(dir, '.claude.json');

  it('a no leaves the agent file byte-identical and saves nothing', async () => {
    const before = JSON.stringify({ numStartups: 1, mcpServers: {} }, null, 2);
    fs.writeFileSync(claudeJson(), before);
    const r = await pty(['connect', 'agents'], [['[y/N]', 'n\n']]);
    expect(r.out).toContain('Left Claude Code alone.');
    expect(r.code).toBe(0);
    expect(fs.readFileSync(claudeJson(), 'utf8')).toBe(before);
    expect(fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : '').not.toContain('prod-agent');
  });

  it('a yes, then the token typed at the masked prompt: the entry is written, the agent token is saved, and neither token is echoed', async () => {
    fs.writeFileSync(claudeJson(), JSON.stringify({ numStartups: 1, mcpServers: { other: { command: 'x' } } }, null, 2));
    const r = await pty(['connect', 'agents'], [['[y/N]', 'y\n'], // \r, the Enter key: the masked prompt submits on a carriage return and ignores a bare line feed.
    ['Paste the agent token', `${AGENT}\r`], ['only "Read decisions and run checks"', 'y\n']]);
    expect(r.out).toContain('Verified: a read-only search with the agent token');
    expect(r.code).toBe(0);
    const written = JSON.parse(fs.readFileSync(claudeJson(), 'utf8')) as { numStartups: number; mcpServers: Record<string, { args?: string[] }> };
    expect(written.numStartups).toBe(1);
    expect(written.mcpServers['other']).toEqual({ command: 'x' });
    expect(written.mcpServers['align']!.args).toEqual(['mcp', '--env', 'prod-agent']);
    const saved = JSON.parse(fs.readFileSync(configFile, 'utf8')) as { environments: Record<string, { authToken?: string }> };
    expect(saved.environments['prod-agent']!.authToken).toBe(AGENT);
    expect(r.out).not.toContain(AGENT);
    expect(fs.readFileSync(claudeJson(), 'utf8')).not.toContain(AGENT);
    expect(fs.readFileSync(claudeJson(), 'utf8')).not.toContain(PERSON);
    // The person's own token was only ever used as the person's: the agent token never as theirs.
    expect(gw.requests.filter((q) => q.method === 'POST').every((q) => q.authorization === `Bearer ${AGENT}`)).toBe(true);
  });

  it('--undo at a terminal takes the entry back out and keeps the rest', async () => {
    const r = await pty(['connect', 'agents', '--undo'], []);
    expect(r.code).toBe(0);
    expect(JSON.parse(fs.readFileSync(claudeJson(), 'utf8'))).toEqual({ numStartups: 1, mcpServers: { other: { command: 'x' } } });
    const saved = JSON.parse(fs.readFileSync(configFile, 'utf8')) as { environments?: Record<string, unknown> };
    expect(saved.environments?.['prod-agent']).toBeUndefined();
  });
});
