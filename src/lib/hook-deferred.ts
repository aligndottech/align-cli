import type { StoredVerdict, VerdictConflict, VerdictKey } from './advisory-verdict.js';
import { mayRefuse } from './conflict-severity.js';
import { decisionLinkFor } from './decision-links.js';
import { judgeCaution } from './judge-caveat.js';

/**
 * The edit hook's deferred verdict, as it works by default.
 *
 * The verdict a model gives takes longer than a hook window, so when it did not fit the hook starts the check in
 * the background (`spawnDeferredAdjudication` in commands/check.ts) and the NEXT hook call for the same file shows
 * what it found. All of it is advice: the only thing that can turn a verdict into a block is `--block-on-critical`,
 * and that flag keeps its old meaning. This file holds the parts with no I/O: whether the variable allows it, when it
 * is worth starting, and the words the agent reads.
 */

/** `off` (also `0`, `false`, `no`) turns the background check and its pickup off. Unset or `on` leaves them on. */
export const DEFERRED_ENV = 'ALIGN_HOOK_DEFERRED';

const ON = new Set(['', 'on', '1', 'true', 'yes']);
const OFF = new Set(['off', '0', 'false', 'no']);

/**
 * Anything that is neither a recognised "on" nor a recognised "off" is treated as OFF, with one line on stderr. This
 * variable guards a model call per edit, so the safe way to fail is the quiet one: a user who typed "of" meant to
 * turn it off, and a hook that guessed "on" would keep spending. It never throws - it runs on every edit.
 */
export function deferredEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env[DEFERRED_ENV];
  if (raw === undefined) return true;
  const v = raw.trim().toLowerCase();
  if (ON.has(v)) return true;
  if (OFF.has(v)) return false;
  process.stderr.write(`align: ${DEFERRED_ENV}=${JSON.stringify(raw)} is not on or off, so the background check is off. Set it to "on" or "off".\n`);
  return false;
}

export interface EligibilityInput {
  enabled: boolean;
  envName: string;
  /** What the inline verdict request came back with (VerdictOutcome['kind'] in commands/check.ts). */
  verdictKind: string;
  /** Related decisions this hook call is about to show for the first time. */
  freshCount: number;
  /**
   * Local graph only: no hosted provider is configured AND a model on this machine can answer
   * (local-llm.ts hostedProviderConfigured, localModelReachable). The caller works it out, because
   * it needs a probe and this file does no I/O.
   */
  localModelOnly: boolean;
}

/**
 * Whether a background check is worth starting for this edit, without the flag.
 *
 * - Nothing new to judge (a blame-only answer, or decisions the sibling hook already showed) needs no model.
 * - Hosted: only a verdict that did NOT FIT the window (`timeout`). A failed or `unknown` inline verdict would fail
 *   again in the background, and one that arrived has nothing left to compute.
 * - Local graph: the inline verdict is never asked for there (it would call a provider), so "did not fit" is
 *   `not_requested`. It runs only when a local model is the only way it can answer, so nothing leaves the machine
 *   (the egress default: local mode makes no hosted provider call) and the hook never says a check started that has
 *   nothing to ask.
 */
export function deferredEligible(i: EligibilityInput): boolean {
  if (!i.enabled || i.freshCount <= 0) return false;
  if (i.envName === 'local') return i.verdictKind === 'not_requested' && i.localModelOnly;
  return i.verdictKind === 'timeout';
}

/** One conflict as a bullet. The one writer of this format, used by the inline conflict text and the pickup note. */
export function conflictBullet(c: VerdictConflict): string {
  const reason = c.reason && c.reason !== 'Conflicts with an existing team decision' ? ` - ${c.reason}` : '';
  const link = decisionLinkFor(c);
  const url = link ? ` (${link})` : '';
  const badge = c.refused ? 'not allowed' : mayRefuse(c) ? c.severity : 'question';
  return `- [${badge}] ${c.title}${reason}${url}`;
}

const MAX_NOTE_CONFLICTS = 5;

const unlistedLine = (n: number): string => `${n} more conflict${n > 1 ? 's' : ''} from that check ${n > 1 ? 'are' : 'is'} not listed.`;

// The path came from the agent's own tool call and goes into the agent's context: one line, no control bytes
// (C0, DEL, C1) and no line or paragraph separators, capped.
// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const flatPath = (p: string): string => p.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, 200);

export interface EarlierNote {
  text: string;
  /** The verdicts whose conflicts were all in `text`. Only these may be marked shown: one that was cut off waits for the next call. */
  shown: VerdictKey[];
}

interface Tally {
  /** By decision, with how many of the changes behind this block it was found for. */
  conflicts: Map<string, { conflict: VerdictConflict; changes: number }>;
  clean: number;
  /** A model that gave one of the clean answers, a local one first. */
  judge?: StoredVerdict['judge'];
  /** Conflicts of a verdict wider than the cap that were not listed. */
  unlisted: number;
}

/**
 * What the next hook call for a file says about checks that finished after their window. Advice only: nothing here can
 * block, whatever the severity.
 *
 * A verdict about a DIFFERENT change from the one now proposed is labelled as about an EARLIER change, because a verdict
 * on the wrong change is worse than none. A verdict about the SAME change (an agent that proposes it again, or the
 * PostToolUse of the edit that was just checked) says so instead, because "earlier" would be wrong there.
 *
 * At most five conflicts are listed across both. A verdict that would cross the cap is held back whole and not
 * reported as shown, so it appears on the next call instead of being dropped. A verdict wider than the cap on its own
 * can never fit, so when it comes first it is listed up to the cap, the rest are counted, and it is reported as shown:
 * held back, it would hold back every verdict behind it until it expired.
 *
 * A decision is listed once per block, never once overall: one that both the current change and an earlier one go
 * against needs two answers, and dropping the second would mark that verdict shown when it was not.
 */
export function earlierVerdictNote(filePath: string, verdicts: StoredVerdict[], currentHash?: string): EarlierNote | null {
  if (!verdicts.length) return null;
  const file = flatPath(filePath);
  const shown: VerdictKey[] = [];
  const same: Tally = { conflicts: new Map(), clean: 0, unlisted: 0 };
  const earlier: Tally = { conflicts: new Map(), clean: 0, unlisted: 0 };
  let listed = 0;
  let full = false;
  const ordered = [...verdicts.filter((v) => currentHash !== undefined && v.contentHash === currentHash), ...verdicts.filter((v) => currentHash === undefined || v.contentHash !== currentHash)];
  for (const v of ordered) {
    if (full) break;
    const tally = currentHash !== undefined && v.contentHash === currentHash ? same : earlier;
    if (v.conflicts.length === 0) {
      tally.clean += 1;
      if (v.judge && !tally.judge?.local) tally.judge = v.judge;
      shown.push({ contentHash: v.contentHash, ts: v.ts });
      continue;
    }
    const own = new Map<string, VerdictConflict>();
    for (const c of v.conflicts) if (!own.has(c.decision_id || c.title)) own.set(c.decision_id || c.title, c);
    const fresh = [...own].filter(([key]) => !tally.conflicts.has(key));
    if (listed + fresh.length > MAX_NOTE_CONFLICTS && listed > 0) {
      full = true;
      continue;
    }
    for (const key of own.keys()) {
      const known = tally.conflicts.get(key);
      if (known) known.changes += 1;
    }
    const fitting = fresh.slice(0, MAX_NOTE_CONFLICTS);
    for (const [key, conflict] of fitting) tally.conflicts.set(key, { conflict, changes: 1 });
    tally.unlisted += fresh.length - fitting.length;
    listed += fitting.length;
    shown.push({ contentHash: v.contentHash, ts: v.ts });
  }
  const lines: string[] = [];
  // A clean answer from a model is not a pass: say who gave it (#719).
  const caution = (t: Tally) => (t.judge ? ` ${judgeCaution(t.judge)}` : '');
  const bullets = (t: Tally) => [...t.conflicts.values()].map(({ conflict, changes }) => `${conflictBullet(conflict)}${changes > 1 ? ` (found for ${changes} changes)` : ''}`);
  if (same.conflicts.size) {
    lines.push(`Align decision graph: the background check of this same change to ${file} has finished:`, ...bullets(same));
    if (same.unlisted) lines.push(unlistedLine(same.unlisted));
  } else if (same.clean) {
    lines.push(`Align decision graph: the background check of this same change to ${file} has finished and found no conflict.${caution(same)}`);
  }
  if (earlier.conflicts.size) {
    lines.push(`Align decision graph: a check that did not fit the hook window for an EARLIER change to ${file} has finished. This is about that earlier change, not the change you are making now:`, ...bullets(earlier));
    if (earlier.unlisted) lines.push(unlistedLine(earlier.unlisted));
    if (earlier.clean) lines.push(`${earlier.clean} other earlier check${earlier.clean > 1 ? 's' : ''} of this file found no conflict.${caution(earlier)}`);
  } else if (earlier.clean) {
    lines.push(`Align decision graph: the check that did not fit the hook window for an EARLIER change to ${file} has finished and found no conflict. That is about the earlier change, not the change you are making now.${caution(earlier)}`);
  }
  const listedNow = [...same.conflicts.values(), ...earlier.conflicts.values()];
  if (listedNow.some((t) => t.conflict.refused)) lines.push("The owner's answer does not allow a change marked [not allowed]. Do not do it.");
  else if (listedNow.length) lines.push('This is advice and blocks nothing. Check whether the change each one is about still honours these decisions.');
  return lines.length ? { text: lines.join('\n'), shown } : null;
}
