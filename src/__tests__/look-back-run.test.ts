/** `align look-back` end to end on made-up data with a stubbed model: what is counted, and what never is. */
import { describe, expect, it, vi } from 'vitest';
import type { PastDecision, PastPr } from '../lib/look-back/as-of-decisions.js';
import { renderLookBack } from '../lib/look-back/report.js';
import { lookBack, type LookBackInput } from '../lib/look-back/run.js';

const pr = (number: number, mergedAt = '2026-03-10T12:00:00Z'): PastPr => ({
  number, title: `PR ${number}`, url: `https://github.com/acme/shop/pull/${number}`, mergedAt, commitShas: [],
});
const rule = (id: string, title: string, over: Partial<PastDecision> = {}): PastDecision => ({
  id, title, summary: title, sourceUrl: `https://acme.atlassian.net/browse/${id}`, platform: 'jira', repo: null,
  decidedAt: '2026-01-05T09:00:00Z', deciderKind: 'human', ratifiedAt: null, ...over,
});
const diff = (line: string) => `diff --git a/src/db.ts b/src/db.ts\n--- a/src/db.ts\n+++ b/src/db.ts\n@@ -1 +1,2 @@\n+${line}\n`;
const MONGO = 'const store = new MongoClient(url);';
const POSTGRES = rule('DB-1', 'Use Postgres, never a MongoClient store');

/** A stub model: says "violates" for every rule in the prompt, quoting the Mongo line. */
const violatesAll = vi.fn(async (_s: string, user: string | ((w: number) => string)) => {
  const text = typeof user === 'function' ? user(1_000_000) : user;
  const rules = [...text.matchAll(/^Rule (\d+):/gm)].map((m) => ({ rule: Number(m[1]), verdict: 'violates', line: MONGO, reason: 'this broke it', confidence: 0.9 }));
  return { ok: true as const, text: JSON.stringify({ rules }) };
});
const answers = (verdict: string) => async () => ({ ok: true as const, text: JSON.stringify({ rules: [{ rule: 1, verdict }] }) });

const input = (over: Partial<LookBackInput> = {}): LookBackInput => ({
  prs: [pr(1)], decisions: [POSTGRES], supersessions: [], landed: new Map(),
  diffOf: async () => diff(MONGO), call: violatesAll, maxSpendUsd: 5, ...over,
});

describe('what a finding says', () => {
  it('carries the PR, the changed line, and the decision with its date and source, for someone to judge', async () => {
    const report = renderLookBack(await lookBack(input()), { repo: 'acme/shop' });
    for (const part of ['PR #1', 'https://github.com/acme/shop/pull/1', 'src/db.ts', MONGO, 'Use Postgres', '2026-01-05', 'https://acme.atlassian.net/browse/DB-1', 'May go against', 'Someone must judge this']) {
      expect(report).toContain(part);
    }
    expect(report).toContain('Confirmed catches: 0');
    expect(report).toContain('Findings to judge: 1');
    expect(report).not.toMatch(/\bbroke\b|\bviolat/i);
    expect(report).not.toContain('\u2014');
  });

  it('never shows the model a decision dated after the merge', async () => {
    const call = vi.fn(violatesAll);
    const later = rule('DB-2', 'Never construct a MongoClient store here', { decidedAt: '2026-03-11T00:00:01Z' });
    const got = await lookBack(input({ decisions: [POSTGRES, later], call }));
    const sent = call.mock.calls.map(([, user]) => (user as (w: number) => string)(1_000_000)).join('\n');
    expect(sent).toContain('Use Postgres');
    expect(sent).not.toContain('Never construct');
    expect(got.outcomes[0]!.findings.map((f) => f.decision.id)).toEqual(['DB-1']);
  });

  it('reports one finding per PR and decision, and judges a PR listed twice once', async () => {
    const twin = rule('DB-9', 'Use Postgres, never a MongoClient store');
    const got = await lookBack(input({ prs: [pr(1), pr(1)], decisions: [POSTGRES, twin] }));
    expect(got.outcomes).toHaveLength(1);
    expect(got.outcomes[0]!.findings).toHaveLength(1);
  });

  it('judges at most 100 pull requests', async () => {
    const got = await lookBack(input({ prs: Array.from({ length: 120 }, (_, i) => pr(i + 1)) }));
    expect(got.outcomes).toHaveLength(100);
  });

  it('does not send a secret in a PR title to the model, or write it in the report', async () => {
    const token = `ghp_${'y'.repeat(36)}`;
    const call = vi.fn(violatesAll);
    const got = await lookBack(input({ prs: [{ ...pr(1), title: `Rotate ${token}` }], call }));
    expect((call.mock.calls[0]![1] as (w: number) => string)(1_000_000)).not.toContain(token);
    expect(renderLookBack(got, { repo: 'acme/shop' })).not.toContain(token);
  });

  it('counts spend at the price it is given', async () => {
    const dear = await lookBack(input({ price: { in: 10, out: 50 } }));
    const cheap = await lookBack(input({ price: { in: 1, out: 5 } }));
    expect(dear.spentUsd).toBeCloseTo(cheap.spentUsd * 10, 10);
  });

  it('does not send a secret in the diff to the model, or write it in the report', async () => {
    const token = `ghp_${'x'.repeat(36)}`;
    const call = vi.fn(violatesAll);
    const got = await lookBack(input({ diffOf: async () => diff(`${MONGO}\n+const t = "${token}";`), call }));
    expect((call.mock.calls[0]![1] as (w: number) => string)(1_000_000)).not.toContain(token);
    expect(renderLookBack(got, { repo: 'acme/shop' })).not.toContain(token);
  });
});

describe('what is not a catch and not a pass', () => {
  const only = async (over: Partial<LookBackInput>) => (await lookBack(input(over))).outcomes[0]!;

  it('no finding when the model says the change follows the decision', async () => {
    expect(await only({ call: answers('complies') })).toMatchObject({ status: 'no_finding', findings: [] });
  });

  it('nothing to check against when every decision is later than the merge', async () => {
    const call = vi.fn(violatesAll);
    expect(await only({ prs: [pr(1, '2026-01-01T00:00:00Z')], call })).toMatchObject({ status: 'nothing_before' });
    expect(call).not.toHaveBeenCalled();
  });

  it('no related decision when none shares a word with the change', async () => {
    const call = vi.fn(violatesAll);
    expect(await only({ decisions: [rule('UI-1', 'Buttons are rounded')], call })).toMatchObject({ status: 'no_match' });
    expect(call).not.toHaveBeenCalled();
  });

  it.each([
    ['the model call fails', { call: async () => ({ ok: false as const, failure: { kind: 'no_provider' as const } }) }],
    ['the model gives no usable answer', { call: answers('maybe') }],
    ['the model quotes no changed line', { call: answers('violates') }],
    ['the diff cannot be read', { diffOf: async () => { throw new Error('GitHub answered 406'); } }],
    ['the diff has no readable line', { diffOf: async () => 'diff --git a/a.png b/a.png\nBinary files differ\n' }],
    ['the diff is too large to judge whole', { diffOf: async () => diff(`${MONGO}\n+`.repeat(3000)) }],
  ])('could not check when %s', async (_name, over) => {
    const got = await only(over as Partial<LookBackInput>);
    expect(got.status).toBe('could_not_check');
    expect(got.unchecked).toBeTruthy();
    expect(got.findings).toEqual([]);
  });

  it('could not check, not no finding, when matching decisions were left unasked', async () => {
    const many = Array.from({ length: 30 }, (_, i) => rule(`R-${i}`, `MongoClient store rule number ${i}`));
    const notApplicable = async (_s: string, user: string | ((w: number) => string)) => {
      const text = (user as (w: number) => string)(1_000_000);
      return { ok: true as const, text: JSON.stringify({ rules: [...text.matchAll(/^Rule (\d+):/gm)].map((m) => ({ rule: Number(m[1]), verdict: 'not_applicable' })) }) };
    };
    const got = await only({ decisions: many, call: notApplicable });
    expect(got.status).toBe('could_not_check');
    expect(got.unchecked).toContain('6');
  });

  it('shows each count separately in the report', async () => {
    const got = await lookBack(input({ prs: [pr(1), pr(2, '2026-01-01T00:00:00Z'), pr(3)], diffOf: async (p) => { if (p.number === 3) throw new Error('boom'); return diff(MONGO); } }));
    const report = renderLookBack(got, { repo: 'acme/shop' });
    expect(report).toContain('Could not check: 1');
    expect(report).toContain('Nothing decided before the merge: 1');
    expect(report).toContain('PR #3');
  });
});

describe('the spend limit', () => {
  const prs = [pr(1), pr(2), pr(3)];

  it('never sends a call that could pass the limit, and says what was not reached', async () => {
    const call = vi.fn(violatesAll);
    const free = await lookBack(input({ prs, call }));
    const perCall = free.spentUsd / 3;
    call.mockClear();
    const got = await lookBack(input({ prs, call, maxSpendUsd: perCall * 1.5 }));
    expect(call).toHaveBeenCalledTimes(1);
    expect(got.spentUsd).toBeLessThanOrEqual(perCall * 1.5);
    expect(got.outcomes.map((o) => o.status)).toEqual(['flagged', 'not_reached', 'not_reached']);
    expect(renderLookBack(got, { repo: 'acme/shop' })).toContain('Not reached (spend limit or model failures): 2');
  });

  it('sends nothing at a limit of zero', async () => {
    const call = vi.fn(violatesAll);
    const got = await lookBack(input({ call, maxSpendUsd: 0 }));
    expect(call).not.toHaveBeenCalled();
    expect(got.outcomes[0]!.status).toBe('not_reached');
  });

  it('keeps a finding from before the limit and marks that PR as only partly checked', async () => {
    const many = Array.from({ length: 12 }, (_, i) => rule(`R-${i}`, `MongoClient store rule number ${i}`));
    const whole = await lookBack(input({ decisions: many }));
    const got = await lookBack(input({ decisions: many, maxSpendUsd: whole.spentUsd * 0.75 }));
    expect(got.outcomes[0]!.status).toBe('flagged');
    expect(got.outcomes[0]!.findings).toHaveLength(8);
    expect(got.outcomes[0]!.unchecked).toMatch(/spend limit/);
  });

  it('stops after three model failures in a row', async () => {
    const call = vi.fn(async () => ({ ok: false as const, failure: { kind: 'no_provider' as const } }));
    const got = await lookBack(input({ prs: [pr(1), pr(2), pr(3), pr(4), pr(5)], call }));
    expect(call).toHaveBeenCalledTimes(3);
    expect(got.outcomes.map((o) => o.status)).toEqual(['could_not_check', 'could_not_check', 'could_not_check', 'not_reached', 'not_reached']);
  });
});
