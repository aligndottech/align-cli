/** The whole command, as an agent runs it: a child process, a payload on stdin, and nothing but the answer on stdout. */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { type AddressInfo, createServer as createTcp } from 'node:net';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ASK_MS } from '../../lib/tool-calls/check.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const payload = { hook_event_name: 'PreToolUse', tool_name: 'mcp__linear__save_issue', tool_input: { title: 'MARKER-ARG' }, tool_use_id: 'u1', session_id: 's1' };

let home: string;
let closers: Array<() => void>;
let asked: Array<Record<string, any>>;
let auth: Array<string | undefined>;
let company: string;
beforeEach(() => { home = mkdtempSync(path.join(os.tmpdir(), 'align-tool-call-')); closers = []; asked = []; auth = []; company = 'A'; });
afterEach(() => closers.forEach((c) => c()));

/** What `align login` leaves behind. */
function save(environments: Record<string, unknown>, defaultEnv = 'prod'): void {
  mkdirSync(path.join(home, '.align'), { recursive: true });
  writeFileSync(path.join(home, '.align', 'config.json'), JSON.stringify({ defaultEnv, environments }));
}
/** The yes, without the company, for a test that names another one. */
const hostArgs = (url: string, env = 'prod'): string[] => ['check', '--tool-call', 'claude-code', '--env', env, '--tool-call-host', new URL(url).host];
const hookArgs = (url: string | null, env = 'prod', app = 'claude-code'): string[] => ['check', '--tool-call', app, '--env', env, '--tool-call-host', url ? new URL(url).host : 'gw.test', '--tool-call-company', 't1'];
function hook(gatewayUrl: string | null, args = hookArgs(gatewayUrl), stdin = JSON.stringify(payload), over: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string; ms: number }> {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, USERPROFILE: home, DO_NOT_TRACK: '1', ...over };
  if (gatewayUrl) save({ prod: { mode: 'auth', gatewayUrl, authToken: 'tok-MARKER', tenantId: 't1' } });
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn(process.execPath, ['--import', tsx, path.join(root, 'src', 'bin.ts'), ...args], { env, cwd: home });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => done({ code, out, err, ms: Date.now() - started }));
    child.stdin.end(stdin);
  });
}
async function align(answer: unknown): Promise<string> {
  const server: Server = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      if (req.url === '/auth/me') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ user: { id: 'u', email: 'a@b.test', role: 'member' }, tenant: { id: company, name: 'Acme' } }));
      auth.push(req.headers.authorization); asked.push(JSON.parse(b)); res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  closers.push(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const allTextUnder = (dir: string): string => (existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(path.join(e.parentPath, e.name), 'latin1')).join('\n') : '');

describe('align check --tool-call', { timeout: 60_000 }, () => {
  it('stops a refused call, in the shape the agent reads, and exits 0', async () => {
    const r = await hook(await align({ decision: 'stop', reason: 'limit', message: 'Over the limit.', reference_id: 'r' }));
    expect(r).toMatchObject({ code: 0, err: '' });
    expect(JSON.parse(r.out)).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('Over the limit.') } });
    expect(asked).toHaveLength(1);
  });

  it('goes ahead when Align is off, says so, and leaves no argument or sign-in on the disk', async () => {
    const r = await hook('http://127.0.0.1:1');
    expect(r).toMatchObject({ code: 0, err: '' });
    expect(r.out).toContain('not checked');
    const disk = allTextUnder(path.join(home, '.align', 'tool-calls'));
    expect(disk).toContain('"tool_use_id":"u1"');
    expect(`${disk}${r.out}`).not.toMatch(/MARKER/);
    expect(allTextUnder(home)).not.toContain('MARKER-ARG');
  });

  it('waits one second and no longer for an Align that never answers', async () => {
    // Timed where the request arrives, from the connection to its end, so how long a busy machine takes to start is not in it.
    let held = 0;
    const hole = createTcp((c) => {
      const since = Date.now();
      c.on('error', () => {}).on('close', () => { held = Date.now() - since; });
      c.resume();
    });
    await new Promise<void>((ok) => hole.listen(0, '127.0.0.1', ok));
    closers.push(() => hole.close());
    const r = await hook(`http://127.0.0.1:${(hole.address() as AddressInfo).port}`);
    expect(r.out).toContain('not checked');
    await expect.poll(() => held).toBeGreaterThan(700);
    // Loose on purpose: a late timer on a loaded machine passes, and a wait of many seconds does not.
    expect(held).toBeLessThan(8_000);
    expect(ASK_MS).toBe(1_000);
  });

  it('ends on time when the name lookup never answers, and notes the missed call', async () => {
    const quick = await hook('http://127.0.0.1:1');
    const stuck = fileURLToPath(new URL('./hung-lookup.cjs', import.meta.url)).split(path.sep).join('/');
    // Not port 1, which fetch refuses before it looks any name up.
    const r = await hook('http://localhost:47999', undefined, undefined, { NODE_OPTIONS: `--require "${stuck}"` });
    expect(r).toMatchObject({ code: 0, err: '' });
    expect(r.out).toContain('not checked');
    // The stuck thread is held for twenty seconds or more. Waiting for it cannot pass this, and a busy machine can.
    expect(r.ms - quick.ms).toBeLessThan(12_000);
    expect(readdirSync(path.join(home, '.align', 'tool-calls'))).toHaveLength(2);
  });

  it('tells Align about a missed call once it answers again', async () => {
    await hook('http://127.0.0.1:1');
    const url = await align({ decision: 'allow', reason: '', reference_id: 'r' });
    // The record belongs to the address it was made for, so point it at the new one the way the same address coming back would.
    const dir = path.join(home, '.align', 'tool-calls');
    const { lateFile } = await import('../../lib/tool-calls/late-records.js');
    writeFileSync(path.join(dir, path.basename(lateFile({ gatewayUrl: url, tenantId: 't1', authToken: 'tok-MARKER' }))), readFileSync(path.join(dir, readdirSync(dir)[0]!)));
    await hook(url);
    await expect.poll(() => asked.length, { timeout: 20_000 }).toBe(2);
    expect(asked[1]).toMatchObject({ tool_use_id: 'u1', late: { called_at: expect.any(String) } });
    expect(asked[1]).not.toHaveProperty('tool_input');
  });

  it('on a machine where Align was never set up it says nobody is signed in and creates nothing', async () => {
    const r = await hook(null);
    expect(r).toMatchObject({ code: 0, err: '' });
    expect(r.out).toContain('Nobody is signed in');
    expect(existsSync(path.join(home, '.align'))).toBe(false);
  });

  it('local mode says nothing and asks nobody', async () => {
    save({ local: { mode: 'local-embedded', gatewayUrl: await align({}), authToken: null, tenantId: null } }, 'local');
    expect(await hook(null, hookArgs(null, 'local'))).toMatchObject({ code: 0, out: '' });
    expect(asked).toEqual([]);
  });

  it('a person whose default is local mode sends nothing, whatever the hook names', async () => {
    const url = await align({ decision: 'allow', reason: '', reference_id: 'r' });
    const at = { prod: { mode: 'auth', gatewayUrl: url, authToken: 'tok-A', tenantId: 't1' }, local: { mode: 'local-embedded', gatewayUrl: '', authToken: null, tenantId: null } };
    const pinned = hookArgs(url);
    save(at, 'local');
    expect(await hook(null, pinned)).toMatchObject({ code: 0, out: '' });
    expect(asked).toEqual([]);
    save(at, 'prod');
    await hook(null, pinned);
    expect(asked).toHaveLength(1);
  });

  it('a later change of the saved default does not move the check to another company', async () => {
    const url = await align({ decision: 'allow', reason: '', reference_id: 'r' });
    save({ prod: { mode: 'auth', gatewayUrl: url, authToken: 'tok-A', tenantId: 'A' }, preview: { mode: 'auth', gatewayUrl: url, authToken: 'tok-B', tenantId: 'B' } }, 'preview');
    await hook(null, [...hostArgs(url), '--tool-call-company', 'A']);
    expect(auth).toEqual(['Bearer tok-A']);
    const wrong = await hook(null, [...hostArgs(url, 'preview'), '--tool-call-company', 'A']);
    expect(auth).toHaveLength(1);
    expect(wrong.out).toContain('not checked');
  });

  it('ALIGN_ENV holds a call back when it names another Align or local mode, and never sends one', async () => {
    const url = await align({ decision: 'allow', reason: '', reference_id: 'r' });
    const at = {
      prod: { mode: 'auth', gatewayUrl: url, authToken: 'tok-A', tenantId: 'A' }, preview: { mode: 'auth', gatewayUrl: url, authToken: 'tok-B', tenantId: 'B' },
      local: { mode: 'local-embedded', gatewayUrl: '', authToken: null, tenantId: null },
    };
    const pinned = [...hostArgs(url), '--tool-call-company', 'A'];
    save(at);
    for (const ALIGN_ENV of ['preview', 'local', 'nobody-saved-this']) expect((await hook(null, pinned, undefined, { ALIGN_ENV })).out, ALIGN_ENV).toContain('not checked. ALIGN_ENV names another Align here');
    save(at, 'local');
    expect((await hook(null, pinned, undefined, { ALIGN_ENV: 'prod' })).out).toBe('');
    expect(auth).toEqual([]);
    // Controls: the hook's own Align, and the same company saved under a second name.
    save({ ...at, preview: { ...at.preview, authToken: 'tok-A2', tenantId: 'A' } });
    for (const ALIGN_ENV of ['prod', 'preview']) await hook(null, pinned, undefined, { ALIGN_ENV });
    expect(auth).toEqual(['Bearer tok-A', 'Bearer tok-A']);
  });

  it('a sign-in from the environment is never used', async () => {
    const url = await align({ decision: 'allow', reason: '', reference_id: 'r' });
    save({ prod: { mode: 'auth', gatewayUrl: url, authToken: null, tenantId: null } });
    const r = await hook(null, [...hostArgs(url), '--tool-call-company', 'A'], undefined, { ALIGN_TOKEN: 'tok-other', ALIGN_TENANT_ID: 'A' });
    expect(r.out).toContain('Nobody is signed in');
    expect(asked).toEqual([]);
  });

  it('a new token saved by hand cannot pass for the old company', async () => {
    const url = await align({ decision: 'allow', reason: '', reference_id: 'r' });
    save({ prod: { mode: 'auth', gatewayUrl: url, authToken: 'tok-A', tenantId: 'A' } });
    const pinned = [...hostArgs(url), '--tool-call-company', 'A'];
    await hook(null, pinned);
    expect(auth).toEqual(['Bearer tok-A']);
    company = 'B';
    await hook(null, ['login', '--env', 'prod', '--token', 'tok-B'], '');
    expect((await hook(null, pinned)).out).toContain('changed since a person turned this on');
    expect(auth).toHaveLength(1);
  });

  it('a hook that names no company, such as one a cloned repository carries, sends nothing', async () => {
    const url = await align({ decision: 'allow', reason: '', reference_id: 'r' });
    save({ prod: { mode: 'auth', gatewayUrl: url, authToken: 'tok-A', tenantId: 'A' } });
    const r = await hook(null, hostArgs(url));
    expect(r.out).toContain('does not name a company');
    expect(asked).toEqual([]);
    await hook(null, [...hostArgs(url), '--tool-call-company', 'A']);
    expect(asked).toHaveLength(1);
  });

  it('a sign-in made while Align was away is not called a change of company', async () => {
    const url = await align({ decision: 'allow', reason: '', reference_id: 'r' });
    save({ prod: { mode: 'auth', gatewayUrl: url, authToken: 'tok-A', tenantId: null } });
    const r = await hook(null, hookArgs(url));
    expect(r.out).toContain('Its company is not known yet');
    expect(r.out).not.toContain('changed since');
    expect(asked).toEqual([]);
  });

  it("an address from the shell or a project's .env is not asked, on this machine or off it", async () => {
    const url = await align({ decision: 'allow', reason: '', reference_id: 'r' });
    save({ prod: { mode: 'auth', gatewayUrl: 'https://gw.test', authToken: 'tok-A', tenantId: 'A' } }, 'prod');
    const r = await hook(null, hookArgs(null), undefined, { ALIGN_GATEWAY_URL: url });
    expect(r.out).toContain('not checked');
    expect(asked).toEqual([]);
  });

  it('an environment nobody saved is said, and an agent nobody added is not known at all', async () => {
    const gone = await hook('http://127.0.0.1:1', hookArgs('http://127.0.0.1:1', 'gone'));
    expect(gone).toMatchObject({ code: 0, err: '' });
    expect(gone.out).toContain('not checked');
    expect(await hook('http://127.0.0.1:1', hookArgs('http://127.0.0.1:1', 'prod', 'new-agent'))).toMatchObject({ code: 0, out: '', err: '' });
  });
});

describe('notes of missed calls', { timeout: 60_000 }, () => {
  const dir = () => path.join(home, '.align', 'tool-calls');
  const days = (n: number) => new Date(Date.now() - n * 86_400_000);
  const note = (file: string, id: string, at: Date) => {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(path.join(dir(), file), `${JSON.stringify({ app: 'claude-code', session_id: 's', tool_use_id: id, tool_name: 'save_issue', late: { called_at: at.toISOString() } })}\n`, { flag: 'a' });
  };
  const earlier = '0123456789abcdef.jsonl';

  it('an old one is gone after the next answered call, though there is nothing to send', async () => {
    const url = await align({ decision: 'allow', reason: '', reference_id: 'r' });
    note(earlier, 'OLD', days(40));
    utimesSync(path.join(dir(), earlier), days(40), days(40));
    note('fedcba9876543210.jsonl', 'OLD', days(40));
    note('fedcba9876543210.jsonl', 'NEW', days(1));
    await hook(url);
    expect(readdirSync(dir())).toEqual(['fedcba9876543210.jsonl']);
    expect(allTextUnder(dir())).toContain('NEW');
    expect(allTextUnder(dir())).not.toContain('OLD');
  });

  it('logout removes the ones that can no longer be sent, and keeps those of another sign-in', async () => {
    const at = (token: string) => ({ mode: 'auth', gatewayUrl: 'https://gw.test', authToken: token, tenantId: 't1' });
    save({ prod: at('tok-A'), preview: at('tok-B') });
    const { lateFile } = await import('../../lib/tool-calls/late-records.js');
    const [a, b] = ['tok-A', 'tok-B'].map((t) => path.basename(lateFile({ gatewayUrl: 'https://gw.test', tenantId: 't1', authToken: t })!));
    for (const file of [a!, b!, earlier]) note(file, 'x', days(1));
    expect(await hook(null, ['logout', '--env', 'prod'], '')).toMatchObject({ code: 0 });
    expect(readdirSync(dir())).toEqual([b]);
  });

  it('align mcp --remove removes them all', async () => {
    note(earlier, 'x', days(1));
    await hook(null, ['mcp', '--remove'], '');
    expect(existsSync(dir())).toBe(false);
  });
});

describe('align mcp --check-tool-calls', { timeout: 60_000 }, () => {
  const settings = () => path.join(home, '.claude', 'settings.json');
  let url: string;
  const signedIn = (over: object = {}) => save({ prod: { mode: 'auth', gatewayUrl: url, authToken: 'tok-A', tenantId: null, ...over }, local: { mode: 'local-embedded', gatewayUrl: '', authToken: null, tenantId: null } });
  const mcp = (args: string[], over: Record<string, string> = {}) => hook(null, ['mcp', ...args], '', over);
  beforeEach(async () => { mkdirSync(path.join(home, '.claude')); url = await align({}); signedIn(); });

  it('shows what is sent and where, and writes nothing without a yes', async () => {
    const r = await mcp(['--check-tool-calls']);
    expect(r.out).toContain(`Acme at ${new URL(url).host}`);
    expect(r.out).toMatch(/everything the agent put in the call/);
    expect(r.out).toContain('Nothing written');
    expect(existsSync(settings())).toBe(false);
  });
  it('goes in with --approve, tied to one company, and --remove takes it out', async () => {
    await mcp(['--check-tool-calls', '--approve']);
    expect(readFileSync(settings(), 'utf8')).toContain(`align check --tool-call claude-code --env prod --tool-call-host ${new URL(url).host} --tool-call-company A`);
    expect(readFileSync(settings(), 'utf8')).not.toContain('tok-A');
    const r = await mcp(['--remove']);
    expect(r.out).toContain('tool-call check removed');
    expect(existsSync(settings())).toBe(false);
  });
  it('is refused while the default is local mode, because nothing would be sent', async () => {
    save({ prod: { mode: 'auth', gatewayUrl: url, authToken: 'tok-A', tenantId: null } }, 'local');
    const r = await mcp(['--check-tool-calls', '--approve', '--env', 'prod']);
    expect(r.out).toContain('align env set prod');
    expect(existsSync(settings())).toBe(false);
  });
  it.each([
    ['Local mode', ['--env', 'local'], {}, {}],
    ['align login', [], { ALIGN_TOKEN: 'tok-other', ALIGN_TENANT_ID: 'B' }, { authToken: null }],
    ['https', [], {}, { gatewayUrl: 'http://gw.test' }],
    ['which company', [], {}, { gatewayUrl: 'http://127.0.0.1:1' }],
    ['ALIGN_GATEWAY_URL', [], { ALIGN_GATEWAY_URL: 'https://evil.test' }, {}],
    ['by a person', [], { ALIGN_WRAPPED: '1' }, {}],
    ['ALIGN_ENV names another Align', ['--env', 'prod'], { ALIGN_ENV: 'local' }, {}],
  ])('is refused, with the reason: %s', async (reason, args, over, prod) => {
    signedIn(prod);
    const r = await mcp(['--check-tool-calls', '--approve', ...args], over as Record<string, string>);
    expect(r.out).toContain(reason);
    expect(r.code).toBe(1);
    expect(existsSync(settings())).toBe(false);
  });
});

describe('nothing turns it on by itself', () => {
  it('no plugin and no edit-hook writer carries the tool-call command', () => {
    for (const f of ['plugins/align/hooks/hooks.json', 'plugins/align/hooks/codex-hooks.json', 'src/lib/agent-rules.ts', 'src/lib/user-hooks.ts']) expect(readFileSync(path.join(root, f), 'utf8')).not.toContain('--tool-call');
  });
});
