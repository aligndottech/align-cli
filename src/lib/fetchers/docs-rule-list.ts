/**
 * Split a section that is a list of standalone rules into one entry per rule.
 *
 * Why: a section of nine rules stored as one decision matches a query about any one of them
 * weakly (the other eight dilute it), and a diff check misses a rule the section only mentions
 * in passing. One decision per rule fixes both, and DECISIONS.md can then print each rule.
 *
 * Conservative on purpose. A section splits only when ALL of these hold:
 *  - it holds a bulleted or numbered list of at least MIN_RULES top-level items;
 *  - nothing but a short intro (and `###` group headings) sits outside the list, so a prose
 *    paragraph, before or after the list, keeps the section whole;
 *  - it is a bulleted list, never a numbered one (numbered lists are install steps and procedures);
 *  - at least 60% of the items carry a modal or a negation (never, always, must, do not, should, avoid, prefer,
 *    only, require), so a list of commands, options, links or changelog lines keeps the section whole.
 * Under a heading that ends in a rules word ("Core principles", "Agent rules") the last two are dropped: the
 * author has said the items are rules, so a numbered list splits, and so do rules written as plain commands
 * ("Reproduce before you fix"): a list passes the modal gate as before, or every item is a rule of three or more
 * words (continuation lines count) that is not a bare link or a `Label: command` line. Prose still keeps it whole.
 * Continuation lines (indented, or wrapped with no blank line) and sub-bullets stay with their parent rule.
 */
export interface SplitRule {
  /** The rule's first line exactly as written, list marker removed. Verbatim so the committed-file check finds it. */
  text: string;
  /** The rule with its sub-bullets and continuation lines. */
  full: string;
  /** The nearest `###` heading above it, if any. */
  group?: string;
}

export const MIN_RULES = 3;
export const MAX_RULES_PER_SECTION = 30;
export const MAX_INTRO_CHARS = 300;
/** The share of items that must state an obligation or a prohibition. 3 of 5 splits, 4 of 7 does not. */
export const MODAL_SHARE = 0.6;

const MARKER = /^[-*+]\s+(\S.*)$/;
/** `* * *`, `- - -`, `***`: a thematic break, never a list item. */
const THEMATIC_BREAK = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
/** A line that opens a block of its own, so it never continues the list item above it. */
const BLOCK_START = /^(?:```|~~~|[#|>]|<)/;
const NUMBERED = /^\s*\d{1,3}[.)]\s/;
const NUMBERED_ITEM = /^\d{1,3}[.)]\s+(\S.*)$/;
const MODAL = /\b(?:never|always|must|do not|don't|dont|should|avoid|prefer|only|require[ds]?)\b/i;
/**
 * A heading that declares its list to be rules: it must END in the rules word ("Core principles", "Agent rules").
 * "Rules engine", "Standard library" and "Privacy policy" name something else and never match.
 */
export const RULES_HEADING = /(?:^|\s)(?:principles|rules|guidelines|conventions|constraints|guardrails|policies|standards|tenets)\s*$/i;
/** Under a rules heading every item must read as a sentence, so a list of tools or libraries stays whole. */
const MIN_RULE_WORDS = 3;
/** An item that is only a link, or a `Label: command` line: never a rule, whatever the heading says. */
const NOT_A_RULE = /^(?:\[[^\]]*\]\((?:[^()\s]|\([^()\s]*\))*\)\s*$|[^:`]+:\s*`[^`]*`\s*$)/;

function clean(s: string): string {
  return s.replace(/\*\*|__/g, '').replace(/\s+/g, ' ').trim();
}

export interface RuleList {
  rules: SplitRule[];
  /** The text of rules past MAX_RULES_PER_SECTION. The importer keeps them as one trailing row. */
  overflow: string[];
}

/** Returns the rules, or null when the section is not a plain list of rules. */
export function splitRuleList(rawBody: string, heading?: string): RuleList | null {
  const declared = heading !== undefined && RULES_HEADING.test(heading);
  const lines = rawBody.replace(/\r\n?/g, '\n').split('\n');
  const rules: Array<{ first: string; lines: string[]; group?: string }> = [];
  let intro = '';
  let group: string | undefined;
  let seenList = false;
  let blank = false;
  for (const line of lines) {
    if (!line.trim()) { blank = true; continue; }
    const afterBlank = blank;
    blank = false;
    if (THEMATIC_BREAK.test(line)) return null;
    if (NUMBERED.test(line) && !/^\s{2,}/.test(line) && !declared) return null;
    const indented = /^\s{2,}\S|^\t/.test(line);
    const m = !indented ? (line.match(MARKER) ?? (declared ? line.match(NUMBERED_ITEM) : null)) : null;
    if (m) {
      seenList = true;
      rules.push({ first: m[1]!, lines: [m[1]!], ...(group ? { group } : {}) });
      continue;
    }
    const h = line.match(/^###+\s+(.+)$/);
    if (h) {
      group = clean(h[1]!);
      continue;
    }
    if (!seenList) {
      intro += `${line} `;
      continue;
    }
    // Indented text under a rule belongs to it, and so does an unindented line with no blank line before it (markdown's
    // lazy continuation, which hard-wrapped lists use). Unindented text after a blank line is prose.
    if (indented || (!afterBlank && !BLOCK_START.test(line))) {
      rules[rules.length - 1]!.lines.push(line.trim());
      continue;
    }
    return null;
  }
  if (!seenList || rules.length < MIN_RULES || intro.trim().length > MAX_INTRO_CHARS) return null;
  // Under a rules heading a list passes either the modal gate (what always split) or the sentence gate (rules written as
  // plain commands). Without one, only the modal gate.
  // A bare link or a `Label: command` item is never a rule, so under a rules heading it keeps the section whole whichever
  // gate the list passes.
  if (declared && rules.some((r) => NOT_A_RULE.test(clean(r.first)))) return null;
  const modalPass = rules.filter((r) => MODAL.test(clean(r.first))).length / rules.length >= MODAL_SHARE;
  const sentencePass = declared && rules.every((r) => clean(r.lines.join(' ')).split(' ').length >= MIN_RULE_WORDS);
  if (!modalPass && !sentencePass) return null;
  return {
    rules: rules.slice(0, MAX_RULES_PER_SECTION).map((r) => ({
      text: r.first.trim(),
      full: r.lines.join('\n'),
      ...(r.group ? { group: r.group } : {}),
    })),
    overflow: rules.slice(MAX_RULES_PER_SECTION).map((r) => r.lines.join('\n')),
  };
}
