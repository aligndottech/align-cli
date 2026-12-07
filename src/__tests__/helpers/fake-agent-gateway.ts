import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A fake Align gateway on a loopback port, answering only the routes `align connect agents` calls,
 * with the answers the real routes give (services/gateway/src/auth/apiTokenRoutes.ts and
 * authRoutes.ts, read at origin/main):
 *
 *   GET    /auth/me             any valid token: who it is, and the tenant
 *   GET    /auth/api-tokens     a PERSON's token lists its own tokens; an AGENT token gets 403
 *                               "An agent token cannot do this. It is for the person who owns the token."
 *   DELETE /auth/api-tokens/:id the owner's own token only; an agent token gets that same 403
 *   POST   /decisions/smart-search  a read
 *
 * It never contacts anything real, and every request it saw is recorded for assertions.
 */
export interface FakeToken {
  kind: 'human' | 'agent';
  email: string;
  tenantId: string;
  tenantName: string;
}

export interface FakeTokenRow {
  id: string;
  name: string;
  created_at: string;
  principal_kind: 'human' | 'agent';
  agent_scope: 'tenant' | 'owner' | 'space' | null;
  agent_capabilities: string[] | null;
  expires_at: string | null;
  /** The secret this row belongs to. Deleting the row ends that token, as the real DELETE does (the row IS the token). */
  secret?: string;
}

export interface FakeGateway {
  url: string;
  requests: Array<{ method: string; path: string; authorization: string | undefined }>;
  tokens: Map<string, FakeToken>;
  rows: FakeTokenRow[];
  /** Override the status the read-only search answers with (default 200). */
  searchStatus: number;
  /** Override what the agent probe answers instead of the real 403 (a gateway that changed its wording). */
  agentProbeOverride: { status: number; body: unknown } | null;
  /** Answer /auth/me with a body that is not an Align answer. */
  meBody: unknown | null;
  /** The `error` text of a failed search. Default 'boom'. */
  searchError: string;
  /** Answer the search with this body instead of `{ results: [] }`. */
  searchBody: unknown | null;
  /** Accept the connection on /auth/me and never answer, like a stalled server. */
  hangMe: boolean;
  close(): Promise<void>;
}

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => resolve(data));
  });

export async function startFakeGateway(): Promise<FakeGateway> {
  const gw: FakeGateway = {
    url: '',
    requests: [],
    tokens: new Map(),
    rows: [],
    searchStatus: 200,
    agentProbeOverride: null,
    meBody: null,
    hangMe: false,
    searchBody: null,
    searchError: 'boom',
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
  const server: Server = createServer(async (req, res) => {
    await readBody(req);
    const path = (req.url ?? '').split('?')[0]!;
    const authorization = req.headers['authorization'];
    gw.requests.push({ method: req.method ?? '', path, authorization });
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(status === 204 ? '' : JSON.stringify(body));
    };
    const bearer = typeof authorization === 'string' && authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    const who = gw.tokens.get(bearer);
    if (gw.hangMe && path === '/auth/me') return;
    if (!who) return send(401, { error: 'unauthorized', message: 'Invalid token' });

    if (req.method === 'GET' && path === '/auth/me') {
      if (gw.meBody !== null) return send(200, gw.meBody);
      return send(200, {
        user: { id: `user-${who.email}`, email: who.email, role: who.kind === 'agent' ? 'member' : 'org_admin' },
        tenant: { id: who.tenantId, name: who.tenantName, plan: 'team' },
        isEvalToken: false,
        expires_at: null,
      });
    }
    if (path.startsWith('/auth/api-tokens')) {
      if (who.kind === 'agent') {
        if (gw.agentProbeOverride) return send(gw.agentProbeOverride.status, gw.agentProbeOverride.body);
        return send(403, { error: 'forbidden', message: 'An agent token cannot do this. It is for the person who owns the token.' });
      }
      if (req.method === 'GET' && path === '/auth/api-tokens') return send(200, { tokens: gw.rows.map(({ secret: _s, ...row }) => row) });
      if (req.method === 'DELETE') {
        const id = path.split('/').pop()!;
        const at = gw.rows.findIndex((r) => r.id === id);
        if (at === -1) return send(404, { error: 'not_found', message: 'Token not found' });
        const [gone] = gw.rows.splice(at, 1);
        if (gone?.secret) gw.tokens.delete(gone.secret);
        return send(204, null);
      }
    }
    if (req.method === 'POST' && path === '/decisions/smart-search') {
      return gw.searchStatus === 200 ? send(200, gw.searchBody ?? { results: [] }) : send(gw.searchStatus, { error: gw.searchError });
    }
    return send(404, { error: 'not_found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  gw.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return gw;
}
