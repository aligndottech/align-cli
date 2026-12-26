/**
 * Judge merged pull requests against the decisions of their own day. Reports only: nothing is written anywhere
 * but the returned result.
 *
 * Everything that costs nothing happens first: the decisions of the day, the diffs, the pieces and the choice of
 * decisions. So the cost is known before the first paid call. Each change is compared with its closest few
 * decisions, piece by piece. A PR ends in exactly one status, only `flagged` holds findings, and anything the
 * judge did not fully answer is named in `unchecked`, so it is never counted as a pass.
 */
import type { callChatDetailed } from '../local-llm.js';
import { judgeRules, type RuleVerdict } from '../rule-judge.js';
import { changedLines, ruleBody, touchedPaths } from '../rule-subject.js';
import { redactSecrets } from '../share/secret-scan.js';
import { estimateTokens } from '../token-estimate.js';
import { type DatedDecision, decisionsAsOf, type PastDecision, type PastPr, undatedCount } from './as-of-decisions.js';
import { chooser, type DocCache } from './choose.js';
import { isDependencyBump, piecesOf } from './pieces.js';
import { saysItReplaces } from './replaced.js';

export const MAX_PRS = 100;
/** Dollars per million tokens the spend limit counts at unless told otherwise: high, so most models cost less than counted. */
export const DEFAULT_PRICE = { in: 5, out: 25 };
/** Characters of diff in one question. */
export const PIECE_CHARS = 24_000;
/** Characters of one decision's text the judge reads. */
const DECISION_CHARS = 1_200;
/** Pieces whose meaning is compared when choosing. */
const EMBEDDED_PIECES = 12;
/** For the likely cost: what a token usually is here, and how long an answer usually is. */
const LIKELY_CHARS_PER_TOKEN = 3.4;
const LIKELY_OUTPUT_TOKENS = 250;
/** Model failures in a row after which the run stops: a bad key would otherwise be tried on every PR. */
const MAX_FAILURES_IN_A_ROW = 3;

export interface Estimate {
  calls: number;
  likelyUsd: number;
  /** Every call at our highest count of its tokens. A model that counts more tokens can cost more. */
  upToUsd: number;
  /** Set when decisions could only be chosen by shared words, with the reason meaning could not be used. */
  wordsOnly?: string;
}

export interface LookBackInput {
  /** Merged PRs, newest first. */
  prs: readonly PastPr[];
  decisions: readonly PastDecision[];
  supersessions: ReadonlyArray<{ sourceId: string; targetId: string }>;
  landed: ReadonlyMap<string, string | null>;
  superseders?: readonly PastDecision[];
  price?: { in: number; out: number };
  diffOf: (pr: PastPr) => Promise<string>;
  call: typeof callChatDetailed;
  maxSpendUsd: number;
  pieceChars?: number;
  /** Stored vectors by decision id, and the model that made them, to choose by meaning as well as words. */
  vectors?: ReadonlyMap<string, Float32Array>;
  embed?: (text: string) => Promise<Float32Array>;
  onEstimate?: (estimate: Estimate) => void;
  /** Stop after the estimate: no model is asked and no outcome is returned. */
  estimateOnly?: boolean;
  onProgress?: (done: number, total: number) => void;
}

export interface Finding {
  decision: DatedDecision;
  file: string;
  line: string;
}

export type PrStatus =
  | 'flagged' | 'no_finding' | 'no_match' | 'nothing_before' | 'dependency_bump' | 'generated_only' | 'could_not_check' | 'not_reached';

export interface PrOutcome {
  pr: PastPr;
  status: PrStatus;
  findings: Finding[];
  /** Decisions this change says it replaces: shown, never counted. */
  replaced?: Finding[];
  /** How many decisions it was compared with. */
  compared?: number;
  /** Lockfiles, generated, vendored and fixture files in it, which were not read. */
  skipped?: string[];
  /** Why part or all of this PR was not checked. */
  unchecked?: string;
}

export interface LookBackResult {
  outcomes: PrOutcome[];
  spentUsd: number;
  /** What a million tokens was counted at. */
  price: { in: number; out: number };
  estimate: Estimate;
  /** Decisions never used, because nothing shows when they were made or reached the default branch. */
  undated: number;
}

interface Question {
  pr: PastPr;
  chosen: DatedDecision[];
  rules: Array<{ title: string; text: string }>;
  pieces: string[];
  unreadable: string[];
  skipped: string[];
}
type Prepared = PrOutcome | Question;
const isQuestion = (p: Prepared): p is Question => 'pieces' in p;

/** The embedding model, until it fails once: then the run goes on by words, and says so. */
interface Meaning {
  embed?: (text: string) => Promise<Float32Array>;
  failed?: string;
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

async function prepare(input: LookBackInput, prs: readonly PastPr[], pr: PastPr, cache: DocCache, meaning: Meaning): Promise<Prepared> {
  let skipped: string[] = [];
  const out = (status: PrStatus, unchecked?: string): PrOutcome => ({
    pr, status, findings: [], ...(skipped.length ? { skipped } : {}), ...(unchecked ? { unchecked } : {}),
  });
  const before = decisionsAsOf(pr, { ...input, prs });
  if (!before.length) return out('nothing_before');
  let diff: string;
  try {
    diff = redactSecrets(await input.diffOf(pr)).text;
  } catch (err) {
    return out('could_not_check', `the diff could not be read: ${(err as Error).message}`);
  }
  const paths = touchedPaths(diff);
  if (!paths.length) return out('could_not_check', 'the diff has no readable changed line');
  const { pieces, unreadable, ...rest } = piecesOf(diff, input.pieceChars ?? PIECE_CHARS);
  skipped = rest.skipped;
  if (isDependencyBump(pr.title, paths)) return out('dependency_bump');
  if (!pieces.some((p) => changedLines(p).length)) {
    if (!unreadable.length && skipped.length === paths.length) return out('generated_only');
    return out('could_not_check', unreadable.length ? `could not read ${unreadable.join(', ')}` : 'the diff has no readable changed line');
  }
  const body = pr.body ?? '';
  let queries: Float32Array[] = [];
  if (meaning.embed) {
    const texts = [`${pr.title}\n${body.slice(0, 1000)}`, ...pieces.slice(0, EMBEDDED_PIECES).map((p) => p.slice(0, 1500))];
    try {
      for (const text of texts) queries.push(await meaning.embed(text));
    } catch (err) {
      queries = [];
      meaning.embed = undefined;
      meaning.failed = (err as Error).message;
    }
  }
  const chosen = chooser(before, input.vectors, cache).pick({ title: pr.title, body, pieces, queries });
  if (!chosen.length) return out('no_match');
  const rules = chosen.map((d) => ({
    title: redactSecrets(d.title).text,
    text: redactSecrets(ruleBody(d.summary)).text.slice(0, DECISION_CHARS),
  }));
  return { pr, chosen, rules, pieces: pieces.filter((p) => changedLines(p).length), unreadable, skipped };
}

/** Builds every prompt the run would send, without sending one. */
async function estimateOf(questions: readonly Question[], price: { in: number; out: number }): Promise<Estimate> {
  const estimate: Estimate = { calls: 0, likelyUsd: 0, upToUsd: 0 };
  const record: typeof callChatDetailed = async (system, user, opts) => {
    const text = system + (typeof user === 'function' ? user(Number.MAX_SAFE_INTEGER) : user);
    estimate.calls++;
    estimate.upToUsd += (estimateTokens(text) * price.in + (opts?.maxTokens ?? 0) * price.out) / 1_000_000;
    estimate.likelyUsd += ((text.length / LIKELY_CHARS_PER_TOKEN) * price.in + Math.min(LIKELY_OUTPUT_TOKENS, opts?.maxTokens ?? 0) * price.out) / 1_000_000;
    return { ok: true, text: '{"rules":[]}' };
  };
  for (const q of questions) for (const piece of q.pieces) await judgeRules(piece, q.pr.title, q.rules, { call: record });
  return estimate;
}

export async function lookBack(input: LookBackInput): Promise<LookBackResult> {
  const price = input.price ?? DEFAULT_PRICE;
  // A title goes to the model and into the report, so it is redacted once, here.
  const prs = [...new Map(input.prs.map((p) => [p.number, { ...p, title: redactSecrets(p.title).text }])).values()].slice(0, MAX_PRS);
  const cache: DocCache = new Map();
  const prepared: Prepared[] = [];
  const meaning: Meaning = { embed: input.embed };
  for (const pr of prs) prepared.push(await prepare(input, prs, pr, cache, meaning));
  const estimate = { ...(await estimateOf(prepared.filter(isQuestion), price)), ...(meaning.failed !== undefined ? { wordsOnly: meaning.failed } : {}) };
  const undated = undatedCount({ ...input, prs });
  input.onEstimate?.(estimate);
  if (input.estimateOnly) return { outcomes: [], spentUsd: 0, price, estimate, undated };

  let spent = 0;
  let limitHit = false;
  let failures = 0;
  let asked = 0;
  let answered = 0;
  let readable = false;
  const notReached = (q: Question): PrOutcome => ({ pr: q.pr, status: 'not_reached', findings: [], ...(q.skipped.length ? { skipped: q.skipped } : {}) });

  const call: typeof callChatDetailed = async (system, user, opts) => {
    const text = typeof user === 'function' ? user(Number.MAX_SAFE_INTEGER) : user;
    const atMost = (estimateTokens(system + text) * price.in + (opts?.maxTokens ?? 0) * price.out) / 1_000_000;
    if (spent + atMost > input.maxSpendUsd) {
      limitHit = true;
      return { ok: false, failure: { kind: 'provider_stopped', provider: 'look-back', model: 'none', detail: 'spend limit' } };
    }
    asked++;
    const result = await input.call(system, user, opts);
    // What the model says it used. With no report, or a failed call that may still be billed, the most it could be.
    spent += result.ok && result.usage ? (result.usage.input * price.in + result.usage.output * price.out) / 1_000_000 : atMost;
    if (result.ok) answered++;
    return result;
  };

  async function judge(q: Question): Promise<PrOutcome> {
    const found = new Map<string, Finding>();
    const kinds = new Set<RuleVerdict['kind']>();
    let unattributed = 0;
    for (const piece of q.pieces) {
      const judged = await judgeRules(piece, q.pr.title, q.rules, { call });
      unattributed += judged.unattributed;
      const lines = changedLines(piece);
      for (const [i, v] of judged.verdicts.entries()) {
        kinds.add(v.kind);
        if (v.kind !== 'failed') readable = true;
        const decision = q.chosen[i]!;
        if (v.kind !== 'violates' || found.has(decision.id)) continue;
        const quoted = squash(v.line.replace(/^\s*[+-]\s/, ''));
        found.set(decision.id, { decision, file: lines.find((l) => squash(l.text).includes(quoted))?.path ?? '', line: v.line });
      }
      // A model that has answered nothing is not asked about the rest of this change.
      if (limitHit || answered === 0) break;
    }
    if (limitHit && answered === 0) return notReached(q);
    const all = [...found.values()];
    const replaced = all.filter((f) => saysItReplaces(q.pr, f.decision));
    const findings = all.filter((f) => !replaced.includes(f));
    const unchecked = [
      limitHit ? 'the spend limit was reached part way' : kinds.has('failed') ? 'the model call failed or its answer could not be read' : '',
      kinds.has('cut') ? 'the change did not fit the model window' : '',
      kinds.has('discarded') || kinds.has('missing') || unattributed ? 'part of the model answer could not be used' : '',
      q.unreadable.length ? `could not read ${q.unreadable.join(', ')}` : '',
    ].filter(Boolean).join('; ');
    return {
      pr: q.pr,
      status: findings.length ? 'flagged' : unchecked ? 'could_not_check' : 'no_finding',
      findings,
      compared: q.chosen.length,
      ...(replaced.length ? { replaced } : {}),
      ...(q.skipped.length ? { skipped: q.skipped } : {}),
      ...(unchecked ? { unchecked } : {}),
    };
  }

  const outcomes: PrOutcome[] = [];
  for (const p of prepared) {
    if (!isQuestion(p)) outcomes.push(p);
    else if (limitHit || failures >= MAX_FAILURES_IN_A_ROW) outcomes.push(notReached(p));
    else {
      asked = 0;
      answered = 0;
      readable = false;
      outcomes.push(await judge(p));
      // Only a PR that asked the model says anything about whether the model works. An answer nobody can read is a failure too.
      if (asked > 0) failures = readable ? 0 : failures + 1;
    }
    input.onProgress?.(outcomes.length, prs.length);
  }
  return { outcomes, spentUsd: spent, price, estimate, undated };
}
