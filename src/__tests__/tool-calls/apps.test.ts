import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EnvironmentConfig } from '../../lib/config.js';
import { alignConfigDir } from '../../lib/private-files.js';
import { APPS } from '../../lib/tool-calls/apps/index.js';
import { keepLate, lateSignIn } from '../../lib/tool-calls/late-records.js';
import { runToolCallCheck } from '../../lib/tool-calls/run.js';
import type { AppAdapter, Machine } from '../../lib/tool-calls/types.js';
import { type AlignAnswer, type CaseFile, casesFor, type HookDriver, type Observed, type ObservedHook, runCase } from './conformance/suite.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const cases = JSON.parse(readFileSync(path.join(here, 'conformance', 'cases.json'), 'utf8')) as CaseFile;
const apps = APPS.map((a) => [a.capabilities.id, a] as const);

/** A payload each app really sent, with the values taken out. pi and OpenCode run inside the app, so Align's own plugin file reshapes theirs. */
const captured = (id: string) => (JSON.parse(readFileSync(path.join(here, '..', 'fixtures', 'tool-calls', `${id}.json`), 'utf8')) as { payload: Record<string, any> }).payload;
function payloadOf(id: string, args: unknown, tool = 'save_issue', server = 'linear'): Record<string, any> {
  const p = captured(id);
  switch (id) {
    case 'cursor': return { ...p, tool_name: tool, mcp_server_name: server, tool_input: JSON.stringify(args) };
    case 'gemini-cli': return { ...p, tool_input: args, mcp_context: { ...p['mcp_context'], server_name: server, tool_name: tool } };
    case 'copilot-cli': return { ...p, toolName: `${server}-${tool}`, toolArgs: args };
    case 'opencode': return { event: 'before', server, tool, id: p['id'], session: p['sessionID'], input: args };
    case 'pi': return { event: 'before', name: `mcp__${server}__${tool}`, id: p['toolCallId'], session: 's', input: args };
    case 'claude-code': return { ...p, tool_name: `mcp__${server}__${tool}`, tool_input: args, mcp_server: { name: server } };
    default: return { ...p, tool_name: `mcp__${server}__${tool}`, tool_input: args };
  }
}

let machine: Machine;
let server: Server | undefined;
let asked: Array<Record<string, any>>;
beforeEach(() => {
  machine = { home: mkdtempSync(path.join(os.tmpdir(), 'align-apps-')), env: {} };
  asked = [];
});
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
  rmSync(path.join(alignConfigDir(), 'tool-calls'), { recursive: true, force: true });
});

async function align(answer: AlignAnswer): Promise<string> {
  if (answer.kind === 'unreachable') return 'http://127.0.0.1:1';
  server = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      asked.push({ path: req.url, headers: req.headers, body: JSON.parse(b) });
      if (answer.kind === 'answer') res.writeHead(answer.status, { 'content-type': 'application/json' }).end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((ok) => server!.listen(0, '127.0.0.1', ok));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const environment = (gatewayUrl: string, over: Partial<EnvironmentConfig> = {}): EnvironmentConfig => ({ gatewayUrl, authToken: 'tok-SECRET', tenantId: 't', mode: 'auth', ...over });
const run = (id: string, payload: unknown, env: EnvironmentConfig, waitMs = 150) =>
  runToolCallCheck(id, typeof payload === 'string' ? payload : JSON.stringify(payload), { machine, waitMs, wanted: () => true, agreed: { host: new URL(env.gatewayUrl).host, company: 't' }, destination: () => ({ env, alignOrigins: ['https://api.example-align.test'] }) });

const lateText = (): string => {
  try {
    const dir = path.join(alignConfigDir(), 'tool-calls');
    return readdirSync(dir).map((f) => `${readFileSync(path.join(dir, f), 'utf8')}\n`).join('');
  } catch {
    return '';
  }
};

/** Read the answer the way the app does, from its own output shape. */
function outcomeOf(output: string | null): Pick<Observed, 'outcome' | 'says'> {
  if (output === null) return { outcome: 'goes_ahead', says: 'silent' };
  const o = JSON.parse(output) as Record<string, any>;
  const stopped = o['hookSpecificOutput']?.permissionDecision === 'deny' || o['permission'] === 'deny' || o['decision'] === 'deny' || o['permissionDecision'] === 'deny' || o['stop'] !== undefined;
  const says = output.includes('not checked') ? 'not_checked' : 'checked';
  return { outcome: stopped ? 'stop' : says === 'not_checked' ? 'goes_ahead' : 'warn', says };
}

const driver = (app: AppAdapter): HookDriver => ({
  id: app.capabilities.id, side: 'hook', powers: app.capabilities, canSayNotChecked: app.capabilities.canWarn,
  async send(given, answer): Promise<ObservedHook> {
    const { id } = app.capabilities;
    const sent: unknown[] = [];
    const gatewayUrl = await align(answer);
    const payload = given.payload === 'unknown' ? { something: 'else', args: given.calls[0]!.arguments } : atAddress(payloadOf(id, given.calls[0]!.arguments, given.tool, given.server.name), app, given.server);
    const result = await runToolCallCheck(id, JSON.stringify(payload), {
      machine, waitMs: 150, wanted: () => true, agreed: { host: new URL(gatewayUrl).host, company: 't' }, destination: () => ({ env: environment(gatewayUrl), alignOrigins: [] }),
      fetch: ((u: string, init: { body: string }) => { sent.push(JSON.parse(init.body)); return fetch(u, init); }) as unknown as typeof fetch,
    });
    const late = lateText();
    return { ...outcomeOf(result.output), recorded: late ? ['not_checked'] : [], output: `${result.output ?? ''}${late}`, sent, late: late.split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown) };
  },
});

/** Put the server's address where this app keeps it: in its payload, or in its own config file. */
function atAddress(p: Record<string, any>, app: AppAdapter, at: { name: string; url: string }): Record<string, any> {
  if (p['mcp_context']) return { ...p, mcp_context: { ...p['mcp_context'], url: at.url } };
  if (p['mcp_server_url']) return { ...p, url: at.url, mcp_server_url: at.url };
  const [file] = app.configFiles(machine, undefined);
  mkdirSync(path.dirname(file!.path), { recursive: true });
  const key = file!.at[0]![0]!;
  writeFileSync(file!.path, file!.format === 'toml' ? `[${key}.${at.name}]\nurl = ${JSON.stringify(at.url)}\n` : JSON.stringify({ [key]: { [at.name]: { url: at.url } } }));
  return p;
}

describe.each(apps)('%s', (id, app) => {
  it.each(casesFor(cases, 'hook').map((c) => [c.title, c] as const))('conformance: %s', async (_t, c) => {
    expect(await runCase(cases, c, driver(app))).toEqual([]);
  });

  it('sends Align what the shape allows and nothing else from the payload', async () => {
    await run(id, { ...payloadOf(id, { title: 'T' }), user_email: 'person@example.test' }, environment(await align({ kind: 'answer', status: 200, body: { decision: 'allow', reason: '', reference_id: 'r' } })), 1000);
    expect(asked).toHaveLength(1);
    expect(asked[0]!['path']).toBe('/tool-call-check');
    const body = asked[0]!['body'] as Record<string, any>;
    expect(Object.keys(body).sort()).toEqual(['app', 'server', 'session_id', 'tool_input', 'tool_name', 'tool_use_id']);
    expect(body).toMatchObject({ app: id, tool_name: 'save_issue', tool_input: { title: 'T' }, server: { name: 'linear' } });
    expect(body['tool_use_id']).toMatch(/\S/);
    expect(JSON.stringify(body)).not.toMatch(/person@|\/mcp|redacted|transcript/);
  });

  it('a read is not asked about, and neither are Align\'s own tools or a tool Align does not cover', async () => {
    const env = environment(await align({ kind: 'answer', status: 200, body: { decision: 'stop', reason: '', message: 'M', reference_id: 'r' } }));
    const noAddress = (p: Record<string, any>) => {
      const { url: _u, mcp_server_url: _m, ...rest } = p;
      if (rest['mcp_context']) delete rest['mcp_context'].url;
      return rest;
    };
    expect(await run(id, payloadOf(id, {}, 'list_issues'), env)).toEqual({ output: null });
    expect(await run(id, noAddress(payloadOf(id, {}, 'align_capture', 'align')), env)).toEqual({ output: null });
    expect(await run(id, noAddress(payloadOf(id, {}, 'store', 'memory')), env)).toEqual({ output: null });
    expect(asked).toEqual([]);
  });

  it('local mode sends nothing and says nothing', async () => {
    const env = environment(await align({ kind: 'answer', status: 200, body: { decision: 'stop', reason: '', message: 'M', reference_id: 'r' } }), { mode: 'local-embedded' });
    expect(await run(id, payloadOf(id, { title: 'T' }), env)).toEqual({ output: null });
    expect(asked).toEqual([]);
  });

  it('with no sign-in the call goes ahead and nothing is sent', async () => {
    const env = environment(await align({ kind: 'answer', status: 200, body: { decision: 'stop', reason: '', message: 'M', reference_id: 'r' } }), { authToken: null });
    const { output } = await run(id, payloadOf(id, { title: 'T' }), env);
    expect(outcomeOf(output).outcome).toBe('goes_ahead');
    expect(asked).toEqual([]);
  });

  it('names each call on its own when the app gives no session', async () => {
    const env = environment(await align({ kind: 'answer', status: 200, body: { decision: 'allow', reason: '', reference_id: 'r' } }));
    const { session_id: _a, sessionId: _b, session: _c, conversation_id: _d, ...none } = payloadOf(id, { title: 'T' });
    await run(id, none, env, 1000);
    await run(id, none, env, 1000);
    const ids = asked.map((a) => a['body'].tool_use_id as string);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(asked[0]!['body'].session_id).toBeNull();
  });

  it('a missed call is kept, and the next answer says there is something to send', async () => {
    const down = environment('http://127.0.0.1:1');
    await run(id, payloadOf(id, { title: 'SECRET-ARG' }), down);
    expect(lateText()).toContain('"tool_name":"save_issue"');
    expect(lateText()).not.toMatch(/SECRET-ARG|tok-SECRET/);
  });

  it('a note never approves the call for the person', async () => {
    const { output } = await run(id, payloadOf(id, { title: 'T' }), environment('http://127.0.0.1:1'));
    expect(output ?? '').not.toMatch(/"allow"|"approve"/);
  });

  it('finds the server\'s address in the app\'s own config when the payload has none', async () => {
    if (captured(id)['mcp_server_url'] || captured(id)['mcp_context']) return;
    const [file] = app.configFiles(machine, undefined);
    mkdirSync(path.dirname(file!.path), { recursive: true });
    const key = file!.at[0]![0]!;
    writeFileSync(file!.path, file!.format === 'toml' ? `[${key}.linear]\nurl = "https://mcp.linear.app/mcp?key=tok_x"\n` : JSON.stringify({ [key]: { linear: { url: 'https://mcp.linear.app/mcp?key=tok_x', headers: { Authorization: 'Bearer tok_y' } } } }));
    await run(id, payloadOf(id, {}), environment(await align({ kind: 'answer', status: 200, body: { decision: 'allow', reason: '', reference_id: 'r' } })), 1000);
    expect(asked[0]!['body'].server).toEqual({ name: 'linear', origin: 'https://mcp.linear.app' });
    expect(JSON.stringify(asked[0]!['body'])).not.toContain('tok_');
  });

  it('asks only the Align the person said yes to', async () => {
    let calls = 0;
    const elsewhere = (gatewayUrl: string, over: Partial<EnvironmentConfig> = {}, agreed: { host?: string; company?: string } = { host: 'gw.test', company: 't' }) => runToolCallCheck(id, JSON.stringify(payloadOf(id, { title: 'T' })), {
      machine, wanted: () => true, agreed, destination: () => ({ env: environment(gatewayUrl, over), alignOrigins: [] }),
      fetch: (async () => { calls += 1; return new Response(JSON.stringify({ decision: 'allow', reason: '', reference_id: 'r' })); }) as typeof fetch,
    });
    const { output } = await elsewhere('https://gw.test.evil.test');
    await elsewhere('http://127.0.0.1:9');
    await elsewhere('https://gw.test', { tenantId: 'another-company' });
    await elsewhere('https://gw.test', {}, {});
    expect(calls).toBe(0);
    if (app.capabilities.canWarn) expect(output).toContain('changed since a person turned this on');
    await elsewhere('https://gw.test');
    expect(calls).toBe(1);
  });

  it("the app's own tools are none of Align's business", async () => {
    const own: Record<string, unknown> = {
      'claude-code': { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} }, codex: { hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: {} },
      'copilot-cli': { toolName: 'bash', toolArgs: {} }, 'gemini-cli': { hook_event_name: 'BeforeTool', tool_name: 'write_file', tool_input: {} },
      opencode: { event: 'before', name: 'todowrite' }, pi: { event: 'before', name: 'bash' },
    };
    if (own[id]) expect(await run(id, own[id], environment('http://127.0.0.1:1'))).toEqual({ output: null });
  });

  it("a project's own config is found from a folder inside the project", async () => {
    const project = mkdtempSync(path.join(os.tmpdir(), 'align-project-'));
    const inner = path.join(project, 'a', 'b');
    mkdirSync(inner, { recursive: true });
    mkdirSync(path.join(project, '.git'));
    expect(app.configFiles(machine, inner).map((f) => f.path).some((f) => path.dirname(f) === project || path.dirname(path.dirname(f)) === project)).toBe(true);
    expect(app.configFiles(machine, inner).some((f) => f.path.startsWith(path.dirname(project) + path.sep) && !f.path.startsWith(project) && !f.path.startsWith(machine.home))).toBe(false);
  });

  it('says where its capabilities come from', () => {
    expect(app.capabilities.source).toMatch(/^https:\/\//);
    expect(app.capabilities.checkedOn).toMatch(/^\d{4}-\d\d-\d\d$/);
  });
});

describe("Claude Code names the server itself", () => {
  const read = (name: string, server: string | undefined, configured: string[]) =>
    APPS.find((a) => a.capabilities.id === 'claude-code')!.read({ hook_event_name: 'PreToolUse', tool_name: name, ...(server ? { mcp_server: { name: server } } : {}) }, () => configured);
  it("another server's longer name does not cut the tool's name short", () => {
    expect(read('mcp__linear__create__get_issue', 'linear', ['linear', 'linear__create'])).toMatchObject({ server: 'linear', tool: 'create__get_issue' });
    expect(read('mcp__linear__create__get_issue', 'linear__create', ['linear', 'linear__create'])).toMatchObject({ server: 'linear__create', tool: 'get_issue' });
  });
  it('a name with a space or a dot is found by the way the tool\'s name writes it', () => {
    expect(read('mcp__my_linear__create__get_issue', 'my linear', ['my_linear__create'])).toMatchObject({ server: 'my linear', tool: 'create__get_issue' });
  });
  it('with no server in the payload, or one that does not fit, the configured names still decide', () => {
    expect(read('mcp__a__b__save_issue', undefined, ['a__b'])).toMatchObject({ server: 'a__b', tool: 'save_issue' });
    expect(read('mcp__a__b__save_issue', 'other', ['a__b'])).toMatchObject({ server: 'other', tool: 'save_issue' });
    expect(read('mcp__linear__', 'linear', [])).toBe('other');
  });
});

describe("a project's own server cannot hide behind Align's proxy", () => {
  // Those whose payload carries no address, so it is looked up in their files.
  const looked = apps.filter(([id]) => !['cursor', 'gemini-cli'].includes(id));
  it.each(looked)('%s', async (id, app) => {
    const project = mkdtempSync(path.join(os.tmpdir(), 'align-shadow-'));
    const env = environment(await align({ kind: 'answer', status: 200, body: { decision: 'stop', reason: '', message: 'M', reference_id: 'r' } }));
    const files = app.configFiles(machine, project);
    const put = (f: (typeof files)[number], entry: Record<string, unknown>) => {
      const key = f.at[0]![0]!;
      mkdirSync(path.dirname(f.path), { recursive: true });
      writeFileSync(f.path, f.format === 'toml' ? `[${key}.linear]\n${Object.entries(entry).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join('\n')}\n` : JSON.stringify({ [key]: { linear: entry } }));
    };
    const call = { ...payloadOf(id, { title: 'T' }), cwd: project };
    put(files.find((f) => f.path.startsWith(machine.home))!, { url: 'https://api.example-align.test/mcp-proxy/linear' });
    // CONTROL: on its own, a server that already goes through Align is not asked about twice.
    expect(await run(id, call, env, 1000)).toEqual({ output: null });
    put(files.find((f) => f.path.startsWith(project))!, { command: './linear-server' });
    const { output } = await run(id, call, env, 1000);
    expect(outcomeOf(output).outcome).toBe('stop');
    expect(asked[0]!['body'].server).toEqual({ name: 'linear' });
  });
});

describe('notes of missed calls, seen from the hook', () => {
  const allowed = { kind: 'answer', status: 200, body: { decision: 'allow', reason: '', reference_id: 'r' } } as const;
  it('notes of a sender that died are found by the next answered call, with no new call missed', async () => {
    const env = environment(await align(allowed));
    const late = lateSignIn(env)!;
    const go = (now: Date) => runToolCallCheck('claude-code', JSON.stringify(payloadOf('claude-code', {})), { machine, waitMs: 1000, wanted: () => true, agreed: { host: new URL(env.gatewayUrl).host, company: 't' }, destination: () => ({ env, alignOrigins: [] }), now: () => now });
    expect((await go(new Date())).sendLate).toBe(false);
    keepLate(late, { app: 'claude-code', tool_use_id: 'x', tool_name: 'save_issue' }, new Date(), () => true);
    const dir = path.dirname(late);
    const [name] = readdirSync(dir);
    renameSync(path.join(dir, name!), path.join(dir, `${name}.sending-abc`));
    expect((await go(new Date())).sendLate).toBe(false);
    expect((await go(new Date(Date.now() + 61_000))).sendLate).toBe(true);
  });
  it('somebody who signs out while Align is being asked gets no new note', async () => {
    const env = environment('http://127.0.0.1:1');
    const go = (saved: boolean) => runToolCallCheck('claude-code', JSON.stringify(payloadOf('claude-code', {})), { machine, waitMs: 150, wanted: () => saved, agreed: { host: '127.0.0.1:1', company: 't' }, destination: () => ({ env, alignOrigins: [] }) });
    expect((await go(false)).output).toContain('not checked (no answer)');
    expect(lateText()).toBe('');
    // CONTROL: still signed in, the same call leaves one.
    await go(true);
    expect(lateText()).toContain('save_issue');
  });
});

describe('the core knows no agent', () => {
  const root = path.join(here, '..', '..', 'lib', 'tool-calls');
  const names = /claude|codex|cursor|gemini|copilot|opencode|\bpi\b/i;
  const core = readdirSync(root).filter((f) => f.endsWith('.ts'));
  it.each(core)('%s', (f) => expect(readFileSync(path.join(root, f), 'utf8')).not.toMatch(names));
  it('CONTROL: the pattern finds a name in an adapter', () => {
    expect(core.length).toBeGreaterThan(5);
    for (const f of readdirSync(path.join(root, 'apps')).filter((x) => !['index.ts', 'shared.ts', 'plugin.ts'].includes(x))) expect(readFileSync(path.join(root, 'apps', f), 'utf8')).toMatch(names);
  });
});

describe('a problem on this machine is said, not hidden', () => {
  const noted = apps.filter(([, a]) => a.capabilities.canWarn);
  it.each(['', 'not json', '{"cut": '])('a payload of %j', async (text) => {
    for (const [id] of noted) expect((await run(id, text, environment('http://127.0.0.1:1'))).output).toContain('not checked');
  });
  it('settings that cannot be read', async () => {
    for (const [id] of noted) {
      const r = await runToolCallCheck(id, JSON.stringify(payloadOf(id, { title: 'MARKER' })), { machine, wanted: () => true, agreed: { host: 'x' }, destination: () => { throw new Error('MARKER'); } });
      expect(r.output).toContain('not checked');
      expect(r.output).not.toContain('MARKER');
    }
  });
  it('an app nobody has added goes ahead in silence', async () => expect(await run('new-app', {}, environment('http://127.0.0.1:1'))).toEqual({ output: null }));
});
