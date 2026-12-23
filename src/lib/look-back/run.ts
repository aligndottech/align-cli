/**
 * Judge merged pull requests against the decisions of their own day. Reports only: nothing is written anywhere
 * but the returned result.
 *
 * A PR ends in exactly one status, and only `flagged` holds findings, each waiting for a person. Anything the
 * judge did not fully answer is named in `unchecked`, so it is never counted as a pass.
 */
import { pickRules } from '../check-rules.js';
import type { callChatDetailed } from '../local-llm.js';
import { judgeRules } from '../rule-judge.js';
import { changedLines, ruleBody } from '../rule-subject.js';
import { redactSecrets } from '../share/secret-scan.js';
import { estimateTokens } from '../token-estimate.js';
import { type DatedDecision, decisionsAsOf, type PastDecision, type PastPr } from './as-of-decisions.js';

export const MAX_PRS = 100;
/** Dollars per million tokens the spend limit counts at unless told otherwise: high, so most models cost less than counted. */
export const DEFAULT_PRICE = { in: 5, out: 25 };
/** A diff longer than this is not sent: it is reported as not checked, never cut. */
const MAX_DIFF_CHARS = 60_000;
/** Model failures in a row after which the run stops: a bad key would otherwise be tried on every PR. */
const MAX_FAILURES_IN_A_ROW = 3;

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
  onProgress?: (done: number, total: number) => void;
}

export interface Finding {
  decision: DatedDecision;
  file: string;
  line: string;
}

export type PrStatus = 'flagged' | 'no_finding' | 'no_match' | 'nothing_before' | 'could_not_check' | 'not_reached';

export interface PrOutcome {
  pr: PastPr;
  status: PrStatus;
  findings: Finding[];
  /** Why part or all of this PR was not checked. */
  unchecked?: string;
}

export interface LookBackResult {
  outcomes: PrOutcome[];
  spentUsd: number;
  /** What a million tokens was counted at. */
  price: { in: number; out: number };
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

export async function lookBack(input: LookBackInput): Promise<LookBackResult> {
  const price = input.price ?? DEFAULT_PRICE;
  // A title goes to the model and into the report, so it is redacted once, here.
  const prs = [...new Map(input.prs.map((p) => [p.number, { ...p, title: redactSecrets(p.title).text }])).values()].slice(0, MAX_PRS);
  let spent = 0;
  let limitHit = false;
  let failures = 0;
  let asked = 0;
  let answered = 0;

  const call: typeof callChatDetailed = async (system, user, opts) => {
    const text = typeof user === 'function' ? user(Number.MAX_SAFE_INTEGER) : user;
    const cost = (estimateTokens(system + text) * price.in + (opts?.maxTokens ?? 0) * price.out) / 1_000_000;
    if (spent + cost > input.maxSpendUsd) {
      limitHit = true;
      return { ok: false, failure: { kind: 'provider_stopped', provider: 'look-back', model: 'none', detail: 'spend limit' } };
    }
    // Counted before the call: a request that fails may still be billed.
    spent += cost;
    asked++;
    const result = await input.call(system, user, opts);
    if (result.ok) answered++;
    return result;
  };

  async function judge(pr: PastPr): Promise<PrOutcome> {
    const out = (status: PrStatus, unchecked?: string, findings: Finding[] = []): PrOutcome =>
      ({ pr, status, findings, ...(unchecked ? { unchecked } : {}) });
    const before = decisionsAsOf(pr, { ...input, prs });
    if (!before.length) return out('nothing_before');
    let diff: string;
    try {
      diff = redactSecrets(await input.diffOf(pr)).text;
    } catch (err) {
      return out('could_not_check', `the diff could not be read: ${(err as Error).message}`);
    }
    const lines = changedLines(diff);
    if (!lines.length) return out('could_not_check', 'the diff has no readable changed line');
    if (diff.length > MAX_DIFF_CHARS) return out('could_not_check', 'the diff is too large to judge whole');

    const safe = before.map((d) => ({ ...d, title: redactSecrets(d.title).text, summary: redactSecrets(d.summary).text }));
    const pick = pickRules(diff, safe, () => 0);
    if (!pick.picked.length) return out('no_match');

    const judged = await judgeRules(diff, pr.title, pick.picked.map((p) => ({ title: p.rule.title, text: ruleBody(p.rule.summary) })), { call });
    if (limitHit && answered === 0) return out('not_reached');

    const findings = pick.picked.flatMap((p, i): Finding[] => {
      const v = judged.verdicts[i];
      if (v?.kind !== 'violates') return [];
      const quoted = squash(v.line.replace(/^\s*[+-]\s/, ''));
      return [{ decision: p.rule, file: lines.find((l) => squash(l.text).includes(quoted))?.path ?? '', line: v.line }];
    });
    const kinds = new Set(judged.verdicts.map((v) => v.kind));
    const unchecked = [
      limitHit ? 'the spend limit was reached part way' : kinds.has('failed') ? 'the model call failed or its answer could not be read' : '',
      kinds.has('cut') ? 'the change did not fit the model window' : '',
      kinds.has('discarded') || kinds.has('missing') || judged.unattributed ? 'part of the model answer could not be used' : '',
      pick.overflow ? `${pick.overflow} more matching decision(s) were not asked` : '',
    ].filter(Boolean).join('; ');
    return out(findings.length ? 'flagged' : unchecked ? 'could_not_check' : 'no_finding', unchecked, findings);
  }

  const outcomes: PrOutcome[] = [];
  for (const pr of prs) {
    if (limitHit || failures >= MAX_FAILURES_IN_A_ROW) {
      outcomes.push({ pr, status: 'not_reached', findings: [] });
      continue;
    }
    asked = 0;
    answered = 0;
    outcomes.push(await judge(pr));
    // Only a PR that asked the model says anything about whether the model works.
    if (asked > 0) failures = answered < asked ? failures + 1 : 0;
    input.onProgress?.(outcomes.length, prs.length);
  }
  return { outcomes, spentUsd: spent, price };
}
