import { describe, expect, it, vi } from 'vitest';
import type { StarOutcome, StarState } from '../lib/config.js';
import { asksAfterCommand, ghStar, maybeAskForStar, MIN_THINK_MS, STAR_REPO, STAR_URL, type StarDeps, type StarGateInput, starPromptDecision, starQuestion } from '../lib/star-prompt.js';
import { STAR_THRESHOLD } from '../lib/star-use.js';

/**
 * Test List, the one-time GitHub star ask (ALI-2322):
 * - Gate (pure decision table): a person at a terminal with five or more uses and no earlier ask is asked. Each of
 *   an Align-launched agent, a hook, CI, ALIGN_NO_STAR_PROMPT, no terminal, an earlier ask (any outcome) and fewer than
 *   five uses refuses, with one named reason each.
 * - Copy: says the agent has used Align at least N times (the stored count stops at five), asks one yes/no question naming the repo, uses no long dash.
 * - Flow: yes stars through gh; if gh cannot, opens the browser; if neither, prints the link. No (or Enter, Ctrl-C)
 *   is declined. Every answer is stored and never asked again. No terminal stores nothing, so a later run can ask.
 * - The ask is stored BEFORE gh or the browser runs, so a kill mid-way does not ask twice, and a store that fails there never costs the yes.
 * - An answer that arrives faster than anyone can read the question was typed ahead while a slow command ran: not an answer, stores nothing.
 * - gh names who it starred as, only when it came back as a plain GitHub login (a string from a subprocess is never printed raw).
 * - A store that throws costs the prompt, never the command.
 */
const person: StarGateInput = { env: {}, tty: true, inCi: false, inHook: false, state: { uses: STAR_THRESHOLD } };
const asked = (outcome: StarOutcome = 'declined'): StarState => ({ uses: STAR_THRESHOLD, shownAt: '2026-12-07T10:00:00.000Z', outcome });

describe('who is asked (the decision table)', () => {
  it('asks a person at a terminal with five uses who has not been asked', () => {
    expect(starPromptDecision(person)).toBeNull();
  });
  it('asks with more than five uses too', () => {
    expect(starPromptDecision({ ...person, state: { uses: 40 } })).toBeNull();
  });
  it.each([
    ['four uses', { state: { uses: STAR_THRESHOLD - 1 } }, 'not-enough-use'],
    ['no uses recorded', { state: {} }, 'not-enough-use'],
    ['an agent align launched (ALIGN_WRAPPED)', { env: { ALIGN_WRAPPED: '1' } }, 'wrapped'],
    ['an agent hook', { inHook: true }, 'hook'],
    ['CI', { inCi: true }, 'ci'],
    ['ALIGN_NO_STAR_PROMPT', { env: { ALIGN_NO_STAR_PROMPT: '1' } }, 'suppressed'],
    ['piped or captured streams', { tty: false }, 'not-a-terminal'],
    ['asked before and declined', { state: asked('declined') }, 'already-asked'],
    ['asked before and starred', { state: asked('starred') }, 'already-asked'],
  ] as Array<[string, Partial<StarGateInput>, string]>)('never asks: %s', (_n, over, why) => {
    expect(starPromptDecision({ ...person, ...over })).toBe(why);
  });
  it('ALIGN_NO_STAR_PROMPT=0 still suppresses: any value is a choice not to be asked', () => {
    expect(starPromptDecision({ ...person, env: { ALIGN_NO_STAR_PROMPT: '0' } })).toBe('suppressed');
  });
  it('an empty ALIGN_WRAPPED or ALIGN_NO_STAR_PROMPT does not count as set', () => {
    expect(starPromptDecision({ ...person, env: { ALIGN_WRAPPED: '', ALIGN_NO_STAR_PROMPT: '' } })).toBeNull();
  });
});

describe('the copy', () => {
  it('says how many times the agent used Align, then asks one question naming the repo', () => {
    const a = starQuestion(5);
    expect(a.shown).toBe('Your agent has used Align at least 5 times.\nIf it has been useful, a GitHub star helps other people find it.');
    expect(a.question).toBe(`Star ${STAR_REPO} on GitHub?`);
    expect(starQuestion(7).shown.startsWith('Your agent has used Align at least 7 times.')).toBe(true);
  });
  it('uses no long dash', () => {
    const a = starQuestion(7);
    expect(`${a.shown}${a.question}`).not.toMatch(/—/);
  });
  it('the repo is the public align-cli repo', () => {
    expect(STAR_REPO).toBe('aligndottech/align-cli');
    expect(STAR_URL).toBe('https://github.com/aligndottech/align-cli');
  });
});

interface Fx { deps: StarDeps; out: string[]; calls: string[]; shown: string[]; questions: string[]; state: StarState }
function fixture(answer: boolean | null, over: { ghOk?: boolean; openOk?: boolean; login?: string; state?: StarState } & Partial<StarDeps> = {}): Fx {
  const { ghOk = true, openOk = true, login, state = { uses: STAR_THRESHOLD }, ...rest } = over;
  let clock = 0;
  const f = { out: [] as string[], calls: [] as string[], shown: [] as string[], questions: [] as string[], state: { ...state } };
  const deps: StarDeps = {
    store: {
      getStarState: () => ({ ...f.state }),
      markStarAsked: (o) => { f.calls.push(`mark:${o}`); f.state = { ...f.state, shownAt: f.state.shownAt ?? 'now', outcome: o }; },
    },
    env: {}, tty: true, inCi: false, inHook: false,
    confirm: async (shown, q) => { f.shown.push(shown); f.questions.push(q); return answer; },
    gh: async () => { f.calls.push('gh'); return ghOk ? { ...(login !== undefined ? { login } : {}) } : null; },
    now: () => (clock += 1000),
    open: async (u) => { f.calls.push(`open:${u}`); return openOk; },
    out: (l) => f.out.push(l),
    ...rest,
  };
  return Object.assign(f, { deps });
}

describe('the prompt', () => {
  it('shows the copy through the terminal confirm', async () => {
    const f = fixture(false);
    await maybeAskForStar(f.deps);
    expect(f.shown[0]).toBe(starQuestion(STAR_THRESHOLD).shown);
    expect(f.questions[0]).toBe(starQuestion(STAR_THRESHOLD).question);
  });
  it('the copy carries the stored count', async () => {
    const f = fixture(false, { state: { uses: 6 } });
    await maybeAskForStar(f.deps);
    expect(f.shown[0]).toContain('used Align at least 6 times');
  });
  it('yes, and gh stars it: starred, thanks, the browser is not opened', async () => {
    const f = fixture(true);
    expect(await maybeAskForStar(f.deps)).toBe('starred');
    expect(f.state.outcome).toBe('starred');
    expect(f.calls).toEqual(['mark:link-shown', 'gh', 'mark:starred']);
    expect(f.out).toEqual(['Starred. Thank you.']);
  });
  it('yes, and gh says who it starred as: the account is named', async () => {
    const f = fixture(true, { login: 'pat-the-tester' });
    expect(await maybeAskForStar(f.deps)).toBe('starred');
    expect(f.out).toEqual(['Starred as pat-the-tester. Thank you.']);
  });
  it('yes, gh cannot, the browser opens: opened, with the link printed too', async () => {
    const f = fixture(true, { ghOk: false });
    expect(await maybeAskForStar(f.deps)).toBe('opened');
    expect(f.state.outcome).toBe('opened');
    expect(f.calls).toEqual(['mark:link-shown', 'gh', `open:${STAR_URL}`, 'mark:opened']);
    expect(f.out).toEqual([`Opened ${STAR_URL}`]);
  });
  it('yes, neither works: the link is printed and the outcome says so', async () => {
    const f = fixture(true, { ghOk: false, openOk: false });
    expect(await maybeAskForStar(f.deps)).toBe('link-shown');
    expect(f.state.outcome).toBe('link-shown');
    expect(f.out).toEqual([`Star it here: ${STAR_URL}`]);
  });
  it('no is declined and nothing else runs', async () => {
    const f = fixture(false);
    expect(await maybeAskForStar(f.deps)).toBe('declined');
    expect(f.state.outcome).toBe('declined');
    expect(f.calls).toEqual(['mark:declined']);
    expect(f.out).toEqual([]);
  });
  it('after any answer a second run does not ask', async () => {
    for (const answer of [false, true]) {
      const f = fixture(answer);
      await maybeAskForStar(f.deps);
      expect(await maybeAskForStar(f.deps)).toBe('skipped-by-gate');
      expect(f.shown).toHaveLength(1);
    }
  });
  it('no controlling terminal: nothing shown as answered, nothing stored, so a later run can ask', async () => {
    const f = fixture(null);
    expect(await maybeAskForStar(f.deps)).toBe('no-terminal');
    expect(f.calls).toEqual([]);
    expect(f.state.shownAt).toBeUndefined();
  });
  it('a gate refusal never reaches the terminal', async () => {
    const f = fixture(true, { state: { uses: 2 } });
    expect(await maybeAskForStar(f.deps)).toBe('skipped-by-gate');
    expect(f.shown).toEqual([]);
    const g = fixture(true, { tty: false });
    expect(await maybeAskForStar(g.deps)).toBe('skipped-by-gate');
    expect(g.shown).toEqual([]);
  });
  it('a store that throws costs the prompt, never the command', async () => {
    const f = fixture(true, { store: { getStarState: () => { throw new Error('locked'); }, markStarAsked: () => undefined } });
    await expect(maybeAskForStar(f.deps)).resolves.toBe('skipped-by-gate');
  });
  it('a gh runner that throws still falls back to the browser', async () => {
    const f = fixture(true, { gh: async () => { throw new Error('spawn failed'); } });
    expect(await maybeAskForStar(f.deps)).toBe('opened');
  });
  it('a store that cannot be written never costs the yes: gh still runs', async () => {
    const f = fixture(true, { store: { getStarState: () => ({ uses: STAR_THRESHOLD }), markStarAsked: () => { throw new Error('read-only'); } } });
    expect(await maybeAskForStar(f.deps)).toBe('starred');
    expect(f.calls).toEqual(['gh']);
  });
  it('an answer faster than anyone can read is not an answer: nothing stored, nothing run', async () => {
    let t = 0;
    const f = fixture(true, { now: () => (t += 50) });
    expect(await maybeAskForStar(f.deps)).toBe('too-fast');
    expect(f.calls).toEqual([]);
    expect(f.state.shownAt).toBeUndefined();
  });
  it('an answer exactly at the reading time is accepted, one millisecond under is not', async () => {
    for (const [gap, want] of [[MIN_THINK_MS, 'declined'], [MIN_THINK_MS - 1, 'too-fast']] as const) {
      let calls = 0;
      const f = fixture(false, { now: () => (calls++ === 0 ? 1000 : 1000 + gap) });
      expect(await maybeAskForStar(f.deps)).toBe(want);
    }
  });
});

describe('which commands end with the ask', () => {
  it.each(['status', 'ask'])('%s does', (c) => {
    expect(asksAfterCommand(c, {})).toBe(true);
  });
  it.each(['check', 'mcp', 'sync', 'setup', 'share', 'local ask', 'asks', ''])('%s does not', (c) => {
    expect(asksAfterCommand(c, {})).toBe(false);
  });
  it('align ask --json prints data for a program to read, so it never asks', () => {
    expect(asksAfterCommand('ask', { json: true })).toBe(false);
    expect(asksAfterCommand('ask', { json: false })).toBe(true);
  });
});

describe('starring through gh', () => {
  const ok = (stdout = ''): Promise<{ stdout: string }> => Promise.resolve({ stdout });
  it('runs gh api with a PUT to the user starred route for this repo, never a shell, with prompts and update checks off', async () => {
    const exec = vi.fn().mockReturnValueOnce(ok()).mockReturnValueOnce(ok('pat-the-tester\n'));
    expect(await ghStar(exec)).toEqual({ login: 'pat-the-tester' });
    const [bin, args, opts] = exec.mock.calls[0]!;
    expect(bin).toBe('gh');
    expect(args).toEqual(['api', '--method', 'PUT', `user/starred/${STAR_REPO}`]);
    expect(opts).toMatchObject({ timeout: 8000, windowsHide: true });
    expect(opts.env).toMatchObject({ GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' });
    expect(opts.shell).toBeUndefined();
    expect(exec.mock.calls[1]![1]).toEqual(['api', 'user', '--jq', '.login']);
  });
  it('gh missing, signed out, refused or slow is null, not a throw', async () => {
    expect(await ghStar(vi.fn().mockRejectedValue(Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })))).toBeNull();
    expect(await ghStar(vi.fn().mockRejectedValue(Object.assign(new Error('exit 1'), { code: 1 })))).toBeNull();
    expect(await ghStar(vi.fn().mockRejectedValue(Object.assign(new Error('timed out'), { killed: true })))).toBeNull();
  });
  it('the star went through but the account lookup failed: still starred, no name', async () => {
    const exec = vi.fn().mockReturnValueOnce(ok()).mockRejectedValueOnce(new Error('boom'));
    expect(await ghStar(exec)).toEqual({});
  });
  it.each(['', 'two words', 'a\u001b[31mred', 'x'.repeat(40), 'name\nnext', '-lead'])('an account name that is not a plain GitHub login is not printed: %j', async (raw) => {
    expect(await ghStar(vi.fn().mockReturnValueOnce(ok()).mockReturnValueOnce(ok(raw)))).toEqual({});
  });
  it('a login at the 39 character limit is accepted', async () => {
    const name = `a${'b'.repeat(38)}`;
    expect(await ghStar(vi.fn().mockReturnValueOnce(ok()).mockReturnValueOnce(ok(name)))).toEqual({ login: name });
  });
});
