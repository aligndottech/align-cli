/**
 * Which written rules a code change could break, found by WORDS, not by similarity. Pure, no I/O.
 *
 * Why this exists: `align check` found its candidates with an on-device sentence embedding and a 0.30
 * floor. A rule is prose ("domain events are dispatched from the aggregate, not from services") and a
 * change is code (`await this.bus.publish(new OrderCancelled(id))` in OrderService.ts). Measured on the
 * recall fixture (src/__tests__/fixtures/check-recall.ts), the three changes that each break one rule
 * scored 0.14 to 0.28 against it: under the floor, so the rule never reached the judge and the check
 * said "no related decisions". The two sides share NAMES (service, publish, event, bus; controller,
 * pool, query), so a rule is matched on the names it shares with the paths and changed lines.
 *
 * The match is a pre-filter, not a verdict: it only decides which rules the judge is asked about, and
 * how they are ordered when there are more than a check judges.
 */
import { tokenize } from './lexical-terms.js';

/** Words every code change and every ADR carries, which say nothing about a rule's subject. */
const NOISE = new Set([
  'import', 'export', 'from', 'const', 'let', 'var', 'return', 'async', 'await', 'function', 'new', 'this', 'self',
  'class', 'def', 'src', 'lib', 'ts', 'js', 'tsx', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rb', 'java', 'kt', 'cs', 'php',
  'json', 'yaml', 'yml', 'md', 'test', 'spec', 'true', 'fals', 'null', 'undefin', 'none', 'if', 'else', 'throw',
  'string', 'number', 'void', 'type', 'interface', 'public', 'privat', 'readonly', 'static', 'status', 'date',
  'context', 'decision', 'consequenc', 'accept', 'propos', 'adr', 'index',
]);

/** The repo-relative paths a diff touches (the `b/` side, or the `a/` side of a deletion). */
export function touchedPaths(diff: string): string[] {
  const out = new Set<string>();
  for (const m of diff.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)) out.add(m[2]!);
  return [...out];
}

/** The added and removed lines of a diff, without the `+`/`-` marker. Header and context lines are not changed lines. */
export function changedLineTexts(diff: string): string[] {
  const out: string[] = [];
  let inHeader = true;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) { inHeader = true; continue; }
    if (line.startsWith('@@')) { inHeader = false; continue; }
    if (inHeader) continue;
    if ((line.startsWith('+') || line.startsWith('-')) && line.slice(1).trim()) out.push(line.slice(1));
  }
  return out;
}

/** Subject terms of a text: identifier-aware, stemmed, without the words every rule or change carries. */
export function subjectTerms(text: string): Set<string> {
  return new Set(tokenize(text).filter(t => !NOISE.has(t)));
}

/**
 * The part of a rule that states it: an ADR's `## Decision` section when it has one (its Context and
 * Consequences describe other code), else the whole text. The title always counts.
 */
export function ruleStatement(title: string, body: string): string {
  return `${title}\n${ruleBody(body)}`;
}

/** The rule's own text without its title: the `## Decision` section when there is one, else the whole body. */
export function ruleBody(body: string): string {
  const m = /^#{1,6}\s*Decision\b[^\n]*\n([\s\S]*?)(?=^#{1,6}\s|$(?![\s\S]))/im.exec(body);
  return m ? m[1]!.trim() : body;
}

/** The subject of a change: the terms of the paths it touches and the lines it adds or removes. */
export function diffSubject(diff: string): Set<string> {
  return subjectTerms(`${touchedPaths(diff).join('\n')}\n${changedLineTexts(diff).join('\n')}`);
}

export interface RuleMatch<T> {
  rule: T;
  /** The subject terms the rule shares with the change, rarest first. */
  shared: string[];
  /** Sum of each shared term's inverse rule frequency: a term every rule names is worth little. */
  score: number;
}

/**
 * The rules that share at least one subject term with the change, best first: by score, then by the
 * caller's dense similarity (higher first), then by title, so the order is the same on every run.
 */
export function matchRules<T extends { title: string; summary: string }>(
  diff: string,
  rules: readonly T[],
  dense: (rule: T) => number = () => 0,
): Array<RuleMatch<T>> {
  const change = diffSubject(diff);
  const terms = rules.map(r => subjectTerms(ruleStatement(r.title, r.summary)));
  const df = new Map<string, number>();
  for (const set of terms) for (const t of set) df.set(t, (df.get(t) ?? 0) + 1);
  const idf = (t: string) => Math.log(1 + rules.length / df.get(t)!);
  const out: Array<RuleMatch<T>> = [];
  for (const [i, rule] of rules.entries()) {
    const shared = [...terms[i]!].filter(t => change.has(t)).sort((a, b) => idf(b) - idf(a) || (a < b ? -1 : a > b ? 1 : 0));
    if (!shared.length) continue;
    out.push({ rule, shared, score: shared.reduce((s, t) => s + idf(t), 0) });
  }
  return out.sort((a, b) => b.score - a.score || dense(b.rule) - dense(a.rule) || (a.rule.title < b.rule.title ? -1 : a.rule.title > b.rule.title ? 1 : 0));
}
