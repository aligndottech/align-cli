/**
 * align_archive_decision and align_restore_decision: an agent holding a PERSON's API token may archive
 * and restore a decision nobody has confirmed. The gateway judges every call. This server offers the
 * tools only where the credential can name a person, and asks the gateway whether it has the rules
 * before it writes: an older gateway ignores the agent header and would archive with none of them.
 *
 * Driven over the real MCP protocol and a real HTTP socket, so what is asserted is the request the
 * gateway would receive and the text the agent would read.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { Command } from 'commander';
import { registerMcpCommand, wireCallTool, wireListTools } from '../commands/mcp.js';
import { tokenFingerprint } from '../lib/agent-connect/agent-destination.js';
import { createConfigStore, type EnvironmentConfig } from '../lib/config.js';
import { createGatewayClient } from '../lib/gateway-client.js';
import { createLocalDb } from '../lib/local-db.js';
import { recordPromotion } from '../lib/share/ledger.js';
import { retract, type ShareContext } from '../lib/share/run.js';

// `align mcp` ends by connecting stdio; hand the test the other end of that pipe instead.
const stdio = vi.hoisted(() => ({ peer: null as unknown }));
vi.mock('@modelcontextprotocol/sdk/server/stdio.js', async () => {
  const { InMemoryTransport: pipe } = await import('@modelcontextprotocol/sdk/inMemory.js');
  return {
    // `new` calls it, so it cannot be an arrow function.
    // eslint-disable-next-line prefer-arrow-callback
    StdioServerTransport: vi.fn(function () {
      const [peer, mine] = pipe.createLinkedPair();
      stdio.peer = peer;
      return mine;
    }),
  };
});

const ARCHIVE = 'align_archive_decision';
const RESTORE = 'align_restore_decision';
const TOOLS = [ARCHIVE, RESTORE];

const NOTE_ID = '11111111-1111-4111-8111-111111111111';
const RULE_ID = '33333333-3333-4333-8333-333333333333';
const LIMIT_ID = '44444444-4444-4444-8444-444444444444';
const PERSON_TOKEN = ['algt', 'person', 'archive'].join('_');

// The gateway's own bodies, word for word.
const ARCHIVE_REFUSAL = {
  error: 'space_approver_required',
  message: 'You cannot archive or restore this decision. A confirmed rule needs someone who speaks for it, signed in. A decision nobody has confirmed needs an org admin, or the person who wrote it (who must also approve every space it is in).',
};
const LIMIT_BODY = {
  error: 'agent_archive_limit',
  message: 'An API token can archive at most 50 decisions an hour for one person. Nothing was archived. Try again after 2030-01-01T13:05:00.000Z, or do it signed in to Align in your browser.',
  retry_after: '2030-01-01T13:05:00.000Z',
};
/** What a gateway without agent archiving says about a decision that does not exist. */
const OLD_GATEWAY = {
  status403: { code: 403, body: { error: 'space_approver_required', message: 'Only someone who speaks for this decision can do that, signed in as a person.' } },
  status404: { code: 404, body: { error: 'Decision not found or not archived' } },
  agentToken: { code: 403, body: { error: 'forbidden', message: 'An agent token cannot archive or restore decisions' } },
  anythingGoes: { code: 200, body: { success: true } },
};

interface Seen { method: string; url: string; authorization: string; body: string; agentTool: string | string[] | undefined }
const seen: Seen[] = [];
let gateway: HttpServer;
let gatewayUrl = '';
let older: keyof typeof OLD_GATEWAY | null = null;
const KNOWN = [NOTE_ID, RULE_ID, LIMIT_ID];

beforeAll(async () => {
  gateway = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = req.url ?? '';
      const answer = (code: number, json: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      if (url === '/auth/me') return answer(200, { user: { email: 'me@co.com' }, tenant: { id: 'T1', name: 'Acme' } });
      if (!url.startsWith('/decisions/')) return answer(200, {});
      seen.push({ method: req.method ?? '', url, authorization: req.headers.authorization ?? '', body, agentTool: req.headers['x-align-agent-tool'] });
      const [, , id, verb] = url.split('/');
      // An id that names no decision: what each gateway says about it is how the two are told apart.
      if (!KNOWN.includes(id!)) {
        if (older) return answer(OLD_GATEWAY[older].code, OLD_GATEWAY[older].body);
        return answer(403, ARCHIVE_REFUSAL);
      }
      if (id === RULE_ID) return answer(403, ARCHIVE_REFUSAL);
      if (id === LIMIT_ID) return answer(429, LIMIT_BODY);
      const row = { id, title: 'Ship on Fridays', status: verb === 'restore' ? 'active' : 'archived', decision_json: { ai: {} } };
      return answer(200, verb === 'restore' ? { success: true, decision: row } : { success: true, decision: row, flagged_for_review: 2 });
    });
  });
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise((resolve) => gateway.close(resolve)); });
beforeEach(() => { seen.length = 0; older = null; });

const cloud = (authToken: string | null = PERSON_TOKEN): EnvironmentConfig => ({ mode: 'auth', gatewayUrl, authToken, tenantId: null });
const local: EnvironmentConfig = { mode: 'local-embedded', gatewayUrl: '', authToken: PERSON_TOKEN, tenantId: null, localDbPath: ':memory:' };
const FROZEN = '2026-08-11T00:00:00.000Z';

const open: Client[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((c) => c.close())); });

/** The server `align mcp` builds, minus stdio. */
async function session(env: EnvironmentConfig, createdBefore?: string): Promise<Client> {
  const server = new Server({ name: 'align', version: '0.0.0' }, { capabilities: { tools: {} } });
  wireListTools(server, env, createdBefore);
  wireCallTool(server, createGatewayClient(env), env, createdBefore);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'claude-code', version: '0.0.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  open.push(client);
  return client;
}

const listed = async (env: EnvironmentConfig, createdBefore?: string) => (await (await session(env, createdBefore)).listTools()).tools;

async function answerOf(name: string, id: string, env = cloud()): Promise<Record<string, unknown>> {
  const result = await (await session(env)).callTool({ name, arguments: { decision_id: id } });
  return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;
}

/** The text an agent is handed when the call is refused. */
async function refusalOf(name: string, id: string, env = cloud(), createdBefore?: string): Promise<string> {
  const client = await session(env, createdBefore);
  try {
    await client.callTool({ name, arguments: { decision_id: id } });
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error(`${name} was not refused`);
}

describe('who is offered the archive and restore tools', () => {
  it("a team graph with a person's API token has both", async () => {
    const names = (await listed(cloud())).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(TOOLS));
  });

  it.each([
    ['a service secret', cloud('shared-service-secret'), undefined],
    ['an OAuth access token', cloud(['alat', 'someone'].join('_')), undefined],
    ['no token', cloud(null), undefined],
    ['the local graph, even with a token held', local, undefined],
    ['a frozen (--created-before) run', cloud(), FROZEN],
  ])('%s has neither, and a direct call sends nothing', async (_name, env, createdBefore) => {
    const names = (await listed(env, createdBefore)).map((t) => t.name);
    expect(names).toContain('align_ask'); // control: the server lists its tools
    expect(names.filter((n) => TOOLS.includes(n))).toEqual([]);
    for (const tool of TOOLS) await refusalOf(tool, NOTE_ID, env, createdBefore);
    expect(seen).toEqual([]);
  });

  it('declares both as writes, and only archive as taking something out of use', async () => {
    const tools = Object.fromEntries((await listed(cloud())).map((t) => [t.name, t]));
    expect(tools[ARCHIVE]!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools[RESTORE]!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });

  it('says in the descriptions what an agent cannot do, and that archiving can be undone', async () => {
    const tools = Object.fromEntries((await listed(cloud())).map((t) => [t.name, t.description ?? '']));
    expect(tools[ARCHIVE]).toMatch(/confirmed rules cannot be archived by an agent/i);
    expect(tools[ARCHIVE]).toMatch(/can be undone/i);
    expect(tools[ARCHIVE]).toContain(RESTORE);
    expect(tools[ARCHIVE]).toMatch(/live or in conflict/i);
    expect(tools[ARCHIVE]).toMatch(/50 an hour/i);
    expect(tools[RESTORE]).toMatch(/confirmed rule is refused/i);
    expect(tools[RESTORE]).toMatch(/only what an agent archived/i);
  });
});

describe('what the tools send and say', () => {
  it.each([
    [ARCHIVE, 'archive', { status: 'archived', flagged_for_review: 2 }],
    [RESTORE, 'restore', { status: 'active' }],
  ])("%s posts as an agent tool with the person's token and reports the new status", async (name, verb, outcome) => {
    const answer = await answerOf(name, NOTE_ID);

    const [probe, write, ...rest] = seen;
    expect(rest).toEqual([]);
    // The question asked first names a decision that cannot exist, and only ever asks to restore.
    expect(probe!.url).toMatch(/^\/decisions\/[0-9a-f-]{36}\/restore$/);
    expect(probe!.url).not.toContain(NOTE_ID);
    // The body is `{}`: a JSON content type goes with it, and the gateway refuses an empty body under that.
    expect(write).toEqual({ method: 'POST', url: `/decisions/${NOTE_ID}/${verb}`, authorization: `Bearer ${PERSON_TOKEN}`, body: '{}', agentTool: 'mcp-align' });
    expect(answer).toEqual({ id: NOTE_ID, title: 'Ship on Fridays', ...outcome });
  });

  it("a confirmed rule's refusal reaches the agent in the gateway's words, as one not to retry", async () => {
    const text = await refusalOf(ARCHIVE, RULE_ID);

    expect(text).toContain(ARCHIVE_REFUSAL.message);
    expect(text).toMatch(/do not retry/i);
    expect(text).toMatch(/web app/i);
  });

  it('over the hourly limit, the agent is told when to try again and not before', async () => {
    const text = await refusalOf(ARCHIVE, LIMIT_ID);

    expect(text).toContain(LIMIT_BODY.message);
    expect(text).toContain(`Do not retry before ${LIMIT_BODY.retry_after}`);
  });

  it.each([
    ['refuses a missing decision in other words', 'status403' as const],
    ['has no such decision', 'status404' as const],
    ['accepts anything', 'anythingGoes' as const],
  ])('on an older gateway that %s, nothing is archived and the agent is told why', async (_name, kind) => {
    older = kind;
    for (const [tool, id] of [[ARCHIVE, NOTE_ID], [RESTORE, NOTE_ID]]) {
      const text = await refusalOf(tool!, id!);
      // It says what was seen, not why: the server could be older, or could word its refusal differently.
      expect(text).toMatch(/did not confirm that it supports archiving by an agent/i);
      expect(text).toMatch(/nothing was changed/i);
      expect(text).toMatch(/web app/i);
    }
    expect(seen.filter((r) => r.url.includes(NOTE_ID))).toEqual([]);
    expect(seen.length).toBeGreaterThan(0); // control: the gateway was asked
  });

  it('a gateway that refuses the credential outright is quoted, not called unsupported', async () => {
    older = 'agentToken';
    const text = await refusalOf(ARCHIVE, NOTE_ID);

    expect(text).toContain(OLD_GATEWAY.agentToken.body.message);
    expect(text).not.toMatch(/did not confirm/i);
    expect(seen.filter((r) => r.url.includes(NOTE_ID))).toEqual([]);
  });

  it('an id that is not a decision id never reaches the gateway', async () => {
    const text = await refusalOf(ARCHIVE, '../bulk-archive');

    expect(text).toMatch(/uuid/i);
    expect(seen).toEqual([]);
  });
});

describe('align mcp, started as an agent config starts it', () => {
  const KEYS = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'APPDATA', 'ALIGN_TOKEN', 'ALIGN_ENV', 'ALIGN_GATEWAY_URL'];
  let home: string;
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'align-archive-home-'));
    for (const k of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'APPDATA']) process.env[k] = home;
    for (const k of ['ALIGN_TOKEN', 'ALIGN_ENV', 'ALIGN_GATEWAY_URL']) delete process.env[k];
    vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function startMcp(name: string): Promise<Client> {
    const program = new Command();
    program.exitOverride();
    registerMcpCommand(program);
    await program.parseAsync(['mcp', '--env', name], { from: 'user' });
    const client = new Client({ name: 'claude-code', version: '0.0.0' });
    await client.connect(stdio.peer as InMemoryTransport);
    open.push(client);
    return client;
  }
  const save = (name: string) =>
    createConfigStore().saveTeamDestination(name, { gatewayUrl, appUrl: gatewayUrl, authToken: PERSON_TOKEN, tenantId: 'T1' });

  it('on a destination `align join` saved, offers archive and restore', async () => {
    save('acme');
    const names = (await (await startMcp('acme')).listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(TOOLS));
  });

  // Its token is made to read only, and the gateway denies a limited agent token both routes.
  it('on a destination `align connect agents` made, offers neither and sends nothing', async () => {
    save('prod-agent');
    createConfigStore().setAgentConnect('prod-agent', { env: 'prod', gatewayUrl, clients: ['Codex'], connectedAt: '2026-12-07T12:00:00.000Z', tokenSha256: tokenFingerprint(PERSON_TOKEN) });
    const client = await startMcp('prod-agent');

    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('align_ask');
    expect(names.filter((n) => TOOLS.includes(n))).toEqual([]);
    await expect(client.callTool({ name: ARCHIVE, arguments: { decision_id: NOTE_ID } })).rejects.toThrow(/not available/i);
    expect(seen).toEqual([]);
  });
});

describe('align share --retract, which a person types', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'align-retract-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('archives without saying it is an agent tool', async () => {
    const dbPath = path.join(dir, 'g.db');
    createLocalDb(dbPath).close();
    recordPromotion(dbPath, { localId: 'local-1', env: 'prod', tenantId: 'T1', remoteId: NOTE_ID, contentHash: 'h', matched: false, clientKey: 'k', sent: [], confirmPending: false });
    const client = createGatewayClient(cloud()) as unknown as ShareContext['client'];

    const out = await retract({ dbPath, envName: 'prod', client } as ShareContext, 'local-1');

    expect(out.ok).toBe(true);
    expect(seen).toEqual([{ method: 'POST', url: `/decisions/${NOTE_ID}/archive`, authorization: `Bearer ${PERSON_TOKEN}`, body: '{}', agentTool: undefined }]);
  });
});
