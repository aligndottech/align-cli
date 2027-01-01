/**
 * Which model judged a check, and what "it found nothing" from that model is worth.
 *
 * A "no conflict" answer is one model's opinion, and models miss. Measured on 12 diffs that each broke a
 * written decision, qwen2.5:7b caught at best 4 of them at 8 rules per call. Hosted models miss too (#719).
 * So a model's "no conflict" names the model and says it is not proof, and carries no confidence: the
 * number it used to carry came from retrieval and read as certainty about the change.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface Judge {
  provider: string;
  model: string;
  /** The model runs on the user's own machine or network. */
  local: boolean;
}

const asked = new AsyncLocalStorage<Judge[]>();

/** Called by local-llm.ts for every model answer. Outside `withJudge` it does nothing. */
export function noteJudge(judge: Judge): void {
  asked.getStore()?.push(judge);
}

/** Run `work` and say which model answered it. When more than one did, a local one is named: its wording is the more cautious. */
export async function withJudge<T>(work: () => Promise<T>): Promise<{ result: T; judge?: Judge }> {
  const judges: Judge[] = [];
  const result = await asked.run(judges, work);
  const judge = judges.find((j) => j.local) ?? judges[0];
  return { result, ...(judge ? { judge } : {}) };
}

const misses = (judge: Judge | undefined): string =>
  judge?.local ? 'small local models miss many broken decisions' : 'a model can miss a broken decision';

/** What follows a "found no conflict" that is reported later, by the edit hook's background check. */
export function judgeCaution(judge: Judge): string {
  return `${judge.model} judged it: ${misses(judge)}, so this is not a pass.`;
}

/** The one writer of the "no conflict" sentence. `setAside` counts hits the user's own marks left out. */
export function noConflictMessage(judge: Judge | undefined, checked: string, setAside = 0): string {
  const who = judge?.model ?? 'A model';
  const found = setAside
    ? `${who} flagged ${setAside} decision(s) that your saved marks left out. It found no other conflict`
    : `${who} found no conflict with ${checked}`;
  return `${found}. This is not proof: ${misses(judge)}. Read them before you rely on it.`;
}

const MAX_NAMED = 3;

/** The titles behind "flagged N decision(s)", so an unfinished check still says which ones to open. */
export function namedDecisions(hits: ReadonlyArray<{ title: string }>): string {
  const named = hits.slice(0, MAX_NAMED).map((h) => `"${h.title}"`).join(', ');
  return hits.length > MAX_NAMED ? `${named} and ${hits.length - MAX_NAMED} more` : named;
}
