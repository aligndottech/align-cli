import { checkLoginUrl } from '../login-flow.js';
import { CLI_CALLBACK_PORTS, waitForCallback } from '../cli-oauth.js';
import { tryOpenUrl } from '../open-url.js';
import { visible } from '../share/visible.js';
import type { EnvironmentConfig } from '../config.js';

/**
 * The browser handoff that makes the agent token. The server lets only a browser sign-in create one, so the CLI does not
 * make it: it opens the web app's /cli-login page with `mint=agent`, the person confirms there, and the page posts the token to this
 * process's loopback listener (the same one `align login` uses, same nonce check). Nothing about the token passes through a URL.
 */

export const AGENT_TOKEN_DEFAULT_DAYS = 30;
export const AGENT_TOKEN_MAX_DAYS = 90;

export interface HandoffResult { token: string; tokenId: string | null; expiresAt: string | null }

export interface HandoffRequest {
  env: EnvironmentConfig;
  /** The name the token is made under, so the person can find it in Settings. */
  name: string;
  days: number;
  say(line: string): void;
  /** How long to wait for the person. Default 3 minutes. */
  timeoutMs?: number;
  open?(url: string): Promise<boolean>;
  fetchFn?: typeof fetch;
  ports?: number[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A whole number of days, 1 to the server's cap; anything else is a reason string. */
export function parseDays(raw: string | undefined): number | string {
  if (raw === undefined) return AGENT_TOKEN_DEFAULT_DAYS;
  if (!/^\d{1,3}$/.test(raw.trim())) return `--expires-in must be a whole number of days from 1 to ${AGENT_TOKEN_MAX_DAYS}.`;
  const n = parseInt(raw.trim(), 10);
  return n >= 1 && n <= AGENT_TOKEN_MAX_DAYS ? n : `--expires-in must be a whole number of days from 1 to ${AGENT_TOKEN_MAX_DAYS}.`;
}

/**
 * Did the server make the token with the expiry that was asked for? A gateway older than the web app ignores `expires_in_days` and
 * returns a token that never ends, so a missing or far-off expiry is a refusal, not a pass. Null means fine.
 */
export function expiryProblem(expiresAt: string | null, days: number, now: Date): string | null {
  if (expiresAt === null) return 'The server made a token with no expiry, so it ignored the expiry that was asked for (an older server).';
  const t = Date.parse(expiresAt);
  // Date.parse rolls a day that does not exist (30 February) into the next month, so the calendar date is checked as written.
  const ymd = /^(\d{4})-(\d{2})-(\d{2})/.exec(expiresAt);
  if (Number.isNaN(t) || (ymd !== null && new Date(Date.UTC(+ymd[1]!, +ymd[2]! - 1, +ymd[3]!)).toISOString().slice(0, 10) !== ymd[0])) {
    return 'The server sent an expiry that is not a date.';
  }
  const ms = t - now.getTime();
  if (ms <= 0) return 'The server sent an expiry that has already passed.';
  if (ms > (days + 1) * 86_400_000) return `The server's expiry is later than the ${days} days asked for.`;
  return null;
}

export async function requestAgentTokenViaBrowser(a: HandoffRequest): Promise<HandoffResult | { error: string }> {
  const doFetch = a.fetchFn ?? fetch;
  const stop = new AbortController();
  // Once the wait has ended (a token, a refusal or the timeout), a late answer from the server must not open a browser or print
  // "waiting": the listener is closed and the caller has moved on. Its request is cancelled too.
  const late = new AbortController();
  let refused = '';
  const wait = waitForCallback({
    ports: a.ports ?? CLI_CALLBACK_PORTS,
    timeoutMs: a.timeoutMs ?? 180_000,
    signal: stop.signal,
    onBound: async (port, nonce) => {
      try {
        const res = await doFetch(`${a.env.gatewayUrl}/auth/cli-init?port=${port}&nonce=${nonce}`, { signal: late.signal });
        if (late.signal.aborted) return;
        if (!res.ok) throw new Error(`the server answered ${res.status}`);
        const body = (await res.json()) as { url?: unknown };
        const checked = checkLoginUrl(body.url, a.env);
        if (checked.startsWith('!')) {
          refused = checked.slice(1);
          stop.abort();
          return;
        }
        const u = new URL(checked);
        // The address comes from the server. It must carry THIS run's port and one-time code (another port or code would send the
        // token somewhere this process is not listening), and it may not pre-set what the page makes: only the CLI chooses those.
        if (u.searchParams.get('port') !== String(port) || u.searchParams.get('nonce') !== nonce) {
          refused = 'the sign-in address does not carry this run\'s port and one-time code';
          stop.abort();
          return;
        }
        for (const k of ['mint', 'days', 'name', 'scope']) u.searchParams.delete(k);
        u.searchParams.set('mint', 'agent');
        u.searchParams.set('days', String(a.days));
        u.searchParams.set('name', a.name);
        const url = u.toString();
        if (late.signal.aborted) return;
        const opened = await (a.open ?? tryOpenUrl)(url);
        if (late.signal.aborted) return;
        a.say(opened ? `Opened your browser. If nothing happened, open:\n  ${visible(url)}` : `Could not open a browser here. Open:\n  ${visible(url)}`);
        a.say('Confirm the token there. Waiting up to 3 minutes...');
      } catch (e) {
        if (late.signal.aborted) return;
        refused = `could not ask the server for the sign-in page (${visible(String((e as Error).message).slice(0, 120))})`;
        stop.abort();
      }
    },
  });
  let got: { data: Record<string, unknown> };
  try {
    got = await wait;
  } catch (e) {
    return { error: refused !== '' ? refused : (e as Error).message === 'cancelled' ? 'it was cancelled' : `no token came back (${visible((e as Error).message)})` };
  } finally {
    late.abort();
  }
  const token = got.data['token'];
  if (typeof token !== 'string' || token === '') return { error: 'the browser page sent no token' };
  const id = got.data['token_id'];
  const exp = got.data['expires_at'];
  return { token, tokenId: typeof id === 'string' && UUID.test(id) ? id : null, expiresAt: typeof exp === 'string' && exp !== '' ? exp : null };
}
