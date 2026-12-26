import path from 'node:path';
import { homeDisplay } from '../write-confirm.js';
import { describeHost } from '../destination-trust.js';
import { visible } from '../share/visible.js';
import { hasHook, type HookTarget, installHook } from './install.js';
import type { AppAdapter, Machine } from './types.js';

export interface OfferDeps {
  machine: Machine;
  print: (text: string) => void;
  /** undefined: the person cancelled. */
  ask: (question: string) => Promise<boolean | undefined>;
  interactive: boolean;
  /** The yes for a run with no terminal. */
  approve?: boolean;
  /** Where the calls would be sent: the hook is tied to it. */
  target: HookTarget;
  /** The company the sign-in belongs to, as the server just said. */
  companyName: string;
}

export interface Offered {
  /** `nobody_to_ask`: there was no terminal, and no --approve either. */
  ended: 'approved' | 'declined' | 'nobody_to_ask';
  on: AppAdapter[];
  /** Said yes to, and not written. The reason was printed. */
  failed: AppAdapter[];
}

export const OFFER_QUESTION = 'Turn this on?';

export function offerText(apps: readonly AppAdapter[], d: Pick<OfferDeps, 'machine' | 'target' | 'companyName'>): string {
  const width = Math.max(...apps.map((a) => a.capabilities.name.length));
  const where = describeHost(d.target.host);
  return [
    'Align can also check a tool call, such as a Linear or Jira write, before your agent makes it.',
    'This adds one hook, user-wide, to:',
    ...apps.map((a) => `  ${a.capabilities.name.padEnd(width)}  ${homeDisplay(a.hook.path(d.machine), d.machine.home).split(path.sep).join('/')}`),
    `Before each such call, this goes to ${visible(d.companyName)} at ${where.text} (${d.target.env}): the tool's name and everything the agent put in the call, the tool server's name and host, ids for the session and the call, which agent and align version it is, and your Align sign-in.`,
    ...(where.warning ? [where.warning] : []),
    'A pause, a blocked tool or an access rule can stop a call to Linear at its own address, and to no other tool yet. What a rule about the text does depends on the level your admin picked for the tool: with none picked, a rule about what a call says is recorded, and does not stop or warn.',
    'For a call that is refused, would be refused or is not checked, Align keeps the person, agent, tool, time, reason and matched rule for up to 90 days, not the text of the call.',
    'It covers servers for Linear, Jira, Confluence, HubSpot, Google Drive and Outlook mail, found by a known address or by a name with that word in it. A tool whose name plainly reads, such as list_issues, is not sent.',
    'If Align does not answer in one second, the call goes ahead as "not checked". A note of it, without what was in the call, stays on this machine and is sent when Align answers again.',
    'Take it out any time: align mcp --remove',
  ].join('\n');
}

/**
 * Show the hook and ask, default no. Nothing turns this on by itself: not an upgrade, not setup, not a plugin. A hook that is
 * already there is refreshed only when the person says yes again.
 */
export async function offerToolCallChecks(apps: readonly AppAdapter[], d: OfferDeps): Promise<Offered> {
  const nothing = (ended: Offered['ended']): Offered => ({ ended, on: [], failed: [] });
  if (apps.length === 0) return nothing('declined');
  d.print(offerText(apps, d));
  if (!d.approve) {
    if (!d.interactive) {
      d.print('Nothing written: there is no terminal to ask in. Pass --approve to turn it on.');
      return nothing('nobody_to_ask');
    }
    if ((await d.ask(OFFER_QUESTION)) !== true) {
      const already = apps.filter((a) => hasHook(a, d.machine)).map((a) => a.capabilities.name);
      d.print(already.length > 0 ? `Nothing changed. It is still on for ${already.join(', ')}. Take it out with: align mcp --remove` : 'Left off. Turn it on later with: align mcp --check-tool-calls');
      return nothing('declined');
    }
  }
  const on: AppAdapter[] = [];
  const failed: AppAdapter[] = [];
  for (const app of apps) {
    const { name } = app.capabilities;
    try {
      if (installHook(app, d.machine, d.target) !== 'left') {
        on.push(app);
        continue;
      }
      d.print(`${name}: left alone, because ${app.hook.path(d.machine)} is a link or is not Align's file.`);
    } catch (err) {
      d.print(`${name}: not written. ${(err as Error).message}`);
    }
    failed.push(app);
  }
  if (on.length > 0) {
    d.print(`On for ${on.map((a) => a.capabilities.name).join(', ')}. Restart the agent to pick it up.`);
    const unseen = on.filter((a) => !a.capabilities.canWarn).map((a) => a.capabilities.name);
    if (unseen.length > 0) d.print(`${unseen.join(', ')} can stop a call but cannot show a note, so a call that was not checked says nothing there.`);
    for (const a of on) if (a.afterInstall) d.print(a.afterInstall);
  }
  return { ended: 'approved', on, failed };
}

/** Agents already asking, so setup does not ask the same question twice. */
export const notYetOn = (apps: readonly AppAdapter[], m: Machine): AppAdapter[] => apps.filter((a) => !hasHook(a, m));
