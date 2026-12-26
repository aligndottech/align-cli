import { dropUnsendable } from '../lib/tool-calls/late-records.js';
import { savedLateSignIns } from './tool-call.js';
import { resolveEnv } from '../lib/resolve-env.js';
import type { Command } from 'commander';
import * as p from '@clack/prompts';
import chalk from 'chalk';
import { verifyBounded } from '../lib/agent-connect/agent-token.js';
import { createConfigStore, type EnvName } from '../lib/config.js';
import { createGatewayClient } from '../lib/gateway-client.js';
import { agentDestinationChange, agentsCommand, loginRefusalForAgentName } from '../lib/agent-connect/agent-destination.js';
import { loginInteractive, saveTeamToken } from '../lib/login-flow.js';
import { visible } from '../lib/share/visible.js';
import { whyNotSend } from '../lib/tool-calls/check.js';
import { commandIntro } from '../lib/brand.js';
import { formatLoginExpiry } from '../lib/login-expiry.js';

export function registerLoginCommands(program: Command): void {
  program
    .command('login')
    .description('Authenticate with Align')
    .option('--env <env>', 'Environment (local, preview, prod)')
    .option('--token <token>', 'Use a token directly (for CI / self-hosted)')
    .action(async (opts: { env?: EnvName; token?: string }) => {
      const config = createConfigStore();
      const envName = resolveEnv(opts.env);
      const env = config.getEnvironment(envName);

      // A destination `align connect agents` made holds an AGENT token, and every agent wired to it runs on that token. A login would
      // replace it with the person's own. Checked here for the plain-token path too; the interactive and team paths check again in login-flow.
      const agentName = loginRefusalForAgentName(config, envName);
      if (agentName) {
        console.error(chalk.red(agentName));
        process.exit(1);
        return;
      }

      if (opts.token && env.kind === 'team') {
        const r = await saveTeamToken(env, envName, opts.token, config, {
          wrapped: (process.env['ALIGN_WRAPPED'] ?? '') !== '',
          tty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
        });
        if (typeof r === 'string') {
          console.error(chalk.red(r));
          process.exit(1);
          return;
        }
        p.log.success(`Token saved for ${envName} (${visible(r.email)}, ${visible(r.tenantName)})`);
        return;
      }
      if (opts.token) {
        config.setAuthToken(envName, opts.token);
        // Best effort: a server that does not answer now leaves the company unknown, never the old one.
        // Saving a token never sent it before. So it is not sent now over an address anybody on the way can read, or to one that only a
        // variable names, which a project or a wrapper can set. `align mcp --check-tool-calls` asks a person about such an address.
        const unsafe = whyNotSend(env.gatewayUrl) ?? (process.env['ALIGN_GATEWAY_URL'] ? "Align's address comes from ALIGN_GATEWAY_URL here" : null);
        const who = unsafe ?? (await verifyBounded(env.gatewayUrl, opts.token, 3_000).catch(() => 'did not answer'));
        if (typeof who !== 'string') config.setVerifiedTenantId(envName, { authToken: opts.token, gatewayUrl: env.gatewayUrl }, who.tenantId);
        p.log.success(`Token saved for ${envName}`);
        if (unsafe) p.log.info(`Nobody was asked whose token it is, because ${unsafe}.`);
        return;
      }

      p.intro(commandIntro('align login'));
      const ok = await loginInteractive(env, envName, config);
      if (!ok) process.exit(1);
      p.outro(chalk.green('Ready. Run align to connect your tools and your agent.'));
    });

  program
    .command('logout')
    .description('Clear stored credentials')
    .option('--env <env>', 'Environment')
    .action((opts: { env?: EnvName }) => {
      const envName = resolveEnv(opts.env);
      const config = createConfigStore();
      // The agent token is what the wired agents run on. Logging out would strip it and leave the destination open to the next login.
      const agentName = loginRefusalForAgentName(config, envName, 'logout');
      if (agentName) {
        console.error(chalk.red(agentName));
        process.exit(1);
        return;
      }
      // A team destination keeps its entry (gateway, web app) and loses only the token, so `align login --env <name>` renews it.
      if (config.hasTeamDestination(envName)) config.clearTeamToken(envName);
      else config.clear(envName);
      dropUnsendable(savedLateSignIns(config));
      console.log(chalk.green(`Logged out of ${envName}`));
    });

  program
    .command('whoami')
    .description('Show current authenticated user and tenant')
    .option('--env <env>', 'Environment')
    .action(async (opts: { env?: EnvName }) => {
      const config = createConfigStore();
      const envName = resolveEnv(opts.env);
      const env = config.getEnvironment(envName);
      if (!env.authToken && env.mode !== 'demo') {
        // An agent destination refuses `align login`; what fixes it is a new agent token, through connect agents.
        const rec = config.getAgentConnect(envName);
        // A changed gateway is not fixed by a new token: connect refuses it and wants the undo first.
        const gatewayChanged = rec !== null && agentDestinationChange({ getAgentConnect: () => rec }, envName, config.getHeldEnvironment(envName)) === 'gateway';
        const agentFix = rec ? (gatewayChanged ? `Its gateway no longer matches the one connect agents saved. Run: ${agentsCommand(rec, envName, true)}, then connect again.` : `Run: ${agentsCommand(rec, envName, false)}  (it asks for a new agent token), or undo it with --undo.`) : `Run: align login --env ${envName}`;
        console.log(chalk.yellow(`Not logged in to ${envName}. ${agentFix}`));
        process.exit(1);
      }
      try {
        const me = await createGatewayClient(env).whoami();
        console.log(`\n  Email:  ${me.user.email}`);
        console.log(`  Role:   ${me.user.role}`);
        console.log(`  Tenant: ${me.tenant.name} (${me.tenant.id})`);
        console.log(`  Env:    ${envName}`);
        const expiry = formatLoginExpiry(me.expires_at, new Date());
        if (expiry) console.log(`  ${expiry}`);
        console.log('');
      } catch (err) {
        console.log(chalk.red((err as Error).message));
        process.exit(1);
      }
    });
}
