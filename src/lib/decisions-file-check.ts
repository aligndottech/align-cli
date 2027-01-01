/**
 * Judge a diff against the decisions of a committed file, with the user's own provider key and no graph.
 *
 * WHY THIS DOES NOT SEED A THROWAWAY LOCAL GRAPH AND RUN THE NORMAL LOCAL CHECK. That path first embeds
 * the diff and every decision with an on-device model that is downloaded from huggingface.co on first use,
 * so a fresh CI runner would make a second network call besides the provider's. The file is already the
 * short list (`align up` caps it), so every decision goes to the judge.
 *
 * The judge is the rule judge (rule-judge.ts), the same one the local graph check asks about written
 * rules: one question per decision ("does this change break it?"), a few decisions per call, a quoted
 * changed line required for every "violates". It replaced the relationship detector here, which compared
 * the diff to each decision as if both were decisions and missed a rule about WHERE something is done.
 *
 * The mapping to a result mirrors the end of `checkAlignment` in local-gateway-client.ts: a violation is
 * a conflict (a model's verdict, so a question for the owner), a conflict found still wins over a
 * decision that could not be judged, and anything that could not be judged and found no conflict is
 * `unknown`, never `aligned`.
 */
import { conflictSeverity, statusForConflicts } from './conflict-severity.js';
import type { AlignmentResult } from './gateway-client.js';
import type { FileDecision } from './decisions-file.js';
import { noProviderHintInline } from './local-llm.js';
import { namedDecisions, noConflictMessage, withJudge } from './judge-caveat.js';
import { judgeRules } from './rule-judge.js';

export interface FileJudgeDeps {
  judge?: typeof judgeRules;
  /** Told after each judge call how many of the decisions have been judged. */
  onProgress?: (done: number, total: number) => void;
}

export async function judgeAgainstDecisionsFile(
  diff: string,
  decisions: readonly FileDecision[],
  opts: { title?: string; file: string },
  deps: FileJudgeDeps = {},
): Promise<AlignmentResult> {
  const candidates = decisions.map((d, i) => ({ id: `${opts.file}#${i + 1}`, title: d.title, summary: d.why ? `${d.title}\n${d.why}` : d.title }));
  const { result: judged, judge: answeredBy } = await withJudge(() =>
    (deps.judge ?? judgeRules)(diff, opts.title ?? 'Proposed change', decisions.map(d => ({ title: d.title, text: d.why ?? '' })), { onProgress: deps.onProgress }));
  const typed = candidates.map((c, i) => ({ c, d: decisions[i]!, v: judged.verdicts[i] ?? { kind: 'missing' as const } }));
  // Not a retrieval score: every decision in the file is judged.
  const relevant_decisions = typed.map(({ c, d }) => ({ id: c.id, title: c.title, summary: c.summary, similarity: 1, ...(d.url ? { url: d.url } : {}) }));

  const conflicts = typed.flatMap(({ c, d, v }) => v.kind !== 'violates' ? [] : [{
    decision_id: c.id,
    title: d.title,
    ...(d.why ? { summary: d.why } : {}),
    ...(d.url ? { url: d.url } : {}),
    reason: `${v.reason ?? `Breaks a decision in ${opts.file}`} (changed line: ${v.line})`,
    severity: conflictSeverity(v.confidence, { decisionText: c.summary, changeText: diff }),
    basis: 'model' as const, // a model's verdict: a question for the owner, never a refusal
  }]);
  const confidence = Math.max(0, ...typed.map(({ v }) => v.kind === 'violates' ? v.confidence : 0));
  const cut = typed.some(({ v }) => v.kind === 'cut');
  const noChange = typed.some(({ v }) => v.kind === 'no_change');
  const failed = typed.find(({ v }) => v.kind === 'failed');
  // Answer items the judge gave and the program could not use, rules it did not answer for, or entries naming no rule.
  const unverified = typed.filter(({ v }) => v.kind === 'discarded' || v.kind === 'missing').length + judged.unattributed;

  // A question does not refuse, so it must not hide a decision that was cut, not classified or set aside:
  // that check is incomplete, and falls through to `unknown` below.
  if (conflicts.length && !((cut || failed || unverified) && statusForConflicts(conflicts) === 'question')) {
    return {
      status: statusForConflicts(conflicts), // a model's verdict is a question, never a refusal
      confidence,
      relevant_decisions,
      conflicts,
      message: `This change may conflict with ${conflicts.length} decision(s) in ${opts.file}. A model's verdict is a question for the owner, not a refusal.`,
    };
  }

  if (noChange) {
    return {
      status: 'unknown',
      reason: 'classifier_error',
      confidence: 0,
      relevant_decisions,
      conflicts: [],
      message: `Could not check this change against the ${decisions.length} decision(s) in ${opts.file}: the diff has no added or removed line Align could read, so nothing was asked. This is NOT a pass.`,
    };
  }

  if (cut) {
    return {
      status: 'unknown',
      reason: 'classifier_error',
      confidence: 0,
      relevant_decisions,
      conflicts: [],
      message: `Could not check this change against the ${decisions.length} decision(s) in ${opts.file}: the diff, or a decision, did not fit the model's window and would have been cut. This is NOT a pass. Split the change, or use a model with a larger window.`,
    };
  }

  if (failed) {
    const reason = failed.v.kind === 'failed' ? failed.v.reason : 'classifier_error';
    const failure = failed.v.kind === 'failed' ? failed.v.failure : undefined;
    const hint = reason === 'no_llm_key'
      ? noProviderHintInline('the decisions in the file can be checked')
      : failure?.kind === 'provider_stopped'
        ? ` ${failure.model} (${failure.provider}) returned an unusable response (${failure.detail}).`
        : '';
    return {
      status: 'unknown',
      reason,
      confidence: 0,
      relevant_decisions,
      conflicts: [],
      message: `Could not check this change against the ${decisions.length} decision(s) in ${opts.file}: the judge did not run. This is NOT a pass.${hint}`,
    };
  }

  if (unverified) {
    return {
      status: 'unknown',
      reason: 'classifier_unparseable',
      confidence: 0,
      relevant_decisions,
      conflicts: [],
      message: `Could not verify ${unverified} of the judge's answer item(s) about the ${decisions.length} decision(s) in ${opts.file}: ` +
        `it gave a verdict Align could not read (such as a violation without a quoted changed line) or no answer at all, so the item was set aside, not counted as "no conflict".${
          conflicts.length ? ` It also flagged ${conflicts.length} decision(s): ${namedDecisions(conflicts)}.` : ''} This is NOT a pass.`,
    };
  }

  return {
    status: 'aligned',
    confidence,
    relevant_decisions,
    conflicts: [],
    ...(answeredBy ? { judge: answeredBy } : {}),
    message: noConflictMessage(answeredBy, `${decisions.length} decision(s) in ${opts.file}`),
  };
}
