/**
 * An ADR in the decisions file carries the rule it states, not only its heading, and the cap keeps the lowest-numbered
 * ADRs. Reported on agenda-intelligence-md (2 Dec 2026): the 30-row file left out ADR 0003 (the v1 compatibility policy),
 * and where it was listed, `align check --decisions-file` got only "v1 compatibility policy", which no model can check a
 * schema rename against.
 *
 * Test List:
 * 1. An ADR with a "## Decision" section is listed as "Heading: <first paragraph of the Decision section>" (two ADRs).
 * 2. An ADR with no Decision section is listed with its first paragraph before any "##", past Status/Date lines and notes
 *    in a blockquote; a hard-wrapped paragraph is joined into one line.
 * 3. A long rule text is cut at a word boundary and marked "...".
 * 4. An ADR with no prose to show keeps its heading alone (controls: rule rows and heading rows are unchanged).
 * 5. The parser reads the rule text back, so the check sees it.
 * 6. When the cap leaves ADRs out, the ADRs kept are the lowest-numbered, in number order, in the places ADRs held.
 * 7. A "## Decision" heading inside a fenced example or an HTML comment is not the Decision section, and a heading inside
 *    a fence in the Decision section does not end it.
 * 8. A wrapped first list item is joined with its continuation lines; a blank line or the next item still ends it.
 * 9. Fresh-review gaps (2 Dec 2026): a cut that leaves no whole word falls back to the heading alone; "## Decisions"
 *    and "## Decision: <text>" are the Decision section (the inline text is the rule when the section has no body);
 *    a setext underline is not rule text.
 */
import { describe, expect, it } from 'vitest';
import { type ListedDecision, selectForFile } from '../lib/context-from-graph.js';
import { renderDecisionsFile } from '../lib/decisions-context.js';
import { parseDecisionsFile } from '../lib/decisions-file.js';

const adr = (file: string, body: string): ListedDecision => {
  const heading = /^# (.*)$/m.exec(body)?.[1] ?? file;
  return { title: heading.slice(0, 80), summary: body, platform: 'docs', source_url: `https://github.com/o/r/blob/main/docs/adr/${file}` };
};
const titles = (rows: ListedDecision[], limit = 30) => selectForFile(rows, limit).decisions.map((d) => d.title);

const ADR_0003 = '# v1 compatibility policy\n\nAfter v1.0, schema validity is a compatibility surface. Renaming required fields requires a major version.\n';
const WITH_DECISION = '# Use Postgres for events\n\nStatus: accepted\nDate: 2026-01-02\n\n## Context\n\nWe had three stores.\n\n## Decision\n\nEvents go to Postgres, one table per stream.\n\n## Consequences\n\nMigrations get harder.\n';
const WITH_DECISION_2 = '# Keep workers in one repo\n\n## Context\n\nTwo teams asked.\n\n## Decision\n\n- Every vertical worker lives in this repo.\n- Spin-offs need an ADR.\n';

describe('1. an ADR with a Decision section lists that section\'s first paragraph', () => {
  it('Postgres ADR', () => expect(titles([adr('0001-postgres.md', WITH_DECISION)])).toEqual(['Use Postgres for events: Events go to Postgres, one table per stream.']));
  it('workers ADR, whose Decision is a list', () => expect(titles([adr('0016-workers.md', WITH_DECISION_2)])).toEqual(['Keep workers in one repo: Every vertical worker lives in this repo.']));
});

describe('2. with no Decision section, the first paragraph before any ## section', () => {
  it('ADR 0003', () => expect(titles([adr('0003-v1-compatibility-policy.md', ADR_0003)])).toEqual([
    'v1 compatibility policy: After v1.0, schema validity is a compatibility surface. Renaming required fields requires a major version.',
  ]));
  it('skips Status and Date lines and a blockquote note, and joins a wrapped paragraph', () => {
    const body = '# Bounded research\n\nStatus: accepted\nDate: 2026-06-26\n\n> 2026-10-22: moved hosts.\n\nResearch runs on the existing host,\nwith a 30 second budget.\n\n## Context\n\nIgnored.\n';
    expect(titles([adr('0041-bounded.md', body)])).toEqual(['Bounded research: Research runs on the existing host, with a 30 second budget.']);
  });
  it('does not take the Context section as the rule', () => {
    const body = '# Pick a queue\n\n## Context\n\nWe compared SQS and Kafka.\n';
    expect(titles([adr('0007-queue.md', body)])).toEqual(['Pick a queue']);
  });
});

describe('3. a long rule text', () => {
  it('is cut at a word boundary and marked ...', () => {
    const words = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ');
    const [t] = titles([adr('0009-long.md', `# Long\n\n${words}.\n`)]);
    const text = t!.slice('Long: '.length);
    expect(text.endsWith('...')).toBe(true);
    expect(text.length).toBeLessThanOrEqual(400);
    expect(words.startsWith(text.slice(0, -3))).toBe(true);
    expect(words[text.length - 3]).toBe(' ');
  });
});

describe('4. controls', () => {
  it('an ADR with only a Status line keeps its heading alone', () => expect(titles([adr('0001-x.md', '# Record decisions\n\nStatus: accepted\n')])).toEqual(['Record decisions']));
  it('a rule row is unchanged', () => {
    const rule: ListedDecision = { title: 'Never use any', summary: 'Never use any.\n\nFrom the "Style" section.', platform: 'docs', source_url: 'https://github.com/o/r/blob/main/CLAUDE.md#style~x' };
    expect(titles([rule])).toEqual(['Never use any.']);
  });
});

describe('5. the check reads the rule text back from the file', () => {
  it('parseDecisionsFile returns the ADR row with its rule', () => {
    const { decisions } = selectForFile([adr('0003-v1-compatibility-policy.md', ADR_0003)], 30);
    const parsed = parseDecisionsFile(renderDecisionsFile(decisions));
    expect(parsed[0]!.title).toContain('Renaming required fields requires a major version.');
  });
});

describe('6. the cap keeps the lowest-numbered ADRs', () => {
  // Graph order is the order the importer stored them, newest file first here: 0005, 0004, ... 0001.
  const adrs = [5, 4, 3, 2, 1].map((n) => adr(`000${n}-rule-${n}.md`, `# Rule ${n}\n`));
  const commits = Array.from({ length: 10 }, (_, i) => ({ title: `Use Postgres instead of store ${i}`, platform: 'github', summary: 'because joins', source_url: `https://github.com/o/r/pull/${i + 1}` }));
  it('limit 3 with commits to spare keeps ADR 1 and 2 (two thirds of the cap)', () => {
    expect(titles([...adrs, ...commits], 3).slice(0, 2)).toEqual(['Rule 1', 'Rule 2']);
  });
  it('limit 6 keeps ADR 1 to 4 in number order', () => {
    expect(titles([...adrs, ...commits], 6).slice(0, 4)).toEqual(['Rule 1', 'Rule 2', 'Rule 3', 'Rule 4']);
  });
  it('a rule-list row keeps its place ahead of the ADRs', () => {
    const rule: ListedDecision = { title: 'Never force-push', summary: 'Never force-push.\n\nFrom the "Core" section.', platform: 'docs', source_url: 'https://github.com/o/r/blob/main/AGENTS.md#core~a' };
    expect(titles([rule, ...adrs, ...commits], 6).slice(0, 4)).toEqual(['Never force-push.', 'Rule 1', 'Rule 2', 'Rule 3']);
  });
});

describe('7. headings inside a fence or a comment are not section boundaries', () => {
  it('a fenced "## Decision" example in Context is not the Decision section', () => {
    const body = '# Pick a store\n\n## Context\n\n```md\n## Decision\n\nExample only.\n```\n\n## Decision\n\nUse Postgres.\n';
    expect(titles([adr('0002-store.md', body)])).toEqual(['Pick a store: Use Postgres.']);
  });
  it('a commented-out "## Decision" is not the Decision section', () => {
    const body = '# Pick a cache\n\n## Context\n\n<!--\n## Decision\n\nOld draft.\n-->\n\n## Decision\n\nUse Redis.\n';
    expect(titles([adr('0004-cache.md', body)])).toEqual(['Pick a cache: Use Redis.']);
  });
  it('a heading inside a fence in the Decision section does not end the section', () => {
    const body = '# Pick a format\n\n## Decision\n\n```md\n## Example\n```\n\nUse JSON lines.\n\n## Consequences\n\nNone.\n';
    expect(titles([adr('0005-format.md', body)])).toEqual(['Pick a format: Use JSON lines.']);
  });
});

describe('8. a wrapped first list item keeps its continuation', () => {
  it('a bullet item wrapped onto an indented line', () => {
    const body = '# Credentials\n\n## Decision\n\n- Never log credentials\n  unless the fixture contains only synthetic values.\n- Rotate keys yearly.\n';
    expect(titles([adr('0006-creds.md', body)])).toEqual(['Credentials: Never log credentials unless the fixture contains only synthetic values.']);
  });
  it('a numbered item wrapped onto an indented line', () => {
    const body = '# Retries\n\n## Decision\n\n1. Retry twice\n   with a 5 second backoff.\n2. Then fail.\n';
    expect(titles([adr('0008-retries.md', body)])).toEqual(['Retries: Retry twice with a 5 second backoff.']);
  });
  it('a blank line after the first item still ends it', () => {
    const body = '# Ports\n\n## Decision\n\n- Serve on 8080.\n\n  A second paragraph of the item.\n';
    expect(titles([adr('0010-ports.md', body)])).toEqual(['Ports: Serve on 8080.']);
  });
});

describe('9. fresh-review gaps', () => {
  it('a rule with no word boundary before the cap keeps the heading alone, not "A: ..."', () => {
    expect(titles([adr('0010-blob.md', `# A\n\n${'x'.repeat(500)}\n`)])).toEqual(['A']);
  });
  it('a "## Decisions" (plural) section is the Decision section', () => {
    const body = '# Pick D\n\nPre text.\n\n## Decisions\n\nWe pick D for every queue.\n';
    expect(titles([adr('0011-d.md', body)])).toEqual(['Pick D: We pick D for every queue.']);
  });
  it('a "## Decision: <text>" heading is the Decision section, and its body is the rule', () => {
    const body = '# Pick K\n\nPre text.\n\n## Decision: Use K for queues\n\nWe use K, one topic per stream.\n';
    expect(titles([adr('0012-k.md', body)])).toEqual(['Pick K: We use K, one topic per stream.']);
  });
  it('with no body, the inline text of "## Decision: <text>" is the rule', () => {
    const body = '# Pick K\n\nPre text.\n\n## Decision: Use K for queues\n\n## Consequences\n\nMore topics.\n';
    expect(titles([adr('0013-k.md', body)])).toEqual(['Pick K: Use K for queues']);
  });
  it('a setext underline is not printed as part of the rule', () => {
    expect(titles([adr('0014-g.md', '# G\n\n=====\nWe do G.\n')])).toEqual(['G: We do G.']);
    expect(titles([adr('0015-h.md', '# H\n\n-----\nWe do H.\n')])).toEqual(['H: We do H.']);
  });
});
