import { describe, expect, it } from 'vitest';
import { docStanding, docStatus, retiringRelationFor, standingOf } from '../lib/doc-status.js';

const ADOC = 'https://github.com/o/r/blob/main/docs/adr/0002-graphql.adoc';

/*
 * TEST LIST: a draft ADR must not retire an accepted decision or read as a current rule
 *
 * 1. The status is read from each form an ADR writes it in: a "Status:" line, bold, a MADR bullet, front matter,
 *    and a Nygard "## Status" section. Two spellings per form where one could be faked.
 * 2. A "Status:" line in the body of a later section, or inside a code fence, is not the doc's status.
 * 3. Each status word lands in its standing: accepted/approved/live standing, draft/proposed pending, deprecated/
 *    superseded retired (once accepted), rejected/withdrawn rejected (never accepted), an unknown word or prose and no
 *    status standing (a stray "Status:" line must not hide a rule).
 * 6. Review gaps (fresh review, 10 Dec): a quoted or bracketed value, a "## Status: X" heading, a table row, a dash
 *    separator, and a value on the next line are all read.
 * 4. Only a docs row is read: a Linear "Status: Canceled" stays standing.
 * 5. A supersedes verdict from a doc that is not standing becomes conflicts_with; every other pair is untouched.
 */

const adr = (status: string) => `# ADR 0002: GraphQL\n\nStatus: ${status}\n\n## Decision\n\nNew endpoints are GraphQL.\n`;

describe('1. the status is read from every form an ADR writes it in', () => {
  it('a plain Status: line', () => {
    expect(docStatus(adr('Draft'))).toBe('Draft');
    expect(docStatus(adr('Accepted'))).toBe('Accepted');
  });
  it('bold, with the colon inside or outside', () => {
    expect(docStatus('# T\n\n**Status:** Proposed\n')).toBe('Proposed');
    expect(docStatus('# T\n\n**Status**: Rejected\n')).toBe('Rejected');
  });
  it('a MADR metadata bullet', () => {
    expect(docStatus('# T\n\n* Status: accepted\n* Deciders: a, b\n\n## Context\n')).toBe('accepted');
    expect(docStatus('# T\n\n- status: draft\n')).toBe('draft');
  });
  it('front matter', () => {
    expect(docStatus('---\nstatus: proposed\ndate: 2026-01-01\n---\n# T\n')).toBe('proposed');
    expect(docStatus('---\ntitle: x\nstatus: "accepted"\n---\n# T\n')).toBe('accepted');
  });
  it('a Nygard ## Status section, whatever section comes before it', () => {
    expect(docStatus('# T\n\n## Status\n\nDraft\n\n## Context\n\nx\n')).toBe('Draft');
    expect(docStatus('# T\n\n## Context\n\nx\n\n## Status\n\nSuperseded by [ADR 7](0007-x.md)\n')).toBe('Superseded by ADR');
  });
  it('the status word is cut from a trailing date or note', () => {
    expect(docStatus(adr('Accepted (2026-01-02)'))).toBe('Accepted');
    expect(docStatus(adr('Draft - under discussion'))).toBe('Draft');
  });
});

describe('2. a Status: line that is not the doc\'s own status is not read', () => {
  it('in the body of a later section', () => {
    expect(docStatus('# T\n\n## Decision\n\nStatus: the endpoint returns 200.\n')).toBeNull();
  });
  it('inside a code fence', () => {
    expect(docStatus('# T\n\n```\nStatus: Draft\n```\n')).toBeNull();
  });
  it('an empty ## Status section does not take the next section\'s first line', () => {
    expect(docStatus('# T\n\n## Status\n\n## Context\n\nWe had three stores.\n')).toBeNull();
  });
  it('no status at all', () => {
    expect(docStatus('# T\n\nWe use REST.\n')).toBeNull();
  });
});

describe('3. each status word lands in its standing', () => {
  it.each([
    ['Accepted', 'standing'], ['Approved', 'standing'],
    ['Live', 'standing'], ['Shipped', 'standing'],
    ['Draft', 'pending'], ['Proposed', 'pending'], ['In review', 'pending'], ['Work in progress', 'pending'],
    ['Deprecated', 'retired'], ['Superseded by ADR', 'retired'],
    ['Rejected', 'rejected'], ['Withdrawn', 'rejected'],
    ['we are migrating to x', 'standing'], ['Experimental', 'standing'],
  ])('%s is %s', (word, standing) => {
    expect(standingOf(word)).toBe(standing);
  });
  it('no status declared is standing: a CLAUDE.md section declares none and is a rule', () => {
    expect(standingOf(null)).toBe('standing');
  });
});

describe('4. only a docs row is read', () => {
  it('a Linear ticket\'s workflow state is not an ADR status', () => {
    expect(docStanding('linear', 'Ship it\n\nStatus: Canceled')).toBe('standing');
    expect(docStanding('docs', 'Ship it\n\nStatus: Canceled')).toBe('rejected');
  });
});

describe('5. a doc that is not standing cannot retire a decision through a classifier verdict', () => {
  const draft = { platform: 'docs', title: 'ADR 0002: GraphQL', summary: adr('Draft') };
  const accepted = { platform: 'docs', title: 'ADR 0002: GraphQL', summary: adr('Accepted') };
  it('a draft\'s supersedes and partially_supersedes become conflicts_with', () => {
    expect(retiringRelationFor(draft, 'supersedes')).toBe('conflicts_with');
    expect(retiringRelationFor({ ...draft, summary: adr('Rejected') }, 'partially_supersedes')).toBe('conflicts_with');
  });
  it('a quoted front-matter status is read from the summary, not hidden by the title line', () => {
    expect(retiringRelationFor({ platform: 'docs', title: 'Use X', summary: '---\nstatus: "proposed"\n---\n# Use X\n' }, 'supersedes')).toBe('conflicts_with');
  });
  it('a superseded or deprecated ADR keeps what it replaced while it was accepted', () => {
    expect(retiringRelationFor({ ...draft, summary: adr('Superseded by ADR-0007') }, 'supersedes')).toBe('supersedes');
    expect(retiringRelationFor({ ...draft, summary: adr('Deprecated') }, 'supersedes')).toBe('supersedes');
  });
  it('control: an accepted ADR keeps supersedes, and a draft keeps any other relation', () => {
    expect(retiringRelationFor(accepted, 'supersedes')).toBe('supersedes');
    expect(retiringRelationFor(accepted, 'partially_supersedes')).toBe('partially_supersedes');
    expect(retiringRelationFor(draft, 'relates')).toBe('relates');
  });
  it('a ticket is untouched whatever its state', () => {
    expect(retiringRelationFor({ platform: 'linear', title: 'x', summary: 'Status: Backlog' }, 'supersedes')).toBe('supersedes');
  });
});

describe('6. review gaps: forms the first parser read as no status', () => {
  it.each([
    ['a quoted value', '# T\n\nStatus: "Draft"\n', 'Draft'],
    ['a bracketed value', '# T\n\nstatus: [draft]\n', 'draft'],
    ['an emoji before the word', '# T\n\nStatus: \u{1F6A7} Draft\n', 'Draft'],
    ['a "## Status: X" heading', '# T\n\n## Status: Draft\n\n## Context\n', 'Draft'],
    ['a "## Status: X" heading after another section', '# T\n\n## Context\n\nWe had three stores.\n\n## Status: Proposed\n', 'Proposed'],
    ['a table row', '# T\n\n| Field | Value |\n|---|---|\n| Status | Proposed |\n', 'Proposed'],
    ['a dash separator', '# T\n\nStatus - Draft\n', 'Draft'],
    ['the value on the next line', '# T\n\nStatus:\nProposed\n\n## Context\n', 'Proposed'],
    ['quoted front matter', '---\nstatus: "proposed"\n---\n# T\n', 'proposed'],
  ])('%s', (_name, text, want) => {
    expect(docStatus(text)).toBe(want);
  });
});

describe('7. review gaps: fenced and commented examples never override the real status', () => {
  it('a four-backtick fence holding a three-backtick example: the Draft inside is not the status', () => {
    expect(docStatus('# T\n\n````md\n```\nStatus: Draft\n```\n````\n\nStatus: Accepted\n')).toBe('Accepted');
  });
  it('control: a plain fence still hides its Draft, and the status below is read', () => {
    expect(docStatus('# T\n\n```\nStatus: Draft\n```\n\nStatus: Accepted\n')).toBe('Accepted');
  });
  it('a multiline HTML comment holding a Draft line is skipped', () => {
    expect(docStatus('# T\n\n<!--\nStatus: Draft\n-->\n\nStatus: Accepted\n')).toBe('Accepted');
  });
  it('control: a single-line comment is skipped, and a status after any comment is read', () => {
    expect(docStatus('# T\n\n<!-- Status: Draft -->\n\nStatus: Proposed\n')).toBe('Proposed');
  });
});


describe('8. review gaps, second round', () => {
  it('an AsciiDoc "== Status" section is read', () => {
    expect(docStatus('= GraphQL\n\n== Status\n\nDraft\n\n== Decision\n\nUse GraphQL only.\n')).toBe('Draft');
  });
  it('an AsciiDoc ":status:" document attribute is read', () => {
    expect(docStatus('= GraphQL\n:status: proposed\n\n== Decision\n\nUse GraphQL only.\n')).toBe('proposed');
  });
  it('control: an AsciiDoc "== Context" section ends the header, so a Status line in its body is prose', () => {
    expect(docStatus('= GraphQL\n\n== Context\n\nStatus: Draft of the old flow was slow.\n')).toBeNull();
  });
  it('front matter is not scanned for fences or comments: an open "<!--" in a YAML value does not hide the body', () => {
    expect(docStatus('---\ndescription: |\n  <!-- example delimiter\n---\n# T\n\nStatus: Draft\n')).toBe('Draft');
  });
  it('control: a front-matter status is still read first', () => {
    expect(docStatus('---\ndescription: |\n  <!-- example delimiter\nstatus: accepted\n---\n# T\n\nStatus: Draft\n')).toBe('accepted');
  });
  it('a fence opener inside an HTML comment does not open a fence', () => {
    expect(docStatus('# T\n\n<!--\n```md\n-->\nStatus: Draft\n')).toBe('Draft');
    expect(docStatus('# T\n<!--\n```\nStatus: Draft\n-->\nStatus: Accepted\n')).toBe('Accepted');
  });
  it('control: a comment opener inside a fence stays inert', () => {
    expect(docStatus('# T\n\n```\n<!--\n```\n\nStatus: Draft\n')).toBe('Draft');
  });
});

describe('9. review gaps, third round: AsciiDoc comments are not the status', () => {
  it('a "//" line comment in an AsciiDoc Status section is skipped', () => {
    expect(docStatus('= GraphQL\n\n== Status\n\n// Draft\nAccepted\n\n== Decision\n\nUse GraphQL only.\n', ADOC)).toBe('Accepted');
  });
  it('a "////" block comment is skipped', () => {
    expect(docStatus('= GraphQL\n\n////\nStatus: Draft\n////\n\nStatus: Accepted\n', ADOC)).toBe('Accepted');
  });
  it('control: an uncommented AsciiDoc status is still read', () => {
    expect(docStatus('= GraphQL\n\n== Status\n\nDraft\n\n== Decision\n', ADOC)).toBe('Draft');
  });
});

describe('10. "//" is a comment in AsciiDoc only (ALI-2503)', () => {
  const MD = 'https://github.com/o/r/blob/main/docs/adr/0002-graphql.md';
  it('a Markdown status value that starts with "//" is read', () => {
    expect(docStatus('# GraphQL\n\n## Status\n\n// Draft\n\n## Decision\n', MD)).toBe('Draft');
    expect(docStatus('# GraphQL\n\n## Status\n\n// Draft\nAccepted\n', ADOC)).toBe('Accepted');
  });
  it('a Markdown divider of slashes does not hide the status under it', () => {
    const text = '# GraphQL\n\n////////////\n\nStatus: Draft\n';
    expect(docStatus(text, MD)).toBe('Draft');
    expect(docStatus(text, ADOC)).toBeNull();
  });
  it('the row\'s url carries the rule to the classifier verdict and the standing', () => {
    const summary = '= GraphQL\n\n////\nStatus: Draft\n////\n\nStatus: Accepted\n';
    expect(retiringRelationFor({ platform: 'docs', summary, sourceUrl: ADOC }, 'supersedes')).toBe('supersedes');
    expect(docStanding('docs', summary, ADOC)).toBe('standing');
    expect(docStanding('docs', summary, MD)).toBe('pending');
  });
});

describe('11. YAML front matter (ALI-2503)', () => {
  it('a "---" that is never closed is a divider, and the document is read as Markdown', () => {
    expect(docStatus('---\n\n# GraphQL\n\n## Status\n\nDraft\n')).toBe('Draft');
    expect(docStatus('---\n# GraphQL\n\n**Status:** Draft\n')).toBe('Draft');
  });
  it('a status line under an unclosed "---" is still read', () => {
    expect(docStatus('---\nstatus: draft\n\n# GraphQL\n')).toBe('draft');
  });
  it('a code fence inside front matter hides neither its status nor the body\'s', () => {
    expect(docStatus('---\nexample: |\n  ```\nstatus: draft\n---\n\n# GraphQL\n')).toBe('draft');
    expect(docStatus('---\nnote: "```"\n---\n\n**Status:** Draft\n')).toBe('Draft');
  });
});
