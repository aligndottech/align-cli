/**
 * The one page a CTO forwards to someone who has never heard of Align. Pure, no I/O.
 *
 * Built only from findings the engineer marked real. How many were wrong, unsure, not yet judged or could not be
 * checked is printed always, zero included: there is no option that removes them. The page holds no code.
 */
import { redactSecrets } from '../share/secret-scan.js';

export type Mark = 'real' | 'not real' | 'not sure';

export interface CaseData {
  repo: string;
  /** The run both files came from: the working list carries the same id. */
  run: string;
  /** Merged pull requests listed. */
  looked: number;
  from: string;
  to: string;
  couldNotCheck: number;
  nothingToCompare: number;
  /** Changes holding only dependency, generated or lock files. */
  skipped: number;
  /** Conflicts the model saw but nobody is asked to judge: the change itself says it replaces the decision. */
  replaced: number;
  /** Decisions left out because nothing shows when they were made or reached the default branch. */
  undated: number;
  findings: Array<{ id: string; pr: number; prTitle: string; mergedAt: string; decisionTitle: string; decisionDate: string; platform: string }>;
}

export interface CaseFields {
  /** The CTO's own cost figure, printed as typed. Never invented. */
  cost?: string;
  /** What they would turn on next. */
  next?: string;
  /** The monthly price. */
  price?: string;
  /** Which real finding to lead with. */
  example?: string;
}

/** The run a working list says it is from. A title cannot forge it: every title is written on one line of its own. */
export const runOf = (worklist: string): string | undefined => /^- Run: (\S+)$/m.exec(worklist)?.[1];

const MARK_LINE = /^Mark (F\d+):[ \t]*(.*?)[ \t]*$/gm;

/** The engineer's answers. Anything but the three, or two different answers for one finding, is no answer. */
export function parseMarks(worklist: string): Map<string, Mark> {
  const said = new Map<string, Set<string>>();
  for (const m of worklist.matchAll(MARK_LINE)) {
    const answers = said.get(m[1]!) ?? new Set<string>();
    said.set(m[1]!, answers.add(m[2]!.toLowerCase()));
  }
  const marks = new Map<string, Mark>();
  for (const [id, answers] of said) {
    const [answer] = answers;
    if (answers.size === 1 && (answer === 'real' || answer === 'not real' || answer === 'not sure')) marks.set(id, answer);
  }
  return marks;
}

const PLATFORM_NAMES: Record<string, string> = {
  jira: 'Jira', linear: 'Linear', github: 'GitHub', gitlab: 'GitLab', slack: 'Slack', teams: 'Microsoft Teams',
  confluence: 'Confluence', notion: 'Notion', zoom: 'Zoom', docs: 'a document in the code repository', git: 'the code history',
};

/** Long enough for any real title, short enough that the page stays one page. */
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);
const text = (s: string, max = 160) =>
  clip(redactSecrets(s.replace(/\s+/g, ' ').replace(/`/g, '').trim()).text, max)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

export function casePage(data: CaseData, marks: ReadonlyMap<string, Mark>, fields: CaseFields): { html: string } | { none: string } {
  const marked = (m: Mark | undefined) => data.findings.filter((f) => marks.get(f.id) === m);
  const real = marked('real');
  if (!real.length) {
    return { none: `No finding is marked real, so there is no case to make and no page was written. (${data.findings.length} finding(s), ${marked(undefined).length} not yet judged.)` };
  }
  const example = fields.example ? real.find((f) => f.id === fields.example) : real[0];
  if (!example) throw new Error(`${fields.example} is not marked real, so it cannot be the example.`);
  const changes = new Set(real.map((f) => f.pr)).size;
  const li = (items: string[]) => `<ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>`;

  const html = `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8"><title>Did code changes go against our own decisions?</title>
<style>@page{size:A4;margin:16mm}body{font:11pt/1.45 system-ui,sans-serif;color:#111;max-width:180mm;margin:12mm auto}h1{font-size:17pt;margin:0 0 4mm}h2{font-size:12pt;margin:5mm 0 1mm}ul{margin:0;padding-left:5mm}@media print{body{margin:0}}</style>
</head><body>
<h1>Did changes to our software go against decisions we had already made?</h1>
<p>We looked at ${data.looked} merged code changes to ${text(data.repo)}, made between ${day(data.from)} and ${day(data.to)}. Each was compared only with decisions recorded before it was made. A computer flagged possible problems and one of our engineers judged them.</p>
<h2>What we found</h2>
${li([
    `Changes that went against a decision: ${changes} (${real.length} point(s), each confirmed by our engineer)`,
    `Flagged but wrong: ${marked('not real').length}`,
    `Not sure: ${marked('not sure').length}`,
    `Flagged and not yet checked by a person: ${marked(undefined).length}`,
    `Could not be checked: ${data.couldNotCheck} change(s), fully or partly`,
    `Had no earlier or related decision to compare with: ${data.nothingToCompare} change(s)`,
    `Only dependency or generated files, not compared: ${data.skipped} change(s)`,
    `Flagged by the computer but not counted, because the change itself says it replaces the decision: ${data.replaced}`,
    `Decisions not used, because we could not show the day they were made: ${data.undated}`,
  ])}
<h2>One example</h2>
<p>By ${day(example.decisionDate)} we had recorded this decision, in ${text(PLATFORM_NAMES[example.platform] ?? example.platform)}: <strong>${text(example.decisionTitle)}</strong>.<br>
On ${day(example.mergedAt)} a change called <strong>${text(example.prTitle)}</strong> was added to the software, and it went against that decision.</p>
${fields.cost ? `<h2>Cost</h2><p>What this cost us (our own figure): ${text(fields.cost, 200)}</p>` : ''}
<h2>What we would turn on next</h2>
<p>${fields.next ? text(fields.next, 200) : '________'}</p>
<h2>What it can and cannot do</h2>
<p>It only reads and reports. It cannot stop, change or block anyone's work.</p>
<h2>How to remove it</h2>
<p>Cancel the read-only GitHub key we made for it, then remove the program from the one computer it ran on (npm uninstall -g @aligndottech/cli) and delete the .align folder there.</p>
<h2>Price</h2>
<p>Monthly price: ${fields.price ? text(fields.price, 80) : '________'}</p>
</body></html>
`;
  return { html };
}
