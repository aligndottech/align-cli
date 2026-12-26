import os from 'node:os';
import * as p from '@clack/prompts';
import { createConfigStore, type EnvName } from '../lib/config.js';
import { verifyBounded } from '../lib/agent-connect/agent-token.js';
import { onlySavedSignIn, worksElsewhere } from './tool-call.js';
import { dropAll } from '../lib/tool-calls/late-records.js';
import { CLIENT_IDENTITY_HEADERS } from '../lib/gateway-client.js';
import { describeHost } from '../lib/destination-trust.js';
import { whyNotSend } from '../lib/tool-calls/check.js';
import { appsHere, removeHook } from '../lib/tool-calls/install.js';
import { notYetOn, offerToolCallChecks } from '../lib/tool-calls/offer.js';
import type { Machine } from '../lib/tool-calls/types.js';

const thisMachine = (): Machine => ({ home: os.homedir(), env: process.env });

export type OfferEnd = { refused: string } | { refused: null; said: string };

const refuse = (refused: string): OfferEnd => ({ refused });
const ended = (said: string): OfferEnd => ({ refused: null, said });

/**
 * Offer the tool-call check for the agents on this machine. `refused` is why nothing was turned on when somebody asked for it. A
 * person who says no refused nothing. `said` is the last line for the command to print.
 * `quiet` is the end of a setup run: it says nothing when there is nothing to offer, and does not ask about an agent that has it.
 */
export async function offerToolCallChecksFor(o: { env: EnvName; agents?: string[]; approve?: boolean; quiet?: boolean; interactive?: boolean }): Promise<OfferEnd> {
  onlySavedSignIn();
  const config = createConfigStore();
  const env = config.getEnvironment(o.env);
  if (env.mode !== 'auth') return refuse('This needs a team on Align. Local mode has no server to ask, so nothing was changed.');
  if (config.getDefaultEnv() === 'local') return refuse(`Your default is local mode, so nothing would be sent. To turn this on, first run: align env set ${o.env}`);
  if (worksElsewhere(config, o.env, { host: new URL(env.gatewayUrl).host, ...(env.tenantId ? { company: env.tenantId } : {}) })) return refuse(`ALIGN_ENV names another Align here, so nothing would be sent. Unset it, or set it to ${o.env}, and run this again.`);
  if (!env.authToken) return refuse(`Sign in first: align login${o.env === 'prod' ? '' : ` --env ${o.env}`}`);
  const unsafe = whyNotSend(env.gatewayUrl);
  if (unsafe) return refuse(`Nothing was turned on, because ${unsafe}, and this sends what a tool call says.`);
  if (o.approve) {
    // --approve means nobody reads the address first, so it has to be one a person already saved.
    if (process.env['ALIGN_GATEWAY_URL']) return refuse('Align\'s address comes from ALIGN_GATEWAY_URL here. Run this in a terminal without --approve, so a person sees where calls will go.');
    if (process.env['ALIGN_WRAPPED']) return refuse('This has to be turned on by a person, not from inside an agent.');
  }
  const machine = thisMachine();
  let apps = appsHere(machine);
  if (o.agents) apps = apps.filter((a) => o.agents!.some((n) => a.capabilities.name.endsWith(n)));
  if (o.quiet) apps = notYetOn(apps, machine);
  if (apps.length === 0) return refuse('No agent this works with was found on this machine.');
  const interactive = o.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (o.quiet && !interactive) return ended('');
  // The sign-in goes to this address before the offer is shown. A setup run has already used it, and here nobody has seen it yet.
  if (process.env['ALIGN_GATEWAY_URL'] && !o.quiet) {
    if (!interactive) return refuse('Nothing was turned on. Align\'s address comes from ALIGN_GATEWAY_URL here, so a person has to see it first. Run this in a terminal.');
    const where = describeHost(new URL(env.gatewayUrl).host);
    const yes = await p.confirm({ message: `Align's address comes from ALIGN_GATEWAY_URL: ${where.text}. ${where.warning ? `${where.warning} ` : ''}Send your sign-in there to see which company it belongs to?`, initialValue: false });
    if (yes !== true) return ended('Nothing changed, and nothing was sent.');
  }
  // Setup offers only what works: an Align without the check would leave every call "not checked".
  if (o.quiet && (await lacksTheCheck(env.gatewayUrl, env.authToken))) return ended('');
  // Asked now, because the hook is tied to the company this sign-in belongs to.
  const who = await verifyBounded(env.gatewayUrl, env.authToken, 5_000);
  if (typeof who === 'string') return refuse(`Nothing was turned on, because Align could not say which company this sign-in belongs to. It ${who}`);
  // Another sign-in can finish while this one is asked about. The hook would then be tied to one company and send as the other.
  if (!config.setVerifiedTenantId(o.env, env, who.tenantId)) return refuse('Nothing was turned on, because the sign-in changed while Align was asked. Run this again.');
  const done = await offerToolCallChecks(apps, {
    machine, interactive, target: { env: o.env, host: new URL(env.gatewayUrl).host, company: who.tenantId }, companyName: who.tenantName, ...(o.approve ? { approve: true } : {}),
    print: (text) => p.log.info(text),
    ask: async (message) => {
      const answer = await p.confirm({ message, initialValue: false });
      return p.isCancel(answer) ? undefined : answer;
    },
  });
  if (done.ended === 'nobody_to_ask') return refuse('Nothing was turned on.');
  if (done.ended === 'declined') return ended('Nothing changed.');
  const failed = done.failed.map((a) => a.capabilities.name).join(', ');
  if (done.on.length === 0) return refuse(`Nothing was turned on. Not written: ${failed}. The reasons are above.`);
  return ended(failed ? `Done, but not for ${failed}. The reasons are above.` : 'Done.');
}

/** Only a plain "no such thing" counts. Anything else leaves the offer as it was. */
async function lacksTheCheck(gatewayUrl: string, token: string): Promise<boolean> {
  try {
    const res = await fetch(`${gatewayUrl.replace(/\/+$/, '')}/tool-call-check/apps`, { redirect: 'error', signal: AbortSignal.timeout(5_000), headers: { authorization: `Bearer ${token}`, ...CLIENT_IDENTITY_HEADERS } });
    await res.body?.cancel();
    return res.status === 404;
  } catch {
    return false;
  }
}

/** Take the hook out of every agent, whichever one put it there. Returns how many had it. */
export function removeToolCallChecks(): number {
  const machine = thisMachine();
  let removed = 0;
  for (const app of appsHere(machine)) {
    try {
      if (!removeHook(app, machine)) continue;
      removed += 1;
      p.log.success(`${app.capabilities.name}: tool-call check removed from ${app.hook.path(machine)}`);
    } catch (err) {
      p.log.warn(`${app.capabilities.name}: ${(err as Error).message}`);
    }
  }
  // Last, and marked first: a hook or a sender already at work then writes nothing that stays.
  try {
    createConfigStore().markToolCallNotesRemoved();
  } catch {
    // A config nobody can write is no reason to leave the notes.
  }
  dropAll();
  return removed;
}
