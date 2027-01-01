import { countOf } from '../../lib/human-text.js';
import type { Command } from 'commander';
import { subcommandOpts } from '../../lib/command-opts.js';
import * as p from '@clack/prompts';
import { sayIfCapped } from '../../lib/capped-read.js';
import { createConfigStore, type EnvName } from '../../lib/config.js';
import { createGatewayClient } from '../../lib/gateway-client.js';
import { resolveImportEnv } from '../../lib/resolve-env.js';
import { resolveAppUrl } from '../../lib/env-resolver.js';
import { fetchTeamsItems } from '../../lib/fetchers/teams.js';
import { runPersonalImport } from '../../lib/personal-import.js';
import { renderCaptureReport, toCaptureSource } from '../../lib/capture-report.js';
import { CAPTURE_SOURCES } from '../../lib/capture-sources.js';
import { personalCredsForImport } from '../../lib/personal-oauth.js';
import { commandIntro } from '../../lib/brand.js';
import { SYNC_CEILINGS } from '../../lib/import-defaults.js';
import { fetchWindow, windowLabel } from '../../lib/since.js';
import { SINCE_HELP, sinceFromFlag } from '../../lib/since-flag.js';

interface TeamsImportOpts {
  token?: string;
  personal?: boolean;
  limit: string;
  since?: string;
  approve?: boolean;
  env?: EnvName;
}

export function registerImportTeamsCommand(importCmd: Command): void {
  importCmd
    .command('teams')
    .description('Import channel messages from Microsoft Teams')
    .option('--token <token>', 'Microsoft Graph API delegated access token')
    .option('--personal', 'Connect via browser OAuth (Align Teams app) instead of pasting a Graph token')
    .option('--limit <n>', 'Max messages to import', String(SYNC_CEILINGS.teams))
    .option('--since <when>', SINCE_HELP)
    .option('--approve', 'Skip confirmation prompt')
    .option('--env <env>', 'Environment')
    .action(async (_opts: TeamsImportOpts, cmd: Command) => {
      const opts = subcommandOpts<TeamsImportOpts>(cmd);
      const window = sinceFromFlag(opts.since);
      p.log.warn(
        'Requires a delegated Graph API token with ChannelMessage.Read.All scope.\n' +
        '  This permission requires admin consent in most Microsoft 365 tenants.\n' +
        '  Ask your admin to grant consent before running this command.',
      );

      const config = createConfigStore();
      const envName = resolveImportEnv(opts.env);
      const env = config.getEnvironment(envName);
      const client = createGatewayClient(env);

      let token = opts.token;
      if (!token && opts.personal) {
        try {
          ({ token } = await personalCredsForImport('teams', 'Microsoft Teams', { config, envName, env, client }));
        } catch (err) {
          p.log.error((err as Error).message);
          process.exit(1);
        }
      }
      if (!token) {
        p.log.error('No Microsoft Teams credentials. Pass --token, or use --personal to connect via browser OAuth.');
        process.exit(1);
      }

      p.intro(commandIntro('align connect teams'));
      const spinner = p.spinner();
      spinner.start('Fetching channel messages from Microsoft Teams...');
      try {
        const fetched = await fetchTeamsItems({
          token,
          ...fetchWindow('teams', window), limit: parseInt(opts.limit, 10),
        });
        const { items } = fetched;
        spinner.stop(`Found ${countOf(items.length, 'message')}`);
        sayIfCapped({ source: 'teams', read: items.length, limit: parseInt(opts.limit, 10) });
        const importResult: { stored?: number; failedBatches?: number } = {};
        await runPersonalImport(items, client, { result: importResult, label: 'Teams', approve: opts.approve, appUrl: resolveAppUrl(env), funnel: { env, source: 'teams' } });
        console.log(`${renderCaptureReport([toCaptureSource(CAPTURE_SOURCES.teams, fetched, windowLabel(window.days), importResult)])}\n`);
      } catch (err) {
        spinner.stop('');
        p.log.error((err as Error).message);
        process.exit(1);
      }
    });
}
