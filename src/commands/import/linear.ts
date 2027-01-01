import { countOf } from '../../lib/human-text.js';
import type { Command } from 'commander';
import { subcommandOpts } from '../../lib/command-opts.js';
import * as p from '@clack/prompts';
import { sayIfCapped } from '../../lib/capped-read.js';
import { createConfigStore, type EnvName } from '../../lib/config.js';
import { createGatewayClient } from '../../lib/gateway-client.js';
import { resolveImportEnv } from '../../lib/resolve-env.js';
import { resolveAppUrl } from '../../lib/env-resolver.js';
import { fetchLinearItems } from '../../lib/fetchers/linear.js';
import { runPersonalImport } from '../../lib/personal-import.js';
import { renderCaptureReport, toCaptureSource } from '../../lib/capture-report.js';
import { CAPTURE_SOURCES } from '../../lib/capture-sources.js';
import { personalCredsForImport } from '../../lib/personal-oauth.js';
import { commandIntro } from '../../lib/brand.js';
import { SYNC_CEILINGS } from '../../lib/import-defaults.js';
import { fetchWindow, windowLabel } from '../../lib/since.js';
import { SINCE_HELP, sinceFromFlag } from '../../lib/since-flag.js';

interface LinearImportOpts {
  token?: string;
  personal?: boolean;
  limit: string;
  since?: string;
  approve?: boolean;
  env?: EnvName;
}

export function registerImportLinearCommand(importCmd: Command): void {
  importCmd
    .command('linear')
    .description('Import your Linear issues (personal API token)')
    .option('--token <token>', 'Linear personal API token (lin_api_...)')
    .option('--personal', 'Connect your own Linear via browser OAuth (Align personal app) instead of a token')
    .option('--limit <n>', 'Max items to import', String(SYNC_CEILINGS.linear))
    .option('--since <when>', SINCE_HELP)
    .option('--approve', 'Skip confirmation prompt')
    .option('--env <env>', 'Environment')
    .action(async (_opts: LinearImportOpts, cmd: Command) => {
      const opts = subcommandOpts<LinearImportOpts>(cmd);
      const window = sinceFromFlag(opts.since);
      const config = createConfigStore();
      const envName = resolveImportEnv(opts.env);
      const env = config.getEnvironment(envName);
      const client = createGatewayClient(env);

      let token = opts.token;
      if (!token && opts.personal) {
        try {
          ({ token } = await personalCredsForImport('linear', 'Linear', { config, envName, env, client }));
        } catch (err) {
          p.log.error((err as Error).message);
          process.exit(1);
        }
      }
      if (!token) {
        p.log.error('No Linear credentials. Pass --token, or use --personal to connect via browser OAuth.');
        process.exit(1);
      }

      p.intro(commandIntro('align connect linear'));
      const spinner = p.spinner();
      spinner.start('Fetching your Linear issues...');
      try {
        const fetched = await fetchLinearItems({ token, ...fetchWindow('linear', window), limit: parseInt(opts.limit, 10) });
        const { items } = fetched;
        spinner.stop(`Found ${countOf(items.length, 'item')}`);
        sayIfCapped({ source: 'linear', read: items.length, limit: parseInt(opts.limit, 10) });
        const importResult: { stored?: number; failedBatches?: number } = {};
        await runPersonalImport(items, client, { result: importResult, label: 'Linear', approve: opts.approve, appUrl: resolveAppUrl(env), funnel: { env, source: 'linear' } });
        console.log(`${renderCaptureReport([toCaptureSource(CAPTURE_SOURCES.linear, fetched, windowLabel(window.days), importResult)])}\n`);
      } catch (err) {
        spinner.stop('');
        p.log.error((err as Error).message);
        process.exit(1);
      }
    });
}
