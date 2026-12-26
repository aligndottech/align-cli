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
const answers8 = (verdict: string) => async (_s: string, user: string | ((w: number) => string)) => ({
  ok: true as const,
  text: JSON.stringify({ rules: [...(user as (w: number) => string)(1_000_000).matchAll(/^Rule (\d+):/gm)].map((m) => ({ rule: Number(m[1]), verdict })) }),
});
const answers = (verdict: string) => async () => ({ ok: true as const, text: JSON.stringify({ rules: [{ rule: 1, verdict }] }) });

const input = (over: Partial<LookBackInput> = {}): LookBackInput => ({
  prs: [pr(1)], decisions: [POSTGRES], supersessions: [], landed: new Map(),
  diffOf: async () => diff(MONGO), call: violatesAll, maxSpendUsd: 5, ...over,
});

describe('what a finding says', () => {
  it('carries the PR, the changed line, and the decision with its date and source, for someone to judge', async () => {
    const report = renderLookBack(await lookBack(input()), { repo: 'acme/shop', run: 'made-up-run' });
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
    expect(renderLookBack(got, { repo: 'acme/shop', run: 'made-up-run' })).not.toContain(token);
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
    expect(renderLookBack(got, { repo: 'acme/shop', run: 'made-up-run' })).not.toContain(token);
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
    ['the diff has no readable line', { diffOf: async () => 'diff --git a/a.db b/a.db\nBinary files differ\n' }],
    ['one changed line is longer than a piece', { diffOf: async () => diff(`${MONGO}${'x'.repeat(30_000)}`) }],
  ])('could not check when %s', async (_name, over) => {
    const got = await only(over as Partial<LookBackInput>);
    expect(got.status).toBe('could_not_check');
    expect(got.unchecked).toBeTruthy();
    expect(got.findings).toEqual([]);
  });

  it('shows each count separately in the report', async () => {
    const got = await lookBack(input({ prs: [pr(1), pr(2, '2026-01-01T00:00:00Z'), pr(3)], diffOf: async (p) => { if (p.number === 3) throw new Error('boom'); return diff(MONGO); } }));
    const report = renderLookBack(got, { repo: 'acme/shop', run: 'made-up-run' });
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
    expect(renderLookBack(got, { repo: 'acme/shop', run: 'made-up-run' })).toContain('Not reached (spend limit or model failures): 2');
  });

  it('sends nothing at a limit of zero', async () => {
    const call = vi.fn(violatesAll);
    const got = await lookBack(input({ call, maxSpendUsd: 0 }));
    expect(call).not.toHaveBeenCalled();
    expect(got.outcomes[0]!.status).toBe('not_reached');
  });

  it('keeps a finding from before the limit and marks that PR as only partly checked', async () => {
    const two = async () => `${diff(MONGO)}${diff(`${MONGO}\n+${'// pad\n+'.repeat(3500)}`).replace(/db\.ts/g, 'other.ts')}`;
    const whole = await lookBack(input({ diffOf: two }));
    const got = await lookBack(input({ diffOf: two, maxSpendUsd: whole.spentUsd * 0.95 }));
    expect(got.outcomes[0]!.status).toBe('flagged');
    expect(got.outcomes[0]!.unchecked).toMatch(/spend limit/);
  });

  it('stops after three model failures in a row', async () => {
    const call = vi.fn(async () => ({ ok: false as const, failure: { kind: 'no_provider' as const } }));
    const got = await lookBack(input({ prs: [pr(1), pr(2), pr(3), pr(4), pr(5)], call }));
    expect(call).toHaveBeenCalledTimes(3);
    expect(got.outcomes.map((o) => o.status)).toEqual(['could_not_check', 'could_not_check', 'could_not_check', 'not_reached', 'not_reached']);
  });
});

describe('a model that answers nonsense', () => {
  it('stops the run after three in a row, as a failing one does', async () => {
    const call = vi.fn(async () => ({ ok: true as const, text: 'I think it is fine.' }));
    const got = await lookBack(input({ prs: [pr(1), pr(2), pr(3), pr(4), pr(5)], call }));
    expect(call).toHaveBeenCalledTimes(3);
    expect(got.outcomes.map((o) => o.status)).toEqual(['could_not_check', 'could_not_check', 'could_not_check', 'not_reached', 'not_reached']);
  });

  it('does not stop it when a readable answer comes in between', async () => {
    let n = 0;
    const call = vi.fn(async (s: string, u: string | ((w: number) => string)) => (++n % 3 === 0 ? answers8('complies')(s, u) : { ok: true as const, text: 'fine' }));
    const got = await lookBack(input({ prs: [1, 2, 3, 4, 5, 6].map((i) => pr(i)), call }));
    expect(got.outcomes.map((o) => o.status)).not.toContain('not_reached');
  });
});

describe('when the model that compares meaning cannot start', () => {
  const embed = () => vi.fn(async (): Promise<Float32Array> => { throw new Error('no model here'); });

  it('chooses by words, tries once, and says so before spending and in the report', async () => {
    const broken = embed();
    const said: unknown[] = [];
    const got = await lookBack(input({ prs: [pr(1), pr(2)], embed: broken, onEstimate: (e) => said.push(e.wordsOnly) }));
    expect(broken).toHaveBeenCalledTimes(1);
    expect(said).toEqual(['no model here']);
    expect(got.outcomes.map((o) => o.status)).toEqual(['flagged', 'flagged']);
    expect(renderLookBack(got, { repo: 'acme/shop', run: 'made-up-run' })).toContain('chosen by shared words only, not by meaning: no model here');
  });

  it('does not stop an estimate, and nothing is said when it works', async () => {
    expect((await lookBack(input({ embed: embed(), estimateOnly: true }))).estimate).toMatchObject({ calls: 1, wordsOnly: 'no model here' });
    const works = await lookBack(input({ embed: async () => Float32Array.from([1, 0]) }));
    expect(renderLookBack(works, { repo: 'acme/shop', run: 'made-up-run' })).not.toContain('shared words only');
  });
});

describe('choosing, large changes and replacements', () => {
  const file = (path: string, lines: string[]) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;

  it('says how many decisions each change was compared with, and calls the rest nothing', async () => {
    const many = Array.from({ length: 30 }, (_, i) => rule(`R-${i}`, `Never a MongoClient store, rule number ${i}`));
    const got = await lookBack(input({ decisions: many, call: answers8('not_applicable') }));
    expect(got.outcomes[0]!.status).toBe('no_finding');
    expect(got.outcomes[0]!.compared).toBe(8);
    expect(renderLookBack(got, { repo: 'acme/shop', run: 'made-up-run' })).toContain('compared with the 8 closest decisions');
  });

  it('judges a large change in pieces and reports a finding once', async () => {
    const call = vi.fn(async (s: string, u: string | ((w: number) => string)) =>
      (u as (w: number) => string)(1_000_000).includes(MONGO) ? violatesAll(s, u) : answers8('complies')(s, u));
    const got = await lookBack(input({ diffOf: async () => file('src/a.ts', [MONGO, ...Array.from({ length: 3000 }, (_, i) => `const a${i} = ${i};`)]) + file('src/b.ts', [MONGO]), call }));
    expect(call.mock.calls.length).toBeGreaterThan(1);
    expect(got.outcomes[0]).toMatchObject({ status: 'flagged' });
    expect(got.outcomes[0]!.unchecked).toBeUndefined();
    expect(got.outcomes[0]!.findings).toHaveLength(1);
  });

  it('skips a dependency bump, says so, and asks nothing', async () => {
    const call = vi.fn(violatesAll);
    const got = await lookBack(input({ prs: [{ ...pr(1), title: 'chore(deps): bump mongodb' }], diffOf: async () => file('package.json', ['"mongodb": "7"']), call }));
    expect(got.outcomes[0]!.status).toBe('dependency_bump');
    expect(call).not.toHaveBeenCalled();
    expect(renderLookBack(got, { repo: 'acme/shop', run: 'made-up-run' })).toContain('Dependency bumps, not compared: 1');
  });

  it('shows a change that replaced the decision apart, and does not count it', async () => {
    const got = await lookBack(input({ prs: [{ ...pr(1), title: 'Replace the Postgres store with the decided MongoClient one' }] }));
    expect(got.outcomes[0]!.status).toBe('no_finding');
    expect(got.outcomes[0]!.findings).toEqual([]);
    const report = renderLookBack(got, { repo: 'acme/shop', run: 'made-up-run' });
    expect(report).toContain('This change replaced an older decision');
    expect(report).toContain('Findings to judge: 0');
    expect(report).not.toContain('Mark F1:');
  });
});

describe('spend is what the model says it used', () => {
  const used = async () => ({ ok: true as const, text: JSON.stringify({ rules: [{ rule: 1, verdict: 'complies' }] }), usage: { input: 1_000_000, output: 100_000 } });

  it('counts the reported tokens', async () => {
    const got = await lookBack(input({ call: used, price: { in: 1, out: 5 }, maxSpendUsd: 100 }));
    expect(got.spentUsd).toBeCloseTo(1.5, 10);
  });

  it('gives an estimate from the real diffs before the first call', async () => {
    const said: string[] = [];
    const call = vi.fn(async (s: string, u: string | ((w: number) => string)) => { said.push('call'); return violatesAll(s, u); });
    const got = await lookBack(input({ prs: [pr(1), pr(2)], call, onEstimate: (e) => said.push(`estimate ${e.calls} ${e.upToUsd > e.likelyUsd && e.likelyUsd > 0}`) }));
    expect(said[0]).toBe('estimate 2 true');
    expect(got.estimate.calls).toBe(2);
  });

  it('asks nothing when only an estimate is wanted', async () => {
    const call = vi.fn(violatesAll);
    const got = await lookBack(input({ call, estimateOnly: true }));
    expect(call).not.toHaveBeenCalled();
    expect(got.estimate.calls).toBe(1);
    expect(got.outcomes).toEqual([]);
  });
});

describe('nothing left out in silence', () => {
  const big = async () => diff([MONGO, ...Array.from({ length: 4000 }, (_, i) => `const a${i} = ${i};`)].join('\n+'));

  it('names the files it did not read', async () => {
    const got = await lookBack(input({ diffOf: async () => `${diff(MONGO)}${diff('x').replace(/src\/db\.ts/g, 'pnpm-lock.yaml')}` }));
    expect(renderLookBack(got, { repo: 'acme/shop', run: 'made-up-run' })).toContain('pnpm-lock.yaml');
  });

  it.each([
    ['only holds a lockfile', { diffOf: async () => diff('x').replace(/src\/db\.ts/g, 'pnpm-lock.yaml') }, 'generated_only'],
    ['is a dependency bump', { prs: [{ ...pr(1), title: 'chore(deps): bump mongodb' }], diffOf: async () => `${diff('x').replace(/src\/db\.ts/g, 'package.json')}${diff('x').replace(/src\/db\.ts/g, 'pnpm-lock.yaml')}` }, 'dependency_bump'],
    ['matches no decision', { decisions: [rule('UI-1', 'Buttons are rounded')], diffOf: async () => `${diff(MONGO)}${diff('x').replace(/src\/db\.ts/g, 'pnpm-lock.yaml')}` }, 'no_match'],
    ['was not reached', { maxSpendUsd: 0, diffOf: async () => `${diff(MONGO)}${diff('x').replace(/src\/db\.ts/g, 'pnpm-lock.yaml')}` }, 'not_reached'],
  ])('names them too when the change %s', async (_name, over, status) => {
    const got = await lookBack(input(over));
    expect(got.outcomes[0]).toMatchObject({ status, skipped: ['pnpm-lock.yaml'] });
    expect(renderLookBack(got, { repo: 'acme/shop', run: 'made-up-run' })).toMatch(/: pnpm-lock\.yaml$/m);
  });

  it('counts the decisions it could not date', async () => {
    const got = await lookBack(input({ decisions: [POSTGRES, rule('X-1', 'Never a MongoClient store', { decidedAt: null })] }));
    expect(got.undated).toBe(1);
    expect(renderLookBack(got, { repo: 'acme/shop', run: 'made-up-run' })).toContain('nothing shows when they were made or reached the default branch: 1');
  });

  it('stops asking about a change once a call fails and none has answered', async () => {
    const call = vi.fn(async () => ({ ok: false as const, failure: { kind: 'no_provider' as const } }));
    await lookBack(input({ diffOf: big, call }));
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('does not count a change with one failed piece towards stopping the run', async () => {
    let n = 0;
    const flaky = async (s: string, u: string | ((w: number) => string)) =>
      ++n % 2 === 0 ? { ok: false as const, failure: { kind: 'no_provider' as const } } : violatesAll(s, u);
    const got = await lookBack(input({ prs: [pr(1), pr(2), pr(3), pr(4)], diffOf: big, call: flaky }));
    expect(got.outcomes.map((o) => o.status)).not.toContain('not_reached');
  });
});
