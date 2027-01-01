/**
 * The status a repo document declares for itself: "Status: Draft" in an ADR, a decision log entry or an RFC.
 *
 * A draft is not a decision. Before this module the docs importer kept the status line in the text and nothing read
 * it, so a draft ADR saying "Supersedes the REST-only rule in CLAUDE.md" retired that rule exactly as an accepted one
 * did, and the generated decisions file listed the draft as a current rule (found by an outside audit of v0.96.0).
 *
 * Four standings, read from the status word against two named lists:
 *  - `standing`: accepted (or approved, adopted, live, ...), or no status, or a word neither list names. A stray
 *    "Status: we are migrating" line at the top of a CLAUDE.md section is prose, and hiding a real rule over it is not
 *    cheap either, so only a word on the pending or rejected list moves a doc out of `standing`.
 *  - `pending`: draft, proposed, in review, ... Not decided yet. It may not replace anything.
 *  - `rejected`: rejected, withdrawn, ... Never accepted. It may not replace anything, and it governs nothing.
 *  - `retired`: deprecated, superseded, obsolete, ... Accepted once and no longer in force. What it replaced while it
 *    was accepted stays replaced (a deprecated ADR does not bring back the rule it retired), but it governs nothing now.
 *
 * Docs rows only. A Jira or Linear "Status: Backlog" is a ticket's workflow state, a different vocabulary, and is never
 * read here (`docStanding` checks the platform).
 */

import { hiddenMarkdownLines } from './markdown-hidden.js';

export type DocStanding = 'standing' | 'pending' | 'rejected' | 'retired';

const PENDING = /^(?:draft(?:ed|ing)?|proposed?|proposal|wip|work\s+in\s+progress|in\s+progress|in\s+review|under\s+(?:review|discussion|consideration)|in\s+discussion|discussing|open|pending|rfc|request\s+for\s+comments?|on\s+hold|postponed|deferred|tbd|to\s+be\s+decided|undecided|exploring|idea|planned)\b/i;
const REJECTED = /^(?:rejected|declined|withdrawn|abandoned|discarded|dropped|cancell?ed|not\s+accepted|reverted)\b/i;
const RETIRED = /^(?:deprecated|superseded|obsolete|retired|replaced|archived|sunset)\b/i;

/** "Status: X", "**Status:** X", "- Status: X" (MADR), "Status - X", "## Status: X", "== Status: X" and the AsciiDoc
 *  attribute ":status: X". The value may be empty. */
const STATUS_LINE = /^\s*(?:#{1,6}\s+|={1,6}\s+|[-*+]\s+)?[*_]{0,2}:?status[*_]{0,2}\s*(?:[:–—]|\s-)\s*[*_]{0,2}\s*(.*)$/i;
/** "| Status | X |", a metadata table's row. */
const STATUS_ROW = /^\s*\|\s*[*_]{0,2}status[*_]{0,2}\s*\|\s*([^|]*)\|/i;
// Markdown `##` and AsciiDoc `==` sections alike.
const STATUS_HEADING = /^\s*(?:#{1,6}|={1,6})\s+status\s*:?\s*$/i;
const ANY_SECTION = /^\s*(?:#{2,6}|={2,6})\s+\S/;

/** The status text, cut to its words: quotes, brackets, emphasis, an emoji, a trailing date, link or note dropped. */
function statusWords(raw: string): string | null {
  const text = raw.replace(/[*_`]/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^[^A-Za-z]+/, '').trim();
  // Up to the first character that is not a letter, a space or a hyphen: "Accepted (2024-01-01)" is "Accepted".
  const words = text.split(/\s+-\s+|[^A-Za-z -]/)[0]!.replace(/[\s-]+$/, '').trim();
  return /^[A-Za-z]/.test(words) ? words : null;
}

/**
 * The status a document declares, as written ("Draft", "Proposed"), or null when it declares none.
 * Read from front matter, a `## Status` section (Nygard), or a status line or table row before the first other `##`
 * section, so a "Status:" line in the body of a later section is the decision's prose. Fenced code and HTML comments
 * are never read (markdown-hidden.ts).
 * Pass the document text alone: front matter is only front matter on the first line. An opening "---" with no closing
 * one is a divider, and the whole text is read as the document.
 * `sourceUrl` says which markup it is: "//" and "////" are comments in an AsciiDoc file and plain text in Markdown.
 */
export function docStatus(text: string, sourceUrl?: string | null): string | null {
  const asciidoc = /\.(?:adoc|asciidoc)(?:[#?]|$)/i.test(sourceUrl ?? '');
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  let inStatusSection = false;
  let pastHeader = false;
  let valueNext = false;
  let asciiComment = false;
  // Fences and comments are found in the BODY only, by the same rule the ADR reader uses: a YAML value holding "<!--"
  // or "```" is not markdown. Front matter is read on its own terms below.
  const fmEnd = lines[0]?.trim() === '---' ? lines.findIndex((l, i) => i > 0 && l.trim() === '---') : -1;
  let frontMatter = fmEnd > 0;
  const bodyStart = fmEnd + 1;
  const hidden = hiddenMarkdownLines(lines.slice(bodyStart));
  for (let i = frontMatter ? 1 : 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (frontMatter) {
      if (line.trim() === '---') { frontMatter = false; continue; }
      const m = /^status\s*:\s*(.*)$/i.exec(line);
      if (m) return statusWords(m[1]!);
      continue;
    }
    if (hidden[i - bodyStart]) continue;
    // AsciiDoc comments: a "////" block, and a "//" line. Neither is the doc's status.
    if (asciidoc && /^\/{4,}\s*$/.test(line)) { asciiComment = !asciiComment; continue; }
    if (asciidoc && (asciiComment || /^\/\/(?!\/)/.test(line))) continue;
    if (STATUS_HEADING.test(line)) { inStatusSection = true; continue; }
    if (ANY_SECTION.test(line) && !STATUS_LINE.test(line)) {
      if (inStatusSection || valueNext) return null;
      pastHeader = true;
      continue;
    }
    if (inStatusSection || valueNext) {
      if (!line.trim()) continue;
      return statusWords(STATUS_LINE.exec(line)?.[1] ?? line.replace(/^\s*(?:[-*+]|>)\s+/, ''));
    }
    const m = STATUS_LINE.exec(line) ?? STATUS_ROW.exec(line);
    // Past the header only a "## Status: X" heading still names the doc's status; a body line is its prose.
    if (!m || (pastHeader && !/^\s*[#=]/.test(line))) continue;
    if (m[1]!.trim() === '') { valueNext = true; continue; }
    return statusWords(m[1]!);
  }
  return null;
}

/** The standing of a declared status word; no status, or a word neither list names, is `standing`. */
export function standingOf(status: string | null): DocStanding {
  if (status === null) return 'standing';
  if (PENDING.test(status)) return 'pending';
  if (REJECTED.test(status)) return 'rejected';
  if (RETIRED.test(status)) return 'retired';
  return 'standing';
}

/** The standing of a stored row's document text (its summary, not title + summary): only a docs row is read. */
export function docStanding(platform: string | null | undefined, text: string, sourceUrl: string | null | undefined): DocStanding {
  return platform === 'docs' ? standingOf(docStatus(text, sourceUrl)) : 'standing';
}

/** May a doc of this standing replace another decision? Only one that is, or was, accepted. */
export const mayReplace = (s: DocStanding): boolean => s === 'standing' || s === 'retired';

/**
 * The relation a classifier's verdict may write for `subject`. A draft or a rejected doc cannot retire anything, so a
 * verdict that it supersedes a decision is written as a conflict instead: the same answer the pair resolver gives a
 * proposed change, which has not been decided either (local-set-classifier.ts SetSubject).
 */
export function retiringRelationFor(subject: { platform?: string | null; summary: string; sourceUrl?: string | null }, relation: string): string {
  if (relation !== 'supersedes' && relation !== 'partially_supersedes') return relation;
  return mayReplace(docStanding(subject.platform, subject.summary, subject.sourceUrl)) ? relation : 'conflicts_with';
}
