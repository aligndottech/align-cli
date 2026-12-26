/** Which few decisions a change is compared with. */
import { describe, expect, it } from 'vitest';
import type { DatedDecision } from '../lib/look-back/as-of-decisions.js';
import { chooser, CHOSEN, statesChoice } from '../lib/look-back/choose.js';

const d = (id: string, title: string, over: Partial<DatedDecision> = {}): DatedDecision => ({
  id, title, summary: title, sourceUrl: `https://acme.atlassian.net/browse/${id}`, platform: 'jira', repo: null,
  decidedAt: '2026-01-01T09:00:00Z', at: '2026-01-01T09:00:00Z', deciderKind: 'human', ratifiedAt: null, ...over,
});

describe('what is a decision', () => {
  it.each([
    d('1', 'Use Postgres, not Mongo'), d('2', 'Decided: Pro costs $9 per seat'), d('3', 'Retention is 90 days'),
    d('4', 'Never post to a public channel'), d('5', 'feat(api): cursor pagination', { platform: 'git' }),
    d('6', 'Naming things', { ratifiedAt: '2026-01-02T00:00:00Z' }), d('7', 'ADR 4: queues', { platform: 'docs' }),
    d('8', 'fix(billing): enforce the two seat minimum', { platform: 'git' }),
    d('9', 'ci: move every hosted job to our own runners', { platform: 'git' }),
    d('10', 'build: push images to the new registry as well', { platform: 'git' }),
    d('11', 'docs(sales): register the measured install count', { platform: 'git' }),
    d('12', 'Run the connectors at two replicas', { platform: 'github' }),
  ])('keeps $title', (row) => expect(statesChoice(row)).toBe(true));

  it.each([
    d('1', 'fix(ui): typo in the header', { platform: 'git' }), d('2', 'chore: update preview images to 4ab2', { platform: 'git' }),
    d('3', 'test(gateway): longer timeout', { platform: 'git' }), d('4', 'Fix formatting of IPv6 URL', { platform: 'git' }),
    d('5', 'Merge pull request #3 from a/b', { platform: 'git' }), d('6', 'chore(deps): bump zod', { platform: 'github' }),
    d('7', 'The dashboard is slow on large tenants', { platform: 'linear' }),
  ])('leaves out $title', (row) => expect(statesChoice(row)).toBe(false));
});

describe('the closest few', () => {
  const noise = Array.from({ length: 40 }, (_, i) => d(`n${i}`, `Never cache the service response number ${i}`));

  it('takes at most the eight closest, the one about the same thing among them', () => {
    const wanted = d('money', 'Never charge per person: the price is a flat tier');
    const got = chooser([...noise, wanted]).pick({ title: 'feat(pricing): flat tier price replaces per person', body: '', pieces: ['+const price = tierFor(people);'] });
    expect(CHOSEN).toBe(8);
    expect(got.length).toBeLessThanOrEqual(CHOSEN);
    expect(got[0]!.id).toBe('money');
  });

  it('counts a rare word for more than one most decisions use', () => {
    const got = chooser([...noise, d('rare', 'Never use Kafka')]).pick({ title: 'service response kafka', body: '', pieces: ['+x'] });
    expect(got[0]!.id).toBe('rare');
  });

  it('uses meaning as well as words when it has vectors', () => {
    const rows = [d('far', 'Never use tabs'), d('near', 'Always bill by the organisation')];
    const vectors = new Map([['far', Float32Array.from([0, 1])], ['near', Float32Array.from([1, 0])]]);
    const got = chooser(rows, vectors).pick({ title: 'zzz', body: '', pieces: ['+qqq'], queries: [Float32Array.from([1, 0])] });
    expect(got[0]!.id).toBe('near');
  });

  it('puts a ticket the change names first', () => {
    const rows = [...noise, d('t', 'Always keep the old price', { sourceUrl: 'https://linear.app/a/issue/SHOP-77/x', platform: 'linear' })];
    const got = chooser(rows).pick({ title: 'feat: new tiers', body: 'This goes past SHOP-77.', pieces: ['+tiers'] });
    expect(got[0]!.id).toBe('t');
  });
});
