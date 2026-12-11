/**
 * The rule judge (rule-judge.ts): one answer per rule, a quoted changed line for every violation,
 * and nothing it could not read is ever a pass.
 *
 * Test List:
 * 1. violates + a line copied from the added lines -> violates, with that line
 * 2. violates + a line that is not a changed line (a context line, an invented line) -> discarded
 * 3. violates + a quote under 6 characters ("}", even a whole changed line) -> discarded; 6 characters of a changed line count
 * 4. complies / not_applicable -> judged, no conflict
 * 5. an unknown verdict -> discarded
 * 6. a rule the answer does not mention -> missing
 * 7. an entry naming no rule of the call -> unattributed; a second, disagreeing entry -> unattributed; an agreeing one -> not counted
 * 8. no JSON -> failed (unparseable) for every rule
 * 9. a failed call -> failed for its rules AND the later batches are not asked
 * 10. 7 rules at 5 per call -> 2 calls, progress 5/7 then 7/7, verdicts in rule order across calls
 * 11. a window too small for the whole prompt -> cut, even when the model answered; one that fits -> judged
 * 12. the prompt names each changed line's file and enclosing function, and leaves context lines out
 * 13. a diff with no changed line -> no_change for every rule, and the model is not asked
 */
import { describe, expect, it, vi } from 'vitest';
import { judgeRules, renderChange } from '../lib/rule-judge.js';

const DIFF = [
  'diff --git a/src/orders/OrderService.ts b/src/orders/OrderService.ts',
  'index 1..2 100644',
  '--- a/src/orders/OrderService.ts',
  '+++ b/src/orders/OrderService.ts',
  '@@ -10,3 +10,8 @@ export class OrderService {',
  '     return order;',
  '   }',
  '+  async cancel(id: string): Promise<void> {',
  '+    await this.bus.publish(new OrderCancelled(id));',
  '+  }',
  '+  retries = 0',
].join('\n');
const RULE = { title: 'Events come from the aggregate', text: 'Services never publish events.' };
const answer = (rules: unknown[]) => vi.fn().mockResolvedValue({ ok: true, text: JSON.stringify({ rules }) });

describe('rule judge: a violation needs a quoted changed line', () => {
  it('a line copied from the added lines is a violation, with that line', async () => {
    const call = answer([{ rule: 1, verdict: 'violates', line: 'await this.bus.publish(new OrderCancelled(id));', reason: 'service publishes', confidence: 0.8 }]);
    const r = await judgeRules(DIFF, 't', [RULE], { call });
    expect(r.verdicts).toEqual([{ kind: 'violates', line: 'await this.bus.publish(new OrderCancelled(id));', reason: 'service publishes', confidence: 0.8 }]);
  });

  it('a context line is not a changed line: discarded', async () => {
    const r = await judgeRules(DIFF, 't', [RULE], { call: answer([{ rule: 1, verdict: 'violates', line: 'return order;' }]) });
    expect(r.verdicts).toEqual([{ kind: 'discarded' }]);
  });

  it('an invented line: discarded', async () => {
    const r = await judgeRules(DIFF, 't', [RULE], { call: answer([{ rule: 1, verdict: 'violates', line: 'eventBus.emit(order)' }]) });
    expect(r.verdicts).toEqual([{ kind: 'discarded' }]);
  });

  it('a quote under 6 characters grounds nothing, even a whole changed line; 6 characters of one count', async () => {
    const short = await judgeRules(DIFF, 't', [RULE], { call: answer([{ rule: 1, verdict: 'violates', line: '}' }]) });
    expect(short.verdicts).toEqual([{ kind: 'discarded' }]);
    const five = await judgeRules(DIFF, 't', [RULE], { call: answer([{ rule: 1, verdict: 'violates', line: 'retri' }]) });
    expect(five.verdicts).toEqual([{ kind: 'discarded' }]);
    const six = await judgeRules(DIFF, 't', [RULE], { call: answer([{ rule: 1, verdict: 'violates', line: 'retrie' }]) });
    expect(six.verdicts[0]!.kind).toBe('violates');
  });

  it('a violation with no confidence is read at 0.7, and a confidence outside 0..1 is clamped', async () => {
    const none = await judgeRules(DIFF, 't', [RULE], { call: answer([{ rule: 1, verdict: 'violates', line: 'retries = 0' }]) });
    expect(none.verdicts[0]).toMatchObject({ confidence: 0.7 });
    const high = await judgeRules(DIFF, 't', [RULE], { call: answer([{ rule: 1, verdict: 'violates', line: 'retries = 0', confidence: 3 }]) });
    expect(high.verdicts[0]).toMatchObject({ confidence: 1 });
  });
});

describe('rule judge: every rule needs its own answer', () => {
  it('complies and not_applicable are judged answers', async () => {
    const r = await judgeRules(DIFF, 't', [RULE, RULE], { call: answer([{ rule: 1, verdict: 'complies' }, { rule: 2, verdict: 'not_applicable', reason: 'no' }]) });
    expect(r.verdicts).toEqual([{ kind: 'complies' }, { kind: 'not_applicable', reason: 'no' }]);
    expect(r.unattributed).toBe(0);
  });

  it('an unknown verdict is discarded', async () => {
    const r = await judgeRules(DIFF, 't', [RULE], { call: answer([{ rule: 1, verdict: 'fine' }]) });
    expect(r.verdicts).toEqual([{ kind: 'discarded' }]);
  });

  it('a rule the answer does not mention is missing, not a pass', async () => {
    const r = await judgeRules(DIFF, 't', [RULE, RULE], { call: answer([{ rule: 1, verdict: 'complies' }]) });
    expect(r.verdicts).toEqual([{ kind: 'complies' }, { kind: 'missing' }]);
  });

  it('an entry naming no rule of the call is unattributed (out of range, not a number, a digit string is read)', async () => {
    const r = await judgeRules(DIFF, 't', [RULE], { call: answer([{ rule: 2, verdict: 'violates', line: 'retries = 0' }, { rule: 'one', verdict: 'complies' }, { rule: '1', verdict: 'complies' }]) });
    expect(r.unattributed).toBe(2);
    expect(r.verdicts).toEqual([{ kind: 'complies' }]);
  });

  it('a second entry that disagrees is unattributed and the first stands; one that agrees is not counted', async () => {
    const differ = await judgeRules(DIFF, 't', [RULE], { call: answer([{ rule: 1, verdict: 'complies' }, { rule: 1, verdict: 'violates', line: 'retries = 0' }]) });
    expect(differ.unattributed).toBe(1);
    expect(differ.verdicts).toEqual([{ kind: 'complies' }]);
    const agree = await judgeRules(DIFF, 't', [RULE], { call: answer([{ rule: 1, verdict: 'complies' }, { rule: 1, verdict: 'complies' }]) });
    expect(agree.unattributed).toBe(0);
  });

  it('an answer with no JSON is a failure for every rule', async () => {
    const call = vi.fn().mockResolvedValue({ ok: true, text: 'Looks fine to me!' });
    const r = await judgeRules(DIFF, 't', [RULE, RULE], { call });
    expect(r.verdicts).toEqual([{ kind: 'failed', reason: 'classifier_unparseable' }, { kind: 'failed', reason: 'classifier_unparseable' }]);
  });

  it('JSON without a rules array is a failure', async () => {
    const call = vi.fn().mockResolvedValue({ ok: true, text: '{"rule":1,"verdict":"complies"}' });
    const r = await judgeRules(DIFF, 't', [RULE], { call });
    expect(r.verdicts[0]!.kind).toBe('failed');
  });
});

describe('rule judge: calls', () => {
  it('a failed call fails its rules and the later batches are not asked', async () => {
    const failure = { kind: 'provider_stopped', provider: 'ollama', model: 'm', detail: 'timed out' };
    const call = vi.fn().mockResolvedValue({ ok: false, failure });
    const r = await judgeRules(DIFF, 't', Array.from({ length: 7 }, () => RULE), { call, perCall: 5 });
    expect(call).toHaveBeenCalledTimes(1);
    expect(r.calls).toBe(1);
    expect(r.verdicts).toHaveLength(7);
    expect(r.verdicts.every(v => v.kind === 'failed' && v.failure === failure)).toBe(true);
  });

  it('7 rules at 5 per call: 2 calls, progress after each, verdicts in rule order', async () => {
    const call = vi.fn()
      .mockResolvedValueOnce({ ok: true, text: JSON.stringify({ rules: [1, 2, 3, 4, 5].map(rule => ({ rule, verdict: rule === 2 ? 'complies' : 'not_applicable' })) }) })
      .mockResolvedValueOnce({ ok: true, text: JSON.stringify({ rules: [{ rule: 1, verdict: 'not_applicable' }, { rule: 2, verdict: 'violates', line: 'retries = 0' }] }) });
    const progress: Array<[number, number]> = [];
    const rules = Array.from({ length: 7 }, (_, i) => ({ title: `Rule title ${i + 1}`, text: 'text' }));
    const r = await judgeRules(DIFF, 't', rules, { call, perCall: 5, onProgress: (d, t) => progress.push([d, t]) });
    expect(call).toHaveBeenCalledTimes(2);
    expect(progress).toEqual([[5, 7], [7, 7]]);
    expect(r.verdicts.map(v => v.kind)).toEqual(['not_applicable', 'complies', 'not_applicable', 'not_applicable', 'not_applicable', 'not_applicable', 'violates']);
    const second = (call.mock.calls[1]![1] as (w: number) => string)(200_000);
    expect(second).toContain('Rule 1: Rule title 6');
    expect(second).toContain('Rule 2: Rule title 7');
    expect(second).not.toContain('Rule title 5');
  });

  it('a window too small for the whole prompt is cut even when the model answered; a window that fits is judged', async () => {
    const answerAt = (window: number) => vi.fn(async (_s: string, u: (w: number) => string) => {
      u(window);
      return { ok: true, text: JSON.stringify({ rules: [{ rule: 1, verdict: 'complies' }] }) };
    });
    expect((await judgeRules(DIFF, 't', [RULE], { call: answerAt(300) as never })).verdicts).toEqual([{ kind: 'cut' }]);
    expect((await judgeRules(DIFF, 't', [RULE], { call: answerAt(4096) as never })).verdicts).toEqual([{ kind: 'complies' }]);
  });
});

describe('rule judge: what the model is shown', () => {
  it('each changed line under its file and enclosing function, without the context lines', () => {
    const { text, lines } = renderChange(DIFF);
    expect(text).toContain('File src/orders/OrderService.ts');
    expect(text).toContain('in: export class OrderService {');
    expect(text).toContain('+ await this.bus.publish(new OrderCancelled(id));');
    expect(text).not.toContain('return order;');
    expect(lines.map(l => l.path)).toEqual(Array(4).fill('src/orders/OrderService.ts'));
  });

  it('a removed line is shown and can be quoted', async () => {
    const diff = DIFF.replace('+  retries = 0', '-    await http.post(url, body, { timeout: 5000 });');
    expect(renderChange(diff).text).toContain('- await http.post(url, body, { timeout: 5000 });');
    const r = await judgeRules(diff, 't', [RULE], { call: answer([{ rule: 1, verdict: 'violates', line: 'await http.post(url, body, { timeout: 5000 });' }]) });
    expect(r.verdicts[0]!.kind).toBe('violates');
  });
});

describe('rule judge: nothing to judge is never a pass', () => {
  it('a diff with no added or removed line -> no_change for every rule, the model not asked', async () => {
    const call = answer([{ rule: 1, verdict: 'not_applicable' }, { rule: 2, verdict: 'not_applicable' }]);
    const r = await judgeRules('just prose, no hunks', 't', [RULE, RULE], { call });
    expect(call).not.toHaveBeenCalled();
    expect(r.verdicts).toEqual([{ kind: 'no_change' }, { kind: 'no_change' }]);
  });

  it('the same answer about a real diff is judged (control)', async () => {
    const call = answer([{ rule: 1, verdict: 'not_applicable' }]);
    const r = await judgeRules(DIFF, 't', [RULE], { call });
    expect(call).toHaveBeenCalledTimes(1);
    expect(r.verdicts).toEqual([{ kind: 'not_applicable' }]);
  });
});
