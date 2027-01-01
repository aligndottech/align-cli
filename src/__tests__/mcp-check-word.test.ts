/**
 * `align_check_alignment` (align mcp, and any in-process caller of dispatchTool) answers an agent that reads the reply,
 * not this CLI's screen. So the reply itself carries the word: Stop, Ask or Not checked, and a refusal.
 */
import { describe, expect, it, vi } from 'vitest';
import { dispatchTool } from '../commands/mcp.js';
import type { EnvironmentConfig } from '../lib/config.js';

const cloud: EnvironmentConfig = { gatewayUrl: '', authToken: null, tenantId: null, mode: 'auth' };
const REFUSED = "The owner's answer does not allow this. Do not do this.";
const ASK_DO = 'Ask the person in this session before going on.';
const CLASH = [{ decision_id: 'r-1', title: 'Rule', owner: 'Priya', approval: true }];
const base = { relevant_decisions: [], confidence: 0.85, message: 'm' };

const reply = async (raw: object): Promise<Record<string, unknown>> => {
  const client = { checkAlignment: vi.fn().mockResolvedValue(raw) } as unknown as Parameters<typeof dispatchTool>[2];
  return (await dispatchTool('align_check_alignment', { diff: 'd' }, client, cloud)) as Record<string, unknown>;
};

describe('the word an align_check_alignment reply carries', () => {
  it('Ask: a rule may be broken, and status no longer reads aligned', async () => {
    const out = await reply({ ...base, status: 'aligned', possible_clash: CLASH });
    expect(out).toMatchObject({ result: 'Ask', do: ASK_DO, status: 'question', possible_clash: CLASH, message: 'm' });
    // The word is read first.
    expect(Object.keys(out).slice(0, 2)).toEqual(['result', 'do']);
  });
  it('Ask, refused: says not to do it', async () => {
    const out = await reply({ ...base, status: 'aligned', possible_clash: CLASH, ownerVerdict: { verdict: 'still_holds' } });
    expect(out).toMatchObject({ result: 'Ask', do: REFUSED });
  });
  it.each(['allow_once', 'not_a_conflict'])('an owner yes (%s) clears the ask: the agent is not told to ask again', async (verdict) => {
    const out = await reply({ ...base, status: 'aligned', possible_clash: CLASH, ownerVerdict: { verdict } });
    expect(out['status']).toBe('aligned');
    expect(out).not.toHaveProperty('result');
    expect(out).not.toHaveProperty('do');
  });
  it('a refusal on an aligned reply with no clash listed is still said', async () => {
    expect(await reply({ ...base, status: 'aligned', ownerVerdict: null })).toMatchObject({ result: 'Ask', do: REFUSED, status: 'question' });
  });
  it('an Ask inside a non-verdict keeps status unknown', async () => {
    expect(await reply({ ...base, status: 'unknown', possible_clash: CLASH })).toMatchObject({ result: 'Ask', status: 'unknown' });
  });
  it('a model question is an Ask', async () => {
    expect(await reply({ ...base, status: 'question' })).toMatchObject({ result: 'Ask', do: ASK_DO, status: 'question' });
  });
  it.each([
    [{ deterministic: true }, 'A set value matched. No other rule was judged, so another rule may apply.'],
    [{ adjudicated: false }, 'm'],
  ])('Not checked for an aligned reply where %o', async (extra, why) => {
    expect(await reply({ ...base, status: 'aligned', ...extra })).toMatchObject({ result: 'Not checked', why, status: 'unknown' });
  });
  it.each(['unknown', 'retrieved', 'no-context'])('Not checked for %s, status unchanged', async (status) => {
    expect(await reply({ ...base, status })).toMatchObject({ result: 'Not checked', status });
  });
  it('Stop for a conflict, with the refusal when the owner said no', async () => {
    expect(await reply({ ...base, status: 'conflicting' })).toMatchObject({ result: 'Stop', status: 'conflicting' });
    expect(await reply({ ...base, status: 'conflicting' })).not.toHaveProperty('do');
    expect(await reply({ ...base, status: 'conflicting', ownerVerdict: { verdict: 'still_holds' } })).toMatchObject({ result: 'Stop', do: REFUSED });
  });
  it('a clean aligned reply is passed through untouched', async () => {
    const raw = { ...base, status: 'aligned', adjudicated: true, possible_clash: [] };
    expect(await reply(raw)).toEqual(raw);
  });
});
