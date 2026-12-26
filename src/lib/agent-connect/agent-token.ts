import { CLIENT_IDENTITY_HEADERS, createGatewayClient } from '../gateway-client.js';
import { type VerifiedIdentity, verifyToken } from '../join-flow.js';
import { visible } from '../share/visible.js';

/**
 * Everything `align connect agents` asks of the gateway, through routes that already exist
 * (services/gateway/src/auth/apiTokenRoutes.ts and authRoutes.ts). Nothing here mints a token:
 * POST /auth/api-tokens answers only a browser sign-in, and a CLI token is not one, so the person
 * creates the agent token in the web app and this module checks what they brought back.
 */

const TIMEOUT_MS = 10_000;
/** The shared gateway client has no timeout of its own, so each call it makes is given this long. */
const CLIENT_DEADLINE_MS = 15_000;
const TIMED_OUT = Symbol('timed out');

/** Work that has run out of time is also ended: a request left open keeps the process alive for minutes after the answer is printed. */
async function bounded<T>(start: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clock = new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => { resolve(TIMED_OUT); stop.abort(); }, ms); timer.unref?.(); });
  try {
    return await Promise.race([start(stop.signal), clock]);
  } finally {
    clearTimeout(timer);
  }
}

const waited = (ms: number): string => (ms >= 1000 ? `${Math.round(ms / 1000)} seconds` : `${ms} ms`);

/** `verifyToken` with a deadline: a server that accepts the connection and never answers ends in a refusal, not a hang. */
export async function verifyBounded(gatewayUrl: string, token: string, ms: number = CLIENT_DEADLINE_MS): Promise<VerifiedIdentity | string> {
  const r = await bounded((signal) => verifyToken(gatewayUrl, token, signal), ms);
  return r === TIMED_OUT ? `did not answer within ${waited(ms)} (${visible(new URL(gatewayUrl).host)}).` : r;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AgentTokenCheck =
  | { ok: true; identity: VerifiedIdentity; visibleCount: number }
  | { ok: false; reason: string };

export interface CheckAgentTokenInput {
  gatewayUrl: string;
  token: string;
  /** Who the CLI's own login for this environment is, when it has one. The agent token must be that person's, in that tenant. */
  own: { email: string; tenantId: string } | null;
  /** How long each call through the shared client may take. Default 15 s. */
  deadlineMs?: number;
}

type Probe = 'agent' | 'person' | 'unclear';

/**
 * Is this an AGENT token? Asked of the gateway, not inferred from the token's text: GET /auth/api-tokens
 * is the person's own route (`requireNotAgent`), so a person's token gets a 200 and an agent token
 * gets the 403 whose message says so. Anything else, including a 403 in other words, is "unclear",
 * and unclear is a refusal: a gateway that changed its wording must not turn into "any token passes".
 */
async function probe(gatewayUrl: string, token: string): Promise<Probe | { failed: string }> {
  let res: Response;
  try {
    res = await fetch(`${gatewayUrl}/auth/api-tokens`, {
      headers: { Authorization: `Bearer ${token}`, ...CLIENT_IDENTITY_HEADERS },
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { failed: `Cannot reach gateway at ${gatewayUrl}` };
  }
  if (res.status === 200) return 'person';
  if (res.status !== 403) return 'unclear';
  const body = (await res.json().catch(() => null)) as { error?: unknown; message?: unknown } | null;
  return body?.error === 'forbidden' && typeof body.message === 'string' && /agent token/i.test(body.message) ? 'agent' : 'unclear';
}

/**
 * A self-hosted gateway chooses the text of its own errors, and the shared client copies it into the message. A server that echoes the
 * credential back must not get it printed: every occurrence of the token (and of the person's own login) is replaced before a reason is shown.
 */
function scrubbed(r: AgentTokenCheck, secrets: Array<string | null | undefined>): AgentTokenCheck {
  if (r.ok) return r;
  let reason = r.reason;
  for (const s of secrets) if (s && s.length >= 4) reason = reason.split(s).join('[token]');
  return { ok: false, reason };
}

export async function checkAgentToken(input: CheckAgentTokenInput): Promise<AgentTokenCheck> {
  return scrubbed(await checkAgentTokenRaw(input), [input.token]);
}

async function checkAgentTokenRaw(input: CheckAgentTokenInput): Promise<AgentTokenCheck> {
  const { gatewayUrl, token, own } = input;
  const deadline = input.deadlineMs ?? CLIENT_DEADLINE_MS;
  const who = await verifyBounded(gatewayUrl, token, deadline);
  if (typeof who === 'string') return { ok: false, reason: `The server ${who}` };

  if (own !== null) {
    if (who.tenantId !== own.tenantId) {
      return { ok: false, reason: `This token belongs to tenant ${visible(who.tenantId)} (${visible(who.tenantName)}), but you are logged in to tenant ${visible(own.tenantId)}. It was not saved.` };
    }
    if (who.email !== own.email) {
      return { ok: false, reason: `This token belongs to ${visible(who.email)}, but you are logged in as ${visible(own.email)}. Make the agent token while signed in as yourself. It was not saved.` };
    }
  }

  const kind = await probe(gatewayUrl, token);
  if (typeof kind === 'object') return { ok: false, reason: kind.failed };
  if (kind === 'person') {
    return {
      ok: false,
      reason: 'This is a personal token: it acts as you, with your role, which can be administrator. An agent must not hold it. Make an agent token instead (Settings, API tokens, "This token is for an agent"). It was not saved.',
    };
  }
  if (kind === 'unclear') {
    return { ok: false, reason: 'Could not confirm this is an agent token: the server did not answer the way an agent token is answered. It was not saved.' };
  }

  // The same read an agent's align_ask makes (POST /decisions/smart-search). A read, so it changes nothing.
  try {
    const found = await bounded((signal) => createGatewayClient({ gatewayUrl, authToken: token, tenantId: null, mode: 'auth' }, signal).searchDecisions('what decisions have been made', 1), deadline);
    if (found === TIMED_OUT) return { ok: false, reason: `The token was accepted, but a read-only search with it did not answer within ${waited(deadline)}. It was not saved.` };
    // An answer with no results list is not the answer a search gives, so it is not a pass.
    if (!Array.isArray(found?.results)) return { ok: false, reason: 'The token was accepted, but the read-only search did not answer the way an Align gateway answers. It was not saved.' };
    return { ok: true, identity: who, visibleCount: found.results.length };
  } catch (e) {
    return { ok: false, reason: `The token was accepted, but a read-only search with it failed (${visible(String((e as Error).message).slice(0, 120))}). It was not saved.` };
  }
}

export interface OwnTokenRow {
  id: string;
  name: string;
  created_at: string;
  principal_kind: string;
  agent_scope: string | null;
  agent_capabilities: string[] | null;
  expires_at: string | null;
}

export type FoundToken =
  | { kind: 'found'; row: OwnTokenRow }
  | { kind: 'none' }
  | { kind: 'ambiguous' }
  | { kind: 'unavailable' };

/** The person's own token list, by their own token. Absent from the result is `unavailable`, never "no tokens". */
export async function listOwnTokens(gatewayUrl: string, ownToken: string): Promise<OwnTokenRow[] | null> {
  try {
    const res = await fetch(`${gatewayUrl}/auth/api-tokens`, {
      headers: { Authorization: `Bearer ${ownToken}`, ...CLIENT_IDENTITY_HEADERS },
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { tokens?: unknown };
    return Array.isArray(body.tokens) ? (body.tokens as OwnTokenRow[]) : null;
  } catch {
    return null;
  }
}

/**
 * The server row of the agent token the person just made, matched by the exact name they were asked
 * to give it. A name is not an identity, so two matches are "ambiguous" and the caller keeps no id:
 * guessing here would later offer to revoke the wrong token.
 */
export async function findOwnAgentToken(a: { gatewayUrl: string; ownToken: string; name: string }): Promise<FoundToken> {
  const rows = await listOwnTokens(a.gatewayUrl, a.ownToken);
  if (rows === null) return { kind: 'unavailable' };
  const hits = rows.filter((r) => r.principal_kind === 'agent' && r.name === a.name);
  if (hits.length === 0) return { kind: 'none' };
  return hits.length === 1 ? { kind: 'found', row: hits[0]! } : { kind: 'ambiguous' };
}

export async function revokeOwnToken(a: { gatewayUrl: string; ownToken: string; id: string }): Promise<{ ok: true } | { ok: false; reason: string }> {
  // The id becomes a path segment. A real one is a UUID, so anything else is refused before it is sent.
  if (!UUID.test(a.id)) return { ok: false, reason: 'not a token id' };
  try {
    const res = await fetch(`${a.gatewayUrl}/auth/api-tokens/${a.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${a.ownToken}`, ...CLIENT_IDENTITY_HEADERS },
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 204) return { ok: true };
    return { ok: false, reason: res.status === 404 ? 'not_found' : `HTTP ${res.status}` };
  } catch {
    return { ok: false, reason: 'unreachable' };
  }
}

const CAN: Record<string, string> = { read: 'read decisions and run checks', capture: 'record decisions', tool_write: 'change tickets' };

/**
 * What an agent token may do beyond reading, in words, or null when it is read-only. A token with no
 * capability list is "not limited", which is more than read-only, so it is a concern too.
 */
export function capabilityConcern(row: Pick<OwnTokenRow, 'agent_capabilities'>): string | null {
  if (!Array.isArray(row.agent_capabilities)) return 'it has no capability list, so it is not limited to reading';
  const extra = row.agent_capabilities.filter((c) => c !== 'read').map((c) => CAN[c] ?? c);
  return extra.length > 0 ? `it can also ${extra.join(' and ')}` : null;
}
