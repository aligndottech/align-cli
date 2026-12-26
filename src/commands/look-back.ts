import os from 'node:os';
import path from 'node:path';
import type { Command } from 'commander';
import { createConfigStore } from '../lib/config.js';
import { resolveGitHubRepoScope } from '../lib/fetchers/github.js';
import { callChatDetailed } from '../lib/local-llm.js';
import { getEmbedding } from '../lib/local-embeddings.js';
import { getLocalDbPath } from '../lib/local-mode.js';
import { runLookBack, writeCase } from '../lib/look-back/command.js';
import { DEFAULT_PRICE } from '../lib/look-back/run.js';

interface Opts {
  repo?: string;
  prs: string;
  maxSpend: string;
  token?: string;
  out?: string;
  localModel?: boolean;
  estimate?: boolean;
  modelPriceIn?: string;
  modelPriceOut?: string;
  case?: string;
  cost?: string;
  next?: string;
  price?: string;
  example?: string;
}

export function registerLookBackCommand(program: Command): void {
  program
    .command('look-back')
    .description(
      'List merged pull requests that may go against decisions dated before they merged. Reads GitHub and your local graph, ' +
        'asks your own model, and writes a private report. It never comments, sets a check, or records a decision',
    )
    .option('--repo <owner/name>', 'GitHub repo (default: the one you are in)')
    .option('--prs <n>', 'How many of the most recently merged pull requests (up to 100)', '50')
    .option('--max-spend <usd>', 'Ask nothing more once the next call could pass this many dollars, by our own count of its tokens', '10')
    .option('--local-model', 'Use only Ollama on this machine, so no code leaves it except the reads from GitHub')
    .option('--estimate', 'Say what the model calls would cost, from the real diffs, and stop. No model is asked')
    .option('--model-price-in <usd>', `Dollars per million input tokens the limit counts at (default ${DEFAULT_PRICE.in})`)
    .option('--model-price-out <usd>', `Dollars per million output tokens (default ${DEFAULT_PRICE.out})`)
    .option('--token <token>', 'Read-only GitHub token (default: GITHUB_TOKEN or GH_TOKEN)')
    .option('--out <file>', 'Where to write the report (default: ~/.align/reports/)')
    .option('--case <report>', 'Make the one-page case from a marked working list. Reads two local files and nothing else')
    .option('--cost <text>', 'With --case: your own cost figure, printed as typed')
    .option('--next <text>', 'With --case: what you would turn on next')
    .option('--price <text>', 'With --case: the monthly price')
    .option('--example <id>', 'With --case: the real finding to lead with, for example F2')
    .action(async (opts: Opts) => {
      try {
        if (opts.case) {
          const made = writeCase(opts.case, { cost: opts.cost, next: opts.next, price: opts.price, example: opts.example });
          console.log('none' in made ? made.none : `Page written to ${made.file}. Print it or send the file.`);
          return;
        }
        const token = opts.token ?? process.env['GITHUB_TOKEN'] ?? process.env['GH_TOKEN'];
        if (!token) {
          throw new Error('Set GITHUB_TOKEN to a read-only token for the repo (fine-grained: Pull requests read, Contents read).');
        }
        const repo = await resolveGitHubRepoScope({ repo: opts.repo });
        if (!repo) throw new Error('Not in a GitHub repo. Pass --repo owner/name.');
        const env = createConfigStore().getEnvironment('local');
        const price = opts.localModel
          ? { in: 0, out: 0 }
          : { in: Number(opts.modelPriceIn ?? DEFAULT_PRICE.in), out: Number(opts.modelPriceOut ?? DEFAULT_PRICE.out) };
        if (!(price.in >= 0 && price.out >= 0)) throw new Error('The model price must be a number of dollars per million tokens.');
        const call: typeof callChatDetailed = opts.localModel
          ? (system, user, options) => callChatDetailed(system, user, { ...options, only: 'ollama' })
          : callChatDetailed;
        const goes = opts.localModel ? 'stay on this machine (Ollama)' : 'go to your own model provider';
        console.log(`Reading ${repo}. Each change and the decisions it is compared with ${goes}. Nothing is sent to Align.`);
        const { file } = await runLookBack(
          {
            repo,
            token,
            prs: Number(opts.prs),
            maxSpendUsd: Number(opts.maxSpend),
            dbPath: env.localDbPath ?? getLocalDbPath(),
            reportDir: path.join(os.homedir(), '.align', 'reports'),
            out: opts.out,
            price,
            estimateOnly: opts.estimate,
            // A local model's window is small, so it is asked about less at a time.
            pieceChars: opts.localModel ? 6000 : undefined,
          },
          {
            call,
            embed: getEmbedding,
            onEstimate: (e) => {
              console.log(
                `Estimate from the real diffs: ${e.calls} model calls, about $${e.likelyUsd.toFixed(2)}, up to about $${e.upToUsd.toFixed(2)}, ` +
                  `counted at $${price.in} in and $${price.out} out per million tokens. Limit: $${Number(opts.maxSpend).toFixed(2)}.`,
              );
              if (e.wordsOnly) console.log(`The on-device model that compares meaning did not start, so decisions are chosen by shared words only. (${e.wordsOnly})`);
              if (e.likelyUsd > Number(opts.maxSpend)) console.log("The run will stop part way at this limit. Raise --max-spend, or set your model's price.");
            },
            onProgress: (done, total) => process.stderr.write(`\r${done}/${total} pull requests`),
          },
        );
        if (opts.estimate) return;
        console.log(`\nWorking list written to ${file}\nMark each finding in it, then run: align look-back --case ${file}`);
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });
}
