/**
 * Which of the graph's written rules (`docs` rows: ADRs and rules-file sections) an adjudicated
 * `align check` asks the rule judge about, and how many it had to leave out. Pure, no I/O.
 *
 * A rule is picked when it shares a subject term with the change (rule-subject.ts), best match first.
 * Up to RULE_DENSE_EXTRAS more are picked by embedding similarity alone when they clear
 * RULE_DENSE_FLOOR: a rule can name its subject in words the code never uses ("a third-party HTTP
 * library" against `axios.post`). The similarity picks are a bonus on top of the word match, not
 * a promise, so they are not counted when the cap leaves some out.
 *
 * The cap bounds the model calls. A word-matched rule the cap left out is counted in `overflow`, and
 * the caller must not report `aligned` while it is not zero: that rule was never judged.
 */
import { matchRules, ruleBody } from './rule-subject.js';

/** Rules one check judges at most: three calls of RULES_PER_CALL (rule-judge.ts). */
export const MAX_RULES_JUDGED = 15;
/** Measured on the recall fixture: each breaking change scored 0.14 to 0.28 against the rule it broke, other rules -0.10 to 0.24. */
export const RULE_DENSE_FLOOR = 0.2;
export const RULE_DENSE_EXTRAS = 2;

export interface RulePick<T> {
  picked: Array<{ rule: T; text: string; by: 'words' | 'similarity'; shared: string[] }>;
  /** Word-matched rules left out by the cap. */
  overflow: number;
}

export function pickRules<T extends { id: string; title: string; summary: string }>(
  diff: string,
  rules: readonly T[],
  dense: (rule: T) => number,
  cap = MAX_RULES_JUDGED,
): RulePick<T> {
  const matched = matchRules(diff, rules, dense);
  const byWords = matched.slice(0, cap).map(m => ({ rule: m.rule, text: ruleBody(m.rule.summary), by: 'words' as const, shared: m.shared }));
  const taken = new Set(matched.map(m => m.rule.id));
  const room = Math.max(0, Math.min(RULE_DENSE_EXTRAS, cap - byWords.length));
  const bySimilarity = rules
    .filter(r => !taken.has(r.id) && dense(r) >= RULE_DENSE_FLOOR)
    .sort((a, b) => dense(b) - dense(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, room)
    .map(r => ({ rule: r, text: ruleBody(r.summary), by: 'similarity' as const, shared: [] as string[] }));
  return { picked: [...byWords, ...bySimilarity], overflow: Math.max(0, matched.length - cap) };
}
