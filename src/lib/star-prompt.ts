import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { StarOutcome, StarState } from './config.js';
import { STAR_THRESHOLD } from './star-use.js';

/**
 * The one-time GitHub star ask (ALI-2322). Shown to a person at a terminal, after their agent has used Align
 * STAR_THRESHOLD times (star-use.ts counts), at the end of `align status` and `align ask` (cli.ts).
 *
 * NOT telemetry: nothing is sent unless the person says yes, and then the only call is to GitHub (through gh, else
 * their browser). It asks on the controlling terminal, so an agent's shell, a hook and a pipe cannot see or answer it,
 * and the hook and MCP modules never import this file (star-wiring.test.ts). Same stated limit as lead-prompt.ts: an
 * agent that opens its own pseudo-terminal can type the answer, and the worst it can do is star a repo for the person.
 *
 * The decision lives in `starPromptDecision` so every refusal is one named reason.
 */
export const STAR_REPO = 'aligndottech/align-cli';
export const STAR_URL = `https://github.com/${STAR_REPO}`;

export type StarSkipReason = 'wrapped' | 'hook' | 'ci' | 'suppressed' | 'not-a-terminal' | 'already-asked' | 'not-enough-use';

export interface StarGateInput {
  env: Record<string, string | undefined>;
  /** stdin, stdout and stderr are all real terminals. The controlling terminal itself is proven by `confirm`. */
  tty: boolean;
  inCi: boolean;
  inHook: boolean;
  state: StarState;
}

const isSet = (v: string | undefined): boolean => v !== undefined && v !== '';

/** Null means ask. Anything else is the one reason it must not. Pure, so the decision table is testable as one. */
export function starPromptDecision(i: StarGateInput): StarSkipReason | null {
  if (isSet(i.env['ALIGN_WRAPPED'])) return 'wrapped';
  if (i.inHook) return 'hook';
  if (i.inCi) return 'ci';
  if (isSet(i.env['ALIGN_NO_STAR_PROMPT'])) return 'suppressed';
  if (!i.tty) return 'not-a-terminal';
  if (i.state.shownAt !== undefined) return 'already-asked';
  if ((i.state.uses ?? 0) < STAR_THRESHOLD) return 'not-enough-use';
  return null;
}

export function starQuestion(uses: number): { shown: string; question: string } {
  return {
    shown: `Your agent has used Align ${uses} times.\nIf it has been useful, a GitHub star helps other people find it.`,
    question: `Star ${STAR_REPO} on GitHub?`,
  };
}

export interface StarPromptStore {
  getStarState(): StarState;
  markStarAsked(outcome: StarOutcome): void;
}

export interface StarDeps {
  store: StarPromptStore;
  env: Record<string, string | undefined>;
  tty: boolean;
  inCi: boolean;
  inHook: boolean;
  /** Show `shown` on the controlling terminal and ask the question: true/false, or null when there is no terminal. */
  confirm: (shown: string, question: string) => Promise<boolean | null>;
  /** Star the repo through gh, as whoever gh is signed in as. False when gh is missing, signed out or refused. */
  gh: () => Promise<boolean>;
  /** Open a URL in the browser. False when it plausibly did not open. */
  open: (url: string) => Promise<boolean>;
  out: (line: string) => void;
}

const attempt = async (run: () => Promise<boolean>): Promise<boolean> => {
  try { return await run(); } catch { return false; }
};

/**
 * Runs the whole ask. Returns what happened, for tests. Never throws: a broken store costs the prompt, never the command.
 * The ask is stored as soon as there is an answer and BEFORE gh or the browser runs, so a kill mid-way does not ask twice.
 */
export async function maybeAskForStar(d: StarDeps): Promise<'skipped-by-gate' | 'no-terminal' | StarOutcome> {
  try {
    const state = d.store.getStarState();
    if (starPromptDecision({ env: d.env, tty: d.tty, inCi: d.inCi, inHook: d.inHook, state }) !== null) return 'skipped-by-gate';
    const q = starQuestion(state.uses ?? 0);
    const yes = await d.confirm(q.shown, q.question);
    if (yes === null) return 'no-terminal'; // nothing was shown or answered: leave no trace, so a later run can ask
    if (!yes) { d.store.markStarAsked('declined'); return 'declined'; }
    d.store.markStarAsked('link-shown');
    if (await attempt(d.gh)) {
      d.store.markStarAsked('starred');
      d.out('Starred. Thank you.');
      return 'starred';
    }
    if (await attempt(() => d.open(STAR_URL))) {
      d.store.markStarAsked('opened');
      d.out(`Opened ${STAR_URL}`);
      return 'opened';
    }
    d.out(`Star it here: ${STAR_URL}`);
    return 'link-shown';
  } catch {
    return 'skipped-by-gate';
  }
}

/** Commands whose human-run output ends with the ask. `--json` is data for a program, so it never asks. */
export function asksAfterCommand(commandPath: string, opts: Record<string, unknown>): boolean {
  return (commandPath === 'status' || commandPath === 'ask') && opts['json'] !== true;
}

type ExecFn = (bin: string, args: string[], opts: { timeout: number; windowsHide: boolean; env: Record<string, string | undefined> }) => Promise<unknown>;
const execFileAsync = promisify(execFile) as unknown as ExecFn;

/**
 * Star the repo through gh, as whoever gh is signed in as. Only ever called after a typed yes. No shell, fixed arguments,
 * prompts and the update notifier off so gh can never wait on a terminal it does not own, and a hard time cap.
 * False for anything that is not a clean exit: gh missing, signed out, refused, slow.
 */
export async function ghStar(exec: ExecFn = execFileAsync): Promise<boolean> {
  try {
    await exec('gh', ['api', '--method', 'PUT', `user/starred/${STAR_REPO}`], {
      timeout: 8000,
      windowsHide: true,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
    });
    return true;
  } catch {
    return false;
  }
}

/** The real wiring cli.ts calls after `align status` and `align ask`. Never throws. */
export async function askForStarFromTerminal(): Promise<void> {
  try {
    const [{ createConfigStore }, { inCi }, { inHookContext }, { ttyConfirm }, { tryOpenUrl }] = await Promise.all([
      import('./config.js'),
      import('./telemetry-ci.js'),
      import('./hook-context.js'),
      import('./share/tty.js'),
      import('./open-url.js'),
    ]);
    await maybeAskForStar({
      store: createConfigStore(),
      env: process.env,
      tty: Boolean(process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY),
      inCi: inCi(),
      inHook: inHookContext(),
      confirm: (shown, question) => ttyConfirm(shown, question),
      gh: () => ghStar(),
      open: (url) => tryOpenUrl(url),
      out: (line) => console.log(line),
    });
  } catch {
    // The ask is a courtesy: it never fails the command it follows.
  }
}
