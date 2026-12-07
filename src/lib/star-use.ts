import type { StarState } from './config.js';

/**
 * Counting the uses that earn the one-time GitHub star ask (lib/star-prompt.ts, ALI-2322).
 *
 * This is the half that the agent paths import: the hook (commands/check.ts) and the MCP tool wrapper
 * (commands/mcp.ts) call recordStarUse. It never asks anything. The prompt lives in star-prompt.ts, which neither of
 * those modules may import (star-wiring.test.ts holds that), so an agent can never put the question in front of a person.
 *
 * Local only: a number in the config store. Nothing is sent, so none of the telemetry switches apply here.
 */
export const STAR_THRESHOLD = 5;

/** A real answer: the graph had something to say. A check that could not run (unknown), did not apply, or found nothing is not value. */
const COUNTED_VERDICTS: ReadonlySet<string> = new Set(['aligned', 'conflicting', 'related']);

export function countsAsStarUse(verdict: string): boolean {
  return COUNTED_VERDICTS.has(verdict);
}

export interface StarUseStore {
  getStarState(): StarState;
  setStarUses(uses: number): void;
}

/** The same count, for a caller with no store in hand (the MCP wrapper): an uncounted verdict never opens one, and one that cannot open costs the count only. */
export function recordStarUseVia(open: () => StarUseStore, verdict: string): void {
  try {
    if (!countsAsStarUse(verdict)) return;
    recordStarUse(open(), verdict);
  } catch {
    // Counting must never fail a tool call.
  }
}

/**
 * Adds one use. A hook is a new process per edit, so every write here is a file write on the agent's clock: once the
 * threshold is reached, or the ask has happened, nothing more is written. Never throws: a store that cannot be read or
 * written costs the count, never the edit or the tool call.
 */
export function recordStarUse(store: StarUseStore, verdict: string): void {
  try {
    if (!countsAsStarUse(verdict)) return;
    const state = store.getStarState();
    if (state.shownAt !== undefined) return;
    const uses = state.uses ?? 0;
    if (uses >= STAR_THRESHOLD) return;
    store.setStarUses(uses + 1);
  } catch {
    // Counting must never fail or delay an edit.
  }
}
