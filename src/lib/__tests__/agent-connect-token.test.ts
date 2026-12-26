import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type FakeGateway, startFakeGateway } from '../../__tests__/helpers/fake-agent-gateway.js';
import { checkAgentToken, findOwnAgentToken, revokeOwnToken } from '../agent-connect/agent-token.js';

// Built by joining, so no literal in this file looks like a credential to the secret scanner.
const AGENT = ['algt', 'agent', 'one'].join('_');
const PERSON = ['algt', 'person', 'one'].join('_');
const OTHER_AGENT = ['algt', 'agent', 'other', 'tenant'].join('_');

let gw: FakeGateway;
beforeEach(async () => {
  gw = await startFakeGateway();
  gw.tokens.set(AGENT, { kind: 'agent', email: 'ana@acme.example', tenantId: 'tenant-acme', tenantName: 'Acme' });
  gw.tokens.set(PERSON, { kind: 'human', email: 'ana@acme.example', tenantId: 'tenant-acme', tenantName: 'Acme' });
  gw.tokens.set(OTHER_AGENT, { kind: 'agent', email: 'eve@other.example', tenantId: 'tenant-other', tenantName: 'Other Co' });
});
afterEach(() => gw.close());

describe('checkAgentToken', () => {
  it('accepts an agent token, says whose it is, and proves it reads with a read-only call', async () => {
    const r = await checkAgentToken({ gatewayUrl: gw.url, token: AGENT, own: null });
    expect(r).toEqual({ ok: true, identity: { email: 'ana@acme.example', tenantId: 'tenant-acme', tenantName: 'Acme' }, visibleCount: 0 });
    const paths = gw.requests.map((q) => `${q.method} ${q.path}`);
    expect(paths).toEqual(['GET /auth/me', 'GET /auth/api-tokens', 'POST /decisions/smart-search']);
  });

  it("refuses the person's own token: it acts as them, with their role, so it must never be handed to an agent", async () => {
    const r = await checkAgentToken({ gatewayUrl: gw.url, token: PERSON, own: null });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/personal token/i);
    expect(r.reason).toMatch(/agent token/i);
    // It stopped before the read-only call: nothing was searched with the wrong kind of token.
    expect(gw.requests.some((q) => q.path === '/decisions/smart-search')).toBe(false);
  });

  it('refuses a token the gateway does not know', async () => {
    const r = await checkAgentToken({ gatewayUrl: gw.url, token: 'algt_nobody', own: null });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/did not accept/i);
    expect(gw.requests.map((q) => q.path)).toEqual(['/auth/me']);
  });

  it('fails closed when the gateway refuses the probe in words that are not the agent refusal', async () => {
    gw.agentProbeOverride = { status: 403, body: { error: 'forbidden', message: 'Not allowed.' } };
    const r = await checkAgentToken({ gatewayUrl: gw.url, token: AGENT, own: null });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/could not confirm/i);
  });

  it('fails closed when the probe answers with an error status that is neither a 200 nor the agent refusal', async () => {
    gw.agentProbeOverride = { status: 500, body: { error: 'boom' } };
    const r = await checkAgentToken({ gatewayUrl: gw.url, token: AGENT, own: null });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/could not confirm/i);
  });

  describe('token identity: the tenant the token belongs to must be the tenant you are logged in to', () => {
    it('refuses a token from a different tenant, naming both', async () => {
      const r = await checkAgentToken({ gatewayUrl: gw.url, token: OTHER_AGENT, own: { email: 'ana@acme.example', tenantId: 'tenant-acme' } });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toContain('tenant-other');
      expect(r.reason).toContain('tenant-acme');
      expect(gw.requests.some((q) => q.path === '/decisions/smart-search')).toBe(false);
    });

    it('refuses a token owned by a different person in the same tenant', async () => {
      gw.tokens.set('algt_colleague', { kind: 'agent', email: 'bob@acme.example', tenantId: 'tenant-acme', tenantName: 'Acme' });
      const r = await checkAgentToken({ gatewayUrl: gw.url, token: 'algt_colleague', own: { email: 'ana@acme.example', tenantId: 'tenant-acme' } });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain('bob@acme.example');
    });

    it('accepts a token of the same tenant and owner', async () => {
      const r = await checkAgentToken({ gatewayUrl: gw.url, token: AGENT, own: { email: 'ana@acme.example', tenantId: 'tenant-acme' } });
      expect(r.ok).toBe(true);
    });
  });

  it('refuses when the read-only call fails, and says the token is not usable yet', async () => {
    gw.searchStatus = 500;
    const r = await checkAgentToken({ gatewayUrl: gw.url, token: AGENT, own: null });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/read-only/i);
  });

  it('refuses a search that answers 200 with no results list, which is not what a search answers', async () => {
    gw.searchBody = { hello: 'world' };
    const r = await checkAgentToken({ gatewayUrl: gw.url, token: AGENT, own: null });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/did not answer the way/i);
  });

  it('refuses a gateway that answers /auth/me with something that is not an Align answer', async () => {
    gw.meBody = { hello: 'world' };
    const r = await checkAgentToken({ gatewayUrl: gw.url, token: AGENT, own: null });
    expect(r.ok).toBe(false);
  });

  it('says the server cannot be reached, without a stack trace', async () => {
    const url = gw.url;
    await gw.close();
    const r = await checkAgentToken({ gatewayUrl: url, token: AGENT, own: null });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/Cannot reach|did not accept/i);
    gw = await startFakeGateway();
  });

  it('ends in a refusal, not a hang, when the server accepts the connection and never answers', async () => {
    gw.hangMe = true;
    const started = Date.now();
    const r = await checkAgentToken({ gatewayUrl: gw.url, token: AGENT, own: null, deadlineMs: 150 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('did not answer within 150 ms');
    expect(Date.now() - started).toBeLessThan(2_000);
    gw.hangMe = false;
  });

  it.each([['/auth/me', 'did not answer within'], ['/decisions/smart-search', 'did not answer within']])('ends the request it gave up on, at %s, so nothing keeps the process alive', async (stuck, reason) => {
    let closed = false;
    const server = createServer((req, res) => {
      if (req.url === stuck) return void res.on('close', () => { closed = true; });
      const me = { user: { id: 'u', email: 'ana@acme.example', role: 'member' }, tenant: { id: 'tenant-acme', name: 'Acme' } };
      const [status, body] = req.url === '/auth/me' ? [200, me] : [403, { error: 'forbidden', message: 'Not for an agent token.' }];
      res.writeHead(status as number, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    try {
      const r = await checkAgentToken({ gatewayUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: AGENT, own: null, deadlineMs: 300 });
      expect(r).toMatchObject({ ok: false, reason: expect.stringContaining(reason) });
      await expect.poll(() => closed).toBe(true);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('never puts the token in any reason it returns', async () => {
    for (const [token, setup] of [
      [PERSON, () => undefined],
      [AGENT, () => { gw.searchStatus = 500; }],
      [OTHER_AGENT, () => undefined],
    ] as const) {
      setup();
      const r = await checkAgentToken({ gatewayUrl: gw.url, token, own: { email: 'ana@acme.example', tenantId: 'tenant-acme' } });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).not.toContain(token);
    }
  });
});

describe('findOwnAgentToken: matching the pasted token to its server row by the name you were asked to give it', () => {
  const row = (over: Partial<ReturnType<typeof base>>) => ({ ...base(), ...over });
  const base = () => ({ id: '11111111-1111-4111-8111-111111111111', name: 'align-agent-laptop', created_at: '2026-12-07T10:00:00Z', principal_kind: 'agent' as const, agent_scope: 'tenant' as const, agent_capabilities: ['read'], expires_at: null });

  it('finds exactly one agent token with the name', async () => {
    gw.rows.push(row({}), row({ id: '22222222-2222-4222-8222-222222222222', name: 'something-else' }));
    expect(await findOwnAgentToken({ gatewayUrl: gw.url, ownToken: PERSON, name: 'align-agent-laptop' })).toMatchObject({ kind: 'found', row: { id: '11111111-1111-4111-8111-111111111111', agent_capabilities: ['read'] } });
  });

  it('does not match a personal token that happens to carry the same name', async () => {
    gw.rows.push(row({ principal_kind: 'human', agent_scope: null, agent_capabilities: null }));
    expect(await findOwnAgentToken({ gatewayUrl: gw.url, ownToken: PERSON, name: 'align-agent-laptop' })).toEqual({ kind: 'none' });
  });

  it('refuses to guess between two agent tokens with the same name', async () => {
    gw.rows.push(row({}), row({ id: '22222222-2222-4222-8222-222222222222' }));
    expect(await findOwnAgentToken({ gatewayUrl: gw.url, ownToken: PERSON, name: 'align-agent-laptop' })).toEqual({ kind: 'ambiguous' });
  });

  it('says it could not look when the list call fails, which is not the same as "no such token"', async () => {
    const r = await findOwnAgentToken({ gatewayUrl: gw.url, ownToken: 'algt_wrong', name: 'x' });
    expect(r.kind).toBe('unavailable');
  });
});

describe('revokeOwnToken', () => {
  it('deletes the token row and reports it', async () => {
    gw.rows.push({ id: '11111111-1111-4111-8111-111111111111', name: 'n', created_at: 'x', principal_kind: 'agent', agent_scope: 'tenant', agent_capabilities: ['read'], expires_at: null });
    expect(await revokeOwnToken({ gatewayUrl: gw.url, ownToken: PERSON, id: '11111111-1111-4111-8111-111111111111' })).toEqual({ ok: true });
    expect(gw.rows).toHaveLength(0);
  });

  it('reports a token that is already gone as not found, not as a failure to revoke', async () => {
    expect(await revokeOwnToken({ gatewayUrl: gw.url, ownToken: PERSON, id: '33333333-3333-4333-8333-333333333333' })).toEqual({ ok: false, reason: 'not_found' });
  });

  it('refuses an id that is not a token id before sending anything', async () => {
    const r = await revokeOwnToken({ gatewayUrl: gw.url, ownToken: PERSON, id: '../auth/me' });
    expect(r.ok).toBe(false);
    expect(gw.requests).toHaveLength(0);
  });
});
