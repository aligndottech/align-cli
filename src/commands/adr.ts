/**
 * `align adr`: list the decisions in this repo's graph that read as decisions and have no ADR yet.
 * `align adr write`: go through them at a terminal and write an ADR for each one a person accepts.
 *
 * Without a person at a terminal nothing is written, and an existing file is never replaced.
 */
import type { Command } from 'commander';
import readline from 'node:readline/promises';
import { execa } from 'execa';
import { createConfigStore } from '../lib/config.js';
import { createGatewayClient } from '../lib/gateway-client.js';
import { resolveEnv } from '../lib/resolve-env.js';
import { getRepoRoot } from '../lib/git.js';
import { LOCAL_SCAN } from '../lib/context-from-graph.js';
import { adrDirFor, type AdrRow, rowsOfThisRepo, writeAdr } from '../lib/adr-writer.js';
import { type AdrRanking, rankAdrCandidates, revertedSubjects } from '../lib/adr-rank.js';
import type { EnvName } from '../lib/config.js';

export interface AdrDeps {
  interactive: boolean;
  write: boolean;
  today: string;
  ask(question: string): Promise<string>;
  out(line: string): void;
  /** List every candidate, routine changes included, with no cap. */
  all?: boolean;
  /** Subjects that a `Revert "..."` commit in this repo names: those decisions are not standing. */
  reverted?: ReadonlySet<string>;
}

/** What was left out of the list, as one line, or null when nothing was. */
function leftOutLine(r: AdrRanking): string | null {
  const parts = [
    r.more ? `${r.more} more` : '',
    r.routineLeftOut ? `${r.routineLeftOut} routine change${r.routineLeftOut === 1 ? '' : 's'} left out` : '',
  ].filter(Boolean);
  return parts.length ? `${parts.join(', ')}. Run \`align adr --all\` to list every one.` : null;
}

export async function runAdr(rows: AdrRow[], repoRoot: string, d: AdrDeps): Promise<string[]> {
  const ranking = rankAdrCandidates(rows, repoRoot, { all: d.all, reverted: d.reverted });
  const candidates = ranking.listed;
  const dir = adrDirFor(repoRoot);
  if (candidates.length === 0) {
    d.out(ranking.routineLeftOut ? `No architectural decision without an ADR in ${dir}.` : `Every decision in this repo's graph already has an ADR in ${dir}.`);
    const more = leftOutLine(ranking);
    if (more) d.out(more);
    return [];
  }
  if (!d.write || !d.interactive) {
    const merged = [
      ranking.repeatsMerged ? `${ranking.repeatsMerged} repeat${ranking.repeatsMerged === 1 ? '' : 's'} merged` : '',
      ranking.reverted ? `${ranking.reverted} reverted commit${ranking.reverted === 1 ? '' : 's'} left out` : '',
    ].filter(Boolean);
    d.out(`${candidates.length} decision(s) with no ADR in ${dir}, most architectural first${merged.length ? ` (${merged.join(', ')})` : ''}:`);
    // Grouped by area, areas in the order of their best candidate, candidates in rank order within each.
    const areas = [...new Set(candidates.map((c) => c.area))];
    for (const area of areas) {
      d.out('');
      d.out(area);
      for (const c of candidates.filter((x) => x.area === area)) {
        d.out(`  - ${c.title}${c.sourceUrl ? `  (${c.sourceUrl})` : ''}`);
        const why = [...(c.routine ? [`routine: ${c.routine}`] : []), ...c.why, ...(c.repeats ? [`${c.repeats + 1} commits`] : [])];
        d.out(`      why: ${why.length ? why.join('; ') : 'reads as a decision'}`);
      }
    }
    d.out('');
    const more = leftOutLine(ranking);
    if (more) d.out(more);
    d.out(d.write ? 'Not at a terminal, so nothing was written. Run `align adr write` yourself to accept them one by one.'
      : 'Run `align adr write` to go through them and write an ADR for each one you accept.');
    return [];
  }
  const more = leftOutLine(ranking);
  if (more) d.out(more);
  const written: string[] = [];
  for (const [i, c] of candidates.entries()) {
    d.out(`\n[${i + 1}/${candidates.length}] ${c.title}${c.sourceUrl ? `\n  ${c.sourceUrl}` : ''}${c.reason ? `\n  Why: ${c.reason}` : ''}`);
    const a = (await d.ask('Write an ADR for this? [y/N/q] ')).trim().toLowerCase();
    if (a === 'q') break;
    if (a !== 'y' && a !== 'yes') continue;
    const file = writeAdr(repoRoot, c, d.today);
    written.push(file);
    d.out(`  wrote ${file}`);
  }
  d.out(`\n${written.length} ADR(s) written. Review and commit them like any other change.`);
  return written;
}

/**
 * The subjects this repo's revert commits name. The importer never stores a revert, so the graph cannot say a decision
 * was undone; git can. Fails open to none: a repo git cannot read lists the reverted commits rather than nothing.
 */
export async function revertsIn(root: string): Promise<Set<string>> {
  try {
    const { stdout } = await execa('git', ['log', '--format=%s', '--grep=^Revert "'], { cwd: root });
    return revertedSubjects(stdout.split('\n'));
  } catch {
    return new Set();
  }
}

const CLOUD_PAGE = 1000; // the gateway's own cap on one page of /snapshots

/**
 * Every active decision to consider. A local graph is already this repo's and is read in one call. A cloud graph holds
 * every repo in the tenant, has no repo filter, and caps a page at 1,000, so it is read page by page before filtering:
 * otherwise other repos' rows can fill the read and this repo's look as though they all have ADRs.
 */
export async function fetchAdrRows(
  list: (params: Record<string, string | number | boolean>) => Promise<AdrRow[]>,
  o: { local: boolean; maxPages?: number },
): Promise<AdrRow[]> {
  if (o.local) return list({ limit: LOCAL_SCAN, status: 'active' });
  const maxPages = o.maxPages ?? 50;
  const rows: AdrRow[] = [];
  for (let i = 0; i < maxPages; i += 1) {
    const got = await list({ limit: CLOUD_PAGE, offset: i * CLOUD_PAGE, status: 'active' });
    rows.push(...got);
    if (got.length < CLOUD_PAGE) return rows;
  }
  throw new Error(`the graph holds more than ${maxPages * CLOUD_PAGE} decisions, more than this command reads, so it cannot say which have no ADR. Nothing was written.`);
}

export function registerAdrCommand(program: Command): void {
  program
    .command('adr')
    .description("List decisions in this repo's graph that have no ADR yet; `adr write` drafts one for each you accept")
    .argument('[action]', '"write" to go through them and write the ones you accept')
    .option('--env <env>', 'Environment')
    .option('--all', 'List every candidate, routine changes included, with no cap')
    .action(async (action: string | undefined, opts: { env?: EnvName; all?: boolean }) => {
      if (action && action !== 'write') { console.error(`align adr: unknown action "${action}". Use \`align adr\` or \`align adr write\`.`); process.exitCode = 2; return; }
      const root = await getRepoRoot();
      if (!root) { console.error('align adr: run this inside a git repo.'); process.exitCode = 1; return; }
      const env = createConfigStore().getEnvironment(resolveEnv(opts.env, { preferLocalEmbedded: true }));
      const client = createGatewayClient(env);
      let fetched: AdrRow[];
      try {
        fetched = await fetchAdrRows((p) => client.listDecisions(p) as Promise<AdrRow[]>, { local: env.mode === 'local-embedded' });
      } catch (err) {
        console.error(`align adr: ${(err as Error).message}`);
        process.exitCode = 1;
        return;
      }
      // A cloud tenant holds every repo's decisions and listDecisions has no repo filter there, so narrow to this repo.
      const rows = rowsOfThisRepo(fetched, root);
      const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
      const rl = interactive ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;
      try {
        await runAdr(rows, root, {
          interactive, write: action === 'write', all: opts.all === true, reverted: await revertsIn(root), today: new Date().toISOString().slice(0, 10),
          ask: (q) => (rl ? rl.question(q) : Promise.resolve('n')), out: (l) => console.log(l),
        });
      } finally { rl?.close(); }
    });
}
