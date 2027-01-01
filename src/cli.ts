import { suggestableNames, unknownCommandMessage } from './lib/unknown-command.js';
import { Command, Help, Option } from 'commander';
import pkg from '../package.json' with { type: 'json' };
import { COMMAND_REGISTRY, ROOT_SUMMARY, visibleEntries } from './commands/registry.js';
import { runDefaultAction } from './commands/default-action.js';
import { addSetupOptions } from './commands/setup.js';
import { createConfigStore, savedLlmConfig } from './lib/config.js';
import { topLevelCommandName } from './lib/demo/invoked.js';
import { isAlignSetUp } from './lib/setup-state.js';
import { setSavedLlmSource } from './lib/local-llm.js';
import { setWriteRecorder } from './lib/safe-config-write.js';
import { printRedactionNotice } from './lib/redaction-notice.js';

const { version } = pkg;

/**
 * `check --advisory` or `check --tool-call` before Align is set up: a hook runs it for people who never ran
 * setup, and it must say nothing and write nothing. Opening the config store creates ~/.align,
 * so the root hooks that do it skip this run (and the gate in check.ts then sees an untouched home).
 */
function isUnconfiguredAdvisory(actionCommand: Command): boolean {
  return actionCommand.name() === 'check' && (actionCommand.opts()['advisory'] === true || actionCommand.opts()['toolCall'] !== undefined) && !isAlignSetUp(process.cwd());
}

/** Where every hidden command is documented; `align --help` points here instead of listing them. */
export const COMMANDS_DOC_URL = 'https://github.com/aligndottech/align-cli/blob/main/docs/commands.md';

/**
 * The five-entry root help. Rendered from the registry, never from Commander's
 * command list, so a command is visible only by choosing so in COMMAND_REGISTRY. Subcommand
 * help (`align connect --help`) keeps Commander's default, which lists that command's own
 * subcommands and flags.
 */
export function renderRootHelp(program: Command): string {
  const rows: Array<[string, string]> = [['align', ROOT_SUMMARY]];
  for (const entry of visibleEntries()) {
    for (const name of entry.names) {
      const cmd = program.commands.find((c) => c.name() === name);
      const args = cmd?.registeredArguments.map((a) => (a.required ? `<${a.name()}>` : `[${a.name()}]`)).join(' ') ?? '';
      rows.push([args ? `${name} ${args}` : name, entry.summary]);
    }
  }
  const width = Math.max(...rows.map(([term]) => term.length));
  const lines = rows.map(([term, summary]) => `  ${term.padEnd(width)}   ${summary}`);
  return [
    'Usage: align [command]',
    '',
    ...lines,
    '',
    `Every other command: ${COMMANDS_DOC_URL}`,
    '  -V, --version   print the version',
    '  -h, --help      show this help',
    '',
  ].join('\n');
}

export interface BuildProgramOptions {
  /** Register the ALIGN_INTERNAL=1 commands too. Default: the env var decides. */
  internal?: boolean;
  /** Tests: make Commander throw instead of calling process.exit, and capture its output.
   *  Applied BEFORE registration so every subcommand inherits it. */
  exitOverride?: boolean;
  output?: { writeOut?: (s: string) => void; writeErr?: (s: string) => void };
}

/**
 * The whole command tree, built from the registry and nothing else. index.ts
 * calls this once and parses; tests and the doc generator call it to read the tree without
 * running anything.
 */
export function buildProgram(options: BuildProgramOptions = {}): Command {
  const program = new Command().enablePositionalOptions();
  if (options.exitOverride) program.exitOverride();
  if (options.output) program.configureOutput(options.output);

  program
    .name('align')
    .description('Align CLI - capture decisions, check alignment, and manage connectors')
    .version(version);

  // The install beacon - once per install id, on the very first run, BEFORE the
  // command's action and therefore before any prompt it shows. preAction on the root fires for
  // the root's own action (bare `align`) and for every subcommand. Awaited, with an 800ms cap,
  // on the first run only (later runs return after a config read): a fire-and-forget send lost
  // the install whenever the command exited before the request started, and the stage is
  // once-only. A failed connection releases the stage so the next run retries; a timeout keeps it
  // (one attempt, see recordInstallBeacon). Skips itself under
  // DO_NOT_TRACK / ALIGN_TELEMETRY, after `align telemetry off`, when a cloud token is already
  // in hand, and when the first command IS `align telemetry ...` (see recordInstallBeacon).
  //
  // C6: the one-time telemetry notice prints first, to stderr, and is awaited - it is the
  // disclosure local-mode sends wait on, so it must land before the command's output and before
  // the beacon. Every command an installed hook runs (isHookInvocation) gets no notice and sends
  // nothing, and the notice prints only to a person at a terminal (telemetry-consent.ts).
  program.hook('preAction', async (_thisCommand, actionCommand) => {
    const { beginInvocationTelemetry, invocationCommandPath } = await import('./lib/usage-telemetry.js');
    const { isHookInvocation } = await import('./lib/hook-context.js');
    if (isUnconfiguredAdvisory(actionCommand)) return;
    const commandPath = invocationCommandPath(actionCommand);
    const hook = isHookInvocation(commandPath, actionCommand.opts());
    await beginInvocationTelemetry(commandPath, { hook });
  });

  // Saved AI provider keys and the saved preference (`align ai`, the first-ask offer) reach
  // align's own LLM calls through this source, read lazily on each call - and NEVER through
  // process.env, which every child inherits: the coding agent bare `align` opens would get a
  // saved ANTHROPIC_API_KEY and bill API usage instead of the user's subscription (H1). A
  // preAction hook, not module scope, so `align --version` constructs no config store
  // (startup-migration.test.ts). Non-fatal: local-llm treats a throwing source as "nothing saved".
  program.hook('preAction', () => {
    setSavedLlmSource(() => savedLlmConfig(createConfigStore()));
  });

  // C4: every file align writes into another product's config is remembered, so
  // `align use --undo` can restore it. Installed here, never in the writer, so a test that
  // calls the writer does not touch the real config store. Non-fatal for the same reason.
  program.hook('preAction', (_thisCommand, actionCommand) => {
    // `align demo` promises to write nothing under the caller's ~/.align, and opening the
    // config store creates it. Its children run in a temp HOME and do all of this there.
    if (topLevelCommandName(actionCommand) === 'demo' || isUnconfiguredAdvisory(actionCommand)) return;
    try {
      const config = createConfigStore();
      setWriteRecorder((file, entry) => config.recordWrittenConfig(file, entry), (file) => config.getWrittenConfigs()[file]);
    } catch (e) {
      if (process.env['ALIGN_DEBUG']) console.error('align: written-config recorder failed (non-fatal):', e);
    }
  });

  // One usage event per invocation, so CLI activation and weekly
  // retention are countable in both cloud mode (opt-out) and local-embedded mode (with the
  // one-time notice shown, or `align telemetry on` - C6). No-op under ALIGN_TELEMETRY=0 /
  // DO_NOT_TRACK=1 and in CI, in either mode. Runs after the command's own work,
  // so a slow or blackholed gateway cannot delay the output the user came for.
  program.hook('postAction', async (_thisCommand, actionCommand) => {
    // No ping for `align demo` itself: reading the consent state opens ~/.align (see preAction).
    if (topLevelCommandName(actionCommand) === 'demo' || isUnconfiguredAdvisory(actionCommand)) return;
    const { envFlagOf, invocationCommandPath, recordInvocationUsage } = await import('./lib/usage-telemetry.js');
    // Full path ("local ask"), not the leaf name ("ask"), so recordCommandUsage can exclude the
    // offline `local` group - a cloud-logged-in user running it still has a token in hand. The
    // root action (bare `align`) has no parent and reports as 'align' - the
    // walk used to yield '' for it, so the primary first-run path was never counted.
    // The command's OWN --env, not the default env: `align setup --local` leaves the default
    // pointing at cloud on purpose, so reading the default reported local sessions as cloud ones.
    // envFlagOf reads through to the parent, because `--env` is declared on both the `connect`
    // group and its subcommands and Commander awards it to the parent (align-cli#79).
    // L7: `sync --background` is the detached refresh child (the launch hook and `align_sync` start
    // it), a machine rather than a person, so it sends no usage ping. `--background` exists on
    // `sync` alone.
    await recordInvocationUsage(envFlagOf(actionCommand), invocationCommandPath(actionCommand), {
      background: actionCommand.opts()['background'] === true,
      // `sync` ends with its own ping on top of the per-source ones (capped 1.5 s together), so
      // this one waits at most half a second: a hung gateway costs a sync about 2 s in all.
      ...(invocationCommandPath(actionCommand) === 'sync' ? { capMs: 500 } : {}),
    });
  });

  // Secrets replaced with placeholders before a local write (local-gateway-client.ts ingestOne):
  // told once, after the command's own output, however many items it imported.
  program.hook('postAction', () => {
    printRedactionNotice();
  });

  // The one-time GitHub star ask, last so it never sits between a command and its telemetry or notices.
  // Only a person at a terminal ever sees it (star-prompt.ts decides), and only after their agent has used Align five
  // times. This is the ONE file that imports the prompt: the hook and the MCP wrapper count uses and never ask.
  program.hook('postAction', async (_thisCommand, actionCommand) => {
    try {
      const { invocationCommandPath } = await import('./lib/usage-telemetry.js');
      const { asksAfterCommand, askForStarFromTerminal } = await import('./lib/star-prompt.js');
      if (!asksAfterCommand(invocationCommandPath(actionCommand), actionCommand.opts())) return;
      await askForStarFromTerminal();
    } catch {
      // A courtesy never fails the command it follows.
    }
  });

  const internal = options.internal ?? process.env.ALIGN_INTERNAL === '1';
  for (const entry of COMMAND_REGISTRY) {
    if (entry.internal && !internal) continue;
    entry.register(program);
  }

  // `align` with no arguments. Without this Commander prints a twenty-command help
  // wall, which is what a new user's first instinct gets them. Registered AFTER every command
  // so it only fires when none of them matched; `align --help` and `align -V` are handled by
  // Commander before this runs.
  // The setup flags (hidden) ride on the bare command: `align --reset`, `align --local --approve`.
  // Extra words on the bare command are an operand of the root action, not a subcommand: `align setup` (removed)
  // would otherwise run the launcher and exit 0. Name the replacement and fail.
  // Which engine runs behind Align's own agent. Remembered once chosen.
  addSetupOptions(program)
    .addOption(new Option('--switch', 'Choose again how Align is used in this repo: keep your own agent, or Align\'s own coding agent'))
    .addOption(new Option('--engine <engine>', 'What runs behind Align: align (your API key or Ollama) or claude (your own Claude Code)').choices(['align', 'claude']))
    .action((opts: Record<string, unknown>, cmd: Command) => {
    if (cmd.args.length > 0) {
      const names = COMMAND_REGISTRY.filter((e) => internal || !e.internal).flatMap((e) => e.names);
      console.error(unknownCommandMessage(String(cmd.args[0]), suggestableNames(program, names)));
      process.exit(1);
    }
    return runDefaultAction(opts);
  });

  // After registration, so subcommands (created above) keep the default help - configureHelp
  // is copied into subcommands at creation time, not looked up through the parent.
  const defaultHelp = new Help();
  program.configureHelp({
    formatHelp: (cmd, helper) => (cmd === program ? renderRootHelp(program) : defaultHelp.formatHelp(cmd, helper)),
  });

  return program;
}
