import { countOf } from '../../lib/human-text.js';
import type { Command } from 'commander';
import { subcommandOpts } from '../../lib/command-opts.js';
import * as p from '@clack/prompts';
import { sayIfCapped } from '../../lib/capped-read.js';
import { createConfigStore, type EnvName } from '../../lib/config.js';
import { createGatewayClient } from '../../lib/gateway-client.js';
import { resolveImportEnv } from '../../lib/resolve-env.js';
import { resolveAppUrl } from '../../lib/env-resolver.js';
import { fetchNotionItems } from '../../lib/fetchers/notion.js';
import { runPersonalImport } from '../../lib/personal-import.js';
import { renderCaptureReport, toCaptureSource } from '../../lib/capture-report.js';
import { CAPTURE_SOURCES } from '../../lib/capture-sources.js';
import { personalCredsForImport } from '../../lib/personal-oauth.js';
import { commandIntro } from '../../lib/brand.js';
import { SYNC_CEILINGS } from '../../lib/import-defaults.js';
import { fetchWindow, windowLabel } from '../../lib/since.js';
import { SINCE_HELP, sinceFromFlag } from '../../lib/since-flag.js';

interface NotionImportOpts {
  token?: string;
  personal?: boolean;
  limit: string;
  since?: string;
  approve?: boolean;
  env?: EnvName;
}

export function registerImportNotionCommand(importCmd: Command): void {
  importCmd
    .command('notion')
    .description('Import your Notion pages (internal integration token)')
    .option('--token <token>', 'Notion integration token (ntn_...)')
    .option('--personal', 'Connect your own Notion via browser OAuth (Align personal app) instead of a token')
    .option('--limit <n>', 'Max pages to import', String(SYNC_CEILINGS.notion))
    .option('--since <when>', SINCE_HELP)
    .option('--approve', 'Skip confirmation prompt')
    .option('--env <env>', 'Environment')
    .addHelpText('after', `
Note: Only pages explicitly shared with your Notion integration are visible.
To share a page: open it in Notion → ... menu → Add connections → select your integration.
Create an integration at: https://app.notion.com/developers/tokens`)
    .action(async (_opts: NotionImportOpts, cmd: Command) => {
      const opts = subcommandOpts<NotionImportOpts>(cmd);
      const window = sinceFromFlag(opts.since);
      const config = createConfigStore();
      const envName = resolveImportEnv(opts.env);
      const env = config.getEnvironment(envName);
      const client = createGatewayClient(env);

      let token = opts.token;
      if (!token && opts.personal) {
        try {
          ({ token } = await personalCredsForImport('notion', 'Notion', { config, envName, env, client }));
        } catch (err) {
          p.log.error((err as Error).message);
          process.exit(1);
        }
      }
      if (!token) {
        p.log.error('No Notion credentials. Pass --token, or use --personal to connect via browser OAuth.');
        process.exit(1);
      }

      p.intro(commandIntro('align connect notion'));
      p.log.info('Only pages shared with your integration are fetched. See --help for setup instructions.');

      const spinner = p.spinner();
      spinner.start('Fetching your Notion pages...');
      try {
        const fetched = await fetchNotionItems({ token, ...fetchWindow('notion', window), limit: parseInt(opts.limit, 10) });
        const { items } = fetched;
        spinner.stop(`Found ${countOf(items.length, 'page')}`);
        sayIfCapped({ source: 'notion', read: items.length, limit: parseInt(opts.limit, 10) });
        const importResult: { stored?: number; failedBatches?: number } = {};
        await runPersonalImport(items, client, { result: importResult, label: 'Notion', approve: opts.approve, appUrl: resolveAppUrl(env), funnel: { env, source: 'notion' } });
        console.log(`${renderCaptureReport([toCaptureSource(CAPTURE_SOURCES.notion, fetched, windowLabel(window.days), importResult)])}\n`);
      } catch (err) {
        spinner.stop('');
        p.log.error((err as Error).message);
        process.exit(1);
      }
    });
}
