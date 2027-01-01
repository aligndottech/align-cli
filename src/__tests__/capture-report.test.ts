import { CAPTURE_SOURCES } from '../lib/capture-sources.js';
import { describe, expect, it } from 'vitest';
import { createCaptureCollector, renderCaptureReport, toCaptureSource } from '../lib/capture-report.js';

/**
 * The capture report - what each import fetched, and what it could not reach.
 * Test List R1-R5 from thoughts/shared/plans/2026-09-02-local-capture-depth-slices-1-2.md
 * (align-stack). Two examples per rule so a naive first pass has to generalise.
 */
describe('renderCaptureReport', () => {
  // R1a
  it('names each source and what it fetched, with the unit noun', () => {
    const out = renderCaptureReport([{ label: 'Slack', unit: 'threads', fetched: 3, skips: [] }]);
    expect(out).toContain('Capture report');
    expect(out).toContain('Slack: 3 threads');
  });

  // R1b
  it('orders by fetched count then label, never by the order imports finished', () => {
    // setup.ts imports several connectors concurrently, so arrival order is a race. Two
    // runs of the same import must print the same report or the number is not quotable.
    const sources = [
      { label: 'Slack', unit: 'threads', fetched: 3, skips: [] },
      { label: 'Jira', unit: 'issues', fetched: 182, skips: [] },
      { label: 'Git', unit: 'commits', fetched: 3, skips: [] },
    ];
    const forward = renderCaptureReport(sources);
    const reversed = renderCaptureReport([...sources].reverse());
    expect(forward).toBe(reversed);
    expect(forward.indexOf('Jira')).toBeLessThan(forward.indexOf('Git'));
    // Tie on the count: label ascending, by code unit, so the tie-break is the same on
    // every machine (latent-vs-deterministic.md: never localeCompare).
    expect(forward.indexOf('Git')).toBeLessThan(forward.indexOf('Slack'));
  });

  // A scope says whose items were read. A docs note is already a sentence, and "reads no ADRs found" is not English.
  it('puts "reads" in front of a scope, and prints a note that stands alone as written', () => {
    const out = renderCaptureReport([
      { label: 'Repo docs', unit: 'ADRs and sections', fetched: 1, skips: [], scopeNote: '1 git submodule not scanned: vendor/x', noteStandsAlone: true },
      { label: 'GitHub', unit: 'PRs and issues', fetched: 1, skips: [], scopeNote: "everyone's PRs and issues in o/r" },
    ]);
    expect(out).toContain('\n      1 git submodule not scanned: vendor/x');
    expect(out).toContain("\n      reads everyone's PRs and issues in o/r");
  });

  it('carries that from the fetcher into the report', () => {
    const source = toCaptureSource(
      { label: 'Repo docs', unit: 'ADRs and sections' },
      { items: [], report: { scanned: 0, skips: [], scopeNote: 'no ADRs found: nothing here', noteStandsAlone: true } },
    );
    expect(renderCaptureReport([source])).toContain('\n      no ADRs found: nothing here');
  });

  // R2a
  it('prints each skip once, indented under its source', () => {
    const out = renderCaptureReport([{
      label: 'Git', unit: 'commits', fetched: 3,
      skips: [{ count: 2, detail: 'commits stated no reason beyond the subject' }],
    }]);
    const lines = out.split('\n');
    const sourceIdx = lines.findIndex((l) => l.includes('Git: 3 commits'));
    const skipLines = lines.filter((l) => l.includes('2 commits stated no reason beyond the subject'));
    expect(skipLines).toHaveLength(1);
    expect(lines.indexOf(skipLines[0])).toBe(sourceIdx + 1);
    // Deeper indent than the source line it explains.
    const indent = (l: string) => l.length - l.trimStart().length;
    expect(indent(skipLines[0])).toBeGreaterThan(indent(lines[sourceIdx]));
  });

  // R2b
  it('prints no skip line at all for a source with nothing skipped', () => {
    const out = renderCaptureReport([{ label: 'Git', unit: 'commits', fetched: 8, skips: [] }]);
    expect(out.split('\n')).toEqual(['  Capture report', '    Git: 8 commits']);
  });

  // R3a
  it('says "of up to N requested" when fewer came back than were asked for', () => {
    const out = renderCaptureReport([{ label: 'Zoom', unit: 'recordings', fetched: 30, requested: 50, skips: [] }]);
    expect(out).toContain('Zoom: 30 recordings of up to 50 requested');
  });

  // R3b
  it('omits the clause when the request was met, or nothing was requested', () => {
    // A full result is not a shortfall. The positive assertion first: a negative alone is
    // satisfied by an empty render (tdd.md, "a negative assertion needs a positive control").
    const met = renderCaptureReport([{ label: 'Zoom', unit: 'recordings', fetched: 30, requested: 30, skips: [] }]);
    expect(met).toContain('Zoom: 30 recordings');
    expect(met).not.toContain('up to');
    // No cap asked for means there is nothing to fall short of.
    const uncapped = renderCaptureReport([{ label: 'Zoom', unit: 'recordings', fetched: 30, skips: [] }]);
    expect(uncapped).toContain('Zoom: 30 recordings');
    expect(uncapped).not.toContain('up to');
  });

  // R4a
  it('still gives a source that fetched nothing its own line', () => {
    // That zero IS the answer to "why is Slack thin"; dropping it would hide the one
    // number the user was about to ask about.
    const out = renderCaptureReport([
      { label: 'Slack', unit: 'threads', fetched: 0, requested: 250, skips: [] },
      { label: 'Jira', unit: 'issues', fetched: 5, skips: [] },
    ]);
    expect(out).toContain('Slack: 0 threads of up to 250 requested');
  });

  // R5a
  it('renders the empty string when there are no sources', () => {
    // Never a bare header over nothing.
    expect(renderCaptureReport([])).toBe('');
  });

  // A fetch that succeeded but found nothing must say what it looked at,
  // so it reads differently from a fetch that failed outright (which throws before this
  // ever renders - see gateway-client tests).
  // Copilot review, PR #272: the words must carry the measured NUMBER, not just say
  // "nothing" - "nothing was found to scan" reads like an inferred diagnosis (an empty
  // account) when the only fact in hand is the count. "(0 scanned)" is unambiguously a
  // measurement, and it is what a reader would have to reduce the words to anyway.
  it('states the measured 0 when a zero-item source measured zero scanned', () => {
    const out = renderCaptureReport([{ label: 'GitLab', unit: 'merge requests', fetched: 0, scanned: 0, skips: [] }]);
    expect(out).toContain('GitLab: 0 merge requests');
    expect(out).toContain('(0 scanned)');
  });

  // R6b: the OTHER zero-item shape - something was examined, none of it qualified, and
  // no skip line already explains why. Different wording from R6a: "0 scanned" and
  // "kept 0 of N scanned" are different claims and must not collapse into one string.
  it('says 0 were kept when a zero-item source scanned something and no skip explains it', () => {
    const out = renderCaptureReport([{ label: 'Jira', unit: 'issues', fetched: 0, scanned: 7, skips: [] }]);
    expect(out).toContain('Jira: 0 issues');
    expect(out).toContain('0 kept of 7 scanned');
    expect(out).not.toContain('(0 scanned)');
  });

  // R6c: positive control - a non-empty result gets no clarifier at all, so the new text
  // cannot be firing unconditionally on every source.
  it('adds no scanned clarifier when items came back', () => {
    const out = renderCaptureReport([{ label: 'Jira', unit: 'issues', fetched: 3, scanned: 10, skips: [] }]);
    expect(out).not.toContain('scanned');
  });

  // R6d: skip lines already say why nothing was kept - the clarifier would be redundant
  // noise printed above them.
  it('adds no scanned clarifier when skip lines already explain the zero', () => {
    const out = renderCaptureReport([{
      label: 'Slack', unit: 'threads', fetched: 0, scanned: 4,
      skips: [{ count: 4, detail: 'threads with no human message (bot or system output only)' }],
    }]);
    expect(out).not.toContain('(0 scanned)');
    expect(out).not.toContain('kept of');
  });

  // R6e: a source with no `scanned` measurement at all (older/simpler callers) renders
  // exactly as before - the new field is additive, never a required upgrade.
  it('renders unchanged when scanned is not present at all', () => {
    const out = renderCaptureReport([{ label: 'Slack', unit: 'threads', fetched: 0, requested: 250, skips: [] }]);
    expect(out).toBe('  Capture report\n    Slack: 0 threads of up to 250 requested');
  });

  it('prints each warning the read carried under its source, after the skips', () => {
    const result = {
      items: [{}, {}, {}] as never[],
      report: {
        scanned: 3,
        skips: [{ count: 1, detail: 'sections under 80 characters' }],
        warnings: ['ADR number 9 is used twice in docs/adr: 0009-a.md and 0009-b.md', 'ADR number 4 is used twice in adr: 0004-x.md and 0004-y.md'],
      },
    };
    const out = renderCaptureReport([toCaptureSource({ label: 'Docs', unit: 'decisions' }, result)]);
    expect(out).toBe([
      '  Capture report',
      '    Docs: 3 decisions',
      '      1 sections under 80 characters',
      '      warning: ADR number 9 is used twice in docs/adr: 0009-a.md and 0009-b.md',
      '      warning: ADR number 4 is used twice in adr: 0004-x.md and 0004-y.md',
    ].join('\n'));
  });
});

describe('createCaptureCollector', () => {
  // R5b
  it('accumulates sources and renders the same text every time it is asked', () => {
    const collector = createCaptureCollector();
    collector.add({ label: 'Slack', unit: 'threads', fetched: 3, skips: [] });
    collector.add({ label: 'Jira', unit: 'issues', fetched: 182, skips: [] });
    const first = collector.render();
    const second = collector.render();
    // Positive control before the equality: '' === '' would pass against a collector
    // that stored nothing.
    expect(first).toContain('Jira: 182 issues');
    expect(first).toBe(second);
    expect(first).toBe(renderCaptureReport([
      { label: 'Jira', unit: 'issues', fetched: 182, skips: [] },
      { label: 'Slack', unit: 'threads', fetched: 3, skips: [] },
    ]));
  });

  it('renders nothing before anything is added, and includes a source added late', () => {
    const collector = createCaptureCollector();
    expect(collector.render()).toBe('');
    // Two, not one: the renderer has no singular form yet, and pinning "1 commits" would
    // make the eventual plural fix fail a test that was never about grammar.
    collector.add({ label: 'Git', unit: 'commits', fetched: 2, skips: [] });
    expect(collector.render()).toContain('Git: 2 commits');
  });
});

describe('toCaptureSource', () => {
  const item = (n: number) => ({ source_url: `u${n}`, platform: 'x', raw_text: `t${n}` });

  it('counts the ITEMS as fetched and carries the request and skips through', () => {
    const skips = [{ count: 2, detail: 'threads the token could not read' }];
    const source = toCaptureSource({ label: 'Slack', unit: 'threads' }, {
      items: [item(1), item(2), item(3)],
      report: { scanned: 5, requested: 50, skips },
    });
    expect(source).toEqual({ label: 'Slack', unit: 'threads', fetched: 3, scanned: 5, requested: 50, skips });
  });

  it('leaves requested out when the report has none', () => {
    const source = toCaptureSource({ label: 'Slack', unit: 'threads' }, { items: [], report: { scanned: 0, skips: [] } });
    expect(source).toEqual({ label: 'Slack', unit: 'threads', fetched: 0, scanned: 0, skips: [] });
    expect('requested' in source).toBe(false);
  });
});


/**
 * "Git: 124 commits of up to 500 requested" printed beside skip lines of 189 and 187
 * read as counts that exceed their total. 124 + 189 + 187 = 500 scanned, and the report never
 * said so. Every number must now sit next to what it is over.
 */
describe('git capture report denominators', () => {
  it('says kept-of-scanned, and the skip counts add up to what was scanned', async () => {
    const { gitCaptureReport } = await import('../lib/fetchers/git.js');
    const report = gitCaptureReport({ scanned: 500, kept: 124, rejectedByRationale: 189, limit: 500 });
    const out = renderCaptureReport([toCaptureSource({ label: 'Git', unit: 'commits' }, { items: new Array(124).fill({}), report } as never)]);
    expect(out).toContain('Git: 124 commits kept of 500 scanned');
    expect(out).toContain('189 skipped: commit message states no reason beyond the subject');
    expect(out).toContain('187 skipped as housekeeping');
    expect(out).not.toContain('of up to');
    const skipTotal = report.skips.reduce((n, k) => n + k.count, 0);
    expect(124 + skipTotal).toBe(500);
    for (const k of report.skips) expect(k.count).toBeLessThanOrEqual(500);
  });

  it('a scan that ended before the limit says so and still names its denominator', async () => {
    const { gitCaptureReport } = await import('../lib/fetchers/git.js');
    const report = gitCaptureReport({ scanned: 40, kept: 12, rejectedByRationale: 20, limit: 500 });
    const out = renderCaptureReport([toCaptureSource({ label: 'Git', unit: 'commits' }, { items: new Array(12).fill({}), report } as never)]);
    expect(out).toContain('Git: 12 commits kept of 40 scanned');
    expect(out).not.toContain('limit');
  });

  it('prints no kept-of-scanned claim when the skips do not account for the difference', () => {
    const out = renderCaptureReport([{ label: 'Docs', unit: 'pages', fetched: 5, scanned: 9, skips: [{ count: 1, detail: 'too short' }] }]);
    expect(out).not.toContain('kept of');
  });

  it('names the limit only when the scan reached it', async () => {
    const { gitCaptureReport } = await import('../lib/fetchers/git.js');
    const report = gitCaptureReport({ scanned: 500, kept: 124, rejectedByRationale: 189, limit: 500 });
    const out = renderCaptureReport([toCaptureSource({ label: 'Git', unit: 'commits' }, { items: new Array(124).fill({}), report } as never)]);
    expect(out).toContain('(stopped at the limit of 500)');
  });
});

describe('a count of one takes the singular noun', () => {
  it('says "1 ADR or section", and keeps the plural for a partial "1 of 2"', () => {
    expect(renderCaptureReport([{ ...CAPTURE_SOURCES.docs, fetched: 1, skips: [] }])).toContain('Repo docs: 1 ADR or section');
    expect(renderCaptureReport([{ ...CAPTURE_SOURCES.docs, fetched: 2, stored: 1, skips: [] }])).toContain('1 of 2 ADRs and sections');
  });
  it('does so on a windowed line too', () => {
    expect(renderCaptureReport([{ ...CAPTURE_SOURCES.git, fetched: 1, skips: [], window: 'the last 30 days' }])).toContain('Git: imported 1 commit from the last 30 days');
  });
  it('carries the singular through toCaptureSource', () => {
    const source = toCaptureSource(CAPTURE_SOURCES.slack, { items: [{ source_url: 'u', platform: 'x', raw_text: 't' }], report: { scanned: 1, skips: [] } });
    expect(renderCaptureReport([source])).toContain('Slack: 1 thread');
    expect(renderCaptureReport([source])).not.toContain('1 threads');
  });
});
