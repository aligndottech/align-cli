import { countOf, sourceLabel } from '../lib/human-text.js';
import { resolveEnv } from '../lib/resolve-env.js';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { createConfigStore, type EnvName } from '../lib/config.js';
import { createGatewayClient } from '../lib/gateway-client.js';
import type { SearchResults } from '../lib/gateway-client.js';
import { localCitationFor } from '../lib/commit-cite.js';
import { navigableSourceUrl } from '../lib/decision-links.js';
import { ABSTENTION_SENTINEL, explainAbstention, isAbstention, type LlmFailure, noProviderHintLines, RECOMMENDED_OLLAMA_PULL, synthesiseDetailed } from '../lib/local-llm.js';
import type { EvidenceDecision } from '../lib/ask-evidence.js';
import { renderAnswer } from '../lib/answer-render.js';
import { recordFunnelStage } from '../lib/usage-telemetry.js';
import { formatWhen } from '../lib/format-date.js';
import { resolveScopeOpts } from '../lib/repo-identity.js';
import { commitsBehind, staleGraphLine } from '../lib/import-head.js';
import { decisionsForFile } from '../lib/file-decisions.js';
import { askGapHints } from '../lib/connect-prompt.js';
import { getGitIdentities, hasOtherCommitters } from '../lib/git.js';
import { answeredBySomeoneElse, inviteNudgeLine } from '../lib/invite-prompt.js';
import { extractReason, withReasons } from '../lib/reason-extract.js';
import { allWeak, excerptBody, excerptOf, isWeak, LIST_DISPLAY_CAP, matchNoun } from '../lib/ask-listing.js';

function wrapText(text: string, indent: string, maxWidth: number): string[] {
  const words = text.split(' ');
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (current && (current + word).length > maxWidth) {
      lines.push(indent + current.trimEnd());
      current = '';
    }
    current += `${word} `;
  }
  if (current.trim()) lines.push(indent + current.trimEnd());
  return lines;
}

function isFilePath(arg: string): boolean {
  return arg.startsWith('./') || arg.startsWith('../') || arg.includes('/') || existsSync(arg);
}

type SearchHit = SearchResults['results'][number];

/**
 * The date a source line shows. The decision's own date when the graph has it
 * (local mode, from the source's timestamp), else the minute it was captured - which is
 * what every line showed before, so a cloud result renders byte-for-byte as it did, and
 * a local row that will never get a date (a docs section, an `align capture`) still reads
 * "today" on the day it was imported. Kept that way on purpose (the plan's open question
 * 6); suppressing it is a visible removal for its own decision. One derivation for the
 * synthesis sources and the list fallback: the two paths had already drifted on the cite
 * once (Copilot, #124).
 */
function decidedWhen(d: SearchHit): string {
  return formatWhen(d.decided_at ?? d.created_at);
}

/**
 * One source line, same fields the MCP surface serves (align-stack#1442 added
 * `cite` so consumers COPY citations instead of composing them - this renderer
 * was the one consumer still printing a raw UUID). The cite replaces the id
 * when present; a decision with no cite (Slack, a meeting) keeps its id, which
 * `align decisions show <id>` needs. Platform is printed on every line: a
 * GitHub PR agreeing with a Slack thread is the cross-tool claim made visible,
 * and it is invisible if every line looks alike (the lesson).
 */
function sourceLine(d: SearchHit): string {
  // Derive the cite when the wire omits it (the prod REST path predates
  // align-stack#1442); the UUID is the last resort, kept only because
  // `align decisions show <id>` consumes it.
  const cite = d.cite ?? localCitationFor(d.source_url);
  const ref = cite ? ` (${cite})` : ` (${d.id})`;
  const platform = d.platform ? chalk.magenta(` [${d.platform}]`) : '';
  const statusLabel = d.status && d.status !== 'active' ? chalk.yellow(` [${d.status}]`) : '';
  const who = d.author?.name ? chalk.cyan(` ← ${d.author.name}`) : '';
  const when = decidedWhen(d);
  const whenLabel = when ? chalk.dim(` · ${when}`) : '';
  return chalk.dim(`    - ${d.title}${ref}`) + platform + statusLabel + who + whenLabel;
}

/**
 * One retrieved decision as the structured evidence the synthesiser quotes from. `ref` is
 * the SAME handle the source list below the answer prints (the cite, else the id), so a citation
 * in the answer matches a line the reader can see. The date is the day it was DECIDED: created_at
 * is capture time, which would present an import date as a decision date, so it is never used.
 */
function evidenceOf(d: SearchHit): EvidenceDecision {
  const date = d.decided_at && !Number.isNaN(Date.parse(d.decided_at)) ? d.decided_at.slice(0, 10) : undefined;
  return {
    id: d.id,
    title: d.title,
    summary: d.summary ?? '',
    ref: d.cite ?? localCitationFor(d.source_url) ?? d.id,
    ...(date ? { date } : {}),
    ...(d.platform ? { platform: d.platform } : {}),
    ...(d.similarity !== undefined ? { similarity: d.similarity } : {}),
  };
}

/** The indented link under a source line - where it was DECIDED, clickable. */
function sourceLink(d: SearchHit, showRepo = false): string | null {
  // A cloud result can carry a synthetic align://claimed/... identity
  // rather than a real place - navigableSourceUrl drops it so nothing renders a dead link.
  const url = navigableSourceUrl(d.source_url);
  return url ? chalk.dim(`      ${sourceLabel(url, { showRepo })}`) : null;
}

/**
 * The gap hint, once, after the rows: how many of them cite something the graph cannot
 * read yet, and the command that fixes it. Printed per row it was the same sentence five
 * times. Absent for a cloud result, which carries no external_references (the hosted
 * gateway does not store decision_refs yet).
 */
function printGapHints(rows: SearchHit[], isConnected: (connectorId: string) => boolean, trailingBlank: boolean): void {
  const hints = askGapHints(rows.map((d) => ({ refs: d.external_references ?? [] })), isConnected);
  for (const h of hints) console.log(chalk.dim(`  ${h}`));
  // The caller's own blank line follows when it has one; the list path does not.
  if (hints.length && trailingBlank) console.log('');
}

/**
 * "5 decisions across github, linear, slack" - printed only when results
 * genuinely span more than one platform. The claim is earned, never decorative:
 * a single-platform result set prints nothing.
 */
function crossToolHeader(results: SearchHit[]): string | null {
  const platforms = [...new Set(results.map((d) => d.platform).filter(Boolean))] as string[];
  if (platforms.length < 2) return null;
  return chalk.dim(`  ${countOf(results.length, 'decision')} across ${platforms.join(', ')}`);
}

export function registerAskCommand(program: Command): void {
  program
    .command('ask <query>')
    .description('Ask a question about your decision graph, or pass a file path to find related decisions')
    .option('--env <env>', 'Environment')
    .option('--limit <n>', 'Max answers', '8')
    .option('--repo <name>', 'Scope to one repo - short name, owner/repo, or full identity (local mode only)')
    .option('--all', 'Search every repo, not just the current one (local mode only)')
    .option('--json', 'Print the matching decisions as JSON (no prose answer, no AI call)')
    .action(async (query: string, opts: { env?: EnvName; limit: string; repo?: string; all?: boolean; json?: boolean }, cmd: Command) => {
      const config = createConfigStore();
      const envName = resolveEnv(opts.env, { preferLocalEmbedded: true });
      const client = createGatewayClient(config.getEnvironment(envName));
      // Undefined means "no opinion" - searchDecisions applies its own default
      // (current repo, or everywhere outside one) exactly as if neither flag were typed.
      const scope = resolveScopeOpts({ repo: opts.repo, all: opts.all }, envName, (m) => console.log(chalk.yellow(`  ${m}`)));
      // Same "does local mode hold a saved token" check status.ts and local.ts
      // use. Only ever consulted when a result carries external_references, which today
      // means local mode - a cloud result has none.
      const isConnected = (id: string) => config.isConnected(envName, id);

      // Local identity for the invite nudge - two cheap `git config` reads,
      // computed once regardless of which nudge path fires below. Outside a git repo (or
      // with no identity configured), both come back null and every comparison below
      // stays conservatively "not someone else" rather than guessing (invite-prompt.ts).
      const identity = await getGitIdentities();

      // Pass the query through unchanged: the gateway's smart-search strategy
      // selector routes natural-language questions to semantic search. Stripping
      // the question word turned questions into keyword phrases that matched
      // nothing. File paths were already passed through verbatim.
      const filePath = isFilePath(query);
      const searchQuery = query;
      const spinner = ora('').start();

      // How far the graph is behind this repo, read beside the search; one line on stderr, never a block.
      const behind = commitsBehind(process.cwd()).catch(() => null);
      try {
        const limit = parseInt(opts.limit, 10);
        // A file in local mode is answered from the decisions about THAT FILE: the ones that wrote it (git blame), then the
        // ones related to what it says. Searching for the path string matched whatever shared words with it.
        const env = config.getEnvironment(envName);
        const fileAbs = path.resolve(process.cwd(), query);
        let results = filePath && env.mode === 'local-embedded' && env.localDbPath && existsSync(fileAbs)
          ? await answerForFile(fileAbs, env.localDbPath, client, limit)
          : await client.searchDecisions(searchQuery, limit, undefined, scope);
        const stale = staleGraphLine(await behind);
        if (stale) console.error(chalk.dim(`  ${stale}`));

        // Auto-widen, stage 1: the scoped search found nothing at all. Found live
        // 2026-09-02, the same evening the scoping shipped: a cross-repo question
        // asked from the wrong directory had its answer one --all away, and the tool
        // told the user to go and type it. Scoped-first stays (unscoped search blended
        // repos - the bug that was fixed); widening on a definite miss is the tool doing
        // what its own hint said, before giving up. Never behind an explicit --repo or
        // --all: those are the user constraining the search on purpose.
        const canWiden = !opts.all && !opts.repo;
        let widenedFrom: string | null = null;
        let widenAttempted = false;
        if (!results.results.length && results.scope && canWiden) {
          widenAttempted = true;
          const wholeGraph = await client.searchDecisions(searchQuery, limit, undefined, { all: true });
          if (wholeGraph.results.length) {
            widenedFrom = results.scope;
            results = wholeGraph;
          }
        }

        // The machine shape stops here - retrieval, scope, and whether it widened.
        // No synthesis: an agent reading JSON has its own model, and a script has no use for
        // prose. Empty is an empty array, never the human "build your graph" hint below.
        if (opts.json) {
          spinner.stop();
          for (const note of results.notes ?? []) process.stderr.write(`${note}\n`);
          process.stdout.write(`${JSON.stringify({ query, scope: results.scope ?? null, widened_from: widenedFrom, results: withReasons(results).results, ...(results.notes ? { notes: results.notes } : {}) })}\n`);
          return;
        }

        // LM: a decision a person's marks kept out of this answer is named, so a silence is never unexplained.
        for (const note of results.notes ?? []) console.error(chalk.dim(`  ${note}`));

        // The spinner's lifetime is the lifetime of the WORK, not of the first search.
        // It used to stop here, so the first synthesis - seconds on a local model - ran
        // against a blank line and read as a hang; stage 2 then restarted it, which was
        // the same gap patched on one path (Copilot on #236). One lifetime: it stops
        // right before the first line of output, in whichever branch prints one, and
        // the catch below fails it if anything in between throws.
        if (!results.results.length) {
          spinner.stop();
          console.log('');
          // "a question returns nothing, and the repo has other committers" - the
          // second invite-nudge moment. Never asked for a file-path lookup (that framing is
          // "related decisions", not a question); one extra `git log`, only on the path
          // that was already returning nothing (the same discipline graphHasDecisions
          // below already follows), and defensively false with no local identity to
          // compare against or outside a git repo at all (hasOtherCommitters in git.ts).
          const otherCommitters = !filePath && await hasOtherCommitters(identity);
          if (filePath) {
            console.log(chalk.dim(`  No decisions found for ${query}.`));
            console.log(chalk.dim('  Import from more sources to build context:'));
          } else {
            // "Build your graph first" is a claim about the GRAPH, and zero search results
            // are only evidence about the QUERY. A tester was told to build a graph
            // he had just filled, because the question `setup --local`'s outro suggests
            // ("What decisions exist in this codebase?") is ABOUT the graph rather than in
            // it, so it matches nothing semantically and falls under the threshold.
            //
            // Sending someone to re-import a full graph is the worse of the two errors: it
            // reads as the import never having worked. So ask the graph before saying it is
            // empty. One extra call, only on the path that was already returning nothing.
            //
            // `{ all: true }` here is NOT the user's scope choice - it is always
            // unscoped, because the question this check answers is "does the GRAPH have
            // anything in it", not "does this repo". Without it, being inside a repo with
            // zero decisions (while another repo holds hundreds) would answer "no decisions
            // found, build your graph first" - false, and the exact failure this ticket
            // exists to prevent, just moved from retrieval into this diagnostic.
            let graphHasDecisions: boolean | undefined;
            try {
              const some = await client.listDecisions({ limit: 1, all: true });
              graphHasDecisions = Array.isArray(some) && some.length > 0;
            } catch {
              // A cloud token that has expired throws here. Leave the answer unknown and
              // keep the old message: this diagnostic must never make things worse than
              // before it existed.
            }

            if (graphHasDecisions) {
              // Unqualified now: `decisions` prefers the local graph the same
              // way ask, search and import do, so the bare command is the right one to print
              // for every user. It carried `--env ${envName}` while that was not true.
              const listCmd = 'align decisions list';
              if (results.scope && widenAttempted) {
                // The auto-widen already searched everything, so suggesting --all here
                // would promise a re-run that cannot find more than this run just did.
                console.log(chalk.dim(`  Nothing matched "${query}" in ${results.scope} or the rest of your graph.`));
                console.log(chalk.dim('  Try different words, or list what is in there:'));
              } else if (results.scope) {
                // Named because it is the reason nothing matched here, and distinguishes
                // "not in THIS repo" from "not anywhere" (the lesson, extended to scope).
                // Reachable only under an explicit --repo, which the widen respects.
                console.log(chalk.dim(`  Nothing matched "${query}" in ${results.scope}.`));
                console.log(chalk.dim('  Try --all to search your whole graph, or list what is in this repo:'));
              } else {
                console.log(chalk.dim(`  Nothing matched "${query}", but your graph is not empty.`));
                console.log(chalk.dim('  Try different words, or list what is in there:'));
              }
              console.log(chalk.dim(`    ${listCmd}`));
              console.log('');
              if (otherCommitters) console.log(chalk.dim(`  ${inviteNudgeLine('empty-with-committers')}\n`));
              return;
            }

            console.log(chalk.dim('  No decisions found. Build your graph first:'));
            console.log(chalk.dim('    align connect'));
          }
          console.log(chalk.dim('    align connect linear   # or jira, slack, notion, confluence'));
          console.log('');
          if (otherCommitters) console.log(chalk.dim(`  ${inviteNudgeLine('empty-with-committers')}\n`));
          return;
        }

        // Conversational synthesis for natural-language questions (not file paths).
        // Uses the user's own AI provider (configured key / env var / local Ollama)
        // via synthesiseDetailed, which reports WHY when there is no answer - carried
        // here so the list fallback below can say it, rather than re-read a module
        // getter that a concurrent call could have cleared.
        //
        // Runs BEFORE the scope header prints: the auto-widen below can change what was
        // actually answered from, and a header naming a scope the answer then abandoned
        // would be wrong the moment it mattered.
        let synthFailure: LlmFailure | undefined;
        let answer: string | null = null;
        if (!filePath) {
          const synth = await synthesiseDetailed(
            query,
            results.results.map(evidenceOf),
          );
          answer = synth.ok ? synth.text : null;
          if (!synth.ok) synthFailure = synth.failure;

          // Nothing at all to write prose with: no env key, no saved key, no Ollama (the chain
          // already probed it - `no_provider` is its verdict, so this adds no probe). On a
          // terminal, offer a key HERE rather than in the first-run wizard, where a key asked
          // for just before align opens the agent reads as something the agent needs (it is
          // not). Once: "Not now" is remembered. Never under --json (returned above) or
          // without a terminal, where the ranked list prints exactly as before.
          if (
            synthFailure?.kind === 'no_provider'
            && process.stdin.isTTY && process.stdout.isTTY
            // Inside a launched agent its shell has a PTY, but nobody is there to answer -
            // a prompt would block the agent's command (L1).
            && !process.env['ALIGN_WRAPPED']
            && !config.isAskKeyOfferDismissed()
          ) {
            spinner.stop();
            const { offerAskProviderKey } = await import('../lib/ask-key-offer.js');
            if (await offerAskProviderKey(config) === 'configured') {
              spinner.start();
              const retry = await synthesiseDetailed(
                query,
                results.results.map(evidenceOf),
              );
              answer = retry.ok ? retry.text : null;
              synthFailure = retry.ok ? undefined : retry.failure;
            }
          }

          // Auto-widen, stage 2: the scoped search DID return candidates, and the model
          // read them and abstained (the mandated sentinel makes that detectable). Weak
          // same-repo lookalikes with the real answer in another repo is exactly the
          // live case: retrieval succeeded, the scope was the problem. One extra local
          // search plus one extra model call, only on the path that was about to print
          // "The context does not answer this question" at someone whose graph holds
          // the answer.
          if (answer && isAbstention(answer) && results.scope && canWiden && !widenedFrom) {
            const wholeGraph = await client.searchDecisions(searchQuery, limit, undefined, { all: true });
            if (wholeGraph.results.length) {
              const second = await synthesiseDetailed(
                query,
                wholeGraph.results.map(evidenceOf),
              );
              // Adoption rule, measured against a real model (2026-09-02 probes): on
              // implicit-only context the model can emit the sentinel AND keep talking -
              // the forbidden deny-then-deliver, with the actual answer in the tail. A
              // denial with an informative tail beats a bare sentinel, so:
              //   - a BARE-sentinel scoped answer adopts whatever the widened pass
              //     produced (it cannot be less informative, and even an identical
              //     abstention gains the honest whole-graph framing);
              //   - a scoped answer that already carries a tail only upgrades to a
              //     CLEAN widened answer - swapping one hedged answer for another loses
              //     the accurate scope header for nothing.
              const scopedWasBare = answer.trim() === ABSTENTION_SENTINEL;
              if (second.ok && (scopedWasBare || !isAbstention(second.text))) {
                widenedFrom = results.scope;
                results = wholeGraph;
                answer = second.text;
              }
            }
          }
        }
        spinner.stop();

        // Named up front so a reader knows what was searched before reading an
        // answer that might be missing something they know exists in another repo.
        if (widenedFrom) {
          console.log(chalk.dim(`  Nothing in ${widenedFrom} answered - widened to your whole graph`));
        } else if (results.scope) {
          console.log(chalk.dim(`  Answering from ${results.scope} (--all searches every repo)`));
        }

        // A non-empty answer is the funnel's activation moment - emitted here,
        // before rendering branches (the synthesized-answer path returns early). The
        // once-per-install guard lives inside recordFunnelStage. Fired without await
        // (Copilot on #215): a blackholed gateway would otherwise stall the answer by
        // the 2s telemetry timeout; the emitter never throws, and the postAction hook's
        // own awaited send keeps the process alive long enough for this one to land.
        void recordFunnelStage(config.getEnvironment(envName), 'first_useful_decision', 'ask');

        if (!filePath) {
          if (answer) {
            console.log('');
            // Rendered before wrapping: the ANSI codes are invisible but count as
            // characters, so lines wrap a little early rather than a little late.
            for (const line of wrapText(renderAnswer(explainAbstention(answer)), '  ', 76)) console.log(line);
            console.log('');
            console.log(chalk.dim('  Sources:'));
            const shown = results.results.slice(0, 5);
            const span = crossToolHeader(shown);
            if (span) {
              console.log(span);
              console.log('');
            }
            for (const d of shown) {
              console.log(sourceLine(d));
              // No scope means several repos were searched (--all, a widened search, or no repo here).
              const link = sourceLink(d, !results.scope);
              if (link) console.log(link);
            }
            printGapHints(shown, isConnected, false);
            console.log('');
            // The invite nudge's clearest moment - the graph just answered from a
            // decision someone else made. Replaces the old "5+ results" heuristic, which
            // fired on graph SIZE and had nothing to do with whether a teammate was
            // actually the one who decided this.
            if (answeredBySomeoneElse(shown.map((d) => d.author), identity)) {
              console.log(chalk.dim(`  ${inviteNudgeLine('answered-by-other')}`));
              console.log('');
            }
            return;
          }
        }

        // Scores are only comparable to the weak-match floor in local mode, where
        // they are dense cosine; a cloud result is on the gateway's own scale.
        const localScores = config.getEnvironment(envName).mode === 'local-embedded';

        // The guidance for "no answer was written", built first so a terminal can show it
        // ABOVE the list (it is the one honest line, and used to sit under up to 500 lines).
        const guidance: string[] = [];
        let reason = '';
        if (!filePath) {
          // A running Ollama with no vetted model used to answer anyway, with
          // whatever it listed first. It now declines, so name the models it has rather
          // than telling someone who is already running a provider to configure one.
          const unvetted = synthFailure?.kind === 'unrecognised_local_models' ? synthFailure.models : null;
          const failure = synthFailure?.kind === 'provider_stopped' ? synthFailure : null;
          const unavailable = synthFailure?.kind === 'providers_unavailable' ? synthFailure : null;
          if (unvetted) {
            reason = 'no recognised AI model is running, so no answer was written';
            guidance.push(chalk.dim('  No answer written: Ollama is running, but none of these'));
            guidance.push(chalk.dim('  models are recognised for decision synthesis.'));
            for (const m of unvetted) guidance.push(chalk.dim(`    - ${m}`));
            guidance.push(chalk.dim(`  Pull one:     ollama pull ${RECOMMENDED_OLLAMA_PULL}`));
            guidance.push(chalk.dim('  Or name one:  ALIGN_OLLAMA_MODEL=<model>'));
          } else if (failure) {
            // The chain stopped rather than demoting to a weaker model. Name
            // the model that failed - the key hint would be wrong for a user whose
            // provider is configured and answering.
            reason = 'the AI model returned an unusable response, so no answer was written';
            guidance.push(chalk.dim(`  No answer written: ${failure.model} (${failure.provider}) returned an`));
            guidance.push(chalk.dim(`  unusable response (${failure.detail}). A weaker model was not asked in`));
            guidance.push(chalk.dim('  its place. Retry, or configure a different provider.'));
          } else if (unavailable) {
            // A provider WAS configured and none of them answered. The key nudge
            // below would be the wrong signpost - it reads as "your provider is not
            // supported" to the one user who took the trouble to configure us.
            // "did not answer", not "unreachable": this path also carries availability-class
            // REJECTIONS (401/403/404), where the endpoint answered perfectly well and turned
            // us down. The first wording contradicted this file's own test fixture, which
            // asserts an HTTP 401 case.
            reason = 'no configured AI model answered, so no answer was written';
            guidance.push(chalk.dim('  No answer written: no configured provider answered.'));
            for (const t of unavailable.tried) {
              guidance.push(chalk.dim(`    - ${t.provider}: ${t.detail}`));
            }
            guidance.push(chalk.dim('  Check the endpoint and key, or configure a different provider.'));
          } else {
            reason = 'no AI model is set up, so no answer was written';
            for (const line of noProviderHintLines()) guidance.push(chalk.dim(`  ${line}`));
          }
        }
        // Guidance above the list on a terminal; after it when piped, where the list is the
        // payload and the caller reads top to bottom.
        const guidanceFirst = Boolean(process.stdout.isTTY);

        // Width: the terminal's when there is one, else a fixed 74 so piped output is the
        // same everywhere. Never below 40, never above 100 (long lines are the wall).
        const cols = process.stdout.isTTY ? process.stdout.columns : undefined;
        const wrapWidth = cols ? Math.min(100, Math.max(40, cols - 6)) : 74;
        // Typing --limit means "show me this many"; otherwise cap what the list prints.
        const explicitLimit = cmd.getOptionValueSource('limit') === 'cli';
        const listed = explicitLimit ? results.results : results.results.slice(0, LIST_DISPLAY_CAP);
        // Weak is judged over what is SHOWN, so the summary never contradicts the rows under it.
        const reasonOf = (d: { title: string; summary?: string }) => extractReason(d.title, d.summary);
        const weakSet = localScores && allWeak(listed.map((d) => d.similarity));

        if (filePath) {
          console.log(chalk.bold(`\n  Decisions related to ${query}\n`));
        } else {
          // ONE summary line, first, saying what the list is. "related", not
          // "matching": no model has judged any of them relevant, and the old header read
          // as if they answered. Still the size of the RESULT SET, not of the graph (`align
          // local status` prints a count of the graph - two commands, two numbers).
          const best = Math.max(...listed.map((d) => d.similarity ?? 0));
          const lead = weakSet
            ? `all weak matches (best ${(best * 100).toFixed(0)}%)`
            : 'none judged relevant yet';
          console.log(chalk.bold(`\n  ${matchNoun(results.count)}, ${lead}: ${reason}\n`));
          // The answer-shaped thing first. Only for a top match that clears the weak
          // floor (local scores are the calibrated ones) and only when it STATES a reason.
          const top = listed[0];
          const topReason = top && localScores && !isWeak(top.similarity) ? reasonOf(top) : null;
          if (top && topReason) {
            const pct = top.similarity !== undefined ? ` (${(top.similarity * 100).toFixed(0)}%)` : '';
            console.log(chalk.bold(`  Best match: ${top.title}${pct}`));
            for (const line of wrapText(`Why: ${topReason}`, '  ', wrapWidth)) console.log(line);
            console.log('');
          }
          if (guidanceFirst) {
            for (const line of guidance) console.log(line);
            console.log('');
          }
        }


        for (const d of listed) {
          const score = d.similarity !== undefined
            ? chalk.dim(` (${(d.similarity * 100).toFixed(0)}%${localScores && !filePath && isWeak(d.similarity) ? ' weak' : ''} match)`)
            : '';
          console.log(chalk.bold(`  ${d.title}`) + score);

          const why = reasonOf(d);
          if (why) {
            for (const line of wrapText(`Why: ${why}`, '  ', wrapWidth)) console.log(line);
          } else if (d.summary) {
            const excerpt = excerptOf(excerptBody(d.summary, d.title));
            if (excerpt) {
              for (const line of wrapText(`"${excerpt}"`, '  ', wrapWidth)) console.log(chalk.dim(line));
            }
          }

          const statusLabel = d.status && d.status !== 'active'
            ? chalk.yellow(` [${d.status}]`)
            : '';
          const when = decidedWhen(d);
          // Cite first (human-quotable, align-stack#1442), derived from
          // source_url when the wire omits it - the SAME derivation as
          // sourceLine, or the two paths drift (Copilot, #124). The id ALWAYS
          // prints, never replaced by the cite: `align decisions show <id>`
          // consumes the id, and a cite is not an id (the autofix's ref-swap
          // on this line would have broken that flow exactly when a cite is
          // derivable, which is most of the time).
          const cite = d.cite ?? localCitationFor(d.source_url);
          const citeLabel = cite ? chalk.dim(` (${cite})`) : '';
          const platformLabel = d.platform ? chalk.magenta(` [${d.platform}]`) : '';
          console.log(chalk.dim(`  id: ${d.id}`) + citeLabel + platformLabel + statusLabel + (when ? chalk.dim(`  ·  ${when}`) : ''));
          // navigableSourceUrl drops a synthetic align://claimed/... identity
          // - it is not a place anyone can open, so nothing should print it as one.
          const sourceUrl = navigableSourceUrl(d.source_url);
          if (sourceUrl) console.log(chalk.dim(`  ${sourceLabel(sourceUrl, { showRepo: !results.scope })}`));
          // Who to talk to.
          if (d.author?.name) console.log(chalk.cyan(`  talk to: ${d.author.name}`));
          console.log('');
        }

        printGapHints(listed, isConnected, true);

        if (listed.length < results.results.length) {
          console.log(chalk.dim(`  ... and ${results.results.length - listed.length} more (use --limit ${results.results.length})`));
          console.log('');
        }

        if (!filePath && !guidanceFirst) {
          for (const line of guidance) console.log(line);
          console.log('');
        }

        const count = results.count;
        if (count > 0 && count < 5) {
          console.log(chalk.dim('  Add more sources for richer cross-tool context:'));
          console.log(chalk.dim('    align connect linear   # or jira, slack, notion, confluence'));
          console.log('');
        }
        // The invite nudge, keyed on WHO decided rather than on graph size - the
        // old "5+ results" heuristic fired on a count that had nothing to do with whether
        // a teammate was the one who made the call. Same criterion as the
        // synthesized-answer path above, checked here for the list-fallback rendering.
        if (answeredBySomeoneElse(results.results.map((d) => d.author), identity)) {
          console.log(chalk.dim(`  ${inviteNudgeLine('answered-by-other')}`));
          console.log('');
        }
      } catch (err) {
        spinner.fail(chalk.red((err as Error).message));
        process.exit(1);
      }
    });
}

/** `ask <file>` in local mode: the file's writers and the decisions related to its content (file-decisions.ts). */
async function answerForFile(file: string, dbPath: string, client: ReturnType<typeof createGatewayClient>, limit: number): Promise<SearchResults> {
  const { createLocalDb } = await import('../lib/local-db.js');
  const db = createLocalDb(dbPath);
  try {
    return await decisionsForFile(file, process.cwd(), {
      db,
      related: async (text, context) => (await client.checkAlignment(text, context, { depth: 'related' })).relevant_decisions ?? [],
    }, limit);
  } finally {
    db.close();
  }
}
