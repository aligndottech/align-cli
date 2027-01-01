import type { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { isUntouchedMachine, notSetUpMessage } from '../lib/not-set-up.js';
import { resolveEnv } from '../lib/resolve-env.js';
import { createConfigStore, type EnvName } from '../lib/config.js';
import { destinationLines } from '../lib/destination-summary.js';
import { readValueRollup } from '../lib/read-value-rollup.js';
import { renderValueReadout } from '../lib/value-rollup.js';
import { detectorSource, resolveDetectorVersion } from '../detector/detector-version.js';

export function registerStatusCommand(program: Command): void {
  program
    .command('status')
    .description('Show what your decision graph has done for you (value readout)')
    .option('--env <env>', 'Environment')
    .action(async (opts: { env?: EnvName }) => {
      // preferLocalEmbedded: a no-account local user must read the local graph. Without it
      // their five cloud requests all 401, settle() swallows each one, and status prints an
      // all-zero readout - a silent wrong answer.
      const config = createConfigStore();
      const envName = resolveEnv(opts.env, { preferLocalEmbedded: true });
      const env = config.getEnvironment(envName);
      // Nothing set up: say so. A readout of zeros would read as "Align found nothing".
      const notSetUp = notSetUpMessage(env);
      if (notSetUp) {
        if (isUntouchedMachine(opts.env, config)) {
          console.error(chalk.red(notSetUp));
          process.exitCode = 1;
          return;
        }
        const login = `Not logged in to ${envName}. Run \`align login --env ${envName}\``;
        const team = config.listTeamDestinationNames()[0];
        // Someone who only joined a team asked a plain question: show what they can read.
        if (!opts.env && team) {
          console.log(`\n${login}, or read your team graph with \`align status --env ${team}\`.\n`);
          console.log(`Team destinations:\n${destinationLines(config).join('\n')}\n`);
          return;
        }
        console.error(chalk.red(`${login}.`));
        process.exitCode = 1;
        return;
      }

      // The local read is a SQLite file and needs no spinner; the cloud read is five requests.
      // Which graph is read, and how, lives in readValueRollup - shared with bare `align`'s
      // second-run card so the two never print different numbers for one graph.
      const spinner = env.mode === 'local-embedded' ? null : ora('Reading your decision graph...').start();
      try {
        const { mode, rollup } = await readValueRollup(config, envName);
        spinner?.stop();
        console.log(`\n${renderValueReadout(rollup, { mode })}\n`);
        // Which relationship detector runs, only when someone changed it: on the default it is
        // internal wording in the middle of the value readout.
        const detector = resolveDetectorVersion(process.env, config.getDetector());
        const source = detectorSource(process.env, config.getDetector());
        if (source !== 'default') {
          const other = detector === 'v0' ? 'v1' : 'v0';
          console.log(`Detector: ${detector} (${source}). Change it: align config detector ${other}\n`);
        }
        const destinations = destinationLines(config);
        if (destinations.length > 0) console.log(`Team destinations:\n${destinations.join('\n')}\n`);
      } catch (err) {
        spinner?.stop();
        throw err;
      }
    });
}
