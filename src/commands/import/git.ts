import type { Command } from 'commander';
import { subcommandOpts } from '../../lib/command-opts.js';
import * as p from '@clack/prompts';
import { createConfigStore, type EnvName } from '../../lib/config.js';
import { createGatewayClient } from '../../lib/gateway-client.js';
import { resolveImportEnv } from '../../lib/resolve-env.js';
import { resolveAppUrl } from '../../lib/env-resolver.js';
import { buildCommitUrl, formatCommitAsText, getCommitHistoryDetailed, getRemoteUrl, isGitRepo } from '../../lib/git.js';
import { runPersonalImport } from '../../lib/personal-import.js';
import { renderCaptureReport, toCaptureSource } from '../../lib/capture-report.js';
import { CAPTURE_SOURCES } from '../../lib/capture-sources.js';
import { gitCaptureReport } from '../../lib/fetchers/git.js';
import { dropCommitsOfStoredPrs } from '../../lib/first-run-pr-import.js';
import { createLocalDb } from '../../lib/local-db.js';
import { afterGitImport } from '../../lib/import-head.js';
import { repoFromRemoteUrl } from '../../lib/repo-identity.js';
import { commandIntro } from '../../lib/brand.js';
import { GIT_DEFAULT_LIMIT, GIT_KEEP_CAP, SYNC_CEILINGS } from '../../lib/import-defaults.js';
import { windowLabel } from '../../lib/since.js';
import { sinceFromFlag } from '../../lib/since-flag.js';

interface GitImportOpts {
  limit: string;
  from?: string;
  since?: string;
  to?: string;
  branch?: string;
  approve?: boolean;
  env?: EnvName;
}

export function registerImportGitCommand(importCmd: Command): void {
  importCmd
    .command('git')
    .description('Import local git commit history (no auth required)')
    .option('--limit <n>', 'Max commits to scan (a default run keeps the newest 2,000 that state a reason)', String(GIT_DEFAULT_LIMIT))
    .option('--since <when>', 'Read only this far back (30d, 2w, 6m, 1y or all). Without it git reads the newest commits however old. --from wins')
    .option('--from <date>', 'Start date (ISO e.g. 2025-01-01)')
    .option('--to <date>', 'End date (ISO)')
    .option('--branch <name>', 'Branch to scan (default: current)')
    .option('--approve', 'Skip confirmation prompt')
    .option('--env <env>', 'Environment')
    .action(async (_opts: GitImportOpts, cmd: Command) => {
      const opts = subcommandOpts<GitImportOpts>(cmd);
      // Opt-in: no --since means the newest commits however old, exactly as before the window.
      const window = opts.since === undefined ? undefined : sinceFromFlag(opts.since);
      if (!(await isGitRepo())) {
        p.log.error('Not in a git repository. Run from inside your project directory.');
        process.exit(1);
      }

      const config = createConfigStore();
      const envName = resolveImportEnv(opts.env);
      const env = config.getEnvironment(envName);
      const client = createGatewayClient(env);

      p.intro(commandIntro('align connect git'));

      const spinner = p.spinner();
      spinner.start('Reading git history...');
      // An untouched --limit (by option SOURCE, so an explicit `--limit 500` is not mistaken for it)
      // becomes the ceiling once a window bounds the read.
      const requested = window !== undefined && cmd.getOptionValueSource('limit') === 'default' ? SYNC_CEILINGS.git : parseInt(opts.limit, 10);
      // An explicit --limit is the user's own bound on what they asked for; only the untouched
      // default is capped to what a first run can embed in time (GIT_KEEP_CAP).
      const explicitLimit = cmd.getOptionValueSource('limit') !== 'default';
      const { commits, scanned, rejectedByRationale, droppedByCap } = await getCommitHistoryDetailed({
        limit: requested,
        ...(explicitLimit ? {} : { keep: GIT_KEEP_CAP }),
        // An explicit --from is a date the user picked; the shared window only fills the gap.
        from: opts.from ?? window?.since,
        to: opts.to,
        branch: opts.branch,
      });
      const remoteUrl = await getRemoteUrl();
      // Report both directions - "N commits worth importing" alone reads as "this
      // is everything found", not as a kept fraction, which is the exact perception problem
      // the ticket is about. Only say so when the rationale gate actually dropped something,
      // so a small scan (nothing filtered) still gets the plain, uncluttered message. Uses
      // rejectedByRationale specifically, not scanned - commits.length: that difference also
      // includes the PRE-EXISTING subject-shape rejections (chore/wip/merge/too-short), which
      // never reached this gate at all and are not "no stated reason" (Copilot review, PR #223).
      spinner.stop(rejectedByRationale > 0
        ? `Scanned ${scanned} commits, kept ${commits.length} as likely decisions (${rejectedByRationale} skipped for stating no reason)`
        : `Found ${commits.length} commits worth importing`);

      if (remoteUrl) {
        const remote = remoteUrl.includes('github.com') ? 'GitHub'
          : remoteUrl.includes('gitlab.com') ? 'GitLab' : 'remote';
        p.log.info(`Detected ${remote} remote - commits will have clickable links`);
      }

      // First run stored a PR instead of its squash commit; a refresh must not bring the commit back.
      let commitsToImport = commits;
      let coveredByPr = 0;
      if (env.mode === 'local-embedded' && env.localDbPath && (remoteUrl ?? '').includes('github.com')) {
        const repo = repoFromRemoteUrl(remoteUrl)?.replace(/^github\.com\//, '');
        if (repo) {
          const db = createLocalDb(env.localDbPath);
          try {
            ({ items: commitsToImport, covered: coveredByPr } = dropCommitsOfStoredPrs(commits, db.listDecisions().filter((d) => d.platform === 'github').map((d) => d.sourceUrl ?? ''), repo));
          } finally { db.close(); }
        }
      }
      const items = commitsToImport.map(c => {
        const url = buildCommitUrl(remoteUrl, c.sha);
        return {
          source_url: url,
          platform: 'git',
          raw_text: formatCommitAsText(c, url),
          title: c.subject,
          // The commit's own date (`%aI`, strict ISO-8601) becomes decided_at at
          // ingest. Absent rather than a fabricated now when git gave none.
          ...(c.date ? { created_at: c.date } : {}),
        };
      });

      const importResult: { stored?: number; failedBatches?: number } = {};
      await runPersonalImport(items, client, {
        result: importResult,
        label: 'git history',
        approve: opts.approve,
        appUrl: resolveAppUrl(env),
        funnel: { env, source: 'git' },
      });
      // The HEAD this read covered, so a later check can say how far the graph has fallen behind.
      await afterGitImport(process.cwd(), { failedBatches: importResult.failedBatches, branch: opts.branch });

      // The same counts the spinner line above reports, as the report block every
      // import ends with. Derived by gitCaptureReport so this command and `align setup`
      // cannot disagree on what "mechanical" means or when the cap is worth naming.
      const report = gitCaptureReport({ scanned, kept: commits.length, rejectedByRationale, limit: requested, droppedByCap });
      if (coveredByPr > 0) report.skips.push({ count: coveredByPr, detail: 'commits that are the squash of a PR already in your graph, not imported again' });
      console.log(`${renderCaptureReport([toCaptureSource(CAPTURE_SOURCES.git, { items, report }, window !== undefined && opts.from === undefined ? windowLabel(window.days) : undefined, importResult)])}\n`);
    });
}
