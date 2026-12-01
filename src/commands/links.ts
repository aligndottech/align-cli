import { resolveEnv } from '../lib/resolve-env.js';
import type { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { createConfigStore, type EnvName } from '../lib/config.js';
import { createGatewayClient } from '../lib/gateway-client.js';
import { renderTable } from '../lib/table.js';
import { teamCtaLine } from '../lib/team-cta.js';

const RELATION_COLORS: Record<string, (s: string) => string> = {
  conflicts_with: chalk.red,
  contradicts: chalk.red,
  supersedes: chalk.yellow,
  supports: chalk.green,
  duplicates: chalk.dim,
};

export function registerLinksCommand(program: Command): void {
  const links = program
    .command('links')
    .description('Browse decision relationships and conflicts');

  links
    .command('list')
    .description('List decision links')
    .option('--env <env>', 'Environment')
    .option('--relation <type>', 'Filter by relation type (conflicts_with, supersedes, supports, etc.)')
    .option('--decision <id>', 'Filter by decision ID')
    .option('--json', 'Print the links and their total as JSON')
    .action(async (opts: { env?: EnvName; relation?: string; decision?: string; json?: boolean }) => {
      const client = createGatewayClient(createConfigStore().getEnvironment(resolveEnv(opts.env)));
      const spinner = ora('Fetching links...').start();
      try {
        const { links: items, total_count } = await client.listDecisionLinks({
          relation: opts.relation,
          decision_id: opts.decision,
        });
        spinner.stop();
        if (opts.json) {
          process.stdout.write(`${JSON.stringify({ links: items, total_count })}\n`);
          return;
        }
        if (!items.length) { console.log(chalk.dim('\nNo links found.\n')); return; }
        console.log(chalk.bold('\nDecision Links\n'));
        renderTable(
          [
            { header: 'FROM', width: 44 },
            { header: 'RELATION', width: 20 },
            { header: 'TO', width: 44 },
            { header: 'CONF', width: 6 },
          ],
          items.map(l => {
            const color = RELATION_COLORS[l.relation] ?? chalk.dim;
            return [
              l.from_decision.title,
              color(l.relation),
              l.to_decision.title,
              Number(l.confidence ?? 0).toFixed(1),
            ];
          }),
        );
        if (total_count > items.length) {
          console.log(chalk.dim(`\n  Showing the first ${items.length} of ${total_count} links.`));
        }
        if (items.length >= 5) {
          console.log(chalk.dim('\n  Teams get this as a shared graph with CI drift detection.'));
          console.log(chalk.dim(`  ${teamCtaLine()}\n`));
        }
      } catch (err) {
        spinner.fail(chalk.red((err as Error).message));
        process.exit(1);
      }
    });
}
