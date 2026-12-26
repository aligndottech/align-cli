/** The whole command, as an agent runs it: a child process, a payload on stdin, and nothing but the answer on stdout. */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { type AddressInfo, createServer as createTcp } from 'node:net';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ASK_MS } from '../../lib/tool-calls/check.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const payload = { hook_event_name: 'PreToolUse', tool_name: 'mcp__linear__save_issue', tool_input: { title: 'MARKER-ARG' }, tool_use_id: 'u1', session_id: 's1' };

let home: string;
let closers: Array<() => void>;
let asked: Array<Record<string, any>>;
let auth: Array<string | undefined>;
let company: string;
/** Runs while Align is asked something. */
let meanwhile: () => void;
/** What Align answers a check with. */
let status: number;
beforeEach(() => { home = mkdtempSync(path.join(os.tmpdir(), 'align-tool-call-')); closers = []; asked = []; auth = []; company = 'A'; meanwhile = () => {}; status = 200; });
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
      meanwhile();
      if (req.url === '/auth/me') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ user: { id: 'u', email: 'a@b.test', role: 'member' }, tenant: { id: company, name: 'Acme' } }));
      auth.push(req.headers.authorization); asked.push(JSON.parse(b)); res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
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
    // The second starts before the connection does, so a slow machine sees less of it here. A hook that gave up at once would see none.
    await expect.poll(() => held).toBeGreaterThan(300);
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

  it("a second sign-in that finishes first is not labelled with the first one's company", async () => {
    const url = await align({});
    const saved = () => (JSON.parse(readFileSync(path.join(home, '.align', 'config.json'), 'utf8')) as { environments: { prod: Record<string, unknown> } }).environments.prod;
    save({ prod: { mode: 'auth', gatewayUrl: url, authToken: null, tenantId: null } });
    meanwhile = () => save({ prod: { mode: 'auth', gatewayUrl: url, authToken: 'tok-B', tenantId: null } });
    await hook(null, ['login', '--env', 'prod', '--token', 'tok-A'], '');
    expect(saved()).toMatchObject({ authToken: 'tok-B', tenantId: null });
    // CONTROL: alone, the company is saved with its own sign-in.
    meanwhile = () => {};
    await hook(null, ['login', '--env', 'prod', '--token', 'tok-A'], '');
    expect(saved()).toMatchObject({ authToken: 'tok-A', tenantId: 'A' });
  });

  it('a company is not said to belong to an address that never named it', async () => {
    const url = await align({});
    save({ prod: { mode: 'auth', authToken: null } });
    await hook(null, ['login', '--env', 'prod', '--token', 'tok-A'], '', { ALIGN_GATEWAY_URL: url });
    const { createConfigStore } = await import('../../lib/config.js');
    const { alignConfigDir } = await import('../../lib/private-files.js');
    mkdirSync(alignConfigDir(), { recursive: true });
    writeFileSync(path.join(alignConfigDir(), 'config.json'), readFileSync(path.join(home, '.align', 'config.json')));
    const config = createConfigStore();
    expect(config.getEnvironment('prod')).toMatchObject({ authToken: 'tok-A', tenantId: null });
    vi.stubEnv('ALIGN_GATEWAY_URL', url);
    expect(config.getEnvironment('prod')).toMatchObject({ gatewayUrl: url, tenantId: 'A' });
    vi.unstubAllEnvs();
    config.clear('prod');
  });

  it('login --token sends nothing to a plain http address off this machine, and says so', async () => {
    let connected = 0;
    // An address of this machine that is not one of its loopback names, so a request would arrive here.
    const lan = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
    const listener = createTcp((c) => { connected += 1; c.on('error', () => {}).destroy(); });
    await new Promise<void>((ok) => listener.listen(0, '0.0.0.0', ok));
    closers.push(() => listener.close());
    const gatewayUrl = `http://${lan ?? '0.0.0.0'}:${(listener.address() as AddressInfo).port}`;
    save({ prod: { mode: 'auth', gatewayUrl, authToken: null, tenantId: null } });
    const r = await hook(null, ['login', '--env', 'prod', '--token', 'tok-B'], '');
    expect(connected).toBe(0);
    expect(r).toMatchObject({ code: 0 });
    expect(r.out).toContain('Token saved for prod');
    expect(r.out).toContain('not https');
    // Still saved, as before: a gateway of one's own may be on plain http.
    expect(allTextUnder(path.join(home, '.align'))).toContain('tok-B');
  });

  it.each([
    ['login --token', ['login', '--env', 'prod', '--token', 'tok-A'], 'Token saved for prod'],
    ['the offer', ['mcp', '--check-tool-calls', '--approve', '--env', 'prod'], 'Nothing was turned on'],
  ])('%s ends soon after its time is up when Align accepts the connection and never answers', async (_what, args, said) => {
    const open = new Set<unknown>();
    const hole = createTcp((c) => { open.add(c); c.on('error', () => {}).on('close', () => open.delete(c)).resume(); });
    await new Promise<void>((ok) => hole.listen(0, '127.0.0.1', ok));
    closers.push(() => hole.close());
    const gatewayUrl = `http://127.0.0.1:${(hole.address() as AddressInfo).port}`;
    mkdirSync(path.join(home, '.claude'));
    save({ prod: { mode: 'auth', gatewayUrl, authToken: 'tok-A', tenantId: null } });
    const r = await hook(null, args, '');
    expect(r.out).toContain(said);
    // Three or five seconds of waiting, and a slow start. An open request would hold it for five minutes.
    expect(r.ms).toBeLessThan(30_000);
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
    // Of another sign-in that is still saved, so the newer one can still be sent some day.
    const { lateFile } = await import('../../lib/tool-calls/late-records.js');
    const at = (token: string) => ({ mode: 'auth', gatewayUrl: url, authToken: token, tenantId: 't1' });
    const other = path.basename(lateFile({ gatewayUrl: url, tenantId: 't1', authToken: 'tok-B' })!);
    note(other, 'OLD', days(40));
    note(other, 'NEW', days(1));
    save({ prod: at('tok-A'), preview: at('tok-B') });
    await hook(null, hookArgs(url));
    expect(readdirSync(dir())).toEqual([other]);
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

  it('logout keeps those of another sign-in when the shell names some other address for Align', async () => {
    const { lateFile } = await import('../../lib/tool-calls/late-records.js');
    const at = (token: string) => ({ mode: 'auth', gatewayUrl: 'https://gw.test', authToken: token, tenantId: 't1' });
    save({ prod: at('tok-A'), preview: at('tok-B') });
    const b = path.basename(lateFile({ gatewayUrl: 'https://gw.test', tenantId: 't1', authToken: 'tok-B' })!);
    note(b, 'x', days(1));
    await hook(null, ['logout', '--env', 'prod'], '', { ALIGN_GATEWAY_URL: 'https://other.test' });
    expect(readdirSync(dir())).toEqual([b]);
  });

  it("a person whose Align is only named in the shell keeps notes too, and another sign-in's logout leaves them", async () => {
    const url = await align({});
    save({ prod: { mode: 'auth', authToken: null }, preview: { mode: 'auth', gatewayUrl: url, authToken: 'tok-B', tenantId: 't1' } });
    const shell = { ALIGN_GATEWAY_URL: url };
    await hook(null, ['login', '--env', 'prod', '--token', 'tok-A'], '', shell);
    status = 503;
    expect((await hook(null, [...hostArgs(url), '--tool-call-company', 'A'], undefined, shell)).out).toContain('no answer');
    expect(readdirSync(dir())).toHaveLength(1);
    // Signed out of the other one, with the address no longer in the shell.
    await hook(null, ['logout', '--env', 'preview'], '');
    expect(readdirSync(dir())).toHaveLength(1);
    await hook(null, ['logout', '--env', 'prod'], '');
    expect(readdirSync(dir())).toEqual([]);
  });

  it.each([
    ['nothing else happens', (at: object) => save({ prod: at }), 1],
    ['the person signs out', () => save({}), 0],
    ['align mcp --remove runs', (at: object) => {
      save({ prod: at });
      const file = path.join(home, '.align', 'config.json');
      writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, 'utf8')) as object), toolCallNotesRemoved: 'just now' }));
    }, 0],
  ])('a call that is being asked about while %s leaves this many notes', async (_what, change, left) => {
    const url = await align({});
    const at = { mode: 'auth', gatewayUrl: url, authToken: 'tok-A', tenantId: 't1' };
    save({ prod: at });
    status = 503;
    meanwhile = () => change(at);
    expect((await hook(null, hookArgs(url))).out).toContain('not checked (no answer)');
    expect(readdirSync(dir())).toHaveLength(left);
  });

  it('align mcp --remove removes them all, and leaves a mark for a call that is being asked about', async () => {
    const mark = () => (JSON.parse(readFileSync(path.join(home, '.align', 'config.json'), 'utf8')) as { toolCallNotesRemoved?: string }).toolCallNotesRemoved;
    save({});
    note(earlier, 'x', days(1));
    await hook(null, ['mcp', '--remove'], '');
    expect(existsSync(dir())).toBe(false);
    const first = mark();
    expect(first).toBeTruthy();
    await hook(null, ['mcp', '--remove'], '');
    expect(mark()).not.toBe(first);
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
    expect(r.out).not.toContain('Done');
    expect(r.code).toBe(1);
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
  it('turns nothing on when the sign-in changed while Align was asked whose it is', async () => {
    meanwhile = () => signedIn({ authToken: 'tok-B' });
    const r = await mcp(['--check-tool-calls', '--approve']);
    expect(r.out).toContain('the sign-in changed while Align was asked');
    expect(r.code).toBe(1);
    expect(existsSync(settings())).toBe(false);
  });
  it('is not called done when nothing was written', async () => {
    writeFileSync(settings(), '{ broken');
    const r = await mcp(['--check-tool-calls', '--approve']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('Nothing was turned on. Not written: Claude Code.');
    expect(r.out).not.toContain('Done');
    expect(readFileSync(settings(), 'utf8')).toBe('{ broken');
  });
  it('names the agent that was not written when another was', async () => {
    writeFileSync(settings(), '{ broken');
    mkdirSync(path.join(home, '.cursor'));
    const r = await mcp(['--check-tool-calls', '--approve']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Done, but not for Claude Code.');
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
