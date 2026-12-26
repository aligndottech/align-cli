import { CLIENT_IDENTITY_HEADERS } from '../gateway-client.js';
import { visible } from '../share/visible.js';
import type { AppCapabilities, Decision, Say, ToolCall } from './types.js';
import type { LiveCheckRequest, ToolCallCheckRequest } from './wire.js';

/**
 * Ask Align about one tool call, and turn the answer into what the app is told. No agent is named here: each app's own format
 * lives in apps/, and only there.
 *
 * Align never holds up the work. No answer in ASK_MS, a refused connection, an error or an answer that makes no sense all mean
 * the same thing: the call goes ahead, and is called "not checked", never "allowed".
 */
export const ASK_MS = 1_000;

export interface Destination {
  gatewayUrl: string;
  token: string;
}

/** `later`: the call may be reported once Align answers again. After any other failure the same request would fail the same way. */
export type Answer = { kind: 'verdict'; decision: Decision; message?: string; line?: string } | { kind: 'sign_in' } | { kind: 'signed_out' } | { kind: 'no_answer'; later: boolean } | { kind: 'unread' } | { kind: 'moved' } | { kind: 'elsewhere' } | { kind: 'unpinned' } | { kind: 'no_company' } | { kind: 'broken' };

const DECISIONS: readonly string[] = ['allow', 'warn', 'stop', 'not_checked'] satisfies Decision[];
const LONGEST_LINE = 300;
/** The most Align reads in one request. */
const MAX_REQUEST_BYTES = 1024 * 1024;

/** Text from the server, safe to put in front of a person or an agent: one line, no control characters, capped. */
const oneLine = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? visible(v.replace(/\s+/g, ' ').trim()).slice(0, LONGEST_LINE) : undefined);

/** The sign-in and the tool's arguments travel only over https, or to this machine. */
export function mayCarrySecrets(address: string): boolean {
  return isThisMachine(address) || /^https:/i.test(address);
}

export function isThisMachine(address: string): boolean {
  try {
    return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(address).hostname);
  } catch {
    return false;
  }
}

/** Node was told not to check who it is talking to, so nothing is said to anybody but this machine. */
const unverified = (address: string): boolean => process.env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0' && !isThisMachine(address);

/** The one rule for every request here that carries a sign-in. A string is why nothing may be sent. */
export function whyNotSend(address: string): string | null {
  if (!mayCarrySecrets(address)) return "Align's address here is not https";
  return unverified(address) ? 'NODE_TLS_REJECT_UNAUTHORIZED=0 turns off the check of who answers' : null;
}

/** A redirect is refused rather than followed: it would hand the arguments to an address nobody chose. */
export async function post(to: Destination, body: ToolCallCheckRequest, waitMs: number, doFetch: typeof fetch = fetch): Promise<{ status: number; body: unknown } | null> {
  if (whyNotSend(to.gatewayUrl) !== null) return null;
  const signal = AbortSignal.timeout(waitMs);
  try {
    const res = await doFetch(`${to.gatewayUrl.replace(/\/+$/, '')}/tool-call-check`, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${to.token}`, ...CLIENT_IDENTITY_HEADERS },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: res.status === 200 ? await res.json().catch((err: unknown) => {
      // Out of time half way through is a timeout. Anything else is a body that is not the shape.
      if (signal.aborted) throw err;
      return null;
    }) : null };
  } catch {
    // The reason is dropped on purpose: an error's text can quote the request.
    return null;
  }
}

export function requestFor(app: string, call: ToolCall, server: LiveCheckRequest['server']): LiveCheckRequest {
  const request: LiveCheckRequest = {
    app,
    session_id: call.sessionId?.slice(0, 200) ?? null,
    tool_use_id: call.toolUseId.slice(0, 200),
    tool_name: call.tool.slice(0, 200),
    // Left out when the app gave none: `{}` would say the tool takes no arguments, and an empty call can be allowed.
    ...(call.input === undefined ? {} : { tool_input: call.input }),
    ...(server ? { server } : {}),
  };
  // Too big to send whole. Without the arguments Align still judges the tool, and says the content was not checked.
  if (Buffer.byteLength(JSON.stringify(request)) > MAX_REQUEST_BYTES) delete request.tool_input;
  return request;
}

/** Whether a call that got this status is worth reporting later. null: nobody answered. */
export const worthSendingAgain = (status: number | null): boolean => status === null || status === 408 || status === 429 || status >= 500;

/** An answer that is not exactly the shape is no answer, whatever it seems to say. */
function verdictIn(body: unknown): Answer | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  if (!DECISIONS.includes(b['decision'] as string) || typeof b['reason'] !== 'string' || typeof b['reference_id'] !== 'string' || b['reference_id'] === '') return null;
  const decision = b['decision'] as Decision;
  const message = oneLine(b['message']);
  if ((decision === 'warn' || decision === 'stop') && !message) return null;
  const parts = b['not_checked_parts'];
  if (parts !== undefined && (!Array.isArray(parts) || !parts.every((p) => typeof p === 'string') || (decision === 'allow' && parts.length > 0))) return null;
  const line = oneLine((b['rule'] as { line?: unknown } | null | undefined)?.line);
  return { kind: 'verdict', decision, ...(message ? { message } : {}), ...(line ? { line } : {}) };
}

export async function ask(to: Destination, request: LiveCheckRequest, opts: { waitMs?: number; fetch?: typeof fetch } = {}): Promise<Answer> {
  const res = await post(to, request, opts.waitMs ?? ASK_MS, opts.fetch);
  if (res?.status === 401 || res?.status === 403) return { kind: 'sign_in' };
  return (res?.status === 200 ? verdictIn(res.body) : null) ?? { kind: 'no_answer', later: worthSendingAgain(res?.status ?? null) };
}

/**
 * The only place an answer is weakened: an app that cannot stop gets a note, and one that cannot show a note lets the call go
 * with nothing said. Nothing here makes an answer stronger.
 */
export function sayFor(answer: Answer, app: Pick<AppCapabilities, 'canWarn' | 'canStop'>): Say {
  const note = (text: string): Say => (app.canWarn ? { kind: 'note', text } : { kind: 'silent' });
  // The agent reads these too, so they name no command: signing in, or turning the check on somewhere else, is for the person.
  if (answer.kind === 'sign_in') return note('Align: not checked. It did not accept the sign-in, so a person has to sign in again.');
  if (answer.kind === 'signed_out') return note('Align: not checked. Nobody is signed in to this Align here.');
  if (answer.kind === 'unread') return note('Align: not checked (it could not read this call).');
  if (answer.kind === 'moved') return note('Align: not checked. Its address or company changed since a person turned this on.');
  if (answer.kind === 'elsewhere') return note('Align: not checked. ALIGN_ENV names another Align here, so nothing was sent.');
  if (answer.kind === 'unpinned') return note('Align: not checked. This hook does not name a company, so nothing was sent.');
  if (answer.kind === 'no_company') return note('Align: not checked. Its company is not known yet: a person has to sign in again.');
  if (answer.kind === 'broken') return note('Align: not checked (a problem on this machine).');
  if (answer.kind === 'no_answer') return note('Align: not checked (no answer).');
  // The rule's own line, unless the message already says it.
  const why = [answer.message, answer.line && !answer.message?.includes(answer.line) ? `Rule: ${answer.line}` : undefined].filter(Boolean).join(' ');
  if (answer.decision === 'stop') {
    const text = `Align stopped this call. ${why} Do not work around it. Change the call, or ask the person you work for.`;
    return app.canStop ? { kind: 'stop', text } : note(text.replace('Align stopped this call.', 'Align would stop this call.'));
  }
  if (answer.decision === 'warn') return note(`Align: check this against a rule your team agreed. ${why}`.trim());
  if (answer.decision === 'not_checked') return note(`Align: not checked.${why ? ` ${why}` : ''}`);
  return { kind: 'silent' };
}
