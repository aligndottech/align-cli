import { countOf } from '../../lib/human-text.js';
import type { Command } from 'commander';
import chalk from 'chalk';
import { skippedText } from '../../lib/scope.js';
import { activeStoredScope } from '../../lib/scope-real.js';
import { subcommandOpts } from '../../lib/command-opts.js';
import * as p from '@clack/prompts';
import { sayIfCapped } from '../../lib/capped-read.js';
import { createConfigStore, type EnvName } from '../../lib/config.js';
import { createGatewayClient } from '../../lib/gateway-client.js';
import { resolveImportEnv } from '../../lib/resolve-env.js';
import { resolveAppUrl } from '../../lib/env-resolver.js';
import { fetchConfluenceItems } from '../../lib/fetchers/confluence.js';
import { runPersonalImport } from '../../lib/personal-import.js';
import { renderCaptureReport, toCaptureSource } from '../../lib/capture-report.js';
import { CAPTURE_SOURCES } from '../../lib/capture-sources.js';
import { PERSONAL_OAUTH_KEYS, personalCredsForImport } from '../../lib/personal-oauth.js';
import { AuthExpiredError } from '../../lib/errors.js';
import { commandIntro } from '../../lib/brand.js';
import { SYNC_CEILINGS } from '../../lib/import-defaults.js';
import { fetchWindow, windowLabel } from '../../lib/since.js';
import { SINCE_HELP, sinceFromFlag } from '../../lib/since-flag.js';

interface ConfluenceImportOpts {
  email?: string;
  token?: string;
  personal?: boolean;
  domain?: string;
  limit: string;
  since?: string;
  approve?: boolean;
  env?: EnvName;
}

export function registerImportConfluenceCommand(importCmd: Command): void {
  importCmd
    .command('confluence')
    .description('Import your Confluence pages')
    .option('--email <email>', 'Atlassian account email (for API token auth)')
    .option('--token <token>', 'Atlassian API token (or uses cached OAuth token from align)')
    .option('--personal', 'Connect via browser OAuth (Align personal Atlassian app) instead of a token')
    .option('--domain <domain>', 'Confluence domain, e.g. company.atlassian.net (for API token auth)')
    .option('--limit <n>', 'Max pages to import', String(SYNC_CEILINGS.confluence))
    .option('--since <when>', SINCE_HELP)
    .option('--approve', 'Skip confirmation prompt')
    .option('--env <env>', 'Environment')
    .action(async (_opts: ConfluenceImportOpts, cmd: Command) => {
      const opts = subcommandOpts<ConfluenceImportOpts>(cmd);
      const window = sinceFromFlag(opts.since);
      const config = createConfigStore();
      const envName = resolveImportEnv(opts.env);
      const env = config.getEnvironment(envName);
      const client = createGatewayClient(env);

      // L4: on the local graph Confluence reads only the spaces you chose (it has no "only yours"). This command cannot pick them, so it
      // reads the chosen ones, or refuses with the command that picks them. The hosted import is unchanged.
      let spaces: string[] | undefined;
      if (env.mode === 'local-embedded') {
        const chosen = activeStoredScope('confluence', config);
        if (chosen?.kind === 'skip') {
          console.log(skippedText('confluence'));
          return;
        }
        if (chosen?.kind !== 'team') {
          console.error(chalk.red('align connect confluence: Confluence reads only the spaces you choose, and none are chosen. Pick them: align connect --source confluence --spaces ENG,OPS'));
          process.exit(2);
        }
        spaces = chosen.values;
      }

      // Resolve auth: explicit flags first, then --personal (cached-or-browser OAuth), then
      // the cached OAuth token align setup persisted - under the source's oauthKey
      // ('confluence-personal'), which is the key this file wrongly read as 'confluence'
      // until it was fixed.
      const cachedKey = PERSONAL_OAUTH_KEYS['confluence'];
      let token = opts.token;
      let cloudId: string | undefined;
      let siteBase: string | undefined;
      if (!token && opts.personal) {
        try {
          const creds = await personalCredsForImport('confluence', 'Confluence', { config, envName, env, client });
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
        p.log.error('No Confluence credentials found. Run align or align connect confluence --personal to connect via OAuth, or pass --email, --token, and --domain.');
        process.exit(1);
      }
      if (!cloudId && (!opts.email || !opts.domain)) {
        p.log.error('OAuth metadata incomplete. Run align --reset to reconnect Confluence via OAuth, or pass --email, --token, and --domain.');
        process.exit(1);
      }

      p.intro(commandIntro('align connect confluence'));
      const spinner = p.spinner();
      spinner.start('Fetching your Confluence pages...');
      try {
        const fetched = await fetchConfluenceItems({
          token,
          cloudId,
          siteBase,
          email: opts.email,
          domain: opts.domain,
          ...fetchWindow('confluence', window), limit: parseInt(opts.limit, 10),
          ...(spaces ? { spaces } : {}),
        });
        const { items } = fetched;
        spinner.stop(`Found ${countOf(items.length, 'page')}`);
        sayIfCapped({ source: 'confluence', read: items.length, limit: parseInt(opts.limit, 10) });
        const importResult: { stored?: number; failedBatches?: number } = {};
        await runPersonalImport(items, client, { result: importResult, label: 'Confluence', approve: opts.approve, appUrl: resolveAppUrl(env), funnel: { env, source: 'confluence' } });
        console.log(`${renderCaptureReport([toCaptureSource(CAPTURE_SOURCES.confluence, fetched, windowLabel(window.days), importResult)])}\n`);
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
