/**
 * The session-start hook's fallback when the repo has no `.align/decisions.md`.
 *
 * `align context inject` prints that file at session start, and only `align context sync` writes
 * it, so after a normal setup the hook printed nothing: the agent met the graph only if it chose
 * to call a tool. For a LOCAL graph the same list can be read straight from the SQLite file on
 * this machine. That keeps the two reasons the hook reads a file rather than the gateway: no
 * network call, and fast enough to sit inside a hook. A hosted graph still needs `align context
 * sync`, because reading it is a network call.
 *
 * Fails open on every branch, like every other hook shim: anything it cannot read is null, and
 * null prints nothing. It never creates a graph file that is not already there.
 */
import fs from 'node:fs';
import { createConfigStore } from './config.js';
import { localCitationFor } from './commit-cite.js';
import { navigableSourceUrl } from './decision-links.js';
import { type ContextDecision, renderDecisionsFile } from './decisions-context.js';
import { createLocalGatewayClient } from './local-gateway-client.js';
import { stripLeadingHtmlComments } from './fetchers/strip-leading-comments.js';
import { isDependencyBumpSubject, isRenovateBump, TITLE_CUT_AT } from './commit-shape.js';
import { decidedTime, tidyDecisions } from './decisions-tidy.js';
import { DECISION_SHAPED, MECHANICAL_PREFIX, statedBodyReason, subjectReason, withoutIssuePrefix } from './decision-body.js';
import { extractReason, SENTENCE_SPLIT } from './reason-extract.js';
import { RULE_MARKER as OBLIGATION } from './fetchers/docs-conventions.js';
import { RULES_HEADING } from './fetchers/docs-rule-list.js';
import { docStatus, standingOf } from './doc-status.js';
import { hiddenMarkdownLines } from './markdown-hidden.js';
import { resolveEnv } from './resolve-env.js';

/** The fields `align context sync` and this fallback both read off a listed decision. */
export interface ListedDecision {
  title: string;
  platform?: string;
  summary?: string;
  source_url?: string | null;
  decider_kind?: string | null;
  ratified_by?: string | null;
  ratified_at?: string | null;
  decided_at?: string | null;
}

/** One listed decision as the decisions file renders it. Shared with `align context sync`, so the two cannot drift. */
export function contextDecisionOf(d: ListedDecision): ContextDecision {
  const cite = localCitationFor(d.source_url ?? undefined);
  // A hosted decision can carry a synthetic align://claimed/... identity, not a place anyone can open.
  const sourceUrl = navigableSourceUrl(d.source_url ?? undefined);
  return {
    title: d.title,
    ...(cite ? { cite } : {}),
    ...(sourceUrl ? { sourceUrl } : {}),
    // What the renderer needs to put an unratified agent claim in its own section.
    ...(d.decider_kind ? { deciderKind: d.decider_kind } : {}),
    ...(d.ratified_by ? { ratifiedBy: d.ratified_by } : {}),
    ...(d.ratified_at ? { ratifiedAt: d.ratified_at } : {}),
    ...(d.decided_at ? { decidedAt: d.decided_at } : {}),
  };
}

export interface GraphEnv { mode?: string; localDbPath?: string }

/** The file header's note (decisions-context.ts), and what this list says instead. A test pins that the swap happened. */
const FILE_NOTE = 'Generated from your decision graph. Edits here are overwritten; this file is owned by\n`align`. Re-run the generator to bring it up to date.';
const GRAPH_NOTE = 'Read from your local Align graph when this session started. There is no file to edit;\n`align context sync` writes one you can read.';

function configuredEnv(): GraphEnv | undefined {
  return createConfigStore().getEnvironment(resolveEnv(undefined, { preferLocalEmbedded: true }));
}

/** The rendered decisions for `root`'s repo from the local graph, or null when there is no local graph or nothing in it. */
export async function decisionsFromLocalGraph(root: string, o: { env?: () => GraphEnv | undefined; limit?: number } = {}): Promise<string | null> {
  try {
    const env = (o.env ?? configuredEnv)();
    if (env?.mode !== 'local-embedded' || !env.localDbPath || !fs.existsSync(env.localDbPath)) return null;
    const client = createLocalGatewayClient(env.localDbPath, { cwd: root });
    try {
      // The same query `align context sync` runs: active only, so a superseded decision never reads as current.
      const rows = await client.listDecisions({ limit: LOCAL_SCAN, status: 'active' });
      if (rows.length === 0) return null;
      // The same selection as the file, so the session and the file never disagree.
      const picked = selectForFile(rows, o.limit ?? LOCAL_FILE_CAP);
      if (picked.decisions.length === 0) return null;
      // The rendered header describes a file Align owns. There is no file here, so say where the list came from instead.
      return renderDecisionsFile(picked.decisions, { leftOut: picked.leftOut }).replace(FILE_NOTE, GRAPH_NOTE);
    } finally {
      client.close();
    }
  } catch {
    return null;
  }
}

/** A commit or PR shaped like a fix, a test, a chore or an issue reference: it states a reason, and it is not a decision. */
const FIX_SHAPED = /^(?:fix(?:es|ed)?|bug|hotfix|tests?|ci|style|chore|build|docs?|refactor|perf|revert|bump|deps?)\b|^#\d+|^\w+\([^)]*\):/i;
/** How many active rows a local graph's file is chosen from, and how many it holds by default. */
export const LOCAL_SCAN = 5000;
export const LOCAL_FILE_CAP = 30;

const CODE_PLATFORMS: ReadonlySet<string> = new Set(['git', 'github', 'gitlab']);
const FEAT_PREFIX = /^feat(?:\([^)]*\))?:\s*(?:#\d+\s*)?/i;
/**
 * What a LOCAL graph's decisions file holds: the repo's written rules (docs) first, then commits and pull requests that
 * read as decisions, each with the reason it states, capped at `limit`. A local graph is every commit that states a reason,
 * and in an active repo most of those are fixes (1,317 of 1,817 on objectionary/eo), which is not what an agent should
 * read as "what was decided". A hosted graph is already curated by the model, so this is never applied to it.
 */
/** The non-docs rows that read as decisions: what the decisions file lists and what `align adr` proposes. */
export function decisionShapedRows(rows: ListedDecision[]): ListedDecision[] {
  return rows.filter((r) => r.platform !== 'docs').filter((r) => isDecisionRow(r));
}

/** The old route: the subject itself holds a decision word and is not shaped like a fix. */
function bySubject(r: ListedDecision): boolean {
  const title = r.title.replace(FEAT_PREFIX, '');
  return !isRenovateBump(title) && !FIX_SHAPED.test(title) && DECISION_SHAPED.test(title);
}

/** Only a feat: subject may be kept for a cause alone; any other English "what changed" line needs a stated choice. */
const needsChoice = (title: string): boolean => !FEAT_PREFIX.test(title);

function isDecisionRow(r: ListedDecision): boolean {
  // Chat and ticket importers already choose decision-shaped items; only commits and PRs are every reasoned change.
  if (!CODE_PLATFORMS.has(r.platform ?? '')) return true;
  // A feat: prefix is dropped first, so "feat: fix retry policy" is judged as the fix it is.
  const title = r.title.replace(FEAT_PREFIX, '');
  if (isRenovateBump(title)) return false;
  // A merge is never one, even when its branch name holds a decision word ("Merge branch 'policy'").
  if (/^merge\b/i.test(withoutIssuePrefix(title))) return false;
  if (bySubject(r)) return true;
  // Any other subject (a fix, docs, a scoped or plain "what changed" line) is a decision when its BODY states why. An
  // issue prefix ("#12:", "bug(#12):") is looked past, so a bump or a fix behind one is still a bump or a fix. A bump, a
  // revert and a test/ci/chore commit are never one, whatever the body says, and a fix needs a stated CHOICE.
  const bare = withoutIssuePrefix(title);
  if (isRenovateBump(bare) || MECHANICAL_PREFIX.test(bare) || isDependencyBumpSubject(bare)) return false;
  return statedBodyReason(r.title, r.summary, needsChoice(r.title)) !== null;
}

/** The graph keeps only the first 80 characters of a title, so a long commit subject arrives cut mid-word. Its summary starts with the whole subject. */
const SUBJECT_CAP = 120;
function wholeTitle(title: string, summary: string | undefined): string {
  // Not isCutTitle: that trims, and a title cut right after a space is 80 characters stored and 79 trimmed.
  if (title.length < TITLE_CUT_AT) return title;
  const first = (summary ?? '').split('\n')[0]!.trim();
  const recovered = first.startsWith(title);
  if (recovered && first.length <= SUBJECT_CAP) return first;
  // No whole subject in the summary: a title of exactly 80 characters may have been cut, and nothing here can tell a
  // complete one from a cut one. Keep every word and mark it, rather than guess which word to drop.
  if (!recovered) return title.length === TITLE_CUT_AT ? `${title.trimEnd()}...` : title;
  const cut = first.slice(0, SUBJECT_CAP - 3);
  // A word ending exactly at the limit is whole already.
  const atBoundary = first.length > SUBJECT_CAP - 3 && /\s/.test(first[SUBJECT_CAP - 3]!);
  return `${atBoundary ? cut : cut.replace(/\s*\S*$/, '')}...`.replace(/[\s,;:]+\.\.\.$/, '...');
}

/**
 * A docs row that is one rule of a list (fetchers/docs-rule-list.ts) has the rule's first line as its title, and the
 * graph keeps 80 characters of that. Its summary starts with the whole rule, so the file prints the rule and not a
 * stump: the first line, plus the lines it was hard-wrapped onto when it does not end a sentence. Only a
 * rule row is touched: its summary ends with the marker the importer writes, which an ADR or a heading never has.
 */
const RULE_TITLE_CAP = 300;
const RULE_MARKER = /\n\nFrom the ".+" section\.(?: \(further rules, graph only\))?\s*$/;
const OVERFLOW_MARKER = /\n\nFrom the ".+" section\. \(further rules, graph only\)\s*$/;
/** The one row that holds a section's rules past the per-section cap (fetchers/docs.ts). Graph only, never in the file. */
const isOverflowRow = (r: ListedDecision): boolean => r.platform === 'docs' && OVERFLOW_MARKER.test(r.summary ?? '');
export const isRuleRow = (r: ListedDecision): boolean => r.platform === 'docs' && RULE_MARKER.test(r.summary ?? '');
/**
 * An ADR or heading row: the graph kept 80 characters of its heading, which can end mid-word ("OKF is not mar"). The
 * summary starts with the whole heading (after any comment header an older import stored), so it is read back from there.
 * With no whole heading to read, the title is cut back to the last whole word and marked, never left in a half word.
 */
function displayDocTitle(r: ListedDecision): string {
  if (r.title.length < TITLE_CUT_AT) return r.title;
  const heading = stripLeadingHtmlComments(r.summary ?? '').split('\n')[0]!.replace(/^\s*(?:#{1,6}|=)\s+/, '').trim();
  if (heading.startsWith(r.title) && heading.length <= DOC_TITLE_CAP) return heading;
  const base = heading.startsWith(r.title) ? heading.slice(0, DOC_TITLE_CAP - 3) : r.title;
  // A cut that lands exactly on a word end is whole already.
  const wholeAtCut = heading.startsWith(r.title) && /\s/.test(heading[base.length] ?? '');
  return `${(wholeAtCut ? base : base.replace(/\s*\S*$/, '')).replace(/[\s,;:]+$/, '')}...`;
}
const DOC_TITLE_CAP = 160;
function displayRuleTitle(r: ListedDecision): string {
  if (!isRuleRow(r)) return displayDocTitle(r);
  // Emphasis markers are for the source file; the generated file is read as plain text.
  const lines = (r.summary ?? '').split('\n');
  let rule = lines[0]!.trim();
  for (let i = 1; i < lines.length && !ENDS_SENTENCE.test(rule); i++) {
    const next = lines[i]!.trim();
    if (!next || LIST_ITEM.test(next) || /^(?:```|~~~|[#|>]|<)/.test(next)) break;
    rule = `${rule} ${next}`;
  }
  const text = stripBold(rule).trim();
  return text.length > RULE_TITLE_CAP ? `${text.slice(0, RULE_TITLE_CAP).trimEnd()}...` : text;
}
/** Bold marks off, code spans left as written: `__init__.py` is a file name, not bold. */
export const stripBold = (text: string): string => text.replace(/(`[^`]*`)|\*\*|__/g, (_m, code: string | undefined) => code ?? '');
const ENDS_SENTENCE = /[.!?:]["'`)\]*_]*$/;
const LIST_ITEM = /^(?:[-*+]|\d{1,3}[.)])\s+/;

/**
 * A docs row that is a whole `##` section (its url ends in the section anchor) has the HEADING as its title. A heading is
 * not a rule: "Commands" and "Testing" told an agent nothing, and the file listed them under "Rules written in this repo"
 * (#721). The file now prints the heading only with the first whole sentence of prose under it ("Testing: Run `npm test`
 * before every push."), and leaves out a section with no such sentence (a code fence, a list of commands, a table), which
 * stays in the graph for `align ask`. A lead-in ("There are a few ground rules:") and a sentence too long to print whole
 * are read past, never cut. A README or CONTRIBUTING sentence must also state an obligation, unless the heading says the
 * section is rules: their sections are mostly prose about the project. A heading that states a rule ("Never commit
 * secrets") is printed as written. A row without a section anchor (an ADR, a whole file) is not a heading row.
 */
// Only a heading that OPENS with an imperative states a rule: "Must-haves" and "Where things should live" do not.
const RULE_HEADING = /^(?:never|always|do not|don't|must not|must|only)(?=\s|$)/i;
const HEADING_ROW_CAP = 300;
const isHeadingRow = (r: ListedDecision): boolean => r.platform === 'docs' && !isRuleRow(r) && /#[^#/~]+$/.test(r.source_url ?? '');
/** A file whose sections are mostly about the project, so only a sentence that states an obligation is a rule there. */
const isProjectPage = (r: ListedDecision): boolean => /\/(?:readme|contributing)\.md$/i.test((r.source_url ?? '').split(/[?#]/)[0]!);

/**
 * The prose of a section as paragraphs and list items, each with its hard-wrapped lines joined. Code, commands, tables,
 * tags, images and bare links are not prose. With `chapters`, reading stops at a `#` heading: the next chapter.
 */
function proseBlocks(title: string, summary: string, chapters: boolean): string[] {
  const blocks: string[] = [];
  let lines: string[] = [];
  let quoted = false;
  let skipping = false;
  let fence: { ch: string; len: number } | null = null;
  let commented = false;
  let first = true;
  const end = (): void => {
    if (lines.length) blocks.push(lines.join(' '));
    lines = [];
    skipping = false;
  };
  for (const raw of summary.replace(/\r\n?/g, '\n').split('\n')) {
    // A fence closes only with the same character at least as long as the one that opened it.
    const f = /^\s*(`{3,}|~{3,})(.*)$/.exec(raw);
    if (fence) {
      if (f && f[1]![0] === fence.ch && f[1]!.length >= fence.len && f[2]!.trim() === '') fence = null;
      continue;
    }
    if (f) { end(); fence = { ch: f[1]![0]!, len: f[1]!.length }; continue; }
    // A comment that opens on one line and closes on a later one hides everything between.
    if (commented) { if (raw.includes('-->')) commented = false; continue; }
    if (/^\s*<!--/.test(raw)) { if (!raw.includes('-->')) commented = true; continue; }
    if (!raw.trim()) { end(); continue; }
    // The summary opens with the whole heading, which the stored title may hold only 80 characters of.
    // Only a line that IS the heading is skipped (a body-only summary may open with prose that starts with the same word);
    // a title cut at the graph's 80 characters is a prefix of the whole heading.
    if (first) {
      first = false;
      const opening = raw.trim().replace(/^(?:#{1,6}|=)\s+/, '');
      if (opening === title || (title.length >= TITLE_CUT_AT && opening.startsWith(title))) continue;
    } else if (chapters && /^#\s+\S/.test(raw)) break;
    const isQuote = /^\s*>/.test(raw);
    if (isQuote !== quoted) end();
    quoted = isQuote;
    let text = raw.trim().replace(/^(?:>\s*)+/, '');
    if (!text || /^(?:#{1,6}\s|\||<|=+$|-{2,}$)/.test(text)) { end(); continue; }
    if (LIST_ITEM.test(text)) { end(); text = text.replace(LIST_ITEM, ''); }
    // A short line with no punctuation is a line of its own, not a sentence wrapped at the margin.
    const last = lines.at(-1);
    if (last !== undefined && last.length < 60 && !/[.!?:;,]$/.test(last) && /^[\p{Lu}]/u.test(text)) end();
    if (lines.length === 0) {
      // The line after a skipped one that carries on mid-sentence belongs to it.
      if (skipping && /^\p{Ll}/u.test(text)) continue;
      skipping = /^[`$#|<[\]!]/.test(text.replace(/^(?:\*\*|__)/, '')) || /^\s{4}/.test(raw);
      if (skipping) continue;
    }
    lines.push(text);
  }
  end();
  return blocks;
}

/** A paragraph wholly in italics: a letter after the opening mark, sentence punctuation before the closing one. */
const ITALIC_PARAGRAPH = /^([*_])(?=\p{L})(.*[.!?:])\1$/u;

/** OBLIGATION without "every", which also opens plain descriptions ("Every version has its own branch"). */
const FIRM_OBLIGATION = /\b(?:must|never|always|do not|don't|required?|ensure|make sure|should)\b/i;

/** The first whole sentence of a section's prose that can stand as its rule, or null. */
function ruleSentence(r: ListedDecision, heading: string): string | null {
  const projectPage = isProjectPage(r);
  const needsObligation = projectPage && !RULES_HEADING.test(heading);
  const sentences = proseBlocks(r.title, stripLeadingHtmlComments(r.summary ?? ''), projectPage)
    // Emphasis marks go first: a sentence that opens in bold would not look like the start of one.
    .flatMap((block) => stripBold(block.replace(ITALIC_PARAGRAPH, '$2')).split(SENTENCE_SPLIT))
    .map((s) => s.trim())
    .filter((s) => /[\p{L}\p{N}]/u.test(s) && s !== r.title && !s.endsWith(':') && s.length <= HEADING_ROW_CAP);
  if (!needsObligation) return sentences[0] ?? null;
  return sentences.find((s) => FIRM_OBLIGATION.test(s)) ?? sentences.find((s) => OBLIGATION.test(s)) ?? null;
}
/** The title the file prints for a heading row, or null when the section holds no rule. */
function headingRowTitle(r: ListedDecision): { title: string; proof?: string } | null {
  // The same recovery as any docs title (displayDocTitle): comment header, `#` or AsciiDoc `=`, whole word on a cut.
  const heading = displayDocTitle(r);
  const line = ruleSentence(r, heading);
  if (line) return { title: `${heading}: ${line}`, proof: line };
  return RULE_HEADING.test(heading) ? { title: heading } : null;
}

/**
 * The rule an ADR (or any whole-document row) states, for the file to print beside its heading: a heading alone gave
 * `align check --decisions-file` "v1 compatibility policy" and nothing a change could be checked against
 * (agenda-intelligence-md ADR 0003). Read from the "## Decision" section when there is one, else from the prose before
 * the first `##` section, so a Context section is never printed as the rule. The first paragraph (or first list item)
 * is joined into one line; Status/Date lines and blockquote notes are skipped. Null when there is no such prose.
 */
const ADR_RULE_CAP = 400;
// "Decisions" and "Decision: <text>" are the same section; the inline text is the rule when the section has no body.
const DECISION_SECTION = /^(?:#{2,6}|={2,6})\s+decisions?(?:\s+outcome)?\s*(?::\s*(.*?))?\s*$/i;
// A setext underline (`=====`, `-----`) is markup, not rule text.
const NOT_PROSE = /^(?:[#|>]|=+\s|=+$|-{2,}$)/;
const META_LINE = /^(?:status|date|updated|deciders?|decided|authors?|owners?|reviewers?|supersedes|superseded by|tags|technical story)\s*:/i;
function adrRuleText(summary: string): string | null {
  const lines = stripLeadingHtmlComments(summary).replace(/\r\n?/g, '\n').split('\n');
  // A heading inside a fenced example or an HTML comment is not a section boundary, for the start or the end.
  const hidden = hiddenMarkdownLines(lines);
  const decision = lines.findIndex((l, i) => !hidden[i] && DECISION_SECTION.test(l.trim()));
  const start = decision + 1;
  const nextHeading = lines.findIndex((l, i) => i >= start && i > 0 && !hidden[i] && (decision >= 0 ? /^(?:#{1,6}|={1,6})\s/ : /^(?:#{2,6}|={2,6})\s/).test(l.trim()));
  const body = lines.slice(start, nextHeading === -1 ? lines.length : nextHeading);
  const para: string[] = [];
  let fence = false;
  let commented = false;
  for (const raw of body) {
    const line = raw.trim();
    if (/^(`{3,}|~{3,})/.test(line)) { if (para.length) break; fence = !fence; continue; }
    if (fence) continue;
    if (commented) { if (line.includes('-->')) commented = false; continue; }
    if (/^<!--/.test(line)) { if (!line.includes('-->')) commented = true; continue; }
    const item = /^(?:[-*+]|\d{1,3}[.)])\s+/.test(line);
    // A blank line, a heading, a table, a note or a new list item ends the paragraph already started.
    if (para.length && (!line || NOT_PROSE.test(line) || item)) break;
    if (!line || NOT_PROSE.test(line) || META_LINE.test(line.replace(/^\*\*|\*\*/g, ''))) continue;
    // A list item's wrapped lines belong to it; the next item or a blank line ends it (above).
    para.push(line.replace(/^(?:[-*+]|\d{1,3}[.)])\s+/, ''));
  }
  const inline = decision >= 0 ? (DECISION_SECTION.exec(lines[decision]!.trim())?.[1] ?? '') : '';
  const text = (para.length ? para.join(' ') : inline).replace(/\*\*|__/g, '').trim();
  if (!/[\p{L}\p{N}]/u.test(text)) return null;
  if (text.length <= ADR_RULE_CAP) return text;
  const cut = text.slice(0, ADR_RULE_CAP - 3);
  const whole = /\s/.test(text[ADR_RULE_CAP - 3] ?? '') ? cut : cut.replace(/\s*\S*$/, '');
  const kept = whole.replace(/[\s,;:]+$/, '');
  // No word boundary before the cap (a URL or a blob) leaves nothing to show; the heading alone is better than "A: ...".
  if (!/[\p{L}\p{N}]/u.test(kept)) return null;
  return `${kept}...`;
}

/** The ADR number in a row's file name (`0003-x.md`, `ADR-12_x.md`), or null for a document that is not a numbered ADR. */
function adrNumber(r: ListedDecision): number | null {
  const raw = (r.source_url ?? '').split(/[?#]/)[0]!.split('/').pop() ?? '';
  let file: string;
  try { file = decodeURIComponent(raw); } catch { file = raw; }
  const n = /^(?:adr[-_ ]?)?(\d{1,5})(?=[-_.\s])/i.exec(file)?.[1];
  return n === undefined ? null : Number(n);
}

/** Rule rows may take this share of the file, so commits, PRs and ADRs keep room in a repo with one long rule list. */
const RULE_SHARE_OF_CAP = 2 / 3;

/** Hidden from the file only (never from capture): a subject that names a package with strong evidence. */
const isFileBump = (r: ListedDecision): boolean => CODE_PLATFORMS.has(r.platform ?? '') && isDependencyBumpSubject(r.title.replace(FEAT_PREFIX, ''));

export function selectForFile(rows: ListedDecision[], limit: number): { decisions: ContextDecision[]; leftOut: number; selected: ListedDecision[] } {
  const overflow = rows.filter(isOverflowRow);
  const docs = rows.filter((r) => r.platform === 'docs' && !isOverflowRow(r));
  // A section imported whole by an older version, now imported as one row per rule: the whole-section row would print
  // beside its own rules. Hide it from the file (it stays in the graph). A rule that was REWORDED gets a new row and the
  // old wording stays too: known limit, the importer cannot tell a reword from a new rule.
  // A rule url is `<section anchor>~<rule key>`. A heading slug cannot hold `~`, so the parent is exact: a section named
  // "Core" is not the parent of "Core - x" rules, which a prefix match would have said.
  const parents = new Set(docs.filter(isRuleRow).map((r) => r.source_url ?? '').filter((u) => u.includes('~')).map((u) => u.slice(0, u.lastIndexOf('~'))));
  const stale = docs.filter((r) => !isRuleRow(r) && r.source_url && parents.has(r.source_url));
  const headingTitle = new Map<ListedDecision, { title: string; proof?: string } | null>(docs.filter(isHeadingRow).map((r) => [r, headingRowTitle(r)]));
  // An ADR or other whole document prints its heading with the rule it states, which the committed-file check then reads.
  // Only a row whose summary IS the document (it opens with the row's heading); any other summary is not its text.
  const opensWithHeading = (r: ListedDecision): boolean => stripLeadingHtmlComments(r.summary ?? '').split('\n')[0]!.replace(/^\s*(?:#{1,6}|=)\s+/, '').trim().startsWith(r.title.trim());
  for (const r of docs.filter((d) => !isRuleRow(d) && !isHeadingRow(d) && opensWithHeading(d))) {
    const text = adrRuleText(r.summary ?? '');
    if (text) headingTitle.set(r, { title: `${displayDocTitle(r)}: ${text}`, proof: text });
  }
  // A doc's declared status (doc-status.ts): a rejected, deprecated or superseded one governs nothing and is left out (it
  // stays in the graph); a draft or a proposal is listed apart with its status, never as a rule.
  const statusOf = new Map(docs.map((r) => [r, docStatus(r.summary ?? '', r.source_url)] as const));
  const retired = new Set(docs.filter((r) => ['retired', 'rejected'].includes(standingOf(statusOf.get(r)!))));
  const pendingStatus = (r: ListedDecision): string | undefined => (standingOf(statusOf.get(r)!) === 'pending' ? statusOf.get(r)! : undefined);
  const listed = docs.filter((r) => !stale.includes(r) && !retired.has(r) && headingTitle.get(r) !== null);
  // The cap keeps the lowest-numbered ADRs: graph order is the order the importer stored them, which put ADR 0003 past the
  // cut on agenda-intelligence-md. Numbered ADRs are sorted among the places ADR rows already hold, so they gain no place
  // from a rule list or a section and lose none to it.
  const adrSlots = listed.map((r, i) => (adrNumber(r) === null || isRuleRow(r) || isHeadingRow(r) ? -1 : i)).filter((i) => i >= 0);
  const byNumber = adrSlots.map((i) => listed[i]!).sort((a, b) => adrNumber(a)! - adrNumber(b)!);
  const rules = [...listed];
  adrSlots.forEach((slot, k) => { rules[slot] = byNumber[k]!; });
  // Merge repeats and hide reversals BEFORE the cap and the counts, so the cap keeps the newest decisions
  // (not the first N in graph order) and every number describes what the file shows.
  const sourceOf = new Map<ContextDecision, ListedDecision>();
  const choices = decisionShapedRows(rows).filter((r) => !isFileBump(r)).map((r) => {
    const reason = extractReason(r.title, r.summary ?? '') ?? statedBodyReason(r.title, r.summary, needsChoice(r.title)) ?? subjectReason(wholeTitle(r.title, r.summary));
    // The cut test reads the title as stored, prefix included: the graph cut those 80 characters, not the stripped ones.
    const d: ContextDecision = { ...contextDecisionOf({ ...r, title: wholeTitle(r.title, r.summary).replace(FEAT_PREFIX, '') }), kind: reason || !CODE_PLATFORMS.has(r.platform ?? '') ? 'decision' : 'change', ...(reason ? { reason } : {}) };
    sourceOf.set(d, r);
    return d;
  });
  // Newest first for the cap, and where dates tie or are missing, the graph's own order: the cap among undated rows
  // keeps what it always kept, instead of whichever sorts first by citation.
  const rank = (d: ContextDecision): number => decidedTime(d.decidedAt) ?? Number.NEGATIVE_INFINITY;
  const tier = (at: number): number => { const r = sourceOf.get(choices[at]!)!; return !CODE_PLATFORMS.has(r.platform ?? '') || bySubject(r) ? 0 : 1; };
  const hasReason = (d: ContextDecision & { reverses?: string }): boolean => !!d.reason || !!d.reverses;
  const tidied = tidyDecisions(choices)
    .map((t) => ({ t, at: choices.indexOf(t.orig!) }))
    // A stated reason first (a commit with none is a fact, listed apart and the first to be cut), then strength: a decision
    // the subject states outranks one only the body states, whatever their dates.
    .sort((a, b) => Number(!hasReason(a.t)) - Number(!hasReason(b.t)) || tier(a.at) - tier(b.at) || rank(b.t) - rank(a.t) || a.at - b.at)
    .map((x) => x.t);
  // Rules take up to two thirds of the file, and any slot the commits, PRs and ADRs do not use as well.
  const keptRules = rules.slice(0, Math.max(Math.floor(limit * RULE_SHARE_OF_CAP), limit - tidied.length));
  const keptChoices = tidied.slice(0, Math.max(0, limit - keptRules.length));
  const decisions = [
    // `selected` keeps the stored rows: the committed-file check reads their titles as the importer wrote them.
    ...keptRules.map((r) => {
      const status = pendingStatus(r);
      return { ...contextDecisionOf({ ...r, title: headingTitle.get(r)?.title ?? displayRuleTitle(r) }), kind: 'rule' as const, ...(status ? { status } : {}) };
    }),
    ...keptChoices.map(({ orig: _orig, ...d }) => d),
  ];
  // What is not in the file because it is not an item at all (a dependency bump) or is folded into a listed one is not "left out".
  const bumps = rows.filter((r) => CODE_PLATFORMS.has(r.platform ?? '') && isDependencyBumpSubject(r.title.replace(FEAT_PREFIX, ''))).length;
  const folded = choices.length - tidied.length;
  return {
    decisions,
    leftOut: rows.length - bumps - folded - stale.length - overflow.length - decisions.length,
    // The source rows of what is written, so a caller can judge those and not the ones left out.
    // A heading row printed with prose is also listed with that prose as its title, so the committed-file check judges
    // the text the file prints and not only the heading it was stored under.
    selected: [...keptRules.flatMap((r) => {
      // The printed text of a wrapped rule is longer than the stored title, so the check has to see it too.
      const proof = headingTitle.get(r)?.proof ?? (isRuleRow(r) ? displayRuleTitle(r) : undefined);
      return proof && proof !== r.title ? [r, { ...r, title: proof }] : [r];
    }), ...keptChoices.map((t) => sourceOf.get(t.orig!)!)],
  };
}
