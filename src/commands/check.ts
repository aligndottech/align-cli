import { type Command, Option } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createConfigStore, type EnvName } from '../lib/config.js';
import { resolveEnv } from '../lib/resolve-env.js';
import { createGatewayClient } from '../lib/gateway-client.js';
import { getBaseDiff, getCurrentBranch, getHeadDiff, getStagedDiff, isGitRepo, listBranchNames, pickBaseRef } from '../lib/git.js';
import type { AlignmentResult } from '../lib/gateway-client.js';
import { type HookPayload, readHookPayload } from '../lib/hook-payload.js';
import { inputTargetPaths, intentPathOf, qualifyingPaths } from '../lib/patch-targets.js';
import { lineWriterCheck, proposedChangeText, type RelatedDecision } from '../lib/agent/edit-text.js';
import { stripTrailers } from '../lib/reason-extract.js';
import { type AgentUse, recordAgentUse } from '../lib/agent-use-telemetry.js';
import { recordStarUse } from '../lib/star-use.js';
import { recordFunnelStage } from '../lib/usage-telemetry.js';
import { markHookContext } from '../lib/hook-context.js';
import { isAlignSetUp } from '../lib/setup-state.js';
import { dedupScope, markSurfaced, recentlySurfaced } from '../lib/advisory-dedup.js';
import {
  adjudicationExistsFor,
  adjudicationPayloadPath,
  blockableVerdictFor,
  contentHashOf,
  inFlightAdjudications,
  markVerdictsPickedUp,
  MAX_CONCURRENT_ADJUDICATIONS,
  PENDING_TTL_MS,
  recordVerdict,
  releaseAdjudication,
  reserveAdjudication,
  unseenVerdictsFor,
  type VerdictConflict,
  type VerdictKey,
  verdictScope,
} from '../lib/advisory-verdict.js';
import { CHECK_DEPTHS, type CheckDepth } from '../lib/check-depth.js';
import { gitHead, lastCheckFor, writeLastCheck } from '../lib/curation/last-check.js';
import { quote } from '../lib/curation/text.js';
import { detectDeterministicHits, ratifiedDeterministicRules, ruleDenyReason } from '../lib/inline-rules.js';
import { dependencyIntentQuery } from '../lib/agent/dependency-intent.js';
import { structureIntentQuery } from '../lib/agent/structure-intent.js';
import { redactSecrets } from '../lib/share/secret-scan.js';
import { addedLinesDiff, judgeWithSecretCheck, SECRET_PRECHECK_ID, secretDenyReason, secretHitsInDiff } from '../lib/secret-precheck.js';
import { decisionLinkFor } from '../lib/decision-links.js';
import { askOf, clashConflicts, markRefused, notCheckedLine, ownerRefused, REFUSED } from '../lib/check-word.js';
import { isoDay, isoInstant } from '../lib/decision-render.js';
import type { ChangeSource } from '../lib/co-change-check.js';
import type { CoChangeViolation } from '../lib/co-change.js';
import type { FileDecision } from '../lib/decisions-file.js';
import { intentLine } from '../lib/edit-intent-line.js';
import { isWeak } from '../lib/ask-listing.js';
import { mayRefuse } from '../lib/conflict-severity.js';
import { importedHead, staleGraphLine } from '../lib/import-head.js';
import { runLocalRefresh, startLocalRefresh } from '../lib/local-refresh.js';
import { conflictBullet, deferredEligible, deferredEnabled, earlierVerdictNote } from '../lib/hook-deferred.js';
import { hostedProviderConfigured, localModelReachable, onlyModelsOnThisMachine } from '../lib/local-llm.js';
import { dropAlignOwnEdits } from '../lib/align-own-edits.js';
import { writeStdoutFully } from '../lib/write-stdout.js';

// The hook budget on EVERY host is <=10s (Claude Code HOOK_TIMEOUT_SECONDS, and the 10s
// execFile timeout in the pi and OpenCode shims). Adjudication measured ~11s whenever
// retrieval returns anything, so the old synchronous check timed out on exactly the edits it
// existed for and printed nothing. Retrieval alone measured 0.4-2.4s, which fits.
const RETRIEVAL_TIMEOUT_MS = 2500;
/** The stale-graph count is started beside retrieval; past this extra wait it is dropped, never waited on. */
const STALE_CHECK_GRACE_MS = 200;

// The hook asks for a verdict AFTER retrieval, and the whole hook answers by this deadline,
// measured from when it started. Not 10s: the host's budget also has to cover node start-up,
// the stdin read and the exit, and a hook killed at the host limit prints nothing at all,
// which is worse than a titles-only answer. A verdict that does not fit degrades to
// the titles with a line saying so (see buildRelatedOutput).
const VERDICT_DEADLINE_MS = 7000;
// A host whose hook timeout allows more than the default can say so. The variable moves the verdict deadline and nothing else: it does not
// move the host's timeout, which is set where the hook is registered (the Codex plugin ships 10 seconds). A deadline at or past that timeout
// gets the hook killed with nothing printed, which is worse than UNVERIFIED, so set the two together. Anything that is not a whole number
// of milliseconds from 1000 to 60000 is ignored and the default stays: this runs on every edit and must not throw.
const VERDICT_DEADLINE_ENV = 'ALIGN_HOOK_VERDICT_DEADLINE_MS';
const MIN_VERDICT_DEADLINE_MS = 1000;
const MAX_VERDICT_DEADLINE_MS = 60_000;

function verdictDeadlineMs(): number {
  const raw = process.env[VERDICT_DEADLINE_ENV];
  if (raw === undefined || raw === '') return VERDICT_DEADLINE_MS;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (Number.isInteger(n) && n >= MIN_VERDICT_DEADLINE_MS && n <= MAX_VERDICT_DEADLINE_MS) return n;
  process.stderr.write(
    `align: ${VERDICT_DEADLINE_ENV}=${JSON.stringify(raw)} is not a whole number of milliseconds from ${MIN_VERDICT_DEADLINE_MS} to ${MAX_VERDICT_DEADLINE_MS}, so the default ${VERDICT_DEADLINE_MS} is used.\n`,
  );
  return VERDICT_DEADLINE_MS;
}
// Below this there is no point opening an adjudication request: only a cached or
// deterministic answer returns that fast, and retrieval has already used the time.
const MIN_VERDICT_WINDOW_MS = 500;

// Exit codes. `unknown` gets its own code rather than reusing 1: "we found
// a conflict" and "we could not look" call for different responses, and a caller that
// only tests for non-zero still treats both as a failure.
const EXIT_CONFLICT = 1;
const EXIT_UNKNOWN = 2;

function isCheckDepth(v: string): v is CheckDepth {
  return (CHECK_DEPTHS as readonly string[]).includes(v);
}

/**
 * CI identity for the check, env-supplied by the align-check action:
 * ALIGN_PLATFORM ('github-actions'), ALIGN_SUBJECT_KEY ('github:acme/repo#12'),
 * ALIGN_HEAD_SHA (the PR HEAD sha - GITHUB_SHA is the merge commit, so the action reads
 * the event payload). Environment rather than argv, deliberately: a new flag against an
 * older pinned CLI exits 1 with no JSON, decide.sh reads that as incomplete, and a
 * required gate freezes every merge - env vars an older CLI ignores decouple the action
 * bump from the CLI publish.
 *
 * Validation is fail-soft: the gateway 400s the whole check on a malformed head_sha
 * (^[0-9a-f]{7,64}$) or an oversized subject_key, and a broken attribution field must
 * cost the attribution, never the verdict. The platform gets the same treatment for a
 * different reason: it is the one field that becomes an HTTP header, and undici throws at
 * Request construction on a newline or any char above U+00FF - a throw the transport layer
 * rewrites into "Cannot reach gateway", losing the whole verdict to an attribution field.
 */
export function ciIdentityFromEnv(
  env: Record<string, string | undefined>,
): { platform?: string; subjectKey?: string; headSha?: string } {
  const platform = env['ALIGN_PLATFORM']?.trim();
  const subjectKey = env['ALIGN_SUBJECT_KEY']?.trim().slice(0, 200);
  const sha = env['ALIGN_HEAD_SHA']?.trim().toLowerCase();
  return {
    ...(platform && /^[\x21-\x7E]+$/.test(platform) ? { platform } : {}),
    ...(subjectKey ? { subjectKey } : {}),
    ...(sha && /^[0-9a-f]{7,64}$/.test(sha) ? { headSha: sha } : {}),
  };
}

export function registerCheckCommand(program: Command): void {
  program
    .command('check')
    .description('Check current changes against the decision graph (exit 1 = a conflict that refuses; a model-only verdict is a question and exits 0)')
    // `align review` is the SAME command. David Boulderstone asked for a way to ask Align
    // whether a PR is aligned with past decisions, while holding a CLI that already did it:
    // the capability was never missing, the front door was. `check` reads as "my working
    // tree right now"; `review` is the verb people reach for when they open a PR.
    .alias('review')
    .option('--env <env>', 'Environment')
    .option('--all', 'Check full HEAD diff, not just staged changes')
    .option('--hook', 'Pre-commit mode: silent on no context, only fail on critical conflicts')
    .option('--advisory', 'Agent hook mode: always exit 0, emit related (unadjudicated) decisions in the host agent\'s hook output shape. Detects pre vs post from the hook payload on stdin')
    .option('--format <format>', 'Advisory output shape for the host agent: claude (default), codex, cursor, copilot, gemini, pi, opencode, or text', 'claude')
    .option('--tool-call <app>', 'Agent hook mode for MCP tool calls: ask Align about the call on stdin, and answer in that app\'s hook output shape. Always exits 0. Installed by `align mcp --check-tool-calls`')
    .addOption(new Option('--tool-call-host <host>', 'internal: the only Align host this hook may ask').hideHelp())
    .addOption(new Option('--tool-call-company <id>', 'internal: the only company this hook may ask for').hideHelp())
    .addOption(new Option('--tool-calls-missed', 'internal: tell Align about calls that went ahead while it gave no answer').hideHelp())
    .option('--block-on-critical', 'Advisory hook: adjudicate each proposed change in the background, and deny a RETRY of a change already judged a critical conflict (same tool, file and text - anything else proceeds). Opt-in on purpose - in local mode adjudication calls your own AI provider, once per edit. Without it the hook still checks in the background by default (ALIGN_HOOK_DEFERRED=off turns that off) and only shows the result, never denies')
    .addOption(
      // The deferred adjudicator's entry point. Hidden: it is spawned by the advisory hook
      // with a payload file, never typed by a person.
      new Option('--adjudicate-deferred <file>', 'internal: run a deferred adjudication from a payload file').hideHelp(),
    )
    .addOption(
      // The background refresh the advisory hook starts in a local graph (local-refresh.ts). Hidden for the same reason.
      new Option('--refresh-local', 'internal: bring the local graph up to date with the commits since its last import').hideHelp(),
    )
    .option('--ci', 'CI mode: JSON output to stdout for GitHub Actions')
    .option('--json', 'Same output and exit codes as --ci: one JSON document on stdout')
    .option('--title <text>', 'The decision being proposed, in words (e.g. the PR title). Without it the gateway adjudicates on the first 200 characters of the diff, which is a file header and a few + lines')
    .option('--base <ref>', 'Diff against the merge base with <ref> (e.g. origin/main). Required in CI: a clean checkout has no staged or unstaged changes, so without it there is nothing to check and the command passes without looking')
    .option('--decisions-file <file>', 'Judge the change against the decisions in this file (e.g. DECISIONS.md, written by `align up --out`) instead of a graph, with your own provider key (OPENAI_API_KEY, ANTHROPIC_API_KEY, ...). No account, no graph. A file that is unreadable or holds no decisions is exit 2, never a pass')
    .option('--depth <depth>', `How deep an answer to request: ${CHECK_DEPTHS.join(', ')} - related is retrieval only, full (the gateway default) adjudicates behind its similarity cost gate, exhaustive adjudicates whatever was retrieved (for strict CI gates whose fail-on treats unknown as failure). Ignored in --advisory mode, which sets its own: retrieval, then one full check inside the hook's time budget`)
    .option('--resolve <resolution>', 'Record resolution for a conflict: <decision_id>:<type> where type is honored|overridden|context_changed')
    .action(async (opts: { env: EnvName; all: boolean; hook: boolean; advisory: boolean; blockOnCritical: boolean; adjudicateDeferred?: string; refreshLocal?: boolean; toolCall?: string; toolCallHost?: string; toolCallCompany?: string; toolCallsMissed?: boolean; format?: AdvisoryFormat; ci: boolean; json?: boolean; base?: string; title?: string; depth?: string; resolve?: string; decisionsFile?: string }) => {
      // `--json` is the machine contract `--ci` already is - same document, same exit
      // codes (1 conflict, 2 unknown). One flag in the rest of this function, not two.
      if (opts.toolCall !== undefined || opts.toolCallsMissed) {
        markHookContext();
        const { runToolCallHook, sendMissedToolCalls } = await import('./tool-call.js');
        await (opts.toolCallsMissed ? sendMissedToolCalls(opts.env) : runToolCallHook(opts.toolCall!, opts.env, { ...(opts.toolCallHost ? { host: opts.toolCallHost } : {}), ...(opts.toolCallCompany ? { company: opts.toolCallCompany } : {}) }));
        return;
      }
      if (opts.json) opts.ci = true;
      // `--hook`, `--advisory` and `--refresh-local` are the ways this command runs as a hook
      // (or a hook's detached child). Marked once, here, before any work: the funnel emitter
      // refuses to send and the native embedding pipeline stays offline if its cache is absent.
      if (opts.hook || opts.advisory || opts.refreshLocal) markHookContext();
      // A typo'd depth must not silently become the gateway default: for a strict CI
      // caller that quiet fall-through would reintroduce the exact unadjudicated skip
      // --depth exhaustive exists to remove. Above the advisory early-return, so
      // the typo is loud on EVERY path. Narrowing by predicate rather than a cast, so
      // deleting this guard would take the typed value with it. EXIT_UNKNOWN on both
      // branches: exit 1 is the conflict code, and a usage error reported as "found a
      // conflict" is the fabricated finding decide.sh's header documents.
      if (opts.depth !== undefined && !isCheckDepth(opts.depth)) {
        const message = `Invalid --depth '${opts.depth}': expected one of ${CHECK_DEPTHS.join(', ')}`;
        if (opts.ci) {
          process.stdout.write(`${JSON.stringify({ status: 'error', reason: 'invalid_depth', message })}\n`);
        } else {
          console.error(chalk.red(message));
        }
        process.exit(EXIT_UNKNOWN);
      }
      const depth = opts.depth as CheckDepth | undefined;

      // --decisions-file: the decisions come from a committed file and the judge is the user's own provider,
      // so nothing below that needs a graph, a hook payload or a gateway applies. Read BEFORE the diff, so a bad
      // file fails the check even on a PR with no changes. Every way this cannot run is EXIT_UNKNOWN: a gate
      // that did not look must not read as one that found nothing.
      let fileDecisions: FileDecision[] | null = null;
      if (opts.decisionsFile !== undefined) {
        const couldNotRun = (reason: string, message: string): never => {
          if (opts.ci) {
            process.stdout.write(`${JSON.stringify({ status: 'unknown', reason, message })}\n`);
          } else {
            console.error(chalk.red(message));
          }
          return process.exit(EXIT_UNKNOWN);
        };
        const clash = opts.hook ? '--hook' : opts.advisory ? '--advisory' : opts.resolve ? '--resolve' : opts.adjudicateDeferred ? '--adjudicate-deferred' : opts.refreshLocal ? '--refresh-local' : null;
        if (clash) couldNotRun('invalid_combination', `${clash} cannot be combined with --decisions-file: a decisions file has no hook, advisory or resolution path.`);
        const { readDecisionsFile, DecisionsFileError } = await import('../lib/decisions-file.js');
        try {
          fileDecisions = readDecisionsFile(opts.decisionsFile);
        } catch (err) {
          if (err instanceof DecisionsFileError) couldNotRun(err.reason, err.message);
          couldNotRun('decisions_file_unreadable', `Could not read the decisions file ${opts.decisionsFile}: ${(err as Error).message}`);
        }
      }

      // The spawned adjudicator. Dispatched before advisory: it is the child the
      // advisory hook launched, doing the slow full check after the hook window closed.
      if (opts.adjudicateDeferred) {
        await runDeferredAdjudication(String(opts.adjudicateDeferred), opts.env);
        return;
      }

      // The spawned refresh. Exits 0 whatever happens: nothing reads its code, and its stdio goes nowhere.
      if (opts.refreshLocal) {
        try { await runLocalRefresh(); } catch { /* the record stays where it was, so the graph is still reported behind */ }
        process.exit(0);
      }

      // Advisory mode is the deterministic auto-alignment path:
      // non-blocking, fail-open, machine-readable. It owns the whole flow, never
      // touching the human-facing spinner/console output below.
      if (opts.advisory) {
        await runAdvisory(opts.env, { blockOnCritical: opts.blockOnCritical, format: opts.format });
        return;
      }


      if (!await isGitRepo()) {
        const message = 'Not in a git repository';
        // Exit 1 is the conflict code, and this is a "could not run". In --ci the old
        // spelling also suppressed the message, so a machine got exit 1 and an empty
        // stdout - "could not look" wearing the costume of "found something", which is
        // the confusion EXIT_UNKNOWN exists to remove.
        if (opts.ci) {
          process.stdout.write(`${JSON.stringify({ status: 'error', message })}\n`);
          process.exit(EXIT_UNKNOWN);
        }
        console.error(chalk.red(message));
        process.exit(1);
      }

      // .alignrc was read here for { defaultEnv } and nothing anywhere wrote or documented it -
      // a third env-selection mechanism next to ALIGN_ENV and `align env set`, applying to this
      // one command, with an unguarded JSON.parse. Dropped.
      const envName: EnvName = resolveEnv(opts.env, { preferLocalEmbedded: true });

      const config = createConfigStore();
      // Not for --decisions-file: building it opens the local database in local mode, and a file check needs no graph.
      let client!: ReturnType<typeof createGatewayClient>;
      if (!fileDecisions) client = createGatewayClient(config.getEnvironment(envName));

      let diff: string;
      let autoBase: string | null = null;
      // Where the file list for a co-change rule comes from: the same source the diff came from.
      let changeSource: ChangeSource = opts.base ? { kind: 'base', ref: opts.base } : { kind: 'staged' };
      if (opts.base) {
        // An unresolvable base (a typo, a shallow clone with no history, a deleted branch)
        // must NOT fall through to the empty-diff path below: "I could not look" and "there
        // was nothing to look at" are the same green from the outside, which is the exact
        // silent pass this option exists to remove.
        try {
          diff = await getBaseDiff(opts.base);
        } catch (err) {
          const message = `Could not diff against '${opts.base}': ${(err as Error).message}`;
          if (opts.ci) {
            process.stdout.write(`${JSON.stringify({ status: 'unknown', reason: 'bad_base_ref', message })}\n`);
          } else {
            console.error(chalk.red(message));
          }
          process.exit(EXIT_UNKNOWN);
        }
      } else {
        diff = await getStagedDiff();
        const useHead = !diff.trim() || opts.all;
        if (useHead) {
          diff = await getHeadDiff();
          changeSource = { kind: 'head' };
        }

        // Nothing staged and nothing uncommitted. Until now that printed "No changes to check"
        // and exited 0 - on a CLEAN branch with commits, which is the normal state when you
        // open a PR. A gate that examined nothing, reporting success, and `--base` only ever
        // rescued the people who already knew to pass it.
        //
        // So fall back to the branch's own diff against its base. This fires ONLY where the
        // command was about to find nothing, so it cannot change any case that checks
        // something today - it can only turn a false green into a real check.
        //
        // Not in --ci: there `--base` is documented as required precisely so a missing flag
        // fails loudly instead of being quietly papered over by a guess.
        // NOT in --hook. Copilot, #309: a pre-commit hook is documented as silent when there
        // is no context (docs/check.md), and this fallback would make it check every commit on
        // the branch - emitting output, and able to fail the commit on an unrelated historical
        // conflict the author is not touching. Nor in --ci, where --base is required precisely
        // so a missing flag fails loudly instead of being papered over by a guess.
        if (!diff.trim() && !opts.ci && !opts.hook) {
          const detected = pickBaseRef(await listBranchNames());
          if (detected) {
            const branchDiff = await getBaseDiff(detected).catch(() => '');
            if (branchDiff.trim()) {
              diff = branchDiff;
              autoBase = detected;
              changeSource = { kind: 'base', ref: detected };
            }
          }
        }
      }

      if (autoBase && !opts.hook) {
        console.log(chalk.dim(`No staged or uncommitted changes - reviewing this branch against ${autoBase}.`));
      }

      // Setup's edits to the agent files are Align's, not the person's change (align-own-edits.ts).
      // Not in --ci, where the change may be someone else's: nothing is skipped there.
      const own = opts.ci ? { diff, dropped: [] } : await dropAlignOwnEdits(diff, changeSource);
      diff = own.diff;
      if (own.dropped.length > 0 && !opts.hook) console.log(chalk.dim(`Not checked, Align's own setup edits: ${own.dropped.join(', ')}`));

      if (!diff.trim()) {
        if (!opts.hook && !opts.ci) console.log(chalk.dim('No changes to check.'));
        process.exit(0);
      }

      const branch = await getCurrentBranch().catch(() => '');
      // One options object for both paths below, so the CI request and the interactive
      // request cannot silently diverge field by field.
      const checkOpts = { title: opts.title, depth, ...ciIdentityFromEnv(process.env) };

      // Co-change rules ("a PR touching X must also touch Y") are a question about which files changed,
      // so they are computed here from the file list and need no model. Not in --hook: that runs on one
      // commit, and a same-PR rule cannot be judged from one commit of a PR.
      let violations: CoChangeViolation[] = [];
      if (!opts.hook && !fileDecisions) {
        const envConfig = config.getEnvironment(envName);
        if (envConfig.mode === 'local-embedded') {
          try {
            violations = await (await import('../lib/co-change-check.js')).coChangeViolations(envConfig, changeSource, own.dropped);
          } catch (err) {
            const message = `Could not evaluate co-change rules: ${(err as Error).message}`;
            if (opts.ci) {
              process.stdout.write(`${JSON.stringify({ status: 'unknown', reason: 'co_change_unavailable', message })}\n`);
            } else {
              console.error(chalk.red(message));
            }
            process.exit(EXIT_UNKNOWN);
          }
        }
      }
      // A visible count while the judge works ("2/5 rules"): a local model can take minutes, and a silent spinner reads as hung.
      const progress: { show?: (done: number, total: number) => void } = {};
      const onProgress = (done: number, total: number) => progress.show?.(done, total);
      const judgeDecisions = async (): Promise<AlignmentResult> => {
        if (fileDecisions) {
          return (await import('../lib/decisions-file-check.js')).judgeAgainstDecisionsFile(diff, fileDecisions, { title: opts.title, file: opts.decisionsFile! }, { onProgress });
        }
        const call = () => client.checkAlignment(diff, branch, { ...checkOpts, onProgress });
        return violations.length === 0 ? call() : (await import('../lib/co-change-check.js')).judgeWithCoChange(call, violations);
      };
      // A secret shape in the added lines is a finding whatever retrieval surfaced, so it wraps every judge.
      const judge = (): Promise<AlignmentResult> => judgeWithSecretCheck(judgeDecisions, diff);

      if (opts.ci) {
        try {
          const result = await judge();
          // LM: stdout is the machine contract (notes ride in the JSON); a person reading the CI log sees them on stderr.
          for (const note of result.notes ?? []) process.stderr.write(`${note}\n`);
          await writeStdoutFully(`${JSON.stringify(result)}\n`);
          const ask = askOf(result);
          const notChecked = notCheckedLine(result);
          if (ask) process.stderr.write(`Ask: ${ask.text}\n`);
          else if (notChecked) process.stderr.write(`${notChecked}\n`);
          if (ownerRefused(result)) process.stderr.write(`${REFUSED}\n`);
          // only a conflict that may refuse fails the check; a model's verdict is a question for the owner (exit 0).
          if (result.status === 'conflicting' && (result.conflicts ?? []).some(mayRefuse)) process.exit(EXIT_CONFLICT);
          // CI is where a silent green costs the most: a check that could not run
          // must not be indistinguishable from a check that found nothing.
          // `retrieved` joins `unknown` here: decisions came back unadjudicated, so nothing
          // was verified and a 0 would read as a clean check.
          process.exit(
            result.status === 'unknown' || result.status === 'retrieved' ? EXIT_UNKNOWN : 0,
          );
        } catch (err) {
          // EXIT_UNKNOWN, not 0: the check request failed (network/auth/etc.), so nothing was verified, and
          // the two lines above exist to keep that distinguishable from a clean check.
          // Exiting 0 here made an outage (or auth failure) a silent green for any runner following the
          // documented exit-code contract. The status stays `error` rather than `unknown` - `unknown` is
          // the graph deliberately declining to classify, while this is an execution/transport failure.
          process.stdout.write(`${JSON.stringify({ status: 'error', message: (err as Error).message })  }\n`);
          process.exit(EXIT_UNKNOWN);
        }
      }

      const spinner = ora('Checking alignment...').start();
      progress.show = (done, total) => { spinner.text = `Checking ${total} written rule${total === 1 ? '' : 's'} ... ${done}/${total}`; };
      try {
        const result = await judge();
        spinner.stop();
        // LM: what this person's marks did to the result, and the file set `align mark check` defaults to.
        for (const note of result.notes ?? []) console.log(chalk.dim(`  ${note}`));
        if (!opts.hook) writeLastCheck(lastCheckFor(diff, result, undefined, undefined, await gitHead()));

        const ask = askOf(result);
        const printAsk = (): void => {
          if (!ask) return;
          console.log(chalk.yellow(`\n  Ask: ${ask.text}\n`));
          if (ask.refused) console.log(chalk.yellow(`  ${REFUSED}\n`));
        };

        if (result.status === 'aligned') {
          const notChecked = notCheckedLine(result);
          // One model's "no conflict" is not "aligned": say which model, and that it is not proof.
          if (ask) printAsk();
          else if (notChecked) console.log(chalk.yellow(`\n  ${notChecked}\n`));
          else console.log(result.judge ? `\n  ${result.message}\n` : chalk.green('\n  Aligned with decision graph.\n'));
          const mark = ask || notChecked ? chalk.yellow('?') : result.judge ? chalk.dim('-') : chalk.green('+');
          // The rules that ask come first, so the three shown include them.
          const asking = new Set(ask?.clashes.map((c) => c.decision_id));
          const listed = [...result.relevant_decisions].sort((a, b) => Number(asking.has(b.id)) - Number(asking.has(a.id)));
          for (const d of listed.slice(0, 3)) {
            console.log(`  ${mark} ${chalk.bold(d.title)}${d.successor ? chalk.yellow(` (superseded by ${quote(d.successor.title)})`) : ''}`);
            if (d.summary) {
              const snippet = d.summary.slice(0, 120).replace(/\n/g, ' ');
              console.log(chalk.dim(`    "${snippet}${d.summary.length > 120 ? '...' : ''}"`));
            }
            const link = decisionLinkFor(d);
            if (link) console.log(chalk.dim(`    ${link}`));
            console.log('');
          }
        } else if (result.status === 'conflicting' || result.status === 'question') {
          const conflicts = result.conflicts ?? [];
          // a model's verdict is a question for the decision's owner, never a refusal. Said as such, in yellow, and
          // never as CRITICAL: only a program-found conflict against a ratified rule may fail this check.
          const refusing = conflicts.some(mayRefuse);
          // An owner who was asked and did not say yes: it is then not "just advice".
          const refusedByOwner = ownerRefused(result);
          const advice = refusedByOwner ? '' : ". A model's verdict is advice, not a refusal";
          console.log(refusing
            ? chalk.red(`\n  ${conflicts.length} conflict${conflicts.length > 1 ? 's' : ''} with your decision graph:\n`)
            : chalk.yellow(`\n  ${conflicts.length} question${conflicts.length > 1 ? 's' : ''} for the owner of your decision graph${advice}:\n`));
          if (refusedByOwner) console.log(chalk.yellow(`  ${REFUSED}\n`));
          for (const c of conflicts) {
            const badge = !mayRefuse(c)
              ? chalk.bgYellow.black(' QUESTION ')
              : c.severity === 'critical'
                ? chalk.bgRed.white(' CRITICAL ')
                : chalk.bgYellow.black(' WARNING  ');
            console.log(`  ${badge}  ${chalk.bold(c.title)}`);
            if (c.summary) {
              const snippet = c.summary.slice(0, 160).replace(/\n/g, ' ');
              console.log(chalk.dim(`           "${snippet}${c.summary.length > 160 ? '...' : ''}"`));
            }
            if (c.reason && c.reason !== 'Conflicts with an existing team decision') {
              console.log(`           ${chalk.yellow(c.reason)}`);
            }
            const link = decisionLinkFor(c);
            if (link) console.log(chalk.dim(`           ${link}`));
            console.log('');
          }
          if (opts.resolve && opts.resolve.startsWith(SECRET_PRECHECK_ID)) {
            console.log(chalk.dim('  (A secret finding is not a decision, so there is nothing to resolve. Remove the secret, or add an align:allow-secret marker if it is deliberate.)'));
          } else if (opts.resolve) {
            const colonIdx = opts.resolve.indexOf(':');
            const decisionId = colonIdx > 0 ? opts.resolve.slice(0, colonIdx) : opts.resolve;
            const resolutionType = colonIdx > 0 ? opts.resolve.slice(colonIdx + 1) : 'honored';
            try {
              await client.resolveConflict({
                decision_id: decisionId,
                resolution_type: resolutionType as 'honored' | 'overridden' | 'context_changed',
                context: `align check on branch ${branch}`,
              });
              console.log(chalk.green(`\n  Resolution recorded for ${decisionId} (${resolutionType})\n`));
            } catch {
              console.log(chalk.dim('  (Could not record resolution - continuing)'));
            }
          }
          const hasCritical = conflicts.some(c => c.severity === 'critical' && mayRefuse(c));
          if (opts.hook && !hasCritical) process.exit(0);
          process.exit(refusing ? EXIT_CONFLICT : 0);
        } else if (result.status === 'unknown') {
          // The check did not run. Never a green header, and never the
          // "no related decisions" line - the decisions may well be there, we just
          // could not classify them. Show them so the human can review by hand.
          printAsk();
          console.log(chalk.yellow('\n  Could not check this change against your decision graph.\n'));
          console.log(chalk.dim(`  ${result.message}\n`));
          for (const d of result.relevant_decisions.slice(0, 3)) {
            console.log(`  ${chalk.yellow('?')} ${chalk.bold(d.title)}`);
            if (d.summary) {
              const snippet = d.summary.slice(0, 120).replace(/\n/g, ' ');
              console.log(chalk.dim(`    "${snippet}${d.summary.length > 120 ? '...' : ''}"`));
            }
            const link = decisionLinkFor(d);
            if (link) console.log(chalk.dim(`    ${link}`));
            console.log('');
          }
          // Pre-commit hook mode stays non-blocking (its contract is "only fail on
          // critical conflicts"): a user with no LLM key would otherwise have every
          // commit rejected and would just uninstall the hook. It is no longer
          // SILENT, though - the lines above still print.
          if (opts.hook) process.exit(0);
          process.exit(EXIT_UNKNOWN);
        } else if (result.status === 'retrieved') {
          // Retrieval without adjudication, the third member of the family this file's fail-closed
          // comments are about: not a pass, and emphatically not "nothing found", because
          // relevant_decisions is populated. Only the advisory hook asks for it today, and it
          // reads relevant_decisions rather than status - so this branch exists so that adding
          // `depth` to either call above cannot silently render decisions as an empty graph.
          if (!opts.hook) {
            console.log(
              chalk.yellow(
                `\n  ${result.relevant_decisions.length} related decision(s) retrieved but NOT adjudicated - review them by hand.\n`,
              ),
            );
            for (const d of result.relevant_decisions) console.log(chalk.dim(`  - ${d.title}`));
          }
          if (opts.hook) process.exit(0);
          process.exit(EXIT_UNKNOWN);
        } else {
          // LM: when marks are part of the answer, say what they did instead of "found nothing".
          if (!opts.hook) console.log(chalk.dim(`\n  ${result.notes?.length ? result.message : 'No related decisions found in your graph.'}\n`));
        }
      } catch (err) {
        spinner.fail(chalk.red((err as Error).message));
        // Hook mode: never block commits if Align is unreachable
        if (!opts.hook) process.exit(1);
      }
    });
}

// Advisory (Claude Code hook) mode. Contract: ALWAYS exit 0 (never error out an
// edit), and when retrieval finds related decisions print the hook JSON so they land
// in the agent's context. One entrypoint serves both hook events, detected from the
// payload Claude Code pipes on stdin:
//   - PreToolUse  -> check the PROPOSED edit before it is written
//   - PostToolUse -> check the landed working-tree diff; also the path for
//     a manual `align check --advisory` run with no piped payload.
// Anything else (no repo, no diff, gateway down/slow, aligned) stays silent.
// Fail-open is the whole point - a hook that blocks or errors on every edit gets disabled.
async function runAdvisory(env: EnvName, opts: { blockOnCritical?: boolean; format?: AdvisoryFormat } = {}): Promise<void> {
  const startedAt = Date.now();
  let openClient: { close?: () => void } | undefined;
  const closeOpenClient = (): void => {
    process.removeListener('exit', closeOpenClient);
    const c = openClient;
    openClient = undefined;
    try {
      if (typeof c?.close === 'function') c.close();
    } catch {
      // Ignore cleanup failures.
    }
  };
  process.once('exit', closeOpenClient);
  try {
    const payload = await readHookPayload();
    const pre = payload?.hook_event_name === 'PreToolUse';

    // A USER-level hook does not run in the project (Cursor documents that user-level hook
    // scripts run from ~/.cursor/), and everything below - the post-edit git diff, the
    // dedup store, the verdict store - keys on process.cwd(). Move to the workspace the
    // host named before touching any of them. Fail-open: a cwd that does not exist is left
    // alone and the check proceeds wherever it was started.
    if (payload?.cwd && existsSync(payload.cwd)) {
      try {
        process.chdir(payload.cwd);
      } catch {
        // Stay put.
      }
    }

    // Never set up (no ~/.align, no project .align, no ALIGN_ENV): say nothing and write nothing.
    // Set up but unable to check is a different case and keeps its UNVERIFIED notice below.
    if (!isAlignSetUp(process.cwd())) process.exit(0);

    let text: string;
    let context: string;
    let targetPaths: string[] = [];
    let preCwdCommonDir: string | null | undefined;
    if (pre) {
      text = proposedChangeText(payload?.tool_input);
      if (!text.trim()) process.exit(0);
      context = payload?.tool_input?.file_path ?? '';
      // A multi-file apply_patch or edits[] batch: filter every target path to files inside the
      // qualifying repo and not untracked-gitignored so a leading README, scratch file, or
      // ignored artifact does not hide source edits that follow (#768 review).
      const rawTargets = inputTargetPaths(payload?.tool_input);
      if (!context && rawTargets.length === 1 && payload?.tool_input) {
        context = payload.tool_input.file_path = rawTargets[0]!;
      } else if (rawTargets.length > 1) {
        preCwdCommonDir = await commonGitDir(realPathOf(process.cwd()));
        let anchorCommonDir: string | null = preCwdCommonDir === MOCK_COMMON_GIT_DIR ? null : preCwdCommonDir;
        targetPaths = await qualifyingPaths(rawTargets, async (p) => {
          const b = await resolveAdvisoryRepo(p, preCwdCommonDir);
          if (!b) return false;
          if (anchorCommonDir !== null && b.commonDir !== anchorCommonDir) return false;
          if (await isUntrackedGitignored(p)) return false;
          if (anchorCommonDir === null) anchorCommonDir = b.commonDir;
          return true;
        });
        if (targetPaths.length && payload?.tool_input) {
          context = payload.tool_input.file_path = intentPathOf(targetPaths) ?? targetPaths[0]!;
        }
      }
    } else {
      if (!(await isGitRepo())) process.exit(0);
      text = await getHeadDiff();
      if (!text.trim()) process.exit(0);
      context = await getCurrentBranch().catch(() => '');
    }

    const envName: EnvName = resolveEnv(env, { preferLocalEmbedded: true });
    const config = createConfigStore();

    const format = opts.format ?? 'claude';
    const renderOpts: AdvisoryRenderOpts = { pre, format, blockOnCritical: opts.blockOnCritical ?? false, localScores: false };
    // One content-free event per real check (the class of the answer, nothing else), awaited under a
    // short cap right before the exit so the request is not killed by it. Rate-limited per tool inside
    // recordAgentUse, so most runs pay a config read and no network. Never throws.
    const countUse = async (verdict: AgentUse['verdict']): Promise<void> => {
      try {
        const hookEnv = config.getEnvironment(envName);
        // The daily "active today" count, which does not wait for the notice (an install used only
        // through its agent never prints it). Offered with the per-check event, in parallel so the
        // hook waits for one cap, not two; recordFunnelStage keeps it to once a UTC day and never throws.
        await Promise.all([
          recordAgentUse(hookEnv, { via: 'hook', tool: 'check_advisory', verdict }, { capMs: HOOK_TELEMETRY_CAP_MS }),
          recordFunnelStage(hookEnv, 'agent_active', 'check', undefined, { capMs: HOOK_TELEMETRY_CAP_MS }),
        ]);
      } catch {
        // Telemetry must never fail or delay an edit.
      }
    };
    // Verdicts that finished after an earlier edit's window, picked up below and carried in the output of whichever
    // answer goes out. Empty until then, so a deny that comes first (secret, rule, a retry's verdict) consumes none.
    let earlierShown: VerdictKey[] = [];
    // An inline verdict stored for a --block-on-critical retry, once it is in the output of this call.
    let inlineShown: VerdictKey | null = null;
    // Whose verdicts these are (verdictScope). Set with the environment's sign-in, before any verdict is read or written.
    let scope: string = envName;
    // A host with no channel for this event (Gemini's BeforeTool, Cursor's and Copilot's pre-edit hooks) gets nothing,
    // and then nothing is spent: a verdict is marked shown only once it was written out, so the next call still has it.
    const emit = (output: unknown | null): void => {
      if (output !== null) {
        process.stdout.write(`${format === 'text' ? output : JSON.stringify(output)}\n`);
        const shown = [...(renderOpts.earlierVerdict ? earlierShown : []), ...(inlineShown ? [inlineShown] : [])];
        if (shown.length) markVerdictsPickedUp(process.cwd(), scope, shown);
      }
    };

    // A known secret shape in the proposed text stops the FIRST attempt: computed from the text alone, so it needs
    // no network, no model, no ratified rule and works in local mode. Kind and file only, never the value. PRE only
    // (a landed edit cannot be refused). The deny is computed inside try, and acted on outside it: a failure of the
    // scan itself must never block an edit. ALIGN_RULES_ACK=1 is the same break glass as the rule deny below, and
    // `align:allow-secret` on the line marks a deliberate fixture.
    // NOTE: inline-rules.ts keeps its own SECRET_FORMATS list for the ratified-rule path. The two lists overlap and can
    // drift; they are left separate because that one is gated on a ratified rule and this one is not.
    if (pre && process.env.ALIGN_RULES_ACK !== '1') {
      let secretDenial: unknown | null = null;
      try {
        const found = secretHitsInDiff(addedLinesDiff(context || 'edit', text));
        if (found.length) secretDenial = renderForHost(secretDenyReason(found), renderOpts, true);
      } catch {
        // Fail open.
      }
      if (secretDenial !== null) {
        emit(secretDenial);
        process.exit(0);
      }
    }

    // Repo boundary: below secret scanning so secrets are still blocked everywhere, and above
    // starter rules, verdicts, gitignore and retrieval so edits outside any git repo (or in a
    // sibling repo) never open the local graph, load embeddings, or hit the network. When a
    // user-level hook runs from a non-repo folder (such as ~/.cursor without payload.cwd) for a
    // file inside a git repo, anchor cwd to that repo's worktree root so scoping, blame, dedup
    // and verdict stores all target that repository instead of searching every repo.
    let repoCommonDir: string | null = null;
    if (pre) {
      const boundary = await resolveAdvisoryRepo(context, preCwdCommonDir);
      if (!boundary) process.exit(0);
      repoCommonDir = boundary.commonDir;
      if (boundary.anchorDir) {
        const prevCwd = process.cwd();
        const absTarget = context ? path.resolve(prevCwd, context) : '';
        const absTargets = targetPaths.map((p) => (path.isAbsolute(p) ? p : path.resolve(prevCwd, p)));
        const absEditPaths = Array.isArray(payload?.tool_input?.edits)
          ? payload.tool_input.edits.map((e) => (e?.file_path && !path.isAbsolute(e.file_path) ? path.resolve(prevCwd, e.file_path) : undefined))
          : undefined;
        try {
          process.chdir(boundary.anchorDir);
        } catch {
          process.exit(0);
        }
        if (context && !path.isAbsolute(context)) {
          context = path.relative(process.cwd(), absTarget);
          if (payload?.tool_input) payload.tool_input.file_path = context;
        }
        targetPaths = targetPaths.map((p, i) => (path.isAbsolute(p) ? p : path.relative(process.cwd(), absTargets[i]!)));
        if (absEditPaths && Array.isArray(payload?.tool_input?.edits)) {
          payload.tool_input.edits.forEach((e, i) => {
            if (absEditPaths[i]) e.file_path = path.relative(process.cwd(), absEditPaths[i]!);
          });
        }
      }
    } else {
      const here = await commonGitDir(realPathOf(process.cwd()));
      if (!here) process.exit(0);
      repoCommonDir = here === MOCK_COMMON_GIT_DIR ? null : here;
    }

    const envConfig = config.getEnvironment(envName);
    renderOpts.localScores = envConfig.mode === 'local-embedded';
    scope = verdictScope(envName, envConfig);
    const client = createGatewayClient(envConfig);
    openClient = client as { close?: () => void };

    // In local mode, a git repository that has never been added to Align (no decisions stamped
    // for it, no import-heads record, no active per-repo connector scope) stays quiet without
    // loading the embedding model or surfacing unrelated repo-NULL rows into it.
    if (envName === 'local') {
      const hasContext = (client as { hasRepoContext?: (o?: { commonGitDir?: string | null }) => Promise<boolean> }).hasRepoContext;
      if (typeof hasContext === 'function' && !(await hasContext.call(client, { commonGitDir: repoCommonDir }))) {
        closeOpenClient();
        process.exit(0);
      }
    }

    // A RATIFIED deterministic rule stops the FIRST attempt, inline. The pure
    // matcher runs first and costs nothing; the tenant's rules are fetched only when it hits,
    // so an ordinary edit pays no request. No ratified rule, an unreadable answer or local
    // mode (no starter rules) all fall through to the normal path: a deny rests on a person
    // having said "enforce this", never on a guess. Pre only - a landed edit cannot be refused.
    // Break glass: ALIGN_RULES_ACK=1 skips this check for the session. The deny says
    // "confirm with the user", and nothing else records that confirmation, so without a way
    // out an agent retrying identical text would be refused forever.
    // Deliberately NOT gated on --block-on-critical: that flag opts into blocking on a model's
    // guess; this denies only what a person ratified AND a computed match proves.
    if (pre && process.env.ALIGN_RULES_ACK !== '1') {
      const hits = detectDeterministicHits(text);
      if (hits.length) {
        let denial: unknown | null = null;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          // Local mode has no starter rules: skip without a misleading note.
          if (typeof client.getStarterRules !== 'function' || envName === 'local') throw new LocalSkip();
          const ratified = ratifiedDeterministicRules(
            await Promise.race([
              client.getStarterRules(),
              new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), RETRIEVAL_TIMEOUT_MS); }),
            ]),
          );
          const broken = hits.flatMap((h) => {
            const rule = ratified.get(h.ruleId);
            return rule ? [{ rule, kind: h.kind }] : [];
          });
          if (broken.length) denial = renderForHost(ruleDenyReason(broken), renderOpts, true);
        } catch (err) {
          if (!(err instanceof LocalSkip)) process.stderr.write('align: this edit matches a starter rule, but could not read your ratified rules, so it was not checked against them.\n');
        }
        clearTimeout(timer);
        if (denial !== null) {
          emit(denial);
          process.exit(0);
        }
      }
    }

    // A deferred verdict answers a RETRY before any retrieval runs. CHANGE
    // identity, not file identity and not text identity - only a proposal matching what the
    // background adjudicator actually judged is answered here, so an adjusted approach
    // hashes differently and goes through the normal path. This retry path is opt-in: without
    // `--block-on-critical` it does no lookup and denies nothing. The background check that FILLS the store
    // is also on by default now, but only in the cases worked out in hook-deferred.ts, and in a local graph never
    // against a hosted provider (the egress default #143 established, which this must not erode).
    const cwd = process.cwd();
    const identity = changeIdentityOf(payload);
    const filePath = identity.filePath;
    const contentHash = pre ? identityHashOf(identity) : null;
    if (opts.blockOnCritical && contentHash) {
      const verdict = blockableVerdictFor(cwd, scope, contentHash, filePath);
      if (verdict && verdict.conflicts.length) {
        // buildAdvisoryOutput decides blocking: deny only on pre + flag + a CRITICAL
        // conflict (its own tested contract). Warnings surface as context.
        const rendered = buildAdvisoryOutput(verdict.conflicts, renderOpts);
        // A null render means this host has no pre-edit channel for non-blocking context
        // (gemini's BeforeTool reads decision/reason and nothing else). Exiting here would
        // spend the verdict on silence AND skip retrieval, so fall through instead and let
        // the normal path deliver what that host can actually receive.
        if (rendered !== null) {
          // Record the decisions as surfaced, or the sibling PostToolUse hook repeats them
          // moments later - the duplication advisory-dedup exists to prevent.
          markSurfaced(dedupScope(cwd, payload?.session_id), verdict.conflicts.map((c) => c.decision_id).filter(Boolean));
          emit(rendered);
          // Shown now, so the next edit to this file does not repeat it as an "earlier" check. The verdict stays in the
          // store for the retry itself: marking it shown never touches blockableVerdictFor.
          markVerdictsPickedUp(cwd, scope, [verdict]);
          process.exit(0);
        }
      }
    }

    // Untracked gitignored files (build outputs, scratch scripts, local .env without secrets)
    // do not belong in commit history, so checking them against repo decisions only adds noise.
    // Below every deny above: a secret, a ratified rule or a stored critical verdict still stops the edit.
    if (pre && context && (await isUntrackedGitignored(context))) process.exit(0);

    // The deferred verdict is on by default: ALIGN_HOOK_DEFERRED=off turns off the background check and this pickup
    // together. Read once, because an unrecognised value says so on stderr and one line is enough.
    const deferredOn = deferredEnabled();
    // A check that did not fit an EARLIER edit's window may have finished since. Shown here as advice about that
    // earlier change, for the same file, from the one verdict store. Only the file is the key (the next edit is a
    // different change), so it can inform and never deny. After every deny above, so none of those consumes it.
    if (deferredOn && filePath) {
      // The hash of the change in front of the agent, so a verdict about this very change is not called an earlier one.
      const note = earlierVerdictNote(filePath, unseenVerdictsFor(cwd, scope, filePath), identityHashOf(identity));
      if (note) {
        renderOpts.earlierVerdict = note.text;
        earlierShown = note.shown;
      }
    }

    // Retrieval comes first and is what the hook always has to give: it is fast and it names
    // the subject. A verdict (`depth: 'full'`, adjudicated) is requested only AFTER retrieval
    // finds something, and only inside the deadline above - adjudication measures ~11s when it
    // has to call the model, so it often will not fit, and then the titles go out as before.
    // Runs beside retrieval, not before it: blame is local and bounded, so it adds nothing to the
    // hook's wall clock. PRE only - a landed edit has no "lines about to change".
    const writtenBy = pre
      ? lineWriterCheck(client, payload?.tool_input, cwd, targetPaths.length ? { paths: targetPaths } : undefined)
      : Promise.resolve({ wrote: [] as RelatedDecision[], couldNotLook: null });
    // How far the graph is behind this repo: one git call, beside retrieval, and never more than a note.
    const head = importedHead(cwd).catch(() => null);
    let found: RelatedDecision[] | null = null;
    // The search on the change's own text did not answer. The sentence searches below can still name decisions, but never clear the edit.
    let retrievalFailed = false;
    let markNotes: string[] = [];
    // A dependency the edit adds is a sentence retrieval can match; raw JSON or an import line is not
    // (src/lib/agent/dependency-intent.ts). Asked beside the raw text, in the same retrieval window.
    const depQuery = dependencyIntentQuery(payload?.tool_input, payload?.cwd ?? cwd, targetPaths.length ? targetPaths : undefined);
    // The same for the shape of the edit: new module-level state, said in words (src/lib/agent/structure-intent.ts).
    const shapeQuery = structureIntentQuery(payload?.tool_input, payload?.cwd ?? cwd, targetPaths.length ? targetPaths : undefined);
    const related = (query: string, intent?: string): Promise<AlignmentResult | null> =>
      Promise.race([
        // The SAME embedding retrieval `align check` uses, minus the adjudication. Plain
        // `searchDecisions` is keyword-based and returns nothing for a sentence of edit
        // content, which is why this path needed gateway #1415 rather than the search API.
        client.checkAlignment(query, context, {
          depth: 'related',
          ...(intent ? { intent } : {}),
          ...(targetPaths.length > 1 ? { paths: targetPaths } : {}),
        }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), RETRIEVAL_TIMEOUT_MS)),
      ]);
    try {
      const [result, ...sentences] = await Promise.all(
        [related(text, intentLine({ filePath: intentPathOf(targetPaths) ?? filePath, text })), ...[depQuery, shapeQuery].flatMap((q) => (q ? [related(q)] : []))]
          .map((search) => search.catch(() => null)),
      );
      const merged = [result, ...sentences].reduce<NonNullable<AlignmentResult['relevant_decisions']>>((all, r) => mergeRelated(all, r?.relevant_decisions), []);
      retrievalFailed = !result;
      found = retrievalFailed && !merged.length ? null : merged;
      markNotes = result?.notes ?? [];
    } catch {
      found = null;
    }

    // Decisions the sibling hook already showed the agent moments ago are not repeated.
    const seen = recentlySurfaced(dedupScope(cwd, payload?.session_id));
    const lineWriters = await writtenBy;
    const wrote = lineWriters.wrote.filter((d) => !seen.has(d.id));
    if (lineWriters.couldNotLook) renderOpts.couldNotAttribute = lineWriters.couldNotLook;
    const graphHead = await Promise.race([head, new Promise<null>((resolve) => setTimeout(() => resolve(null), STALE_CHECK_GRACE_MS))]);
    const staleGraph = staleGraphLine(graphHead?.behind ?? null);
    if (staleGraph) renderOpts.staleGraph = staleGraph;
    // Before any exit below, so an edit that found nothing (the case a stale graph causes) still starts it. Not awaited.
    if (envName === 'local') startLocalRefresh(graphHead, cwd);

    if (found === null) {
      // Never silent on a non-answer. The writers are a deterministic answer in their own right.
      const answer = wrote.length ? buildRelatedOutput([], renderOpts, wrote, true) : buildUnknownOutput(renderOpts);
      // Mark only what a host with a pre-edit channel was actually shown: a null render must stay eligible for the post-edit hook.
      if (wrote.length && answer !== null) markSurfaced(dedupScope(cwd, payload?.session_id), wrote.map((d) => d.id));
      emit(answer);
      await countUse('unknown');
      process.exit(0);
    }

    // LM: what a person's marks left out or an agent's marks changed, on stderr beside the hook JSON on stdout.
    for (const note of markNotes) process.stderr.write(`${note}\n`);

    // Genuinely nothing related: a real answer, so staying quiet is honest here - unless blame
    // named the decision that wrote these lines.
    if (!found.length && !wrote.length) {
      // Blame could not look, so "nothing related" is not the whole answer: say what was not checked.
      if (renderOpts.couldNotAttribute || renderOpts.earlierVerdict) {
        emit(renderForHost([renderOpts.earlierVerdict, renderOpts.couldNotAttribute ? blameNote(renderOpts.couldNotAttribute) : undefined].filter(Boolean).join('\n'), renderOpts, false));
      }
      await countUse('no_context');
      process.exit(0);
    }

    const writerIds = new Set(wrote.map((d) => d.id));
    const fresh = found.filter((d) => !seen.has(d.id) && !writerIds.has(d.id));

    // The verdict. Only for decisions this hook is about to show: a sibling hook that already
    // showed them has said its piece, and a blame-only answer is a deterministic one that
    // needs no model. Not in local mode: there adjudication is the pipeline's only provider
    // egress (#143 turned it off by default, deliberately), and this must not erode that.
    let verdict: VerdictOutcome = { kind: 'not_requested' };
    if (fresh.length && envName !== 'local') {
      verdict = await requestVerdict(client, text, context, verdictDeadlineMs() - (Date.now() - startedAt));
    }
    const judged = verdict.kind === 'conflicting' || verdict.kind === 'ask' || verdict.kind === 'aligned';

    // Under `--block-on-critical` a verdict in hand is stored for the RETRY, as the background
    // adjudicator would have stored it. The flag keeps its meaning: it denies a retry of a
    // change already judged critical, never the first attempt (the render below is
    // non-blocking). The same record stops the next edit of this content adjudicating again.
    if (pre && opts.blockOnCritical && contentHash && judged) {
      const ts = Date.now();
      recordVerdict(cwd, scope, {
        ts,
        filePath: identity.filePath,
        contentHash,
        adjudicated: true,
        conflicts: verdict.kind === 'conflicting' || verdict.kind === 'ask' ? verdict.conflicts : [],
      });
      // Marked shown by `emit` once it is in the output, so the next call does not repeat it as an "earlier" verdict.
      // A host whose pre-edit hook prints nothing leaves it unseen, and its PostToolUse shows it. The retry reads it either way.
      inlineShown = { contentHash, ts };
    }

    // When the verdict did not fit the window, the proposed content is still worth the slow
    // full check - AFTER this hook returns. Spawned detached and unref'd so the
    // hook's exit is never coupled to the adjudicator's lifetime. PRE only: the proposed
    // text is the artefact a retry re-presents byte-for-byte, where the POST diff is already
    // landed and matches nothing an agent will propose again.
    //
    // TWO separate bounds, because they cover different things. The hash check only catches
    // a re-proposal of the SAME change, which is the rare case - an agent iterating produces
    // different content every time and would otherwise spawn one adjudicator per edit. The
    // in-flight cap is what actually bounds the cost. Being over the cap loses a verdict,
    // never an edit, and the next hook invocation tries again.
    //
    // Without the flag it is on by default and bounded the same way, but only where it is worth it (hook-deferred.ts
    // deferredEligible: the verdict did not fit, or a local model is the only provider) and never when ALIGN_HOOK_DEFERRED=off.
    const viaFlag = opts.blockOnCritical === true;
    // Local graph, no flag: a check starts only when no hosted provider is configured AND a model on this machine can
    // answer. Asked here, in the hook, so the output never says a check started when its child would find nothing to
    // call. The probe is at most two localhost requests at once (a custom endpoint here, and Ollama), each capped at 2s,
    // and only runs when everything cheaper has already said yes.
    // A cheap look first, so a change already being judged, or a full house, costs no probe. The slot itself is taken in
    // spawnDeferredAdjudication, in one step with this same question, because another hook can ask it at the same moment.
    const free = pre && contentHash !== null && !adjudicationExistsFor(cwd, scope, contentHash)
      && inFlightAdjudications(cwd, scope) < MAX_CONCURRENT_ADJUDICATIONS;
    let localModelOnly = false;
    if (free && !viaFlag && deferredOn && envName === 'local' && fresh.length && verdict.kind === 'not_requested' && !hostedProviderConfiguredSafe()) {
      localModelOnly = await localModelReachableSafe();
    }
    const startable = viaFlag
      ? !judged
      : deferredEligible({
          enabled: deferredOn,
          envName,
          verdictKind: verdict.kind,
          freshCount: fresh.length,
          localModelOnly,
        });
    const started = free && startable
      && spawnDeferredAdjudication({ identity, context, cwd, contentHash, scope, origin: viaFlag ? 'flag' : 'default' }, envName);
    // Said only when a check really started AND its verdict can come back (the pickup is on). With the pickup off the
    // flag still checks for its retry, and this hook must not promise a next-edit message that will not come.
    renderOpts.deferredStarted = started && deferredOn;

    // Also when the only news is an earlier verdict: every related decision was shown already, and that is no reason to hold it back.
    // A failed search with nothing new to show is still a non-answer, so it is said, never silent.
    if (retrievalFailed && !fresh.length && !wrote.length) {
      emit(buildUnknownOutput(renderOpts));
    } else if (fresh.length || wrote.length || renderOpts.earlierVerdict) {
      const related = buildRelatedOutput(fresh, renderOpts, wrote, retrievalFailed, verdict, text);
      // A null render means this host has no channel for it at this event (Gemini, Cursor and Copilot
      // CLI on a pre-edit). Marking it surfaced would make the sibling post-edit hook, the only place
      // they can hear it, skip it as already shown.
      if (related !== null) markSurfaced(dedupScope(cwd, payload?.session_id), [...wrote, ...fresh].map((d) => d.id));
      emit(related);
    }
    // Decisions found. Only a verdict that actually came back says aligned or conflicting; a failed
    // one is unknown, and "not asked" or "did not fit the window" is just related.
    const unanswered = verdict.kind === 'no_verdict' || (retrievalFailed && !fresh.length && !wrote.length);
    // An Ask counts as 'related', the answer left for it below: it is neither a conflict nor a clean check.
    const answer: AgentUse['verdict'] = verdict.kind === 'conflicting' ? 'conflicting' : verdict.kind === 'aligned' ? 'aligned' : unanswered ? 'unknown' : 'related';
    // Counts toward the one-time star ask (star-use.ts): local, sent nowhere, swallows its own errors. Only an answer the agent was
    // shown is a use: decisions the sibling hook surfaced moments ago are filtered out above, and repeating them is not a second one.
    if (fresh.length || wrote.length) recordStarUse(config, answer);
    await countUse(answer);
  } catch {
    // Fail open: swallow everything (gateway error, network, bad config).
  } finally {
    closeOpenClient();
  }
  process.exit(0);
}

const MOCK_COMMON_GIT_DIR = '\0mock-git-repo';

interface AdvisoryRepoBoundary {
  /** Resolved shared git directory (null only under unit tests that mock git without execFile). */
  commonDir: string | null;
  /** When cwd is outside any git repo but the target file sits inside one, the worktree root to anchor to. */
  anchorDir?: string;
}

/**
 * Resolves the git repository an advisory pre-edit check belongs to, or null when the edit should
 * not run decision retrieval:
 *   - cwd inside a git repo: target file must resolve (following symlinks and linked worktrees via
 *     --git-common-dir) to the same repository; an empty file_path stays scoped to cwd's repo.
 *   - cwd outside any git repo: an empty file_path or a file outside any git repo returns null
 *     (never falling through to an unscoped search across every repo). If the target file itself
 *     lies inside a git worktree (for example a user-level hook started from ~/.cursor without
 *     payload.cwd), returns that repository and its worktree root so the caller can anchor to it.
 */
async function resolveAdvisoryRepo(filePath: string, cachedHere?: string | null): Promise<AdvisoryRepoBoundary | null> {
  const cwd = realPathOf(process.cwd());
  const here = cachedHere !== undefined ? cachedHere : await commonGitDir(cwd);
  if (!filePath) {
    if (!here) return null;
    return { commonDir: here === MOCK_COMMON_GIT_DIR ? null : here };
  }
  const file = realPathOf(path.resolve(process.cwd(), filePath));
  const dir = existingDirOf(file);
  if (here) {
    if (dir === cwd) return { commonDir: here === MOCK_COMMON_GIT_DIR ? null : here };
    const target = await commonGitDir(dir);
    return target === here ? { commonDir: here === MOCK_COMMON_GIT_DIR ? null : here } : null;
  }
  if (dir === cwd) return null;
  const target = await commonGitDir(dir);
  if (!target) return null;
  if (target === MOCK_COMMON_GIT_DIR) return { commonDir: null };
  const anchorDir = await gitTopLevel(dir);
  return anchorDir ? { commonDir: target, anchorDir } : null;
}

/** Nearest existing ancestor directory of a resolved file path. */
function existingDirOf(filePath: string): string {
  let dir = path.dirname(filePath);
  while (!existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  return dir;
}

/** Returns node:child_process.execFile, or null under unit tests that partially mock node:child_process. */
function availableExecFile(): typeof execFile | null {
  try {
    return typeof execFile === 'function' ? execFile : null;
  } catch {
    return null;
  }
}

/** The git folder every worktree of the repository at `cwd` shares. Git may print it relative to `cwd`. */
async function commonGitDir(cwd: string): Promise<string | null> {
  if (availableExecFile()) {
    const res = await runGitIn(cwd, ['rev-parse', '--git-common-dir']);
    const out = res.code === 0 ? res.stdout.trim() : '';
    return out ? realPathOf(path.resolve(cwd, out)) : null;
  }
  // Reachable only under unit tests that partially mock `node:child_process` without `execFile`.
  return (await isGitRepo({ cwd })) ? MOCK_COMMON_GIT_DIR : null;
}

/** The enclosing git worktree top-level directory, or null for a bare repo or non-repo directory. */
async function gitTopLevel(cwd: string): Promise<string | null> {
  if (!availableExecFile()) return null;
  const res = await runGitIn(cwd, ['rev-parse', '--show-toplevel']);
  const out = res.code === 0 ? res.stdout.trim() : '';
  return out ? realPathOf(out) : null;
}

const GIT_IGNORE_TIMEOUT_MS = 2000;
const GIT_REPO_ENV_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CEILING_DIRECTORIES',
]);

function cleanGitProbeEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !GIT_REPO_ENV_KEYS.has(key.toUpperCase())) env[key] = value;
  }
  return env;
}

function runGitIn(cwd: string, args: string[]): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, env: cleanGitProbeEnv(), timeout: GIT_IGNORE_TIMEOUT_MS, encoding: 'utf8' }, (err, stdout) => {
      if (!err) {
        resolve({ code: 0, stdout: typeof stdout === 'string' ? stdout : '' });
        return;
      }
      const code = typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : null;
      resolve({ code, stdout: '' });
    });
  });
}

/**
 * Whether `filePath` is both gitignored and untracked in its enclosing git worktree.
 * Fails open (returns false) outside a git repo or on any git error/timeout.
 */
async function isUntrackedGitignored(filePath: string): Promise<boolean> {
  try {
    const file = realPathOf(path.resolve(process.cwd(), filePath));
    let dir = path.dirname(file);
    while (!existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
    if (!existsSync(dir)) return false;

    const top = await runGitIn(dir, ['rev-parse', '--show-toplevel']);
    if (top.code !== 0) return false;
    const topLevelRaw = top.stdout.trim();
    if (!topLevelRaw) return false;

    const topLevel = realPathOf(topLevelRaw);
    const rel = path.relative(topLevel, file);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
    const gitRel = rel.split(path.sep).join('/');

    // Without --no-index, `git check-ignore` exits 0 only for ignored paths that are NOT tracked in the index.
    const ignored = await runGitIn(topLevel, ['check-ignore', '-q', '--', gitRel]);
    return ignored.code === 0;
  } catch {
    return false;
  }
}

/**
 * Where a path really is: its nearest existing ancestor with links resolved, then the part that does not
 * exist yet. A file written through a link belongs to the repository its target is in, not the one the link is.
 */
function realPathOf(target: string): string {
  const absent: string[] = [];
  let dir = path.resolve(target);
  for (;;) {
    try {
      return path.join(realpathSync.native(dir), ...absent);
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return path.resolve(target);
      absent.unshift(path.basename(dir));
      dir = parent;
    }
  }
}

/** The most the advisory hook waits for its one telemetry send, once per rate-limit window per tool. */
const HOOK_TELEMETRY_CAP_MS = 400;

class LocalSkip extends Error {}

/**
 * What asking for a verdict came back with. `timeout` and `no_verdict` are both "could not
 * check" and must never render as a pass: `unknown` is not aligned, and neither is silence.
 */
type VerdictOutcome =
  | { kind: 'not_requested' }
  | { kind: 'aligned'; checked: number }
  | { kind: 'conflicting'; conflicts: VerdictConflict[] }
  | { kind: 'ask'; conflicts: VerdictConflict[]; refused: boolean; unchecked: boolean }
  | { kind: 'timeout' }
  | { kind: 'no_verdict' };

/**
 * One adjudicated check, bounded by `budgetMs`. Never throws: every way of not getting an
 * answer is a named outcome the renderer words honestly. A request that outlives the budget
 * is abandoned, not awaited - the hook exits and the process takes it down.
 */
async function requestVerdict(
  client: ReturnType<typeof createGatewayClient>,
  text: string,
  context: string,
  budgetMs: number,
): Promise<VerdictOutcome> {
  if (budgetMs < MIN_VERDICT_WINDOW_MS) return { kind: 'timeout' };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      client.checkAlignment(text, context, { depth: 'full' }),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), budgetMs); }),
    ]);
    if (result === null) return { kind: 'timeout' };
    if ((result.status === 'conflicting' || result.status === 'question') && result.conflicts?.length) return { kind: 'conflicting', conflicts: markRefused(result, result.conflicts) };
    const ask = askOf(result);
    if (ask) return { kind: 'ask', conflicts: clashConflicts(result, ask), refused: ask.refused, unchecked: result.status === 'unknown' };
    // A reply that judged nothing, or not every rule, is not a "no conflict".
    if (result.status === 'aligned' && !notCheckedLine(result)) return { kind: 'aligned', checked: result.relevant_decisions?.length ?? 0 };
    return { kind: 'no_verdict' };
  } catch {
    return { kind: 'no_verdict' };
  } finally {
    clearTimeout(timer);
  }
}

type AdvisoryConflict = NonNullable<AlignmentResult['conflicts']>[number];

/**
 * Ceiling on one deferred adjudication. Generous next to the ~11s a real check takes,
 * because this is a backstop against a stalled gateway rather than a latency budget - the
 * hook has already returned, so nobody is waiting on it. Shorter than its slot lasts, start-up and probe
 * included, so a slow check never runs beside the one that took its slot over.
 */
const ADJUDICATION_TIMEOUT_MS = PENDING_TTL_MS - 15_000;

interface AdjudicationPayload {
  identity: ChangeIdentity;
  context: string;
  cwd: string;
  /** Carried so the child can re-derive it and refuse a payload it does not match. */
  contentHash: string;
  /** The sign-in the hook ran under (verdictScope, a hash). The child asks nothing under another one. Absent from an older CLI. */
  scope?: string;
  /** The slot the hook took for this check, given back with the verdict. */
  reservation?: string;
  /**
   * Who asked. `flag` is `--block-on-critical`, the explicit opt-in that may use whatever provider is configured.
   * `default` is the on-by-default check, which in local mode must not send the edit to a hosted provider, so the
   * child re-checks that before it asks. A payload with no origin (an older CLI wrote it) is a flag's.
   */
  origin?: 'default' | 'flag';
}

/**
 * Launch the deferred adjudicator. The payload travels by FILE, never argv:
 * proposed content is arbitrary text of arbitrary size, and an argv would also parade it
 * through `ps`. Fail-open like everything else on the advisory path - a spawn that cannot
 * happen costs a verdict, never an edit.
 */
function spawnDeferredAdjudication(payload: AdjudicationPayload & { scope: string }, envName: EnvName): boolean {
  const { cwd, scope } = payload;
  let reservation: string | null = null;
  let file: string | null = null;
  // The check did not start: give the slot back so a retry can take it, and remove the payload (the proposed source).
  const abandon = (): false => {
    if (reservation) releaseAdjudication(cwd, scope, reservation);
    try {
      if (file) unlinkSync(file);
    } catch {
      // Already gone, or never written.
    }
    return false;
  };
  try {
    reservation = reserveAdjudication(cwd, scope, payload.contentHash);
    if (!reservation) return false;
    // 0600, inside our own 0700 directory, under an unguessable name. The file holds the
    // user's proposed source, and on a shared Linux /tmp the old predictable 0644 path was
    // both readable by other uids and pre-plantable as a symlink.
    file = adjudicationPayloadPath(payload.contentHash);
    if (!file) return abandon();
    writeFileSync(file, JSON.stringify({ ...payload, reservation }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    // process.argv[1] is this CLI's own entry point, however it was installed. The env
    // travels on argv and NOT in the payload, so there is one writer of it rather than a
    // serialised copy nothing reads.
    const child = spawn(
      process.execPath,
      [process.argv[1] ?? 'align', 'check', '--adjudicate-deferred', file, '--env', envName],
      { detached: true, stdio: 'ignore' },
    );
    // spawn() reports failure ASYNCHRONOUSLY, so the try/catch around it cannot see an
    // ENOENT/EMFILE/EAGAIN - the event goes unhandled and takes the hook down with it.
    // Nothing reaches the event loop before process.exit(0) today, which means this listener
    // is invisible protection: it exists so that adding any await above stays safe.
    child.on('error', abandon);
    child.unref();
    // No pid: the launch failed, and the reason arrives later on 'error', after this hook has exited. Not a started
    // check, so the hook must not say one is running, and the listener above will not get to run.
    return child.pid === undefined ? abandon() : true;
  } catch {
    return abandon();
  }
}

/** No local model to ask is the safe reading of a probe that threw. */
async function localModelReachableSafe(): Promise<boolean> {
  try {
    return await localModelReachable();
  } catch {
    return false;
  }
}

/**
 * Hosted egress in local mode is asked as "is it ruled out", so anything that throws reads as hosted: the safe answer
 * for the one question that keeps an edit on this machine.
 */
function hostedProviderConfiguredSafe(): boolean {
  try {
    return hostedProviderConfigured();
  } catch {
    return true;
  }
}

/**
 * The adjudicator: the slow full check, run after the hook window has closed. Its whole
 * output is one verdict row; a clean or unknowable result records an EMPTY verdict so the
 * same content is not re-adjudicated inside the TTL. `unknown` maps to empty deliberately -
 * could-not-check must stay fail-open, and a deny may only rest on an adjudicated
 * CRITICAL conflict. Always exits 0: nothing downstream reads this process's exit code, and
 * a crash here must never surface as anything at all.
 */
async function runDeferredAdjudication(payloadFile: string, env: EnvName): Promise<void> {
  try {
    const raw = readFileSync(payloadFile, 'utf8');
    // Unlink BEFORE parsing: the file is transport, not state, and a parse failure must not
    // leave the user's proposed source lying in tmp until the OS reaps it.
    try {
      unlinkSync(payloadFile);
    } catch {
      // Already gone is fine.
    }
    const payload = JSON.parse(raw) as AdjudicationPayload;
    // The payload crossed a file, so "the hash names this text" is a premise rather than a
    // guarantee. Recomputing it costs one sha1 and is the only thing standing between a
    // swapped payload and a deny bound to content nobody judged.
    if (!payload.identity || identityHashOf(payload.identity) !== payload.contentHash) return;
    const envName: EnvName = resolveEnv(env, { preferLocalEmbedded: true });
    // The on-by-default check re-asks the egress question here, because the configuration can change between the hook
    // and this process, and because a local model has to exist to be asked: without one this would load the embedding
    // model and find nothing to call. The flag's own check keeps its meaning and skips this.
    if (envName === 'local' && payload.origin === 'default') {
      // First, and for the whole process: a key saved after the two questions below must not decide where the edit goes.
      onlyModelsOnThisMachine();
      if (hostedProviderConfiguredSafe() || !(await localModelReachable())) return;
    }
    const envConfig = createConfigStore().getEnvironment(envName);
    const scope = verdictScope(envName, envConfig);
    // Signed in as someone else since the hook ran: the edit was not theirs to send, nor the answer theirs to read.
    if (payload.scope !== undefined && payload.scope !== scope) return;
    const client = createGatewayClient(envConfig);
    // The cloud client passes no AbortSignal, so a stalled gateway would keep this detached
    // process alive on undici's defaults with nothing watching it. Bound it here.
    const result = await Promise.race([
      client.checkAlignment(payload.identity.text, payload.context, {}),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('adjudication timed out')), ADJUDICATION_TIMEOUT_MS).unref(),
      ),
    ]);
    // `conflicting` is the ONLY status that may yield blockable conflicts. `unknown` records
    // an unadjudicated row: could-not-check stays fail-open, and unlike a clean
    // verdict it must not suppress a retry for the full 15 minutes, or a user with no
    // provider gets a flag that is silently inert.
    // Only an answer that judged something is a verdict. `no-context` and `retrieved` mean the full-depth retrieval found
    // nothing to judge or stopped before judging: recording them as adjudicated would later be shown as "found no conflict".
    // A reply that asks is stored as its questions. An aligned reply that judged nothing is not judged.
    const ask = askOf(result);
    const found = result.status === 'conflicting' || result.status === 'question' ? (result.conflicts ?? []) : [];
    const conflicts = found.length || !ask ? markRefused(result, found) : clashConflicts(result, ask);
    const adjudicated = !!ask || result.status === 'conflicting' || result.status === 'question' || (result.status === 'aligned' && !notCheckedLine(result));
    recordVerdict(payload.cwd, scope, {
      ts: Date.now(),
      filePath: payload.identity.filePath,
      contentHash: payload.contentHash,
      adjudicated,
      conflicts,
      ...(result.judge ? { judge: result.judge } : {}),
    }, undefined, payload.reservation);
  } catch {
    // Fail open: no verdict. The slot runs out (PENDING_TTL_MS) and a later hook
    // invocation may spawn a fresh attempt.
  } finally {
    // In a `finally` so EVERY path exits 0, the early returns above included. Sitting after
    // the catch, it was skipped by an early return, leaving the "always exits 0" contract to
    // whether the event loop happened to be empty.
    process.exit(0);
  }
}


// Decisions from the raw-text retrieval first, then any the plain-words sentences added, one per id.
function mergeRelated<T extends { id: string }>(a: T[] | undefined, b: T[] | undefined): T[] {
  const seen = new Set<string>();
  return [...(a ?? []), ...(b ?? [])].filter((d) => !seen.has(d.id) && !!seen.add(d.id));
}

// What each listed decision says, so a heading-only title ("Architecture") is not all the agent
// gets. Per decision, and in total across the block: hooks have small context budgets.
export const EXCERPT_BUDGET_CHARS = 200;
export const EXCERPT_TOTAL_BUDGET_CHARS = 800;
// Below this a cut excerpt is a fragment, so the decision keeps its title alone.
const MIN_EXCERPT_CHARS = 40;

const flatten = (t: string): string => t.replace(/\s+/g, ' ').trim();
// C0 controls (bar tab, LF, CR, which flatten already turned into spaces) and DEL: an ESC sequence in a
// stored decision must not reach the agent's context or a terminal.
// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f]/g;
// A decision that came from a commit: its source is a /commit/<sha> URL (local and cloud both carry it).
const isCommitSource = (url: string | undefined): boolean => /\/commit\/[0-9a-f]{7,40}(?:[/?#]|$)/i.test(url ?? '');

// A commit summary is `subject, body, Author, Date, Files changed` (formatCommitAsText), plus any
// trailers the body carries. The metadata is noise that would eat the budget. Commits only: a doc
// section may legitimately hold a line that starts with "Date:".
function stripCommitMetadata(text: string): string {
  const lines = text.split('\n');
  const stop = lines.findIndex((l) => /^\s*(Author|Date|Files changed):/.test(l));
  // The commit message, then its trailers by the one shared rule (any key: Co-Authored-By, Claude-Session, Refs...),
  // not a list of two that every new key got past.
  return stripTrailers((stop === -1 ? lines : lines.slice(0, stop)).join('\n'));
}

// The title is already printed. Drop a leading copy of it when it is a LINE of its own (a commit
// subject), never a prefix of a sentence: its words match across any whitespace, and only when a line
// break or the end follows.
function dropLeadingTitle(text: string, title: string): string {
  const words = flatten(title).split(' ').map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return text.replace(new RegExp(`^\\s*${words.join('\\s+')}[^\\S\\n]*(\\n|$)`), '');
}

// A doc's YAML front matter (status, affects: globs) is metadata, not its rule, so the excerpt starts after it.
const LEADING_FRONT_MATTER = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;

function excerptOf(d: RelatedDecision, room: number, focus = ''): string {
  // Redact first, on the whole text: a secret cut in half by the budget would no longer match its pattern.
  const redacted = redactSecrets(d.summary ?? '').text;
  const own = dropLeadingTitle(isCommitSource(d.url) ? stripCommitMetadata(redacted) : redacted.replace(LEADING_FRONT_MATTER, ''), d.title);
  // By code point, so the cut can never split a surrogate pair.
  const chars = Array.from(flatten(own).replace(CONTROLS, ''));
  const limit = Math.min(EXCERPT_BUDGET_CHARS, room);
  if (limit < MIN_EXCERPT_CHARS) return '';
  if (chars.length <= limit) return chars.join('');
  const matched = focusedSentences(chars.join(''), focus, limit - 3);
  if (matched) return `${matched}...`;
  // Keep WHOLE sentences from the front while they fit with the marker. The old cut was blind: it
  // stopped at a character count, often just before the sentence that carried the reason.
  const kept = wholeSentences(chars.join(''), limit - 3);
  if (kept) return `${kept}...`;
  // The first sentence alone is longer than the budget: cut it on a word boundary.
  const cut = chars.slice(0, limit - 3);
  const atBoundary = chars[limit - 3] === ' ';
  const body = atBoundary ? cut.join('') : cut.join('').replace(/\s+\S*$/, '');
  return `${body.trimEnd()}...`;
}

// A sentence ends at . ! or ? followed by a space and the start of the next one, so a path
// (src/store.ts), a version (v1.2.3) or "e.g." followed by lowercase does not split it.
const SENTENCE_BREAK = /(?<=[.!?])\s+(?=(?:[-*]\s|[A-Z0-9"'`([]))/;

const STOP = new Set(['this', 'that', 'with', 'from', 'have', 'will', 'into', 'there', 'their', 'which', 'when', 'must', 'never', 'would', 'about']);
// A term is a decimal (0.1, v1.2.3 keeps its parts) or a word of 4+ characters: identifiers split on
// underscores, so host_frametime gives "host" and "frametime".
const termsOf = (t: string): Set<string> =>
  new Set((t.toLowerCase().match(/\d+(?:\.\d+)+|[a-z0-9]{4,}/g) ?? []).filter((w) => !STOP.has(w)));

// Cut on a word boundary at or below `max` code points (no marker added).
function clipWords(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const cut = chars.slice(0, max).join('');
  return (chars[max] === ' ' ? cut : cut.replace(/\s+\S*$/, '')).trimEnd();
}

/**
 * The sentence that best matches the edit, with the lead sentence for context. Score = sum of
 * 1/df over the terms the sentence shares with the edit, df being how many sentences of the section
 * carry the term: a rare term (ftos) outweighs words every sentence uses (frame, tick), which plain
 * overlap counting cannot tell apart. Lexical on purpose: no model, no network, linear in the text,
 * and the same input always gives the same sentence (ties go to the earlier one). Returns '' when no
 * focus was given, nothing overlaps, or the lead matches at least as well (the default already
 * shows it). Fit: lead + match when both fit, else a clipped lead + the whole match, else the match
 * alone, clipped on a word boundary when it is longer than `max`.
 */
function focusedSentences(text: string, focus: string, max: number): string {
  const want = termsOf(focus);
  if (!want.size) return '';
  const sentences = text.split(SENTENCE_BREAK);
  const sets = sentences.map(termsOf);
  const df = new Map<string, number>();
  sets.forEach((set) => set.forEach((w) => df.set(w, (df.get(w) ?? 0) + 1)));
  const scores = sets.map((set) => [...set].filter((w) => want.has(w)).reduce((n, w) => n + 1 / (df.get(w) as number), 0));
  let best = 0;
  scores.forEach((score, i) => { if (score > (scores[best] as number)) best = i; });
  if (best < 1) return '';
  const lead = sentences[0] as string;
  const hit = sentences[best] as string;
  const both = `${lead} ${hit}`;
  if (Array.from(both).length <= max) return both;
  const hitLen = Array.from(hit).length;
  if (hitLen > max) return clipWords(hit, max);
  // Room left for the lead once the match is whole, joined by a space and ended by "...".
  const room = max - hitLen - 1;
  return room >= MIN_EXCERPT_CHARS ? `${clipWords(lead, room - 3)}... ${hit}` : hit;
}

/** The longest run of leading sentences that fits `max` code points, or '' when not even the first does. */
function wholeSentences(text: string, max: number): string {
  let kept = '';
  for (const sentence of text.split(SENTENCE_BREAK)) {
    const next = kept ? `${kept} ${sentence}` : sentence;
    if (Array.from(next).length > max) break;
    kept = next;
  }
  return kept;
}

// Newest decision first, so a later correction is read before the rule it replaced. Stable: items
// with no usable date keep retrieval order and follow the dated ones.
// Newest first, except that a decision whose `affects:` covers the edited file leads: it governs this file by name.
function newestFirst(decisions: RelatedDecision[]): RelatedDecision[] {
  const at = (d: RelatedDecision): number => isoInstant(d.decided_at) ?? -Infinity;
  const governs = (d: RelatedDecision): number => (d.found_by === 'affects' ? 1 : 0);
  return [...decisions].sort((a, b) => governs(b) - governs(a) || (at(a) < at(b) ? 1 : at(a) > at(b) ? -1 : 0));
}

// "[2026-09-14]" is when it was decided. Without decided_at the import day stands in and says so.
function dateTag(d: RelatedDecision): string {
  const decided = isoDay(d.decided_at);
  if (decided) return `[${decided}] `;
  const imported = isoDay(d.created_at);
  return imported ? `[imported ${imported}] ` : '';
}

// A decision a person marked as replaced still comes back from retrieval (local mode carries `status` and
// `successor`); the agent must not follow it as current. Only the local result carries this today.
function replacedNote(d: RelatedDecision): string {
  if (d.status !== 'superseded') return '';
  return d.successor?.title ? ` (replaced by: ${safeTitle(d.successor.title)})` : ' (replaced)';
}

// A decision that replaces one rule in this row, not all of it: the row stays in force for the rest, so this is a
// tag and never the "(replaced)" mark. The replacing decision is listed beside it by the local client.
function partlyReplacedNote(d: RelatedDecision): string {
  const by = d.partly_replaced_by?.[0]?.title;
  return by ? ` (partly replaced by: ${safeTitle(by)})` : '';
}

// A later decision on the same topic, said the way align_ask says it. Only the id is shown: the title is one lookup away.
function laterNote(d: RelatedDecision): string {
  const id = d.later_on_topic?.[0]?.id;
  return id ? ` (later: ${safeTitle(id).slice(0, 7)})` : '';
}

// Who made a commit decision. formatCommitAsText appends `Author: <name>` (git %aN) right before `Date:`,
// after the body, so only the LAST such line counts: an empty real author must not fall back to one a
// commit body planted. Only for a commit source; no name means none shown, never inferred. Capped,
// because a git author name is free text that reaches the agent.
const AUTHOR_MAX_CHARS = 60;
function authorNote(d: RelatedDecision): string {
  if (!isCommitSource(d.url)) return '';
  const last = [...(d.summary ?? '').matchAll(/^Author: (.*)\n\nDate: /gm)].pop();
  const chars = Array.from(last ? safeTitle(last[1] as string).trim() : '');
  if (!chars.length) return '';
  return ` by ${chars.length > AUTHOR_MAX_CHARS ? `${chars.slice(0, AUTHOR_MAX_CHARS).join('')}\u2026` : chars.join('')}`;
}

// Whole calendar months from `from` to `now` (UTC), 0 when `now` is earlier.
function monthsBetween(from: number, now: number): number {
  const a = new Date(from);
  const b = new Date(now);
  const months = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth();
  const dayReached = b.getUTCDate() > a.getUTCDate() || (b.getUTCDate() === a.getUTCDate() && now % 86_400_000 >= from % 86_400_000);
  return Math.max(0, dayReached ? months : months - 1);
}

// Pure: `now` is passed in. Only decided_at counts as a decision date; the import day does not.
function stalenessNote(d: RelatedDecision, now: number): string {
  const decided = isoInstant(d.decided_at);
  if (decided === null) return ' (no decision date: confirm it still holds)';
  const limit = new Date(decided);
  limit.setUTCFullYear(limit.getUTCFullYear() + 1);
  return now > limit.getTime() ? ` (${monthsBetween(decided, now)} months old: confirm it still holds)` : '';
}

// A review-by date someone wrote in the ADR or doc ("Review-by: 2026-06-01", "Review by: ...", or
// YAML `review_by:` / `review-by:`; not "Review date:", which records when a review happened), read from the stored summary at check time so no schema column is
// needed. One line per date, line-anchored, ISO day only. The day itself is still in date; the flag
// starts the day after. A passed date is a better signal than age, so it is its own cue.
const REVIEW_BY_RE = /^[ \t>*_-]*(?:review[-_ ]by)[*_]*[ \t]*:[*_ \t]*["']?(\d{4}-\d{2}-\d{2})\b/i;
// The same key inside a key-value line whose fields are separated by U+00B7 or "|" (a ledger line:
// "id: D-001 · status: test · review_by: 2027-04-27"). A separator must come right before the key, so
// prose that merely says "review by" is not read.
const REVIEW_BY_INLINE_RE = /[\u00b7|][ \t]*review[-_ ]by[ \t]*:[ \t]*["']?(\d{4}-\d{2}-\d{2})\b/gi;
// A retired entry needs no date. Only a field-separated line can say so, and only for itself.
const RETIRED_FIELD_RE = /(?:^|[\u00b7|])[ \t]*status[ \t]*:[ \t]*retired[ \t]*(?=[\u00b7|]|$)/i;
function reviewByNote(d: RelatedDecision, now: number): string {
  // Several review-by lines: the latest one is the live deadline, so only it can be overdue.
  let day: string | undefined;
  let ms: number | null = null;
  const take = (iso: string): void => {
    const t = isoInstant(iso);
    if (t !== null && (ms === null || t > ms)) { ms = t; day = iso; }
  };
  for (const text of (d.summary ?? '').split(/\r?\n/)) {
    if (/[\u00b7|]/.test(text) && RETIRED_FIELD_RE.test(text)) continue;
    const start = REVIEW_BY_RE.exec(text);
    if (start) take(start[1]);
    for (const m of text.matchAll(REVIEW_BY_INLINE_RE)) take(m[1]);
  }
  return day && ms !== null && now >= ms + 86_400_000 ? ` (review-by date ${day} has passed)` : '';
}

// One definition of a weak local match, shared by the bullet tag and the closing-line gate so
// the forced one-line user report is omitted if and only if every bullet says "(weak match)".
// similarity 0 is no score at all: a row added because it replaces a retrieved rule, not a match (#768 review).
function isWeakLocalMatch(d: RelatedDecision, localScores: boolean): boolean {
  return localScores && d.found_by !== 'affects' && d.similarity !== 0 && isWeak(d.similarity);
}

// Why a row is in the list, when that changes how much it should weigh. A file its `affects:` globs cover is a fact;
// a local score under the weak-match line `align ask` already uses is a guess the agent should weigh lightly (shared
// words like "token" land here). A team graph's scores are on another scale, so only local ones are labelled.
function matchNote(d: RelatedDecision, localScores: boolean): string {
  if (d.found_by === 'affects') return ' (its affects: covers this file)';
  return isWeakLocalMatch(d, localScores) ? ' (weak match)' : '';
}

// True when every surfaced hit is a local "(weak match)" guess with no stronger signal (git blame
// writer, affects: rule, non-weak score, verdict, or retrieval/blame failure). Keeps the bullets
// and check guidance for the agent without forcing user-facing chatter over shared-word guesses.
function isWeakOnlyAdvisory(
  decisions: RelatedDecision[],
  opts: AdvisoryRenderOpts,
  wrote: RelatedDecision[],
  retrievalFailed: boolean,
  verdict: VerdictOutcome,
): boolean {
  const localScores = opts.localScores ?? false;
  return (
    wrote.length === 0 &&
    verdict.kind === 'not_requested' &&
    !retrievalFailed &&
    !opts.couldNotAttribute &&
    decisions.length > 0 &&
    decisions.every((d) => isWeakLocalMatch(d, localScores))
  );
}

// A title reaches the agent too, so it gets the excerpt's redaction and control stripping.
function safeTitle(title: string): string {
  return flatten(redactSecrets(title).text).replace(CONTROLS, '');
}

// One writer of the bullet format. `budget.left` is shared by every list in one output.
function decisionBullets(decisions: RelatedDecision[], budget: { left: number }, now: number, focus = '', localScores = false): string[] {
  return newestFirst(decisions).flatMap((d) => {
    const excerpt = excerptOf(d, budget.left, focus);
    budget.left -= excerpt.length;
    const head = `- ${dateTag(d)}${safeTitle(d.title)}${matchNote(d, localScores)}${replacedNote(d)}${partlyReplacedNote(d)}${laterNote(d)}${authorNote(d)}${stalenessNote(d, now)}${reviewByNote(d, now)}`;
    return excerpt ? [head, `  ${excerpt}`] : [head];
  });
}

// Retrieval finds decisions on the same SUBJECT. It does not encode opposition - a measurement
// put the agreeing pair at cosine 0.38 against the contradicting pair at 0.31 - so this
// wording must never assert a conflict. Saying "related" is the honest claim and the useful one.
export function buildRelatedOutput(
  decisions: RelatedDecision[],
  opts: AdvisoryRenderOpts,
  wrote: RelatedDecision[] = [],
  retrievalFailed = false,
  verdict: VerdictOutcome = { kind: 'not_requested' },
  focus = '',
): unknown | null {
  const budget = { left: EXCERPT_TOTAL_BUDGET_CHARS };
  const now = opts.now ?? Date.now();
  // `git blame` names these deterministically: they are not a guess about the subject, they put these exact lines here.
  const writerBlock = wrote.length
    ? [
        `Align decision graph: the lines this edit changes were written by ${wrote.length > 1 ? `${wrote.length} prior decisions` : 'a prior decision'} (found with git blame, not content search):`,
        ...decisionBullets(wrote, budget, now),
        'Check that this change still honours what they decided before continuing.',
      ]
    : [];
  const closing = opts.pre
    ? 'Reconcile with these decisions or confirm with the user before writing this change.'
    : 'Reconcile with these decisions or confirm with the user before continuing.';
  // An adjudicated answer replaces the "related, not adjudicated" block: it says more.
  const verdictBlock =
    verdict.kind === 'conflicting'
      ? [conflictContext(verdict.conflicts, closing)]
      : verdict.kind === 'ask'
        ? verdict.refused
          ? [conflictContext(verdict.conflicts, closing)]
          : [
              'Align decision graph: ask the user before this change.',
              ...verdict.conflicts.map(conflictBullet),
              `Ask the user before ${opts.pre ? 'writing this change' : 'continuing'}.`,
            ]
      : verdict.kind === 'aligned'
        ? [`Align decision graph: checked this change against ${verdict.checked || 'the'} related decision${verdict.checked === 1 ? '' : 's'} and found no conflict.`]
        : [];
  const related = verdictBlock.length
    ? verdictBlock
    : decisions.length
    ? [
        `${wrote.length ? 'Also, ' : 'Align decision graph: '}${decisions.length} prior decision${decisions.length > 1 ? 's relate' : ' relates'} to this change:`,
        ...decisionBullets(decisions, budget, now, focus, opts.localScores ?? false),
        'These are related by content search and have NOT been adjudicated. Check whether any of them opposes this change before continuing.',
      ]
    : [];
  const summary = [
    ...writerBlock,
    ...related,
    // Titles with no verdict: say why, and never let it read as a pass.
    ...(verdict.kind === 'timeout'
      ? ['Align could not check this change in time, so there is no verdict and the change is UNVERIFIED.']
      : verdict.kind === 'no_verdict' || (verdict.kind === 'ask' && verdict.unchecked)
        ? ['Align could not reach a verdict on this change, so it is UNVERIFIED.']
        : []),
    ...(opts.deferredStarted ? [DEFERRED_STARTED_LINE] : []),
    ...(retrievalFailed ? ['Align could not check this change against the rest of the decision graph (retrieval failed or timed out); treat the rest as UNVERIFIED.'] : []),
    ...(opts.couldNotAttribute ? [blameNote(opts.couldNotAttribute)] : []),
    ...(opts.staleGraph ? [opts.staleGraph] : []),
    ...(opts.earlierVerdict ? [opts.earlierVerdict] : []),
    // The model is the only reader of this text; without this line the user cannot tell the hook ran. Two cases skip it:
    // - the only news is an earlier verdict: nothing was checked against anything this time.
    // - every surfaced hit is a local weak match with no stronger signal (an earlier verdict is one), so the agent
    //   still checks them quietly instead of interrupting the user over shared-word guesses.
    ...((opts.earlierVerdict && !writerBlock.length && !related.length && !retrievalFailed && verdict.kind === 'not_requested')
      || (!opts.earlierVerdict && isWeakOnlyAdvisory(decisions, opts, wrote, retrievalFailed, verdict))
      ? []
      : ['Tell the user in one line which of these you checked against and whether this change agrees with it.']),
  ].join('\n');
  return renderForHost(summary, opts, false);
}

// Said only when a background check really started. Not "UNVERIFIED forever": the verdict comes back as advice on the next edit of the file.
const DEFERRED_STARTED_LINE = 'A background check of this change has started and keeps running after this hook returns. If it finds a conflict, Align shows it on your next edit to this file.';

// A check that could not run is not a pass. Silence here would be
// indistinguishable from "nothing found", which is the exact fail-open both tickets closed.
/** Blame could not look. A decision may have written these lines, so the answer is incomplete, not empty. */
function blameNote(why: 'timed out' | 'git failed'): string {
  return `Align could not check which decisions wrote the lines this edit changes (git blame ${why === 'timed out' ? 'timed out' : 'failed'}). One of them may have, so treat this edit as UNVERIFIED for that.`;
}

export function buildUnknownOutput(opts: AdvisoryRenderOpts): unknown | null {
  const summary = [
    'Align could not check this change against the decision graph (retrieval failed or timed out).',
    'Treat it as UNVERIFIED rather than approved - run `align check` manually if it matters.',
    ...(opts.couldNotAttribute ? [blameNote(opts.couldNotAttribute)] : []),
    ...(opts.earlierVerdict ? [opts.earlierVerdict] : []),
  ].join('\n');
  return renderForHost(summary, opts, false);
}

/**
 * What a deferred verdict is stored and matched under: the PROPOSED CHANGE, and
 * deliberately not just its text.
 *
 * `proposedChangeText` is a lossy projection. An Edit's `new_string` and a Write's
 * whole-file `content` can be byte-identical while being completely different proposals,
 * and the same `new_string` aimed at another file is a third. Keying a deny on the text
 * alone lets one verdict answer all three, which is exactly the "denies an unrelated later
 * edit" failure the whole design is meant to avoid.
 */
interface ChangeIdentity {
  toolName: string;
  filePath: string;
  oldString: string;
  text: string;
}

function changeIdentityOf(payload: HookPayload | null): ChangeIdentity {
  const input = payload?.tool_input;
  // Multi-file and MultiEdit batches carry per-edit paths/old_string/content inside edits[], so include
  // them in oldString to keep distinct batches from colliding on the same deferred verdict hash.
  const oldString = typeof input?.old_string === 'string'
    ? input.old_string
    : Array.isArray(input?.edits)
      ? input.edits
          .map((e) => `${e?.file_path ?? ''}\u001f${e?.content !== undefined ? 'w' : 'e'}\u001f${e?.old_string ?? ''}\u001f${(e?.new_string ?? e?.content ?? '').length}`)
          .join('\u001e')
      : '';
  return {
    toolName: payload?.tool_name ?? '',
    filePath: input?.file_path ?? '',
    oldString,
    text: proposedChangeText(input),
  };
}

/**
 * ONE writer of the identity format, used by the hook that stores a key and by the
 * adjudicator that re-derives it. Two implementations of this would be two writers of one
 * fact, and they would disagree silently - a verdict nothing can ever match. NUL separates
 * the fields so concatenation cannot forge a collision across them.
 */
function identityHashOf(id: ChangeIdentity): string {
  return contentHashOf([id.toolName, id.filePath, id.oldString, id.text].join('\0'));
}

// Render conflicts as a concise, actionable nudge for the agent's context.
function conflictContext(conflicts: Array<AdvisoryConflict & { refused?: boolean }>, closing: string): string {
  const lines = conflicts.map(conflictBullet);
  // A refused answer gets no closing line that offers a way on, live or replayed from the store.
  if (conflicts.some((c) => c.refused)) return ['Align decision graph: do not make this change.', ...lines, REFUSED].join('\n');
  const asked = conflicts.length > 0 && conflicts.every((c) => !mayRefuse(c));
  return [
    asked
      ? `Align decision graph: a question for the owner of ${conflicts.length} prior decision${conflicts.length > 1 ? 's' : ''}, from a model's verdict (not a refusal):`
      : `Align decision graph: this change may conflict with ${conflicts.length} prior decision${conflicts.length > 1 ? 's' : ''}:`,
    ...lines,
    closing,
  ].join('\n');
}

// The host agents whose hook output contract we can speak. `text` is the universal
// fallback for a host that just runs a command and shows whatever it printed.
export type AdvisoryFormat = 'claude' | 'codex' | 'cursor' | 'copilot' | 'gemini' | 'pi' | 'opencode' | 'text';

export interface AdvisoryRenderOpts {
  pre: boolean;
  format: AdvisoryFormat;
  blockOnCritical: boolean;
  /** Epoch ms for the staleness cue; tests inject it. Defaults to the clock at the render edge. */
  now?: number;
  /** Set when git blame could not look at the lines a pre-edit changes, so the output says so. */
  couldNotAttribute?: 'timed out' | 'git failed';
  /** One line naming how far the graph is behind the repo, when it is well behind (import-head.ts). */
  staleGraph?: string;
  /** The scores came from the local graph, so they can be compared with the weak-match line. */
  localScores?: boolean;
  /** What a check that finished after an earlier edit's window found, already worded (hook-deferred.ts earlierVerdictNote). */
  earlierVerdict?: string;
  /** A background check of THIS change really started, and its verdict will be shown on the next edit of the file. */
  deferredStarted?: boolean;
}

// Called from runAdvisory's deferred-verdict short-circuit: the hook itself is
// retrieval-only, so the ONLY thing that reaches these blocking branches is a verdict the
// background adjudicator recorded for this exact change.
//
// Render the conflicts into whatever shape the host reads off stdout. One engine, N
// hosts - every field name here comes from that host's published hook schema:
//
//   claude  Pre: hookSpecificOutput.additionalContext, or permissionDecision:'deny'
//           Post: hookSpecificOutput.additionalContext
//   codex   Claude Code's shape verbatim (Codex hooks reference documents the same
//           hookSpecificOutput block, additionalContext included).
//   cursor  preToolUse reads {permission, user_message, agent_message} and nothing else,
//           so a non-blocking pre-check emits NOTHING; postToolUse carries
//           {additional_context}. The Gemini split.
//   copilot preToolUse reads {permissionDecision, permissionDecisionReason}; postToolUse
//           carries {additionalContext}. Same split. A non-zero exit DENIES there, which
//           is one more reason this command exits 0 without exception.
//   gemini  BeforeTool: decision:'deny' + reason. It has NO additionalContext channel,
//           so a non-blocking pre-check emits NOTHING and lets AfterTool carry it.
//           AfterTool: hookSpecificOutput.additionalContext
//   pi      tool_call can only block, so non-blocking findings come back as {context}
//           for the extension to replay into that call's tool_result content.
//   text    plain prose
//
// Blocking is always the opt-in `--block-on-critical` path AND only on a CRITICAL
// conflict, and never after the edit has already landed. Fail-open is the whole point:
// a guardrail that blocks on every edit gets turned off.
export function buildAdvisoryOutput(
  conflicts: AdvisoryConflict[],
  opts: AdvisoryRenderOpts,
): unknown | null {
  const closing = opts.pre
    ? 'Reconcile with these decisions or confirm with the user before writing this change.'
    : 'Reconcile with these decisions or confirm with the user before continuing.';
  const summary = conflictContext(conflicts, closing);
  const blocking = opts.pre && opts.blockOnCritical && conflicts.some((c) => c.severity === 'critical' && mayRefuse(c));

  return renderForHost(summary, opts, blocking);
}

// One writer of each host's output shape. Conflicts, related decisions and "could not check"
// differ only in their BODY - the wrapping is identical, so it lives here once.
function renderForHost(summary: string, opts: AdvisoryRenderOpts, blocking: boolean): unknown | null {
  const hookEventName = opts.pre ? 'PreToolUse' : 'PostToolUse';
  switch (opts.format) {
    case 'gemini':
      if (opts.pre) return blocking ? { decision: 'deny', reason: summary } : null;
      return { hookSpecificOutput: { additionalContext: summary } };

    // pi and OpenCode share this shape. Both have exactly two channels and reach them
    // differently: pi's tool_call returns {block}, OpenCode's tool.execute.before blocks
    // by throwing; pi patches tool_result.content, OpenCode mutates the result object
    // its caller then returns. Same contract, so one branch rather than two writers.
    case 'pi':
    case 'opencode':
      return blocking ? { block: true, reason: summary } : { context: summary };

    case 'cursor':
      if (opts.pre) return blocking ? { permission: 'deny', user_message: summary, agent_message: summary } : null;
      return { additional_context: summary };

    case 'copilot':
      if (opts.pre) return blocking ? { permissionDecision: 'deny', permissionDecisionReason: summary } : null;
      return { additionalContext: summary };

    case 'text':
      return summary;

    case 'codex':
    default:
      if (blocking) {
        return { hookSpecificOutput: { hookEventName, permissionDecision: 'deny', permissionDecisionReason: summary } };
      }
      return { hookSpecificOutput: { hookEventName, additionalContext: summary } };
  }
}
