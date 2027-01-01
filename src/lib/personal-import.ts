import { countOf, keepEnd, sourceLabel } from './human-text.js';
import chalk from 'chalk';
import ora from 'ora';
import * as p from '@clack/prompts';
import { renderTable } from './table.js';
import { GatewayError } from './gateway-client.js';
import type { BatchIngestItem, createGatewayClient } from './gateway-client.js';
import type { EnvironmentConfig } from './config.js';
import { recordFunnelStage } from './usage-telemetry.js';

export type PersonalImportItem = BatchIngestItem;

const BATCH_SIZE = 20;

/**
 * One warning per distinct reason, not one per batch. When all 38 batches fail
 * because Align is not set up, the user needs that instruction once, where they can see it.
 * A reason seen once keeps its batch number.
 */
function failureLines(failures: Array<{ batch: number; message: string }>): string[] {
  const byMessage = new Map<string, number[]>();
  for (const f of failures) byMessage.set(f.message, [...(byMessage.get(f.message) ?? []), f.batch]);
  return [...byMessage].map(([message, batches]) =>
    batches.length === 1 ? `Batch ${batches[0]}: ${message}` : `${batches.length} batches failed: ${message}`);
}

/** One line, per mode: a local import embeds on-device (a blocked model download is the usual
 *  cause); a cloud import does not, so it gets the neutral pointer. Setup prints it once for its
 *  git + PR imports (noDoctorHint) and its every-source-failed error points back at it. */
export function doctorHint(local: boolean | undefined): string {
  return local
    ? 'If the on-device embedding model could not download (a proxy or firewall blocking huggingface.co is the usual cause), run: align doctor'
    : 'To see why, run: align doctor';
}
const BATCH_CONCURRENCY = 3;

// Cap TOTAL concurrent /ingest/batch calls across all imports running in
// parallel (align setup imports several connectors at once). Without this,
// IMPORT_CONCURRENCY x BATCH_CONCURRENCY swamps the gateway's DB pool and
// surfaces as 500 "timeout exceeded when trying to connect".
const GLOBAL_INGEST_CONCURRENCY = Number(process.env['ALIGN_INGEST_CONCURRENCY']) || 6;
const INGEST_MAX_ATTEMPTS = 3;
const INGEST_BACKOFF_MS = 250;

let activeIngests = 0;
const ingestWaiters: Array<() => void> = [];

// Acquire one of the global ingest slots, run fn, release (waking the next
// waiter). Shared across every concurrent runPersonalImport.
async function withIngestSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeIngests >= GLOBAL_INGEST_CONCURRENCY) {
    await new Promise<void>((resolve) => ingestWaiters.push(resolve));
  }
  activeIngests++;
  try {
    return await fn();
  } finally {
    activeIngests--;
    ingestWaiters.shift()?.();
  }
}

// A pool-connection timeout shows up as a 5xx; network failures as status 0.
// Both are transient - retrying after a short backoff usually succeeds. 4xx
// (bad request / auth) is not retried.
function isTransientGatewayError(err: unknown): boolean {
  return err instanceof GatewayError && (err.statusCode >= 500 || err.statusCode === 0);
}

async function ingestBatchResilient<T>(fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= INGEST_MAX_ATTEMPTS; attempt++) {
    try {
      return await withIngestSlot(fn);
    } catch (err) {
      lastErr = err;
      if (!isTransientGatewayError(err) || attempt === INGEST_MAX_ATTEMPTS) throw err;
      await new Promise((r) => setTimeout(r, INGEST_BACKOFF_MS * 2 ** (attempt - 1)));
    }
  }
  throw lastErr;
}

export async function runWithConcurrency<T>(
  tasks: Array<() => Promise<T>>,
  concurrency: number,
): Promise<PromiseSettledResult<T>[]> {
  const results: PromiseSettledResult<T>[] = new Array(tasks.length);
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const i = next++;
      try { results[i] = { status: 'fulfilled', value: await tasks[i]() }; }
      catch (reason) { results[i] = { status: 'rejected', reason }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  return results;
}

export async function runPersonalImport(
  items: PersonalImportItem[],
  client: ReturnType<typeof createGatewayClient>,
  opts: {
    label: string; approve?: boolean; appUrl: string; quiet?: boolean; deferEnrichment?: boolean; local?: boolean;
    /** (`align connect --json`): with quiet, print nothing at all - the caller owns stdout. */
    silent?: boolean;
    /** set process.exitCode = 1 when every batch failed and nothing was stored. Default
     *  true, for the one-source import commands. A multi-source run (setup) passes false and decides
     *  over all its sources, so one failing connector does not fail a run where git imported fine. */
    exitOnTotalFailure?: boolean;
    /** The caller prints the align doctor hint itself, once, over several imports (setup's git + PR). */
    noDoctorHint?: boolean;
    /** Inside the setup wizard: the outro owns the next step, so the footer's own is left out. */
    noFooter?: boolean;
    /** When present, emit the import_completed funnel stage after ingest.
     *  Carries the env because the consent decision needs it; source is the connector
     *  id ('git', 'jira'), which becomes the stage's provenance command. */
    funnel?: { env: EnvironmentConfig; source: string };
    /** L3: filled with what the gateway STORED and how many batches failed, so the capture report
     *  can say "imported 20 of 40 (a batch failed)" instead of the fetched count. Untouched when
     *  the import throws or the process exits before ingest: the caller treats absence as unknown. */
    result?: { stored?: number; failedBatches?: number };
  },
): Promise<number> {
  if (opts.result) { opts.result.stored = 0; opts.result.failedBatches = 0; }
  if (!items.length) {
    if (!opts.silent) p.log.warn(`No items found from ${opts.label}.`);
    return 0;
  }

  // Quiet mode (concurrent setup imports): skip the preview table, the animated
  // spinner, and the multi-line footer - they clash when several imports run at
  // once. A single compact completion line is printed at the end instead.
  if (!opts.quiet) {
    const preview = items.slice(0, 10);
    const more = items.length - preview.length;
    console.log(chalk.bold(`\nFound ${countOf(items.length, 'item')} from ${opts.label}\n`));
    renderTable(
      [
        { header: 'SOURCE', width: 48 },
        { header: 'TITLE', width: 50 },
      ],
      preview.map(i => [
        keepEnd(sourceLabel(i.source_url).replace(/^https?:\/\//, ''), 46),
        (i.title ?? i.raw_text.split('\n')[0]).slice(0, 48),
      ]),
    );
    if (more > 0) console.log(chalk.dim(`  ...and ${more} more\n`));
    else console.log('');
  }

  if (!opts.approve) {
    const confirmed = await p.confirm({
      message: `Import ${countOf(items.length, 'item')} to your decision graph?`,
    });
    if (p.isCancel(confirmed) || !confirmed) {
      p.cancel('Cancelled.');
      process.exit(0);
    }
  }

  const batches: PersonalImportItem[][] = [];
  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    batches.push(items.slice(i, i + BATCH_SIZE));
  }

  let total = 0;
  let relatedCount = 0;
  let done = 0;
  const failures: Array<{ batch: number; message: string }> = [];
  const spinner = opts.quiet ? null : ora(`Importing 0/${countOf(batches.length, 'batch', 'batches')}...`).start();

  type BatchResult = Awaited<ReturnType<typeof client.ingestBatch>>;
  // L1: classify:false on every batch. Every caller of this function is a connector import,
  // and the local client otherwise runs the paid classifier on up to 3 candidates per item
  // whenever a provider key is exported. Explicit human capture (captureDecision) keeps it.
  // keyed: true marks these as connector imports, the only rows that get a source_key. The cloud client ignores both.
  const results = await runWithConcurrency<BatchResult>(
    batches.map((batch) => async () => {
      try {
        return await ingestBatchResilient(() => client.ingestBatch(batch, { deferEnrichment: opts.deferEnrichment, classify: false, keyed: true }));
      } finally {
        done++;
        if (spinner) spinner.text = `Importing ${done}/${countOf(batches.length, 'batch', 'batches')}...`;
      }
    }),
    BATCH_CONCURRENCY,
  );

  // How many of those rows were NEW. Only the local client reports this; the cloud gateway
  // does not, and `undefined` there must leave the existing message untouched rather than
  // claiming everything was new.
  let newCount = 0;
  let knownCount = 0;

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.status === 'fulfilled') {
      total += r.value.snapshots.length;
      for (const s of r.value.snapshots as Array<{ created?: boolean }>) {
        if (s.created === true) newCount++;
        else if (s.created === false) knownCount++;
      }
      for (const s of r.value.snapshots) relatedCount += s.analysis?.relatedDecisions?.length ?? 0;
    } else {
      failures.push({ batch: i + 1, message: r.reason instanceof Error ? r.reason.message : String(r.reason) });
    }
  }

  if (opts.result) { opts.result.stored = total; opts.result.failedBatches = failures.length; }

  // nothing landed and something failed, so this was not an import. Exit non-zero so a
  // script, an agent or CI reading the exit code never mistakes an empty graph for a success.
  if (total === 0 && failures.length > 0 && opts.exitOnTotalFailure !== false) process.exitCode = 1;

  // Ingest ran (the empty-items case returned above), so the funnel stage
  // fires whichever rendering branch follows. Consent gating lives in the emitter.
  // No await (Copilot on #215): never-throws, and the completion line must not wait
  // on the telemetry timeout.
  if (opts.funnel) {
    void recordFunnelStage(opts.funnel.env, 'import_completed', `import ${opts.funnel.source}`);
  }

  // Quiet mode: one compact completion line; the shared footer is printed once
  // by the caller after all concurrent imports finish.
  if (opts.quiet) {
    if (opts.silent) return total;
    const conn = relatedCount > 0 ? `, ${relatedCount} connection${relatedCount === 1 ? '' : 's'}` : '';
    const failNote = failures.length
      ? chalk.yellow(` (${failures.length} batch${failures.length > 1 ? 'es' : ''} failed)`)
      : '';
    console.log(`  ${chalk.green('✓')} ${opts.label}: ${total} decision${total === 1 ? '' : 's'}${conn}${failNote}`);
    for (const line of failureLines(failures)) p.log.warn(line);
    if (failures.length && !opts.noDoctorHint) p.log.info(doctorHint(opts.local));
    return total;
  }

  // Said only when something was ALREADY known, which is the case that needs explaining.
  // On a genuinely first import "(2 new, 0 already known)" is noise, and noise printed every
  // time stops being read.
  const knownNote = knownCount > 0
    ? ` (${newCount} new, ${knownCount} already in your graph)`
    : '';

  if (failures.length === 0) {
    spinner!.succeed(`Imported ${countOf(total, 'decision')} from ${opts.label}${knownNote}`);
  } else {
    spinner!.warn(`Imported ${countOf(total, 'decision')} (${countOf(failures.length, 'batch', 'batches')} failed)`);
    for (const line of failureLines(failures)) p.log.warn(line);
    if (!opts.noDoctorHint) p.log.info(doctorHint(opts.local));
  }

  if (relatedCount > 0) {
    console.log(chalk.cyan(`${countOf(relatedCount, 'connection')} found with existing decisions in your graph.`));
  }
  if (opts.noFooter) {
    console.log('');
    return total;
  }
  if (opts.local) {
    // Local mode: on-device SQLite, no web UI and relationships are computed
    // synchronously - don't claim a background job or a browser link.
    console.log(chalk.dim('Stored locally - run `align local status` to inspect your graph.'));
  } else {
    // Cloud personal: CLI/MCP-native. Don't push the web UI (a team surface);
    // point to the CLI instead.
    console.log(chalk.dim('Relationships across all your imported tools are detected automatically in the background.'));
    console.log(chalk.dim('Query your graph: align ask "..."  or  align decisions list'));
  }
  console.log(chalk.dim('Tip: import more tools to build a richer cross-tool decision graph.'));
  console.log('');
  return total;
}

/** A single confirm-each candidate: whatever it is, it can render itself for review. */
export interface ConfirmEachItem {
  render(): string;
}

export interface ConfirmEachResult {
  imported: number;
  skipped: number;
  /** Items never reached because the caller cancelled (Ctrl-C) partway through - distinct
   *  from skipped, which means "reviewed and declined". */
  remaining: number;
}

/**
 * Added BESIDE runPersonalImport, not instead of it - this is the confirm-each
 * shape (review one, decide, review the next) rather than runPersonalImport's preview-N
 * then confirm-once-and-batch shape. First user: the session importer, where "this was
 * said" needs a human looking at each candidate individually, not a table skim.
 *
 * Refuses a non-TTY caller before prompting or calling onAccept a single time - the same
 * fail direction as `align ratify` (ratify.ts) and for the same reason: a hook, a pipe, or
 * an agent's own shell tool must not be able to accept an agent-made claim unattended.
 */
export async function runConfirmEachImport<T extends ConfirmEachItem>(
  items: T[],
  onAccept: (item: T) => Promise<{ id: string }>,
  opts: { label: string },
): Promise<ConfirmEachResult> {
  if (items.length === 0) return { imported: 0, skipped: 0, remaining: 0 };
  if (!process.stdin.isTTY) {
    throw new Error(
      `Confirming ${opts.label} one by one is a human act, and this was not run from a terminal. ` +
      `A hook, a pipe, or an agent shell cannot accept these on your behalf.`,
    );
  }

  let imported = 0;
  let skipped = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    console.log(`\n${chalk.dim(`[${i + 1}/${items.length}]`)} ${item.render()}\n`);
    const choice = await p.select({
      message: `Add this to your decision graph?`,
      options: [
        { value: 'accept', label: 'Accept' },
        { value: 'skip', label: 'Skip' },
      ],
    });
    if (p.isCancel(choice)) {
      p.cancel('Stopped. Nothing further was reviewed.');
      return { imported, skipped, remaining: items.length - i };
    }
    if (choice === 'accept') {
      await onAccept(item);
      imported++;
    } else {
      skipped++;
    }
  }
  return { imported, skipped, remaining: 0 };
}
