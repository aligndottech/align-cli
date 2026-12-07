import { resolveEnv } from '../lib/resolve-env.js';
import { refuseUnlessSetUp } from '../lib/not-set-up.js';
import type { Command } from 'commander';
import { subcommandOpts } from '../lib/command-opts.js';
import * as p from '@clack/prompts';
import { approveAllSuggestions } from '../lib/approve-suggestions.js';
import chalk from 'chalk';
import { EventSource } from 'eventsource';
import { createConfigStore, type EnvName } from '../lib/config.js';
import { createGatewayClient } from '../lib/gateway-client.js';
import { resolveAppUrl } from '../lib/env-resolver.js';
import { renderTable } from '../lib/table.js';
import { registerImportGitCommand } from './import/git.js';
import { registerImportDocsCommand } from './import/docs.js';
import { registerConnectAgentsCommand } from './connect-agents-cmd.js';
import { registerImportGitHubCommand } from './import/github.js';
import { registerImportGitLabCommand } from './import/gitlab.js';
import { registerImportLinearCommand } from './import/linear.js';
import { registerImportJiraCommand } from './import/jira.js';
import { registerImportConfluenceCommand } from './import/confluence.js';
import { registerImportSlackCommand } from './import/slack.js';
import { registerImportTeamsCommand } from './import/teams.js';
import { registerImportZoomCommand } from './import/zoom.js';
import { registerImportNotionCommand } from './import/notion.js';
import { registerImportSessionsCommand } from './import/sessions.js';
import { registerImportMirsadCommand } from './import/mirsad.js';
import { registerImportNightshiftCommand } from './import/nightshift.js';
import { registerImportAdrGuardCommand } from './import/adr-guard.js';
import { runConnect } from './connect.js';
import { SINCE_HELP } from '../lib/since-flag.js';
import type { ScopeFlags } from '../lib/scope-connect.js';

interface ProgressState {
  connector: string;
  jobId: string;
  processed: number;
  suggestions: number;
  status: 'running' | 'completed' | 'failed';
}

function renderProgress(jobs: ProgressState[]): void {
  process.stdout.write('\x1b[2K\r');
  const running = jobs.filter(j => j.status === 'running');
  const done = jobs.filter(j => j.status === 'completed');
  const totalSuggestions = jobs.reduce((s, j) => s + j.suggestions, 0);

  if (running.length) {
    const parts = running.map(j => `${chalk.cyan(j.connector)}: ${j.processed} processed`);
    process.stdout.write(
      `  ${parts.join('  |  ')}  [${chalk.green(String(done.length))}/${jobs.length} done, ${chalk.bold(String(totalSuggestions))} suggestions]`,
    );
  }
}

function registerImportListCommands(importCmd: Command): void {
  importCmd
    .command('list')
    .description('List import jobs')
    .option('--env <env>', 'Environment')
    .option('--status <status>', 'Filter by status (running, completed, failed, pending)')
    .option('--connector <key>', 'Filter by connector key')
    .action(async (_opts: { env: EnvName; status?: string; connector?: string }, cmd: Command) => {
      const opts = subcommandOpts<{ env: EnvName; status?: string; connector?: string }>(cmd);
      const client = createGatewayClient(createConfigStore().getEnvironment(resolveEnv(opts.env)));
      const spinner = p.spinner();
      spinner.start('Fetching import jobs...');
      try {
        const jobs = await client.listImportJobs({ status: opts.status, connector: opts.connector });
        spinner.stop('');
        if (!jobs.length) { console.log(chalk.dim('\nNo import jobs found.\n')); return; }
        console.log(chalk.bold(`\nImport Jobs (${opts.env})\n`));
        renderTable(
          [
            { header: 'ID', width: 38 },
            { header: 'CONNECTOR', width: 16 },
            {
              header: 'STATUS', width: 12,
              color: (v) => {
                const t = v.trim();
                if (t === 'completed') return chalk.green(v);
                if (t === 'failed') return chalk.red(v);
                return chalk.yellow(v);
              },
            },
            { header: 'PROCESSED', width: 12 },
            { header: 'SUGGESTIONS', width: 14 },
            { header: 'CREATED', width: 24 },
          ],
          jobs.map(j => [
            j.id,
            j.connector_key,
            j.status,
            String(j.progress?.items_processed ?? 0),
            String(j.progress?.suggestions_created ?? 0),
            new Date(j.created_at).toLocaleString(),
          ]),
        );
      } catch (err) {
        spinner.stop('');
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }
    });

  importCmd
    .command('suggestions')
    .description('List pending import suggestions')
    .option('--env <env>', 'Environment')
    .option('--job <id>', 'Filter by import job ID')
    .option('--status <s>', 'Filter by status', 'pending')
    .action(async (_opts: { env: EnvName; job?: string; status: string }, cmd: Command) => {
      const opts = subcommandOpts<{ env: EnvName; job?: string; status: string }>(cmd);
      const client = createGatewayClient(createConfigStore().getEnvironment(resolveEnv(opts.env)));
      const spinner = p.spinner();
      spinner.start('Fetching suggestions...');
      try {
        const suggestions = await client.listSuggestions(opts.job, opts.status);
        spinner.stop('');
        if (!suggestions.length) { console.log(chalk.dim('\nNo suggestions found.\n')); return; }
        console.log(chalk.bold(`\nSuggestions (${opts.status})\n`));
        renderTable(
          [
            { header: 'ID', width: 38 },
            { header: 'TITLE', width: 52 },
            { header: 'CONFIDENCE', width: 12 },
            { header: 'STATUS', width: 12 },
          ],
          suggestions.map(s => [s.id, s.suggested_title, (s.confidence ?? 0).toFixed(2), s.status]),
        );
        console.log(chalk.dim('Approve all: align connect --all --approve'));
        console.log('');
      } catch (err) {
        spinner.stop('');
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }
    });

  importCmd
    .command('scan-runs')
    .description('List historical scan runs')
    .option('--env <env>', 'Environment')
    .action(async (_opts: { env: EnvName }, cmd: Command) => {
      const opts = subcommandOpts<{ env: EnvName }>(cmd);
      const client = createGatewayClient(createConfigStore().getEnvironment(resolveEnv(opts.env)));
      const spinner = p.spinner();
      spinner.start('Fetching scan runs...');
      try {
        const runs = await client.listScanRuns();
        spinner.stop('');
        if (!runs.length) { console.log(chalk.dim('\nNo scan runs yet.\n')); return; }
        console.log(chalk.bold('\nScan Runs\n'));
        renderTable(
          [
            { header: 'ID', width: 38 },
            { header: 'CONNECTORS', width: 36 },
            { header: 'STATUS', width: 12 },
            { header: 'JOBS', width: 8 },
            { header: 'SUGGESTIONS', width: 14 },
            { header: 'CREATED', width: 24 },
          ],
          runs.map(r => [
            r.id,
            r.connectors.join(', '),
            r.status,
            `${r.progress?.jobs_completed ?? 0}/${r.progress?.jobs_total ?? 0}`,
            String(r.progress?.total_suggestions ?? 0),
            new Date(r.created_at).toLocaleString(),
          ]),
        );
      } catch (err) {
        spinner.stop('');
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }
    });
}

interface ConnectGroupOpts {
  env: EnvName; all: boolean; channel?: string; project?: string;
  from?: string; to?: string; approve: boolean;
  source?: string; token?: string; yes?: boolean; json?: boolean; since?: string;
  scope?: string; repo?: string; projects?: string; teams?: string; gitlabProject?: string; spaces?: string;
  board?: string; jql?: string; linearProjects?: string; notionPages?: string; confluencePages?: string;
}

/** The L4 scope flags that were given, as the connect flow takes them. Omitted keys stay omitted. */
function scopeFlagsOf(o: ConnectGroupOpts): ScopeFlags {
  const flags: ScopeFlags = {};
  if (o.scope !== undefined) flags.scope = o.scope;
  if (o.repo !== undefined) flags.repo = o.repo;
  if (o.projects !== undefined) flags.projects = o.projects;
  if (o.teams !== undefined) flags.teams = o.teams;
  if (o.gitlabProject !== undefined) flags.gitlabProject = o.gitlabProject;
  if (o.spaces !== undefined) flags.spaces = o.spaces;
  if (o.board !== undefined) flags.board = o.board;
  if (o.jql !== undefined) flags.jql = o.jql;
  if (o.linearProjects !== undefined) flags.linearProjects = o.linearProjects;
  if (o.notionPages !== undefined) flags.notionPages = o.notionPages;
  if (o.confluencePages !== undefined) flags.confluencePages = o.confluencePages;
  return flags;
}

/**
 * `import` was retired in 0.40.0, and a RETIRED command still has to exist.
 *
 * Deleting the alias outright is not the end state, because `align` has a default action for a
 * free-text question (cli.ts's `program.action(runDefaultAction)`). With no `import` command
 * registered, `align import git` parses as the QUESTION "import git", runs the default action
 * and **exits 0** - so a script that has been importing for a year keeps reporting success and
 * silently imports nothing. Measured on the built binary before this stub existed:
 * `align import git` -> exit 0, and `align import git --approve` -> exit 1 with
 * "unknown option '--approve'", which names neither the removal nor the replacement.
 *
 * So it stays registered, hidden from `--help`, accepting anything, and fails loudly naming the
 * new spelling. `.error()` rather than `process.exit`, so exitOverride still works in a test.
 * It has its own COMMAND_REGISTRY entry because help-tiers.test.ts requires every registered
 * command to be claimed by exactly one - and it is deliberately NOT `internal`, which in this
 * registry means "Align team only": a customer with the old spelling in a script is precisely
 * who needs to reach it.
 */
export function registerRetiredImportCommand(program: Command): void {
  const retired = program
    .command('import [args...]', { hidden: true })
    .allowUnknownOption()
    .description('removed in 0.40.0 - use align connect')
    .action((args: string[]) => {
      const sub = args[0] ? ` ${args[0]}` : '';
      retired.error(
        `align import${sub} was removed in 0.40.0. Use align connect${sub}. ` +
          'The old spelling was deprecated in 0.38.0 and printed a line on every run until now.',
        { exitCode: 2 },
      );
    });
}

/**
 * The `connect` group. With no source and no `--all` it is the local picker
 * (connect.ts); `connect <source>` runs that source's import; `--all` and a cloud env take
 * the cloud scan below. `import` no longer reaches any of it - it is the retirement stub
 * above, which exits 2 - so this group is the only live spelling.
 *
 * This file stays on the bare resolver on purpose - the scan's job endpoints exist only on
 * the cloud gateway (import-env-parity.test.ts); the picker path resolves in connect.ts.
 */
export function registerImportCommand(program: Command): void {
  const importCmd = program
    .command('connect [connectors...]')
    .description('Connect a source and import its decisions. No source: pick from a list. --all: scan every connected cloud connector')
    .option('--env <env>', 'Environment')
    .option('--source <id>', 'The source to connect without the picker (github, jira, ...)')
    .option('--token <token>', 'Read-only token for --source, so nothing is pasted')
    .option('--yes', 'Answer yes to every confirm (re-use a saved token, import what was found)')
    .option('--json', 'Print one JSON summary instead of the report (with --source)')
    .option('--since <when>', SINCE_HELP)
    .option('--scope <scope>', 'With --source: yours (only your own items) or team (everyone\'s in what you name below, as far as your token can see)')
    .option('--repo <owner/repo>', 'With --source github: read everyone\'s PRs and issues in this repo')
    .option('--projects <keys>', 'With --source jira: read everyone\'s issues in these project keys (ALI,OPS)')
    .option('--teams <keys>', 'With --source linear: read everyone\'s issues in these team keys (ENG)')
    .option('--gitlab-project <project>', 'With --source gitlab: read everyone\'s merge requests in this project (id or group/project)')
    .option('--spaces <keys>', 'With --source confluence: the spaces to read (ENG,OPS)')
    .option('--board <id|name>', 'With --source jira and one --projects key: read only the issues on this board')
    .option('--jql <filter>', 'With --source jira and one --projects key: read only issues matching this JQL, inside that project')
    .option('--linear-projects <names>', 'With --source linear and one --teams key: read only these projects (names or ids, comma separated)')
    .option('--notion-pages <ids>', 'With --source notion: read only these pages or databases and what is under them (ids, comma separated)')
    .option('--confluence-pages <ids>', 'With --source confluence and --spaces: read only these pages and their descendants (page ids, comma separated)')
    .option('--all', 'Scan all connected connectors')
    .option('--channel <id>', 'Slack channel ID (single-connector only)')
    .option('--project <key>', 'Project key (Jira prefix or GitHub org/repo)')
    .option('--from <date>', 'Start date ISO e.g. 2025-01-01')
    .option('--to <date>', 'End date ISO')
    .option('--approve', 'Auto-approve all suggestions when scan completes')
    // preAction, not preSubcommand: Commander handles a child's --help before preAction runs, so
    // `align connect docs --help` works before setup. It also runs before connect's own action.
    .hook('preAction', (thisCommand, actionCommand) => {
      // `connect agents` has no import to run, and with no login of its own it asks the person to confirm the tenant instead.
      if (actionCommand.name() === 'agents') return;
      refuseUnlessSetUp(thisCommand.opts<ConnectGroupOpts>().env);
    })
    .hook('preSubcommand', (thisCommand, subcommand) => {
      // `--json` is honoured by the picker path only; a subcommand would parse it (Commander
      // awards a parent flag to the parent) and then print its human report regardless.
      if (thisCommand.opts()['json']) {
        console.error(chalk.red(`align connect ${subcommand.name()} does not take --json. Use: align connect --source ${subcommand.name()} --json`));
        process.exit(2);
      }
      // L4: the scope flags belong to the local picker path. A subcommand would ignore them and read its default, so refuse by name.
      // (`--repo` is also github's own flag, and --since is shared the same way.)
      const given = Object.keys(scopeFlagsOf(thisCommand.opts<ConnectGroupOpts>())).filter((k) => !(k === 'repo' && subcommand.name() === 'github'));
      if (given.length > 0) {
        const flag = given[0]!.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
        console.error(chalk.red(`align connect ${subcommand.name()} does not take --${flag}. Use: align connect --source ${subcommand.name()} --${flag} ...`));
        process.exit(2);
      }
    })
    .action(async (connectors: string[], opts: ConnectGroupOpts) => {
      if (!opts.all && !connectors.length) {
        // The local picker (or its --source bypass). False means a cloud env: fall through
        // to the connector scan bare `import` always ran there.
        if (await runConnect({ source: opts.source, token: opts.token, yes: opts.yes, json: opts.json, since: opts.since, scopeFlags: scopeFlagsOf(opts), env: opts.env })) return;
      }
      // The hosted scan reads a date range (--from/--to), not a look-back. Ignoring --since here
      // would run an unbounded scan under a flag that promised a bound.
      if (opts.since !== undefined && (opts.all || !connectors.length)) {
        console.error(chalk.red('align connect: --since applies to a local connect or to one source (align connect <source> --since 30d). The hosted scan takes --from and --to.'));
        process.exit(2);
      }
      if (Object.keys(scopeFlagsOf(opts)).length > 0 && (opts.all || !connectors.length)) {
        console.error(chalk.red('align connect: scope flags apply to a local connect: align connect --source <id> --projects ALI,OPS. The hosted scan reads what its connectors are set up to read.'));
        process.exit(2);
      }
      const config = createConfigStore();
      const env = config.getEnvironment(resolveEnv(opts.env));
      const client = createGatewayClient(env);

      let targets: string[] = connectors;
      if (opts.all || !connectors.length) {
        const spinner = p.spinner();
        spinner.start('Fetching connected connectors...');
        const all = await client.listConnectors();
        targets = all.filter(c => c.status === 'active').map(c => c.key);
        spinner.stop(`Found ${targets.length} connected connector(s): ${targets.join(', ')}`);
        if (!targets.length) {
          p.log.warn('No connectors are active. Connect one first: align connector enable slack');
          process.exit(1);
        }
      }

      const hasSpecificConfig = opts.channel || opts.project;
      const jobStates: ProgressState[] = [];

      if (targets.length === 1 && hasSpecificConfig) {
        const jobConfig: Record<string, unknown> = {};
        if (opts.channel) jobConfig['channel_id'] = opts.channel;
        if (opts.project) jobConfig['project_key'] = opts.project;
        if (opts.from) jobConfig['date_from'] = opts.from;
        if (opts.to) jobConfig['date_to'] = opts.to;

        const spinner = p.spinner();
        spinner.start(`Starting ${targets[0]} import...`);
        const job = await client.startImportJob(targets[0], jobConfig);
        spinner.stop(`Job started: ${job.id}`);
        jobStates.push({ connector: targets[0], jobId: job.id, processed: 0, suggestions: 0, status: 'running' });
      } else {
        const bulkConfig: Record<string, unknown> = {};
        if (opts.from) bulkConfig['date_from'] = opts.from;
        if (opts.to) bulkConfig['date_to'] = opts.to;

        const spinner = p.spinner();
        spinner.start(`Starting scan for: ${targets.join(', ')}...`);
        const result = await client.bulkStartImport(
          targets,
          Object.keys(bulkConfig).length ? bulkConfig : undefined,
        );
        for (const job of result.jobs) {
          jobStates.push({ connector: job.connector_key, jobId: job.id, processed: 0, suggestions: 0, status: 'running' });
        }
        spinner.stop(`Scan run started (${result.jobs.length} jobs)`);
      }

      console.log(chalk.dim('\nStreaming progress - Ctrl+C stops watching (jobs keep running)\n'));

      await Promise.all(jobStates.map(state =>
        new Promise<void>((resolve) => {
          const url = client.getStreamUrl(state.jobId);
          const authHeader = env.authToken ? `Bearer ${env.authToken}` : null;

          // eventsource v3 requires custom fetch to pass auth headers
          const customFetch: typeof globalThis.fetch = (input, init) => {
            const hdrs = new Headers(init?.headers);
            if (authHeader) hdrs.set('Authorization', authHeader);
            if (env.tenantId) hdrs.set('x-tenant-id', env.tenantId);
            return fetch(input, { ...init, headers: hdrs });
          };

          const es = new EventSource(url, { fetch: customFetch });

          es.addEventListener('progress', (e: MessageEvent) => {
            const data = JSON.parse(e.data);
            state.processed = data.itemsProcessed ?? 0;
            state.suggestions = data.suggestionsCreated ?? 0;
            renderProgress(jobStates);
          });

          es.addEventListener('completed', () => {
            state.status = 'completed';
            es.close();
            renderProgress(jobStates);
            resolve();
          });

          es.addEventListener('failed', () => {
            state.status = 'failed';
            es.close();
            resolve();
          });

          es.onerror = () => { es.close(); resolve(); };
        }),
      ));

      console.log('\n');

      const totalSuggestions = jobStates.reduce((s, j) => s + j.suggestions, 0);
      const failed = jobStates.filter(j => j.status === 'failed');

      if (failed.length) {
        console.log(chalk.yellow(`${failed.length} job(s) failed: ${failed.map(j => j.connector).join(', ')}`));
      }

      console.log(chalk.green(`Scan complete. ${totalSuggestions} decision(s) ready to review.`));

      if (!totalSuggestions) {
        console.log(chalk.dim('Nothing new found.\n'));
        return;
      }

      if (opts.approve) {
        const s = p.spinner();
        s.start('Fetching suggestion IDs...');
        let outcome;
        try {
          outcome = await approveAllSuggestions(client, jobStates.map(j => j.jobId));
        } catch (err) {
          s.stop('Approval failed');
          throw err;
        }
        s.stop(`Approving ${outcome.listed} suggestion(s)...`);

        if (outcome.kind === 'none') {
          console.log(chalk.dim('Nothing pending to approve.\n'));
        } else if (outcome.kind === 'async') {
          console.log(chalk.green(`Approval queued as background job${outcome.jobIds.length > 1 ? 's' : ''}: ${outcome.jobIds.join(', ')} (${outcome.listed} suggestion(s))`));
          if (outcome.streamUrl) console.log(chalk.dim(`Stream: ${outcome.streamUrl}`));
          console.log(chalk.dim('Run `align connect list` to check progress.\n'));
        } else if (outcome.approved < outcome.listed) {
          // A sync approve legitimately skips rows another approver already settled or this
          // user does not own, so this is a warning, not a failure.
          console.log(chalk.yellow(`${outcome.approved} of ${outcome.listed} suggestion(s) approved. The gateway skipped ${outcome.listed - outcome.approved}:`));
          for (const e of outcome.errors.slice(0, 5)) console.log(chalk.dim(`  ${e}`));
          console.log(chalk.dim(`Review the rest at ${resolveAppUrl(env)}/discover\n`));
        } else {
          console.log(chalk.green(`Done. ${outcome.approved} suggestion(s) approved.\n`));
        }
      } else {
        console.log(chalk.dim(`Review at: ${resolveAppUrl(env)}/discover`));
        console.log(chalk.dim(`Or approve all: align connect --all --approve\n`));
      }
    });

  registerImportListCommands(importCmd);
  registerImportGitCommand(importCmd);
  registerImportDocsCommand(importCmd);
  registerConnectAgentsCommand(importCmd);
  registerImportGitHubCommand(importCmd);
  registerImportGitLabCommand(importCmd);
  registerImportLinearCommand(importCmd);
  registerImportJiraCommand(importCmd);
  registerImportConfluenceCommand(importCmd);
  registerImportSlackCommand(importCmd);
  registerImportTeamsCommand(importCmd);
  registerImportZoomCommand(importCmd);
  registerImportNotionCommand(importCmd);
  registerImportSessionsCommand(importCmd);
  registerImportMirsadCommand(importCmd);
  registerImportNightshiftCommand(importCmd);
  registerImportAdrGuardCommand(importCmd);
}
