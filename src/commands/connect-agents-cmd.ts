import os from 'node:os';
import readline from 'node:readline';
import type { Command } from 'commander';
import * as p from '@clack/prompts';
import { createConfigStore, type EnvName } from '../lib/config.js';
import { resolveEnv } from '../lib/resolve-env.js';
import { subcommandOpts } from '../lib/command-opts.js';
import { parseDays, requestAgentTokenViaBrowser } from '../lib/agent-connect/agent-handoff.js';
import { type ConnectAgentsDeps, runConnectAgents, runUndoAgents } from '../lib/agent-connect/connect-flow.js';

interface ConnectAgentsFlags {
  env?: string;
  name?: string;
  client?: string[];
  yes?: boolean;
  dryRun?: boolean;
  print?: boolean;
  undo?: boolean;
  revoke?: string;
  expiresIn?: string;
  paste?: boolean;
}

const collect = (value: string, previous: string[]): string[] => [...previous, value];

function askLine(question: string): Promise<string | null> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    // Resolve FIRST: close() emits 'close' synchronously, and that handler resolves null.
    const done = (v: string | null) => { resolve(v); rl.close(); };
    rl.once('close', () => resolve(null));
    rl.question(question, (a) => done(a));
  });
}

function realDeps(): ConnectAgentsDeps {
  return {
    config: createConfigStore(),
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    wrapped: (process.env['ALIGN_WRAPPED'] ?? '') !== '',
    env: process.env,
    host: os.hostname(),
    out: (l) => console.log(l),
    confirm: async (q) => /^y(es)?$/i.test((await askLine(`${q} [y/N] `))?.trim() ?? ''),
    // Masked, so the token is not left on screen or in terminal scrollback.
    secret: async (q) => {
      const v = await p.password({ message: q.replace(/:\s*$/, ''), mask: '*' });
      return p.isCancel(v) ? null : v;
    },
    now: () => new Date(),
    handoff: requestAgentTokenViaBrowser,
  };
}

/** `align connect agents`: registered under `connect`, whose other children are the sources. */
export function registerConnectAgentsCommand(importCmd: Command): void {
  importCmd
    .command('agents')
    .description('Connect the coding agents on this machine to your Align server with a read-only agent token: shows each diff first, --undo takes it back (a terminal only)')
    .option('--env <env>', 'Environment (the server to connect them to)')
    .option('--name <name>', 'What to call the saved agent token (default: <env>-agent)')
    .option('--client <name>', 'Only this agent, e.g. "Claude Code" (repeat for more)', collect, [] as string[])
    .option('--yes', 'Approve exactly what is shown, without asking (the diff still prints first)')
    .option('--dry-run', 'Show what would change and stop; writes nothing and asks for no token')
    .option('--print', 'Print the entry for every supported agent, to add by hand; reads and writes nothing')
    .option('--undo', 'Take back what this command did: the entries, the saved token, and (asking first) the token on the server')
    .option('--expires-in <days>', 'Days the agent token lives, 1 to 90 (default 30). The browser step makes it')
    .option('--paste', 'Do not open the browser: make the agent token by hand in Settings and paste it (it then has no expiry)')
    .option('--revoke <id>', 'With --undo: revoke this agent token on the server too')
    .action(async (_flags: ConnectAgentsFlags, cmd: Command) => {
      const flags = subcommandOpts<ConnectAgentsFlags>(cmd);
      let env: EnvName;
      try {
        env = resolveEnv(flags.env);
      } catch (e) {
        console.error((e as Error).message);
        process.exitCode = 2;
        return;
      }
      if (flags.undo && (flags.dryRun || flags.print)) {
        console.error('--undo cannot be combined with --dry-run or --print: undo changes files, and those two promise to write nothing. Run them separately.');
        process.exitCode = 2;
        return;
      }
      const days = parseDays(flags.expiresIn);
      if (typeof days === 'string') {
        console.error(days);
        process.exitCode = 2;
        return;
      }
      if (flags.paste && flags.expiresIn !== undefined) {
        console.error('--expires-in sets the expiry of a token the browser makes, and --paste skips the browser. Use one.');
        process.exitCode = 2;
        return;
      }
      const deps = realDeps();
      const code = flags.undo
        ? await runUndoAgents(deps, { env, ...(flags.name ? { name: flags.name } : {}), ...(flags.revoke ? { revoke: flags.revoke } : {}), ...(flags.yes ? { yes: true } : {}) })
        : await runConnectAgents(deps, {
            env,
            ...(flags.name ? { name: flags.name } : {}),
            ...(flags.client && flags.client.length > 0 ? { client: flags.client } : {}),
            ...(flags.yes ? { yes: true } : {}),
            ...(flags.dryRun ? { dryRun: true } : {}),
            ...(flags.print ? { print: true } : {}),
            ...(flags.expiresIn !== undefined ? { days } : {}),
            ...(flags.paste ? { paste: true } : {}),
          });
      if (code !== 0) process.exitCode = code;
    });
}
