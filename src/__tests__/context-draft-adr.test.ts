/**
 * Found by an outside audit of v0.96.0: a draft ADR was listed under "Rules written in this repo" with its
 * "Status: Draft" line dropped, so an agent reading the generated file took a person's work in progress as a current
 * rule, and `align check --decisions-file` checked changes against it.
 *
 * Test List:
 * 1. A Draft and a Proposed ADR are listed apart, under a heading that says they are not accepted, each with its
 *    status; neither appears under "Rules written in this repo".
 * 2. A Rejected and a Deprecated ADR are left out of the file (still in the graph, counted as not listed).
 * 3. Control: an Accepted ADR and an ADR with no status are rules, as before.
 * 4. `align check --decisions-file` reads the accepted rule and never the draft.
 */
import { describe, expect, it } from 'vitest';
import { type ListedDecision, selectForFile } from '../lib/context-from-graph.js';
import { renderDecisionsFile } from '../lib/decisions-context.js';
import { parseDecisionsFile } from '../lib/decisions-file.js';

const adr = (n: number, status: string | null): ListedDecision => {
  const heading = `ADR ${String(n).padStart(4, '0')}: Topic ${n}`;
  return {
    title: heading,
    summary: `# ${heading}\n\n${status === null ? '' : `Status: ${status}\n\n`}## Decision\n\nRule number ${n} holds.\n`,
    platform: 'docs',
    source_url: `https://github.com/o/r/blob/main/docs/adr/${String(n).padStart(4, '0')}-topic.md`,
  };
};
const ROWS = [adr(1, 'Accepted'), adr(2, 'Draft'), adr(3, 'Proposed'), adr(4, 'Rejected'), adr(5, 'Deprecated'), adr(6, null)];
const file = () => { const p = selectForFile(ROWS, 30); return renderDecisionsFile(p.decisions, { leftOut: p.leftOut }); };
/** The lines under one `##` heading, up to the next. */
const section = (text: string, heading: string): string[] => {
  const lines = text.split('\n');
  const at = lines.indexOf(`## ${heading}`);
  if (at === -1) return [];
  const end = lines.findIndex((l, i) => i > at && l.startsWith('## '));
  return lines.slice(at + 1, end === -1 ? lines.length : end).filter((l) => l.startsWith('- '));
};

describe('1. a draft or proposed ADR is listed apart, with its status', () => {
  it('Draft and Proposed sit under the not-accepted heading, each naming its status', () => {
    const drafts = section(file(), 'Drafts and proposals, not accepted');
    expect(drafts).toHaveLength(2);
    expect(drafts[0]).toMatch(/^- ADR 0002: Topic 2: Rule number 2 holds\. \(status: Draft\) - https:/);
    expect(drafts[1]).toMatch(/^- ADR 0003: Topic 3: Rule number 3 holds\. \(status: Proposed\) - https:/);
  });

  it('neither is listed as a rule', () => {
    const rules = section(file(), 'Rules written in this repo').join('\n');
    expect(rules).toContain('Topic 1');
    expect(rules).not.toContain('Topic 2');
    expect(rules).not.toContain('Topic 3');
  });
});

describe('2. a rejected or deprecated ADR is left out of the file', () => {
  it('neither appears anywhere, and both are counted as not listed', () => {
    const text = file();
    expect(text).toContain('Topic 1');
    expect(text).not.toContain('Topic 4');
    expect(text).not.toContain('Topic 5');
    expect(selectForFile(ROWS, 30).leftOut).toBe(2);
  });
});

describe('3. control: accepted and status-less ADRs are rules', () => {
  it('both are listed under the rules heading, with no status note', () => {
    const rules = section(file(), 'Rules written in this repo');
    expect(rules).toHaveLength(2);
    expect(rules[0]).toMatch(/^- ADR 0001: Topic 1: Rule number 1 holds\. - https:/);
    expect(rules[1]).toMatch(/^- ADR 0006: Topic 6: Rule number 6 holds\. - https:/);
  });
});

describe('4. the committed-file check reads the accepted rule and never the draft', () => {
  it('parses the rules and skips the drafts section', () => {
    const titles = parseDecisionsFile(file()).map((d) => d.title);
    expect(titles).toEqual(['ADR 0001: Topic 1: Rule number 1 holds.', 'ADR 0006: Topic 6: Rule number 6 holds.']);
  });
});
