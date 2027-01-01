import chalk from 'chalk';
import { createConfigStore } from '../lib/config.js';
import pkg from '../../package.json' with { type: 'json' };
import { printBanner } from '../lib/brand.js';
import { claudeBlockedByProjectFile, claudeWindowsStep } from '../lib/claude-windows.js';
import { detectWiredEditors, projectMcpAgents } from '../lib/mcp-setup.js';
import { cardLabel, type CardValue, orderAgents, renderSecondRunCard } from '../lib/next-step.js';
import { launchesAfterWizard, launchIfChosen, launchSuppressed } from '../lib/launch/launch.js';
import { agentByName } from '../lib/launch/agents.js';

/**
 * What `align` does with no arguments.
 *
 * A new user's first instinct is to type the tool's name. That printed a twenty-command help
 * wall and did nothing, leaving them to pick correctly out of setup, login, local, import,
 * capture, context and env before anything happened.
 *
 * The tool already knows whether it is set up, so it acts on that:
 *   - not set up  -> run the local-first wizard `align setup` runs (C5): pick your coding
 *                    agent, connect your tools, build the local graph - then open the agent.
 *                    There is no cloud question; a solo developer's graph is local. The
 *                    non-TTY branch below suggests `align setup --approve` because a
 *                    scripted run cannot answer the wizard's questions.
 *   - set up      -> the second-run card: which graph is in play, which agents are
 *                    wired, what the graph did this week, and the one thing to do next -
 *                    which happens in the agent, not here.
 *
 * `align --help` still prints the full command list; Commander handles that before this runs.
 */
/** The hidden setup flags on the bare command. Any one of them means the wizard, not the launcher. */
const SETUP_FLAGS = ['env', 'approve', 'local', 'reset', 'verbose', 'repoOnly'] as const;

/** What the first run in a repo ended on. 'own' opens Align's agent; anything else leaves the terminal to the user. */
async function openOwnAgent(opts: Record<string, unknown>, notices?: string[]): Promise<never> {
  const { runAgentSession } = await import('../lib/agent/run-agent-session.js');
  return process.exit(await runAgentSession({ engine: opts['engine'] as 'align' | 'claude' | undefined, ...(notices ? { notices } : {}) })) as never;
}

export async function runDefaultAction(opts: Record<string, unknown> = {}): Promise<void> {
  if (SETUP_FLAGS.some((k) => opts[k] !== undefined)) {
    const { runSetup } = await import('./setup.js');
    await runSetup(opts);
    return;
  }
  const config = createConfigStore();
  const local = config.getEnvironment('local');
  const defaultEnv = config.getDefaultEnv();
  const cloud = config.getEnvironment(defaultEnv);

  const hasLocal = local.mode === 'local-embedded';
  const hasCloud = Boolean(cloud.authToken);

  // Nothing set up. A team user (a token on the default env) is not here: they keep the
  // "Signed in" card below exactly as before, and `align setup` routes them to team setup.
  // What runs here is `runSetup`, which itself routes by login / ALIGN_ENV, so an
  // ALIGN_ENV=prod machine with no token lands in the team login, not the local wizard.
  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  // `--switch` changes a choice that exists only in a repo that is set up and where Align may
  // launch. Where it cannot apply it says why, rather than being ignored.
  if (opts['switch'] === true) {
    const why = !hasLocal
      ? 'align --switch needs a repo that is already set up. Run align first.'
      : launchSuppressed()
        ? 'align --switch does not apply inside an agent Align started (ALIGN_WRAPPED or ALIGN_NO_LAUNCH is set).'
        : config.isLaunchOff()
          ? 'align --switch does not apply because launching is off (align use --undo turned it off). Pick an agent with align use <agent> first.'
          : undefined;
    if (why) {
      console.error(why);
      process.exit(1);
      return;
    }
  }
  if (!hasLocal && !hasCloud) {
    // Onboarding asks questions. Without a TTY - a pipe, a CI step, a Dockerfile - those
    // prompts cannot be answered, and starting anyway leaves a half-drawn cancelled prompt
    // and no explanation. Say what to run instead.
    if (!tty) {
      console.log('');
      console.log('  Align is not set up yet, and setup asks a couple of questions.');
      console.log('  Run it from a terminal:');
      console.log('');
      console.log('    align');
      console.log('');
      console.log('  Or skip the questions:');
      console.log('');
      console.log('    align --approve');
      console.log('');
      return;
    }
    // No banner here: runSetup prints its own opening lockup, and printing one first
    // stacked two full banners on a fresh user's very first command (found live
    // 2026-09-02). The banner belongs to whichever flow owns the screen.
    const { runSetup } = await import('./setup.js');
    // launchNext is false: the wizard's outro must not say "Opening Align" before the question below,
    // which is what decides whether anything opens.
    const setup = await runSetup({ launchNext: false });
    // A declined write left no agent with align's config: opening one now would say "with your graph" falsely.
    if (setup?.writesDeclined) return;

    // The wizard's last step is `align` itself: open the agent it just wired. Re-read the
    // config (the wizard wrote it). Launch only when a local graph now exists AND an agent was
    // chosen: with none installed the real launcher prints its own "no agent" error and returns
    // exit 1, which would turn a finished wizard into a failed command. The wizard already
    // said what to install, so a clean exit 0 is the right end.
    // The wizard's last step is Align's own agent, over the graph it just built. Gated on
    // launchesAfterWizard, the predicate the wizard's outro reads to say "Opening Align", so the
    // line and what happens next cannot disagree.
    const after = createConfigStore();
    if (launchesAfterWizard({ localGraph: after.getEnvironment('local').mode === 'local-embedded', agent: after.getAgent(), isTTY: tty })) {
      // The wizard already wired the agents it found, so choosing "keep" does not write a second time.
      const { runFirstRunChoice } = await import('./first-run-choice.js');
      const choice = await runFirstRunChoice({ alreadyWired: true });
      if (choice.action === 'own') await openOwnAgent(opts, setup?.notices);
    }
    return;
  }

  // C1: a set-up local graph and a coding agent means `align` IS the agent. Decided before
  // anything heavy loads (setup, the gateway client, the readout below are all dynamic
  // imports on the card path only), so the launch costs one config read and a PATH scan.
  // process.exit rather than return: the child's exit code is the command's, and Commander's
  // postAction telemetry must not run after a whole agent session.
  // In a terminal, `align` is Align's own agent, whatever engine runs behind it. The
  // old launcher stays reachable through the explicit pass-through `align -- <args>`. Inside an
  // agent Align already started (ALIGN_WRAPPED) neither opens: the card prints instead.
  if (hasLocal) {
    if (process.argv.slice(2).includes('--')) {
      const launch = await launchIfChosen();
      if (launch.handled) process.exit(launch.code);
    } else if (!launchSuppressed() && !config.isLaunchOff()) {
      // The first bare `align` in a repo asks how to use Align; later runs follow the answer
      // stored for that repo. `align --switch` asks again. With no terminal nothing is asked.
      if (opts['switch'] === true && !tty) {
        console.error('align --switch asks a question, so it needs a terminal.');
        process.exit(1);
        return;
      }
      const { runFirstRunChoice } = await import('./first-run-choice.js');
      const choice = await runFirstRunChoice({ switching: opts['switch'] === true });
      if (choice.action === 'cancelled') return;
      if (choice.action === 'own' && tty) await openOwnAgent(opts);
    }
  }

  // Typing the bare tool name is the other first-contact moment, so it gets the
  // same lockup. printBanner is a no-op off a TTY, so piped output stays clean.
  printBanner({ version: pkg.version });

  // Which graph a bare command will actually read.
  //
  // Nothing below carries an --env flag, and that is the point: ask, search, import and now
  // decisions all resolve to the local graph on their own when that is the only
  // one configured. An earlier draft of this printed `--env local` on every line, which is
  // runnable but teaches a flag nobody needs and makes the tool look harder than it is.
  const envName = hasCloud ? defaultEnv : 'local';

  // Whether the graph has anything in it decides which next step is useful, and the most
  // recent decision is the question to hand the agent - one read gives both, and a failure
  // (an expired cloud token) falls back to the import suggestion rather than erroring: the
  // command's job is to orient someone.
  const { createGatewayClient } = await import('../lib/gateway-client.js');
  const { firstDecision } = await import('../lib/first-decision.js');
  const { readValueRollup } = await import('../lib/read-value-rollup.js');
  const { hasDecisions, firstTitle } = await firstDecision(createGatewayClient(config.getEnvironment(envName)));

  // The readout `align status` prints, read for a 7-day window so the card
  // can say "this week" and mean it. Best effort for the same reason as above - a card with
  // no readout line beats no card.
  let value: CardValue | undefined;
  try {
    const { mode, rollup } = await readValueRollup(config, envName, { days: 7 });
    value = { mode, decisions: rollup.decisions, conflictsCaught: rollup.conflictsCaught, reuseRate: rollup.reuseRate };
  } catch {
    value = undefined;
  }

  // The agents wired NOW, by name: this repo's project config first (it is the one the user
  // is most likely sitting in), then every global config that carries an align entry.
  const agents = orderAgents({
    project: projectMcpAgents(process.cwd()),
    global: detectWiredEditors().map((e) => e.name),
  });

  const graphLine = hasLocal && !hasCloud
    ? `${chalk.green(cardLabel('Local graph'))}${chalk.dim((local as { localDbPath?: string }).localDbPath ?? 'on this machine')}`
    : `${chalk.green(cardLabel('Signed in'))}${chalk.dim(defaultEnv)}`;

  console.log('');
  // The agent the user chose names the next step; the first wired one would be a guess.
  const chosen = agentByName(config.getAgent())?.label;
  const claudeStep = agents.includes('Claude Code') && claudeBlockedByProjectFile() ? claudeWindowsStep(envName) : undefined;
  console.log(renderSecondRunCard({ graphLine, agents, chosen, hasDecisions, firstTitle, envName, value, ...(claudeStep ? { claudeStep } : {}) }));
  console.log('');
}
