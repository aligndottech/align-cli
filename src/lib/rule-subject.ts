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

export interface ChangedLine {
  /** Repo-relative path of the file the line is in ('' when the diff names none). */
  path: string;
  /** The hunk header's context (the enclosing function or class git printed), or '' at the top of a file. */
  where: string;
  sign: '+' | '-';
  /** The line without its marker. */
  text: string;
}

/** A path from a `---`/`+++` header: `a/` or `b/` dropped, git's quoting undone. Null for /dev/null. */
function headerPath(raw: string): string | null {
  let p = raw.replace(/\t.*$/, '').trim();
  if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1).replace(/\\(["\\])/g, '$1');
  if (p === '/dev/null') return null;
  return p.replace(/^[ab]\//, '');
}

/**
 * The added and removed lines of a unified git diff, each with its file and hunk context. One parser for
 * the rule matcher and the rule judge, so the two cannot disagree on what a changed line is. A file
 * starts at `diff --git`; its path is read from the `+++ b/` header (the `--- a/` one for a deletion),
 * which keeps a path with spaces whole. Lines count only inside a hunk (after `@@`) of such a file, so
 * text that is not a diff (an editor's proposed file content) has no changed lines, even if it holds `@@`.
 */
export function changedLines(diff: string): ChangedLine[] {
  return parseDiff(diff).lines;
}

/** The repo-relative paths a diff touches, a file with no hunk (a binary, a pure rename) included. */
export function touchedPaths(diff: string): string[] {
  return parseDiff(diff).paths;
}

function parseDiff(diff: string): { lines: ChangedLine[]; paths: string[] } {
  const lines: ChangedLine[] = [];
  const paths = new Set<string>();
  let path = '';
  let where = '';
  let inFile = false;
  let inHunk = false;
  const close = () => { if (inFile && path) paths.add(path); };
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      close();
      inFile = true; inHunk = false; where = '';
      // Until a header names it: the b/ half of `diff --git a/x b/x`.
      path = /^diff --git "?a\/.+?"? "?b\/(.+?)"?$/.exec(line)?.[1] ?? '';
      continue;
    }
    if (!inFile) continue;
    if (!inHunk && (line.startsWith('+++ ') || line.startsWith('--- '))) {
      const p = headerPath(line.slice(4));
      // The +++ side comes second and wins; only a deletion leaves it /dev/null.
      if (p !== null) path = p;
      continue;
    }
    if (line.startsWith('@@')) { inHunk = true; where = /^@@[^@]*@@\s*(.*)$/.exec(line)?.[1]?.trim() ?? ''; continue; }
    if (!inHunk) continue;
    if ((line.startsWith('+') || line.startsWith('-')) && line.slice(1).trim()) lines.push({ path, where, sign: line[0] as '+' | '-', text: line.slice(1) });
  }
  close();
  return { lines, paths: [...paths] };
}

/** The added and removed lines of a diff, without the `+`/`-` marker. Header and context lines are not changed lines. */
export function changedLineTexts(diff: string): string[] {
  return changedLines(diff).map(l => l.text);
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

/**
 * The rule's own text without its title: the section under a `Decision` or `Decision Outcome` heading
 * (never "Decision Drivers"), up to the next heading of the same or a higher level outside a code fence,
 * so its own sub-sections stay in. No such section, or an empty one, gives the whole body.
 */
export function ruleBody(body: string): string {
  const lines = body.split(/\r?\n/);
  let level = 0;
  let fenced = false;
  const kept: string[] = [];
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const h = fenced ? null : /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (level === 0) {
      if (h && /^decision(?:\s+outcome)?\s*:?$/i.test(h[2]!)) level = h[1]!.length;
      continue;
    }
    if (h && h[1]!.length <= level) break;
    kept.push(line);
  }
  const section = kept.join('\n').trim();
  return section || body;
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
 * caller's dense similarity (higher first), then by title and id, so the order is the same on every run.
 */
export function matchRules<T extends { title: string; summary: string; id?: string }>(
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
  const byText = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  return out.sort((a, b) => b.score - a.score || dense(b.rule) - dense(a.rule) || byText(a.rule.title, b.rule.title) || byText(a.rule.id ?? '', b.rule.id ?? ''));
}
