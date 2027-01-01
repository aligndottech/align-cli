import { countOf } from '../../lib/human-text.js';
import type { Command } from 'commander';
import { subcommandOpts } from '../../lib/command-opts.js';
import * as p from '@clack/prompts';
import { sayIfCapped } from '../../lib/capped-read.js';
import { createConfigStore, type EnvName } from '../../lib/config.js';
import { createGatewayClient } from '../../lib/gateway-client.js';
import { resolveImportEnv } from '../../lib/resolve-env.js';
import { resolveAppUrl } from '../../lib/env-resolver.js';
import { fetchJiraItems } from '../../lib/fetchers/jira.js';
import { runPersonalImport } from '../../lib/personal-import.js';
import { renderCaptureReport, toCaptureSource } from '../../lib/capture-report.js';
import { CAPTURE_SOURCES } from '../../lib/capture-sources.js';
import { PERSONAL_OAUTH_KEYS, personalCredsForImport } from '../../lib/personal-oauth.js';
import { AuthExpiredError } from '../../lib/errors.js';
import { commandIntro } from '../../lib/brand.js';
import { SYNC_CEILINGS } from '../../lib/import-defaults.js';
import { fetchWindow, windowLabel } from '../../lib/since.js';
import { SINCE_HELP, sinceFromFlag } from '../../lib/since-flag.js';

interface JiraImportOpts {
  email?: string;
  token?: string;
  personal?: boolean;
  domain?: string;
  limit: string;
  since?: string;
  approve?: boolean;
  env?: EnvName;
}

export function registerImportJiraCommand(importCmd: Command): void {
  importCmd
    .command('jira')
    .description('Import your Jira issues')
    .option('--email <email>', 'Atlassian account email (for API token auth)')
    .option('--token <token>', 'Atlassian API token (or uses cached OAuth token from align)')
    .option('--personal', 'Connect via browser OAuth (Align personal Atlassian app) instead of a token')
    .option('--domain <domain>', 'Jira domain, e.g. company.atlassian.net (for API token auth)')
    .option('--limit <n>', 'Max items to import', String(SYNC_CEILINGS.jira))
    .option('--since <when>', SINCE_HELP)
    .option('--approve', 'Skip confirmation prompt')
    .option('--env <env>', 'Environment')
    .action(async (_opts: JiraImportOpts, cmd: Command) => {
      const opts = subcommandOpts<JiraImportOpts>(cmd);
      const window = sinceFromFlag(opts.since);
      const config = createConfigStore();
      const envName = resolveImportEnv(opts.env);
      const env = config.getEnvironment(envName);
      const client = createGatewayClient(env);

      // Resolve auth: explicit flags first, then --personal (cached-or-browser OAuth), then
      // the cached OAuth token align setup persisted - under the source's oauthKey
      // ('jira-personal'), which is the key this file wrongly read as 'jira' until it was fixed.
      const cachedKey = PERSONAL_OAUTH_KEYS['jira'];
      let token = opts.token;
      let cloudId: string | undefined;
      let siteBase: string | undefined;
      if (!token && opts.personal) {
        try {
          const creds = await personalCredsForImport('jira', 'Jira', { config, envName, env, client });
          token = creds.token;
          cloudId = creds.cloudId;
          siteBase = creds.siteBase;
        } catch (err) {
          p.log.error((err as Error).message);
          process.exit(1);
        }
      }
      if (!token) {
        token = config.getConnectorToken(envName, cachedKey) ?? undefined;
        cloudId = config.getConnectorCloudId(envName, cachedKey) ?? undefined;
        siteBase = config.getConnectorSiteBase(envName, cachedKey) ?? undefined;
      }

      if (!token) {
        p.log.error('No Jira credentials found. Run align or align connect jira --personal to connect via OAuth, or pass --email, --token, and --domain.');
        process.exit(1);
      }
      if (!cloudId && (!opts.email || !opts.domain)) {
        p.log.error('OAuth metadata incomplete. Run align --reset to reconnect Jira via OAuth, or pass --email, --token, and --domain.');
        process.exit(1);
      }

      p.intro(commandIntro('align connect jira'));
      const spinner = p.spinner();
      spinner.start('Fetching your Jira issues...');
      try {
        const fetched = await fetchJiraItems({
          token,
          cloudId,
          siteBase,
          email: opts.email,
          domain: opts.domain,
          ...fetchWindow('jira', window), limit: parseInt(opts.limit, 10),
        });
        const { items } = fetched;
        spinner.stop(`Found ${countOf(items.length, 'item')}`);
        sayIfCapped({ source: 'jira', read: items.length, limit: parseInt(opts.limit, 10) });
        const importResult: { stored?: number; failedBatches?: number } = {};
        await runPersonalImport(items, client, { result: importResult, label: 'Jira', approve: opts.approve, appUrl: resolveAppUrl(env), funnel: { env, source: 'jira' } });
        console.log(`${renderCaptureReport([toCaptureSource(CAPTURE_SOURCES.jira, fetched, windowLabel(window.days), importResult)])}\n`);
      } catch (err) {
        spinner.stop('');
        if (err instanceof AuthExpiredError) {
          p.log.error(err.message);
        } else {
          p.log.error((err as Error).message);
        }
        process.exit(1);
      }
    });
}
