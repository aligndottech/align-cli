/**
 * `align look-back`: the wiring. The local graph is read, GitHub is read, the user's own model is asked, and
 * one private file is written. No decision, comment or status check is created anywhere.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { anyJudgements } from '../curation/guardrail.js';
import { notADecisionMarks } from '../curation/judgements-db.js';
import { defaultJudge } from '../curation/judge.js';
import { createLocalDb } from '../local-db.js';
import { EMBEDDING_MODEL_ID } from '../local-embeddings.js';
import type { callChatDetailed } from '../local-llm.js';
import { createPrivateFile, ensurePrivateDir, writePrivateFile } from '../private-files.js';
import { type CaseData, type CaseFields, casePage, parseMarks, runOf } from './case-page.js';
import { type PastDecision, type PastPr, prUrlKey, sourceKey } from './as-of-decisions.js';
import { createPrReader, type ListedPr, type PrReader } from './github-prs.js';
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

/** Older merges listed besides the judged ones: what was there by then counts for the first judged change too. */
const OLDER_MERGES = 50;

/** Our own importer writes a path as it is, others encode it. A stray `%` is part of the name. */
const decoded = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** When each cited source that is not one of the judged PRs or their commits was on the default branch by. */
async function landedDates(github: PrReader, cited: readonly PastDecision[], prs: readonly PastPr[], listed: readonly ListedPr[]) {
  const landed = new Map<string, string | null>();
  const carried = new Map(prs.flatMap((p) => p.commitShas.map((sha) => [sha, p.mergedAt] as const)));
  const keys = new Set(cited.map(sourceKey).filter((k): k is string => k !== null));
  const listedAt = new Map(listed.map((p) => [prUrlKey(p.url), p.mergedAt]));

  const commits = new Set([...keys].filter((k) => k.startsWith('commit:')).map((k) => k.slice(7)));
  const firstOf = new Map<string, string>();
  for (const key of keys) {
    if (key.startsWith('https://')) {
      const merged = listedAt.get(key) ?? await github.mergedAt(key);
      if (merged !== undefined) landed.set(key, merged);
      continue;
    }
    // A document of this repo, `doc:<repo url>/blob/<branch>/<path>`, is dated on the default branch whatever
    // branch it was imported from. One of another repo stays undated.
    const repoBlob = `doc:https://github.com/${github.repo}/blob/`.toLowerCase();
    if (!key.toLowerCase().startsWith(repoBlob)) continue;
    const file = await github.fileIn(decoded(key.slice(repoBlob.length)));
    if (!file.path) continue;
    const first = await github.firstCommitOf(file.path);
    if (first) {
      firstOf.set(key, first);
      commits.add(first);
    } else if (first === null && file.sure) landed.set(key, null); // never on the default branch: a proposal
  }

  const wanted = new Set([...commits].filter((sha) => !carried.has(sha)));
  const merges = listed.flatMap((p) => (p.mergeCommitSha ? [{ sha: p.mergeCommitSha, at: p.mergedAt }] : []));
  const by = wanted.size ? await github.landedBy(wanted, merges) : new Map<string, string>();
  for (const [sha, at] of by) landed.set(`commit:${sha}`, at);
  for (const [key, sha] of firstOf) {
    const at = carried.get(sha) ?? by.get(sha);
    if (at) landed.set(key, at);
  }
  return landed;
}

/** Writes the list and the numbers beside it under a name neither has taken, so no earlier list, marked or not, is touched. */
function writeNew(wanted: string, report: string, data: string): string {
  const { dir, name, ext } = path.parse(wanted);
  for (let n = 1; ; n++) {
    const file = n === 1 ? wanted : path.join(dir, `${name}-${n}${ext}`);
    if (!createPrivateFile(caseDataPath(file), data)) continue;
    if (createPrivateFile(file, report)) return file;
    rmSync(caseDataPath(file));
  }
}

export async function runLookBack(opts: LookBackOptions, deps: LookBackDeps): Promise<{ file: string; result: LookBackResult }> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(opts.repo)) throw new Error('Give the repo as owner/name, for example --repo acme/shop.');
  if (!Number.isFinite(opts.maxSpendUsd) || opts.maxSpendUsd < 0) throw new Error('The spend limit must be a number of dollars, for example --max-spend 5.');
  if (!Number.isInteger(opts.prs) || opts.prs < 1 || opts.prs > MAX_PRS) throw new Error(`--prs must be a whole number from 1 to ${MAX_PRS}.`);
  // Checked before any spend. A file that appears there during the run is not touched either: see writeNew.
  if (opts.out) {
    const taken = [opts.out, caseDataPath(opts.out)].find((f) => existsSync(f));
    if (taken) throw new Error(`${taken} already exists. It may hold your marks, so pick another --out.`);
    if (!existsSync(path.dirname(path.resolve(opts.out)))) throw new Error(`There is no folder ${path.dirname(path.resolve(opts.out))} to write the report in.`);
  }
  const graph = await readGraph(opts.dbPath, opts.repo);

  const github = createPrReader({ repo: opts.repo, token: opts.token, fetchImpl: deps.fetchImpl });
  const listed = await github.listMerged(opts.prs + OLDER_MERGES);
  const prs: PastPr[] = [];
  for (const p of listed.slice(0, opts.prs)) {
    // A failure here stops the run: without a PR's commits its own work could count against it.
    prs.push({ number: p.number, title: p.title, body: p.body, url: p.url, mergedAt: p.mergedAt, commitShas: await github.commitShas(p) });
  }
  const landed = await landedDates(github, [...graph.decisions, ...graph.superseders], prs, listed);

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
  const wanted = path.resolve(opts.out ?? path.join(opts.reportDir, `look-back-${opts.repo.replace('/', '-')}-${stamp}.md`));
  if (!opts.out) ensurePrivateDir(opts.reportDir);
  const named = { repo: opts.repo, run: randomUUID() };
  const file = writeNew(wanted, renderLookBack(result, named), `${JSON.stringify(toCaseData(result, named), null, 2)}\n`);
  return { file, result };
}

/** The one-page case from a marked working list. Writes nothing when no finding is marked real. */
export function writeCase(report: string, fields: CaseFields): { file: string } | { none: string } {
  if (!existsSync(report) || !existsSync(caseDataPath(report))) {
    throw new Error(`No working list at ${report}. Give the report file that align look-back wrote, with its .json beside it.`);
  }
  const data = JSON.parse(readFileSync(caseDataPath(report), 'utf8')) as CaseData;
  const list = readFileSync(report, 'utf8');
  // F1 names a different finding in every run, so marks count only against the numbers written with them.
  if (!data.run || runOf(list) !== data.run) {
    throw new Error(`${report} and ${caseDataPath(report)} are not from the same run, so its marks cannot be matched to findings. Run align look-back again.`);
  }
  const page = casePage(data, parseMarks(list), fields);
  const file = path.resolve(`${report.replace(/\.md$/, '')}-case.html`);
  if ('none' in page) {
    return { none: existsSync(file) ? `${page.none} An older page is still at ${file}: delete it so it is not sent.` : page.none };
  }
  writePrivateFile(file, page.html);
  return { file };
}
