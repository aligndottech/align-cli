import { afterEach, describe, expect, it, vi } from 'vitest';
import { ask, mayCarrySecrets, requestFor, sayFor, whyNotSend } from '../../lib/tool-calls/check.js';

const to = { gatewayUrl: 'https://gw.test', token: 'tok-secret' };
const call = { sessionId: 's', toolUseId: 'u', server: 'linear', tool: 'save_issue', input: { title: 'MARKER' } };
const request = requestFor('an-app', call, { name: 'linear' });
const answering = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

afterEach(() => vi.unstubAllEnvs());

describe('asking Align', () => {
  it('sends exactly the fields the shape names, and the sign-in in a header', async () => {
    const f = answering(200, { decision: 'allow', reason: '' });
    await ask(to, request, { fetch: f });
    const [url, init] = vi.mocked(f).mock.calls[0]!;
    expect(url).toBe('https://gw.test/tool-call-check');
    expect(JSON.parse(String(init!.body))).toEqual({ app: 'an-app', session_id: 's', tool_use_id: 'u', tool_name: 'save_issue', tool_input: { title: 'MARKER' }, server: { name: 'linear' } });
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { authorization: 'Bearer tok-secret' } });
  });

  it.each(['allow', 'warn', 'stop', 'not_checked'] as const)('reads %s', async (decision) => {
    expect(await ask(to, request, { fetch: answering(200, { decision, reason: 'x', message: 'M.', reference_id: 'r' }) })).toEqual({ kind: 'verdict', decision, message: 'M.' });
  });

  it('a list of words beside the answer does not change it', async () => {
    const body = { decision: 'stop', reason: 'x', message: 'M.', reference_id: 'r', not_checked_parts: ['personal_names', 'a_new_one'] };
    expect(await ask(to, request, { fetch: answering(200, body) })).toEqual({ kind: 'verdict', decision: 'stop', message: 'M.' });
  });

  it.each([[401], [403]])('%i is a sign-in problem', async (s) => {
    expect(await ask(to, request, { fetch: answering(s, {}) })).toEqual({ kind: 'sign_in' });
  });

  it.each([
    [404, {}, false], [400, {}, false], [408, {}, true], [429, {}, true], [500, {}, true], [503, { decision: 'stop', reason: '', message: 'M', reference_id: 'r' }, true],
    [200, { unexpected: true }, false], [200, null, false], [204, undefined, false],
    [200, { decision: 'nope', reason: '', reference_id: 'r' }, false],
    [200, { decision: 'stop', reason: '', reference_id: 'r' }, false],
    [200, { decision: 'allow', reason: '' }, false],
    [200, { decision: 'allow', reason: '', reference_id: 'r', not_checked_parts: ['content_rules'] }, false],
    [200, { decision: 'stop', reason: '', message: 'M', reference_id: 'r', not_checked_parts: [42] }, false],
    [200, { decision: 'not_checked', reason: '', reference_id: 'r', not_checked_parts: ['content_rules', null] }, false],
    [200, { decision: 'warn', reason: '', message: 'M', reference_id: 'r', not_checked_parts: 'content_rules' }, false],
  ])('%i %j is no answer, worth sending again: %s', async (s, b, later) => {
    const f = vi.fn(async () => new Response(s === 204 ? null : JSON.stringify(b), { status: s })) as unknown as typeof fetch;
    expect(await ask(to, request, { fetch: f })).toEqual({ kind: 'no_answer', later });
  });

  it('gives up when the wait is over, even half way through an answer', async () => {
    const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"decision":')); } });
    const f = vi.fn(async (_u: unknown, init?: { signal?: AbortSignal }) => {
      init!.signal!.addEventListener('abort', () => void body.cancel().catch(() => {}));
      return { status: 200, json: () => new Promise((_, no) => init!.signal!.addEventListener('abort', () => no(new Error('MARKER')))) };
    }) as unknown as typeof fetch;
    const started = Date.now();
    expect(await ask(to, request, { fetch: f, waitMs: 60 })).toEqual({ kind: 'no_answer', later: true });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('sends nothing over plain http, except to this machine', async () => {
    const f = answering(200, { decision: 'allow' });
    expect(await ask({ ...to, gatewayUrl: 'http://gw.test' }, request, { fetch: f })).toEqual({ kind: 'no_answer', later: true });
    expect(f).not.toHaveBeenCalled();
    expect(['http://127.0.0.1:1', 'http://localhost:1', 'https://x.test', 'http://127.0.0.1.evil.test', 'nonsense'].map(mayCarrySecrets)).toEqual([true, true, true, false, false]);
  });

  it('a call too big to send goes without its arguments, so the tool itself is still judged', () => {
    const big = requestFor('an-app', { ...call, input: { body: 'x'.repeat(1024 * 1024) } }, undefined);
    expect(big).not.toHaveProperty('tool_input');
    expect(requestFor('an-app', { ...call, input: { body: 'x'.repeat(1000) } }, undefined)).toHaveProperty('tool_input');
  });

  it('arguments the app did not give are left out, never sent as an empty call', () => {
    expect(requestFor('an-app', { ...call, input: undefined }, undefined)).not.toHaveProperty('tool_input');
    expect(requestFor('an-app', { ...call, input: {} }, undefined).tool_input).toEqual({});
  });

  it('sends nothing when Node was told not to check who it is talking to', async () => {
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
    const f = answering(200, { decision: 'allow', reason: '', reference_id: 'r' });
    expect(await ask(to, request, { fetch: f })).toMatchObject({ kind: 'no_answer' });
    expect(f).not.toHaveBeenCalled();
    expect(whyNotSend('https://gw.test')).toContain('NODE_TLS_REJECT_UNAUTHORIZED');
    expect(whyNotSend('http://127.0.0.1:1')).toBeNull();
    vi.unstubAllEnvs();
    expect(whyNotSend('https://gw.test')).toBeNull();
    expect(whyNotSend('http://gw.test')).toContain('not https');
  });

  it('text from the server is one short line with no control characters', async () => {
    const got = await ask(to, request, { fetch: answering(200, { decision: 'stop', reason: 'x', reference_id: 'r', message: `a\n\u001b[2Jb ${'z'.repeat(5000)}`, rule: { decision_id: 'd', line: 'At most 15%.' } }) });
    expect(got).toMatchObject({ kind: 'verdict', line: 'At most 15%.' });
    const m = (got as { message: string }).message;
    expect(m.includes('\n') || m.includes('\u001b')).toBe(false);
    expect(m.length).toBeLessThanOrEqual(300);
  });
});

describe('what the app is told', () => {
  const all = { canStop: true, canWarn: true };
  const warnOnly = { canStop: false, canWarn: true };
  const stopOnly = { canStop: true, canWarn: false };
  const v = (decision: 'allow' | 'warn' | 'stop' | 'not_checked', message?: string) => ({ kind: 'verdict' as const, decision, ...(message ? { message } : {}) });

  it('stops where the app can, warns where it can only warn, and is silent where it can do neither', () => {
    expect(sayFor(v('stop', 'Too much.'), all)).toMatchObject({ kind: 'stop', text: expect.stringContaining('Too much.') });
    expect(sayFor(v('stop', 'Too much.'), warnOnly)).toMatchObject({ kind: 'note', text: expect.stringContaining('would stop') });
    expect(sayFor(v('stop'), { canStop: false, canWarn: false })).toEqual({ kind: 'silent' });
  });
  it('a warning never becomes a stop', () => {
    expect(sayFor(v('warn', 'Careful.'), all)).toMatchObject({ kind: 'note' });
    expect(sayFor(v('warn', 'Careful.'), stopOnly)).toEqual({ kind: 'silent' });
  });
  it.each([[v('not_checked')], [{ kind: 'no_answer' as const, later: true }], [{ kind: 'sign_in' as const }], [{ kind: 'moved' as const }], [{ kind: 'no_company' as const }], [{ kind: 'unpinned' as const }], [{ kind: 'broken' as const }], [{ kind: 'unread' as const }]])('%j says not checked, and nothing like allowed or passed', (a) => {
    const s = sayFor(a, all) as { text: string };
    expect(s.text).toContain('not checked');
    expect(s.text).not.toMatch(/allowed|passed|approved/i);
    expect(s.text.length).toBeLessThan(90);
  });
  it('a changed address names no command, because the agent reads this too', () => expect((sayFor({ kind: 'moved' }, all) as { text: string }).text).not.toContain('align mcp'));
  it('an allowed call says nothing', () => expect(sayFor(v('allow'), all)).toEqual({ kind: 'silent' }));
  it("the rule's line is shown once", () => {
    expect((sayFor({ kind: 'verdict', decision: 'stop', message: 'Over: At most 15%.', line: 'At most 15%.' }, all) as { text: string }).text.match(/At most 15%/g)).toHaveLength(1);
    expect((sayFor({ kind: 'verdict', decision: 'stop', message: 'Over.', line: 'At most 15%.' }, all) as { text: string }).text).toContain('Rule: At most 15%.');
  });
});
