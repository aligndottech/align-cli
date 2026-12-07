import { describe, expect, it, vi } from 'vitest';
import type { StarOutcome, StarState } from '../lib/config.js';
import { asksAfterCommand, ghStar, maybeAskForStar, STAR_REPO, STAR_URL, type StarDeps, type StarGateInput, starPromptDecision, starQuestion } from '../lib/star-prompt.js';
import { STAR_THRESHOLD } from '../lib/star-use.js';

/**
 * Test List, the one-time GitHub star ask (ALI-2322):
 * - Gate (pure decision table): a person at a terminal with five or more uses and no earlier ask is asked. Each of
 *   an Align-launched agent, a hook, CI, ALIGN_NO_STAR_PROMPT, no terminal, an earlier ask (any outcome) and fewer than
 *   five uses refuses, with one named reason each.
 * - Copy: says how many times the agent used Align, asks one yes/no question naming the repo, uses no long dash.
 * - Flow: yes stars through gh; if gh cannot, opens the browser; if neither, prints the link. No (or Enter, Ctrl-C)
 *   is declined. Every answer is stored and never asked again. No terminal stores nothing, so a later run can ask.
 * - The ask is stored BEFORE gh or the browser runs, so a kill mid-way does not ask twice.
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
    expect(a.shown).toBe('Your agent has used Align 5 times.\nIf it has been useful, a GitHub star helps other people find it.');
    expect(a.question).toBe(`Star ${STAR_REPO} on GitHub?`);
    expect(starQuestion(12).shown.startsWith('Your agent has used Align 12 times.')).toBe(true);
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
function fixture(answer: boolean | null, over: { ghOk?: boolean; openOk?: boolean; state?: StarState } & Partial<StarDeps> = {}): Fx {
  const { ghOk = true, openOk = true, state = { uses: STAR_THRESHOLD }, ...rest } = over;
  const f = { out: [] as string[], calls: [] as string[], shown: [] as string[], questions: [] as string[], state: { ...state } };
  const deps: StarDeps = {
    store: {
      getStarState: () => ({ ...f.state }),
      markStarAsked: (o) => { f.calls.push(`mark:${o}`); f.state = { ...f.state, shownAt: f.state.shownAt ?? 'now', outcome: o }; },
    },
    env: {}, tty: true, inCi: false, inHook: false,
    confirm: async (shown, q) => { f.shown.push(shown); f.questions.push(q); return answer; },
    gh: async () => { f.calls.push('gh'); return ghOk; },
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
  it('the copy carries the real count', async () => {
    const f = fixture(false, { state: { uses: 23 } });
    await maybeAskForStar(f.deps);
    expect(f.shown[0]).toContain('used Align 23 times');
  });
  it('yes, and gh stars it: starred, thanks, the browser is not opened', async () => {
    const f = fixture(true);
    expect(await maybeAskForStar(f.deps)).toBe('starred');
    expect(f.state.outcome).toBe('starred');
    expect(f.calls).toEqual(['mark:link-shown', 'gh', 'mark:starred']);
    expect(f.out).toEqual(['Starred. Thank you.']);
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
});

describe('which commands end with the ask', () => {
  it.each(['status', 'ask'])('%s does', (c) => {
    expect(asksAfterCommand(c, {})).toBe(true);
  });
  it.each(['check', 'mcp', 'sync', 'setup', 'share', 'local ask', 'status --json', 'asks', ''])('%s does not', (c) => {
    expect(asksAfterCommand(c, {})).toBe(false);
  });
  it('align ask --json prints data for a program to read, so it never asks', () => {
    expect(asksAfterCommand('ask', { json: true })).toBe(false);
    expect(asksAfterCommand('ask', { json: false })).toBe(true);
  });
});

describe('starring through gh', () => {
  it('runs gh api with a PUT to the user starred route for this repo, never a shell, with prompts and update checks off', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: '', stderr: '' });
    expect(await ghStar(exec)).toBe(true);
    const [bin, args, opts] = exec.mock.calls[0]!;
    expect(bin).toBe('gh');
    expect(args).toEqual(['api', '--method', 'PUT', `user/starred/${STAR_REPO}`]);
    expect(opts).toMatchObject({ timeout: 8000, windowsHide: true });
    expect(opts.env).toMatchObject({ GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' });
    expect(opts.shell).toBeUndefined();
  });
  it('gh missing, signed out, refused or slow is false, not a throw', async () => {
    expect(await ghStar(vi.fn().mockRejectedValue(Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })))).toBe(false);
    expect(await ghStar(vi.fn().mockRejectedValue(Object.assign(new Error('exit 1'), { code: 1 })))).toBe(false);
    expect(await ghStar(vi.fn().mockRejectedValue(Object.assign(new Error('timed out'), { killed: true })))).toBe(false);
  });
});
