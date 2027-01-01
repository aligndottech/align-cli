/**
 * `align up`: bring this repo's decisions up to date and write the file the agent reads, in one command.
 *
 * It is the steps a person would otherwise run by hand, in order, each as align itself so it behaves and
 * reports exactly as it does alone: read the repo's commits, read its docs, refresh any connected source,
 * then write `.align/decisions.md`. Nothing here talks to an agent or needs MCP: the file is the interface.
 * When every decision in it comes from the repo, `context sync` writes a normal file to commit.
 */
import type { Command } from 'commander';
import { execa } from 'execa';
import { backfillChildCommand } from '../lib/backfill-state.js';

export const UP_STEPS: Array<{ argv: string[]; what: string; env: boolean; optional?: boolean }> = [
  { argv: ['connect', 'git', '--approve'], what: "reading the repo's commits", env: true },
  { argv: ['connect', 'docs', '--approve'], what: "reading the repo's docs", env: true },
  // sync always reads the LOCAL graph and takes no --env. It refreshes sources outside the repo (a chat, a ticket), so
  // an expired token there must not stop the file being written from the repo's own commits and docs.
  { argv: ['sync'], what: 'refreshing connected sources', env: false, optional: true },
  { argv: ['context', 'sync'], what: 'writing .align/decisions.md', env: true },
];

/**
 * The README says `align up` "needs no setup first", but every step reads the local env, and on a machine where Align was
 * never set up that env is not a local graph, so `connect git` stopped with "run align local start" (agenda-intelligence-md,
 * 2 Dec 2026). Creating the graph file is what `align local start` does before it asks about agents; it writes nothing
 * outside ~/.align. Returns the new graph's path, or null when a local graph was already set up.
 */
export async function ensureLocalGraph(
  config: { getEnvironment(env: 'local'): { mode: string } },
  init: () => Promise<{ dbPath: string }>,
): Promise<string | null> {
  if (config.getEnvironment('local').mode === 'local-embedded') return null;
  return (await init()).dbPath;
}

/** Where `align up` sends: --env when given, else ALIGN_ENV (the person's own choice of destination), else local. */
export function resolveUpEnv(optEnv: string | undefined, vars: Record<string, string | undefined>): string | undefined {
  return optEnv ?? vars['ALIGN_ENV'];
}

export async function runUp(
  o: { env?: string; limit?: string; out?: string; approve?: boolean; docsPath?: string[] },
  d: { run(argv: string[]): Promise<number>; out(line: string): void; ensureLocalGraph?: () => Promise<string | null> },
): Promise<number> {
  // Pinned to the local graph unless an environment is named. `--approve` skips the prompt that says where the text goes,
  // so a cloud default must never be reached by leaving --env off: a person who names a cloud env has chosen to send there.
  const env = o.env?.trim() ? o.env : 'local';
  if (env === 'local' && d.ensureLocalGraph) {
    try {
      const made = await d.ensureLocalGraph();
      if (made) d.out(`align up: no local graph on this machine yet, so one was set up at ${made}. No account needed, and nothing leaves this machine.`);
    } catch (err) {
      d.out(`align up: could not set up a local graph: ${(err as Error).message}. Nothing ran.`);
      return 1;
    }
  }
  for (const step of UP_STEPS) {
    if (!step.env && env !== 'local') {
      d.out(`align up: ${step.what} skipped: it refreshes the local graph, and --env ${env} names another.`);
      continue;
    }
    const argv = step.env ? [...step.argv, '--env', env] : [...step.argv];
    // Only the step that reads the docs takes the folders the user named.
    if (step.argv[0] === 'connect' && step.argv[1] === 'docs') for (const d of o.docsPath ?? []) argv.push('--docs-path', d);
    // Only the step that writes the file takes the file's options.
    if (step.argv[0] === 'context') {
      if (o.limit) argv.push('--limit', o.limit);
      // --from-up marks an export made by `align up`, the one the activation funnel counts.
      if (o.out) argv.push('--out', o.out, '--from-up');
      if (o.approve) argv.push('--approve');
    }
    const code = await d.run(argv);
    const what = step.argv[0] === 'context' && o.out ? `writing ${o.out}` : step.what;
    if (code !== 0 && step.optional) {
      d.out(`align up: ${step.what} failed (exit ${code}); carried on, since the repo's own decisions do not depend on it.`);
      continue;
    }
    if (code !== 0) {
      d.out(`align up: ${what} failed (exit ${code}). Nothing after it ran.`);
      return code;
    }
  }
  return 0;
}

/**
 * How a step runs: align itself as a child, keeping the loader flags the parent ran under (`--import tsx` in a source
 * checkout), which backfillChildCommand leaves out. An installed build has none, so its argument shape is unchanged.
 */
export function upChildCommand(
  argv: string[],
  o: { execArgv?: string[]; execPath?: string; argv1?: string; dist?: 'npm' | 'binary' } = {},
): { command: string; args: string[] } {
  const c = backfillChildCommand(argv, { ...(o.dist ? { dist: o.dist } : {}), ...(o.execPath ? { execPath: o.execPath } : {}), ...('argv1' in o ? { argv1: o.argv1 } : {}) });
  const execArgv = o.execArgv ?? process.execArgv;
  // A compiled binary is run with the argv alone; only a node script (args = [script, ...argv]) takes loader flags.
  return execArgv.length && c.args.length === argv.length + 1 ? { command: c.command, args: [...execArgv, ...c.args] } : c;
}

export function registerUpCommand(program: Command): void {
  program
    .command('up')
    .description("Bring this repo's decisions up to date and write .align/decisions.md (commits, docs, connected sources); local unless --env or ALIGN_ENV names another")
    .option('--env <env>', 'Environment')
    .option('--limit <n>', 'Max decisions in the file (default 30)')
    .option('--docs-path <dir>', 'Also read every markdown file in this folder of the repo, numbered or not (repeat for more folders)', (v: string, prev: string[]) => [...prev, v], [] as string[])
    .option('--out <file>', 'Write to this markdown file in the repo, e.g. DECISIONS.md (only when every decision comes from this repo)')
    .option('--approve', 'Allow adding the import line to CLAUDE.md when there is no terminal to ask in')
    .action(async (opts: { env?: string; limit?: string; out?: string; approve?: boolean; docsPath?: string[] }) => {
      // ALIGN_ENV is the person's own choice of destination, so it counts as naming one.
      const code = await runUp({ ...opts, env: resolveUpEnv(opts.env, process.env) }, {
        run: async (argv) => {
          const { command, args } = upChildCommand(argv);
          const r = await execa(command, args, { stdio: 'inherit', reject: false });
          return r.exitCode ?? 1;
        },
        out: (line) => console.error(line),
        ensureLocalGraph: async () => {
          const [{ createConfigStore }, { initLocalMode }] = await Promise.all([import('../lib/config.js'), import('../lib/local-mode.js')]);
          return ensureLocalGraph(createConfigStore(), () => initLocalMode());
        },
      });
      if (code !== 0) process.exitCode = code;
    });
}
