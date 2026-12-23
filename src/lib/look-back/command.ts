/**
 * `align look-back`: the wiring. The local graph is read, GitHub is read, the user's own model is asked, and
 * one private file is written. No decision, comment or status check is created anywhere.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { anyJudgements } from '../curation/guardrail.js';
import { notADecisionMarks } from '../curation/judgements-db.js';
import { defaultJudge } from '../curation/judge.js';
import { createLocalDb } from '../local-db.js';
import { EMBEDDING_MODEL_ID } from '../local-embeddings.js';
import type { callChatDetailed } from '../local-llm.js';
import { ensurePrivateDir, writePrivateFile } from '../private-files.js';
import { type CaseData, type CaseFields, casePage, parseMarks } from './case-page.js';
import { type PastDecision, type PastPr, prUrlKey, sourceKey } from './as-of-decisions.js';
import { createPrReader, type PrReader } from './github-prs.js';
import { renderLookBack, toCaseData } from './report.js';
import { type Estimate, lookBack, type LookBackResult, MAX_PRS } from './run.js';

/** The counts and titles the one-page case is built from, kept beside the working list. */
export const caseDataPath = (report: string) => `${report}.json`;

export interface LookBackOptions {
  /** `owner/name` on github.com. */
  repo: string;
  token: string;
  prs: number;
  maxSpendUsd: number;
  dbPath: string;
  reportDir: string;
  out?: string;
  /** What the spend limit counts a million tokens at. */
  price?: { in: number; out: number };
  /** Print the estimate and stop: no model is asked and nothing is written. */
  estimateOnly?: boolean;
  /** Characters of diff in one question, for a model with a small window. */
  pieceChars?: number;
}

export interface LookBackDeps {
  /** The on-device model that made the graph's vectors. Without it, decisions are chosen by words alone. */
  embed?: (text: string) => Promise<Float32Array>;
  onEstimate?: (estimate: Estimate) => void;
  call: typeof callChatDetailed;
  fetchImpl?: typeof fetch;
  onProgress?: (done: number, total: number) => void;
}

/** Everything that needs no network is checked first, so a wrong setup costs nothing. */
async function readGraph(dbPath: string, repo: string) {
  const none = `No dated decision for ${repo} in your local graph. Run align connect first (repo docs, git history, GitHub, your tracker).`;
  if (!existsSync(dbPath)) throw new Error(none);
  const marks = anyJudgements(dbPath) ? notADecisionMarks(dbPath, (await defaultJudge()).judgeId) : new Map<string, unknown>();
  const db = createLocalDb(dbPath);
  try {
    // This repo's decisions and those tied to no repo (tickets, chat). Another repo's rules do not bind it.
    const decisions = db.listDecisions({ repo: `github.com/${repo}`.toLowerCase(), includeUnattributed: true }).filter((d) => !marks.has(d.id));
    const supersessions = ['supersedes', 'partially_supersedes'].flatMap((relation) => db.listLinks({ relation }));
    if (!decisions.some((d) => d.decidedAt)) throw new Error(none);
    // A decision from another repo is no candidate, but can have replaced one that is.
    const sources = new Set(supersessions.map((l) => l.sourceId));
    const superseders = db.listDecisions().filter((d) => sources.has(d.id) && !marks.has(d.id));
    const vectors = new Map(db.getAllEmbeddings({ model: EMBEDDING_MODEL_ID }).map((e) => [e.decisionId, e.embedding]));
    return { decisions, supersessions, superseders, vectors };
  } finally {
    db.close();
  }
}

/** A commit this close before a merge may be part of that merge (a rebase writes it just before). */
const MERGE_MARGIN_MS = 5 * 60_000;
const afterMargin = (date: string) => new Date(Date.parse(date) + MERGE_MARGIN_MS).toISOString();

/** When each cited source that is not one of the listed PRs or their commits reached the default branch. */
async function landedDates(github: PrReader, cited: readonly PastDecision[], prs: readonly PastPr[]) {
  const landed = new Map<string, string | null>();
  const listedPrs = new Set(prs.map((p) => prUrlKey(p.url)));
  const carried = new Map(prs.flatMap((p) => p.commitShas.map((sha) => [sha, p.mergedAt] as const)));
  const keys = new Set(cited.map(sourceKey).filter((k): k is string => k !== null));

  const shas = new Set([...keys].filter((k) => k.startsWith('commit:')).map((k) => k.slice(7)).filter((s) => !carried.has(s)));
  if (shas.size) {
    for (const [sha, date] of await github.landed(shas)) landed.set(`commit:${sha}`, afterMargin(date));
  }
  const branch = await github.defaultBranch();
  for (const key of keys) {
    if (key.startsWith('https://') && !listedPrs.has(key)) {
      const merged = await github.mergedAt(key);
      if (merged !== undefined) landed.set(key, merged);
      continue;
    }
    // A document of this repo, `doc:<repo url>/blob/<branch>/<path>`, is dated on the default branch whatever
    // branch it was imported from. A path that is not there was never on it.
    const repoBlob = `doc:https://github.com/${github.repo}/blob/`.toLowerCase();
    if (!key.toLowerCase().startsWith(repoBlob)) continue;
    const rest = key.slice(repoBlob.length);
    const file = rest.startsWith(`${branch}/`) ? rest.slice(branch.length + 1) : rest.slice(rest.indexOf('/') + 1);
    const first = await github.firstCommitOf(decodeURIComponent(file));
    if (first) landed.set(key, carried.get(first.sha) ?? afterMargin(first.date));
    else landed.set(key, null);
  }
  return landed;
}

export async function runLookBack(opts: LookBackOptions, deps: LookBackDeps): Promise<{ file: string; result: LookBackResult }> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(opts.repo)) throw new Error('Give the repo as owner/name, for example --repo acme/shop.');
  if (!Number.isFinite(opts.maxSpendUsd) || opts.maxSpendUsd < 0) throw new Error('The spend limit must be a number of dollars, for example --max-spend 5.');
  if (!Number.isInteger(opts.prs) || opts.prs < 1 || opts.prs > MAX_PRS) throw new Error(`--prs must be a whole number from 1 to ${MAX_PRS}.`);
  // Checked before any spend: a second run must not wipe the marks on a first.
  if (opts.out && existsSync(opts.out)) throw new Error(`${opts.out} already exists. It may hold your marks, so pick another --out.`);
  const graph = await readGraph(opts.dbPath, opts.repo);

  const github = createPrReader({ repo: opts.repo, token: opts.token, fetchImpl: deps.fetchImpl });
  const prs: PastPr[] = [];
  for (const p of await github.listMerged(opts.prs)) {
    // A failure here stops the run: without a PR's commits its own work could count against it.
    prs.push({ number: p.number, title: p.title, body: p.body, url: p.url, mergedAt: p.mergedAt, commitShas: await github.commitShas(p) });
  }
  const landed = await landedDates(github, [...graph.decisions, ...graph.superseders], prs);

  const result = await lookBack({
    prs,
    ...graph,
    landed,
    price: opts.price,
    diffOf: (pr) => github.diff(pr.number),
    call: deps.call,
    maxSpendUsd: opts.maxSpendUsd,
    onProgress: deps.onProgress,
    embed: deps.embed,
    onEstimate: deps.onEstimate,
    estimateOnly: opts.estimateOnly,
    pieceChars: opts.pieceChars,
  });
  if (opts.estimateOnly) return { file: '', result };

  const stamp = new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-');
  const file = path.resolve(opts.out ?? path.join(opts.reportDir, `look-back-${opts.repo.replace('/', '-')}-${stamp}.md`));
  if (!opts.out) ensurePrivateDir(opts.reportDir);
  writePrivateFile(file, renderLookBack(result, { repo: opts.repo }));
  writePrivateFile(caseDataPath(file), `${JSON.stringify(toCaseData(result, opts.repo), null, 2)}\n`);
  return { file, result };
}

/** The one-page case from a marked working list. Writes nothing when no finding is marked real. */
export function writeCase(report: string, fields: CaseFields): { file: string } | { none: string } {
  if (!existsSync(report) || !existsSync(caseDataPath(report))) {
    throw new Error(`No working list at ${report}. Give the report file that align look-back wrote, with its .json beside it.`);
  }
  const data = JSON.parse(readFileSync(caseDataPath(report), 'utf8')) as CaseData;
  const page = casePage(data, parseMarks(readFileSync(report, 'utf8')), fields);
  const file = path.resolve(`${report.replace(/\.md$/, '')}-case.html`);
  if ('none' in page) {
    return { none: existsSync(file) ? `${page.none} An older page is still at ${file}: delete it so it is not sent.` : page.none };
  }
  writePrivateFile(file, page.html);
  return { file };
}
