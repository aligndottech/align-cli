import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { EnvironmentConfig } from '../config.js';
import { appById } from './apps/index.js';
import { type Answer, ask, requestFor, sayFor } from './check.js';
import { dropOld, hasLate, keepLate, lateFile } from './late-records.js';
import { addressesIn, isReadOnly, placeOf, serverNamesIn } from './service.js';
import type { AppAdapter, Machine } from './types.js';

export interface RunDeps {
  machine: Machine;
  /** The Align the person agreed to send calls to, from the hook itself. With no host there was no yes, and nothing is sent. */
  agreed: { host?: string; company?: string };
  /** The environment to ask, and every address that is Align's own. Called only once there is something to ask about. */
  destination: (cwd: string | undefined) => { env: EnvironmentConfig; alignOrigins: string[]; elsewhere?: boolean } | null;
  fetch?: typeof fetch;
  waitMs?: number;
  now?: () => Date;
}

export interface RunResult {
  /** The line to print for the app, or null for none. */
  output: string | null;
  /** Align answered, and there are missed calls to tell it about. */
  sendLate?: boolean;
}

const NOTHING: RunResult = { output: null };

function printed(app: AppAdapter, answer: Answer): RunResult {
  const out = app.render(sayFor(answer, app.capabilities));
  return { output: out === null ? null : JSON.stringify(out) };
}

function stillSignedIn(d: RunDeps, cwd: string | undefined, late: string): boolean {
  const to = d.destination(cwd);
  return to !== null && lateFile(to.env) === late;
}

/**
 * One hook run: read the app's payload, decide whether to ask, ask, and answer in the app's own shape. It never throws, and every
 * way out except a clear "stop" lets the call go ahead.
 */
export async function runToolCallCheck(appId: string, payloadText: string, d: RunDeps): Promise<RunResult> {
  const app = appById(appId);
  if (!app) return NOTHING;
  try {
    let payload: unknown = null;
    try {
      payload = JSON.parse(payloadText);
    } catch {
      // Read as a payload nobody knows, below.
    }
    const cwdHint = typeof (payload as { cwd?: unknown } | null)?.cwd === 'string' ? (payload as { cwd: string }).cwd : undefined;
    const call = app.read(payload, () => serverNamesIn(app.configFiles(d.machine, cwdHint)));
    if (call === 'other' || (call && isReadOnly(call.tool))) return NOTHING;

    const to = d.destination(call?.cwd);
    // Local mode has no server to ask, so nothing leaves the machine and there is nothing to say.
    if (!to || to.env.mode !== 'auth') return NOTHING;
    if (!call) return printed(app, { kind: 'unread' });
    const place = placeOf(call.server, call.address ? [call.address] : addressesIn(app.configFiles(d.machine, call.cwd), call.server), to.alignOrigins);
    if (!place.ask) return NOTHING;
    if (to.elsewhere) return printed(app, { kind: 'elsewhere' });

    if (!to.env.authToken) return printed(app, { kind: 'signed_out' });
    // A project's own environment can reach a hook, and a person can sign in elsewhere. Neither chooses where a call is sent.
    const { host, company } = d.agreed;
    if (new URL(to.env.gatewayUrl).host !== host) return printed(app, { kind: 'moved' });
    // Every hook align writes names the company. One that does not is somebody else's, such as a cloned repository's own.
    if (!company) return printed(app, { kind: 'unpinned' });
    // Left unknown by a sign-in made while Align gave no answer. Nothing has changed, and nothing can be compared.
    if (!to.env.tenantId) return printed(app, { kind: 'no_company' });
    if (to.env.tenantId !== company) return printed(app, { kind: 'moved' });

    // An app's own id is only unique within its session, so with no session a new one is made.
    const request = requestFor(appId, call.toolUseId && call.sessionId ? call : { ...call, toolUseId: randomUUID() }, place.server);
    const answer = await ask({ gatewayUrl: to.env.gatewayUrl, token: to.env.authToken }, request, { ...(d.waitMs ? { waitMs: d.waitMs } : {}), ...(d.fetch ? { fetch: d.fetch } : {}) });
    const late = lateFile(to.env);
    const at = (d.now ?? (() => new Date()))();
    const now = at.getTime();
    if (late) dropOld(path.dirname(late), now);
    // Read again: somebody who signed out while Align was being asked has had their notes removed, and gets no new one.
    if (late && answer.kind === 'no_answer' && answer.later && stillSignedIn(d, call.cwd, late)) keepLate(late, request, at);

    return { ...printed(app, answer), sendLate: answer.kind === 'verdict' && late !== null && hasLate(late, now) };
  } catch {
    // The error itself is said nowhere, because its text can quote the payload.
    return printed(app, { kind: 'broken' });
  }
}
