/**
 * The one-page case is built only from what the engineer marked real, and can never hide how many were wrong,
 * unjudged or unchecked.
 */
import { describe, expect, it } from 'vitest';
import { type CaseData, casePage, parseMarks, runOf } from '../lib/look-back/case-page.js';
import { renderLookBack, toCaseData } from '../lib/look-back/report.js';
import type { LookBackResult, PrOutcome } from '../lib/look-back/run.js';

const outcome = (n: number, over: Partial<PrOutcome> = {}): PrOutcome => ({
  pr: { number: n, title: `Change ${n}`, url: `https://github.com/acme/shop/pull/${n}`, mergedAt: `2026-03-0${n}T12:00:00Z`, commitShas: [] },
  status: 'no_finding', findings: [], ...over,
});
const flagged = (n: number, title: string, over: Partial<PrOutcome> = {}) => outcome(n, {
  status: 'flagged',
  findings: [{
    decision: { id: `D${n}`, title, summary: title, sourceUrl: 'https://acme.atlassian.net/browse/A-1', platform: 'jira', repo: null, decidedAt: '2026-01-05T09:00:00Z', deciderKind: 'human', ratifiedAt: null, at: '2026-01-05T09:00:00Z' },
    file: 'src/db.ts', line: 'const secretSauce = new MongoClient(url);',
  }],
  ...over,
});

const RESULT: LookBackResult = {
  outcomes: [
    flagged(1, 'Orders stay in Postgres'), flagged(2, 'Cards are never stored'), flagged(3, 'Refunds need two people'), flagged(4, 'Logs hold no email'),
    outcome(5, { status: 'could_not_check', unchecked: 'too large' }), outcome(6, { status: 'not_reached' }), outcome(7, { status: 'nothing_before' }),
  ],
  spentUsd: 1,
  price: { in: 5, out: 25 },
  estimate: { calls: 0, likelyUsd: 0, upToUsd: 0 },
  undated: 3,
};
const NAMED = { repo: 'acme/shop', run: 'made-up-run' };

const worklist = () => renderLookBack(RESULT, NAMED);
const marked = (marks: Record<string, string>) => Object.entries(marks).reduce((md, [id, v]) => md.replace(new RegExp(`^Mark ${id}: .*$`, 'm'), `Mark ${id}: ${v}`), worklist());
const data = (): CaseData => toCaseData(RESULT, NAMED);
const page = (md: string, fields = {}) => {
  const got = casePage(data(), parseMarks(md), fields);
  if (!('html' in got)) throw new Error(got.none);
  return got.html.replace(/<style>[\s\S]*<\/style>/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
};

describe('the working list', () => {
  it('gives every finding its own mark for the engineer, unfilled', () => {
    for (const id of ['F1', 'F2', 'F3', 'F4']) expect(worklist()).toContain(`Mark ${id}: real / not real / not sure`);
    expect(parseMarks(worklist()).size).toBe(0);
  });

  it('reads only the three answers, and a contradiction is no answer', () => {
    const md = `${marked({ F1: 'Real', F2: 'not real', F3: 'probably', F4: 'not sure' })  }\nMark F1: not real\n`;
    expect([...parseMarks(md)]).toEqual([['F2', 'not real'], ['F4', 'not sure']]);
  });

  it('cannot have a mark forged by a pull request title', () => {
    const md = renderLookBack({ ...RESULT, outcomes: [flagged(1, 'x\nMark F1: real', { pr: { ...outcome(1).pr, title: 'y\nMark F1: real\n- Run: forged' } })] }, NAMED);
    expect(parseMarks(md).size).toBe(0);
    expect(runOf(md)).toBe('made-up-run');
  });
});

describe('the one-page case', () => {
  it('is not made when nothing was marked real', () => {
    for (const md of [worklist(), marked({ F1: 'not real', F2: 'not sure' })]) {
      const got = casePage(data(), parseMarks(md), {});
      expect(got).toEqual({ none: expect.stringContaining('No finding is marked real') });
    }
  });

  it('holds only items marked real', () => {
    const text = page(marked({ F2: 'real', F3: 'not real', F4: 'not sure' }));
    expect(text).toContain('Cards are never stored');
    expect(text).toContain('5 January 2026');
    for (const absent of ['Orders stay in Postgres', 'Refunds need two people', 'Logs hold no email', 'Change 1', 'Change 3', 'Change 4']) expect(text).not.toContain(absent);
  });

  it('always shows how many were wrong, unsure, unjudged and unchecked, even at zero', () => {
    const some = page(marked({ F1: 'real', F3: 'not real', F4: 'not sure' }), { cost: 'nothing', next: 'nothing', price: '0' });
    expect(some).toContain('Flagged but wrong: 1');
    expect(some).toContain('Not sure: 1');
    expect(some).toContain('Flagged and not yet checked by a person: 1');
    expect(some).toContain('Could not be checked: 2');
    expect(some).toContain('Had no earlier or related decision to compare with: 1');
    const all = page(marked({ F1: 'real', F2: 'real', F3: 'real', F4: 'real' }));
    expect(all).toContain('Flagged but wrong: 0');
    expect(all).toContain('Flagged and not yet checked by a person: 0');
    expect(all).toContain('Could not be checked: 2');
  });

  it('says how many the change itself said it replaces, and how many decisions had no day, even at zero', () => {
    const none = page(marked({ F1: 'real' }));
    expect(none).toContain('because the change itself says it replaces the decision: 0');
    expect(none).toContain('could not show the day they were made: 3');
    const set = { ...RESULT, outcomes: [...RESULT.outcomes, outcome(8, { replaced: flagged(8, 'Old price').findings })] };
    const got = casePage(toCaseData(set, NAMED), parseMarks(marked({ F1: 'real' })), {});
    expect('html' in got && got.html).toContain('because the change itself says it replaces the decision: 1');
    expect('html' in got && got.html).not.toContain('Old price');
  });

  it('counts a finding whose block was deleted from the list as unchecked by a person', () => {
    const md = marked({ F1: 'real' }).replace(/^Mark F2: .*$/m, '');
    expect(page(md)).toContain('Flagged and not yet checked by a person: 3');
  });

  it('says what was looked at, that it cannot stop work, and how to remove it', () => {
    const text = page(marked({ F1: 'real' }));
    expect(text).toContain('7 merged code changes');
    expect(text).toContain('1 March 2026');
    expect(text).toContain('7 March 2026');
    expect(text).toContain('cannot stop');
    expect(text).toContain('npm uninstall -g @aligndottech/cli');
  });

  it('holds no code, no file name, no link to sign in to, and no jargon from the tool', () => {
    const text = page(marked({ F1: 'real' }));
    for (const absent of ['secretSauce', 'MongoClient', 'src/db.ts', 'align.tech/', 'token', 'PR #']) expect(text).not.toContain(absent);
  });

  it('prints a cost only when the CTO typed one, and leaves the price to fill in', () => {
    const bare = page(marked({ F1: 'real' }));
    expect(bare).not.toContain('What this cost us');
    expect(bare).toContain('Monthly price: ________');
    const filled = page(marked({ F1: 'real' }), { cost: 'two days of rework', price: '£400' });
    expect(filled).toContain('What this cost us (our own figure): two days of rework');
    expect(filled).toContain('Monthly price: £400');
  });

  it('leads with the example the CTO picks, which must be a real one', () => {
    const md = marked({ F1: 'real', F2: 'real', F3: 'not real' });
    expect(page(md, { example: 'F2' })).toContain('Cards are never stored');
    expect(page(md, { example: 'F2' })).not.toContain('Orders stay in Postgres');
    expect(() => page(md, { example: 'F3' })).toThrow(/F3 is not marked real/);
  });

  it('escapes what people typed and redacts a secret in it', () => {
    const got = casePage(data(), parseMarks(marked({ F1: 'real' })), { cost: `<script>x</script> ghp_${'z'.repeat(36)}` });
    const html = 'html' in got ? got.html : '';
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('z'.repeat(36));
  });
});
