import type { VerdictConflict } from './advisory-verdict.js';
import type { AlignmentResult } from './gateway-client.js';

/**
 * What a person or an agent is told about a reply that does not say it by its status alone. People read four words:
 * Stop, Ask, Clear, Not checked. An Ask and a Not checked can both arrive inside a reply that reads `aligned`, and
 * an owner's refusal inside any reply. No I/O.
 */

const SET_VALUE_WHY = 'A set value matched. No other rule was judged, so another rule may apply.';
export const NOT_CHECKED_SET_VALUE = 'Not checked: a set value matched. No other rule was judged, so another rule may apply.';
export const REFUSED = "The owner's answer does not allow this. Do not do this.";
const ASK_DO = 'Ask the person in this session before going on.';

/** The only two owner answers that are a yes. Any other value, including none, is a no. */
const OWNER_YES = new Set(['allow_once', 'not_a_conflict']);
const HIDDEN_TITLE = 'A rule you cannot see';

type Clash = NonNullable<AlignmentResult['possible_clash']>[number];

export interface Ask {
  /** One line, without the leading "Ask:". */
  text: string;
  /** The owner answered, and not with a yes: never tell anyone to carry on. */
  refused: boolean;
  /** Empty only for a refusal on a reply that lists no rule. */
  clashes: Clash[];
}

// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();

/** An owner answered for this exact action, and did not say yes. */
export function ownerRefused(result: AlignmentResult): boolean {
  return 'ownerVerdict' in result && !OWNER_YES.has(result.ownerVerdict?.verdict ?? '');
}

/** Marks conflicts the owner refused, so a replay of them never reads as advice. */
export function markRefused<T>(result: AlignmentResult, conflicts: T[]): Array<T & { refused?: true }> {
  return ownerRefused(result) ? conflicts.map((c) => ({ ...c, refused: true as const })) : (conflicts as Array<T & { refused?: true }>);
}

/** Null when nothing asks, and for a `conflicting` result: Stop beats Ask. */
export function askOf(result: AlignmentResult): Ask | null {
  if (result.status === 'conflicting') return null;
  const clashes = Array.isArray(result.possible_clash) ? result.possible_clash : [];
  const refused = ownerRefused(result);
  if (clashes.length === 0 && !refused) return null;
  // The owner's yes clears the ask for this exact action.
  if ('ownerVerdict' in result && !refused) return null;
  // An aligned reply's message is the gateway's sentence about the clash. Any other status uses its message for
  // why the check did not run, so the sentence is built here.
  if (result.status === 'aligned' && result.message) return { text: oneLine(result.message), refused, clashes };
  const first = clashes[0];
  const next = 'ownerVerdict' in result
    ? 'Its owner said no.'
    : `Ask ${first?.owner ?? "the rule's owner"} before relying on this.`;
  if (!first) return { text: `The owner was asked about this. ${next}`, refused, clashes };
  const more = clashes.length > 1 ? ` and ${clashes.length - 1} more` : '';
  return { text: oneLine(`Possible clash with "${first.title ?? HIDDEN_TITLE}"${more}. ${next}`), refused, clashes };
}

/** Why an `aligned` reply judged nothing, or less than the whole: it is then no pass. */
export function notCheckedWhy(result: AlignmentResult): string | null {
  if (result.status !== 'aligned') return null;
  // A typed value matched exactly and the check ended there.
  if (result.deterministic === true) return SET_VALUE_WHY;
  // Only guidance was near, which is never judged.
  if (result.adjudicated === false) return oneLine(result.message ?? '') || 'Nothing was judged.';
  return null;
}

export function notCheckedLine(result: AlignmentResult): string | null {
  const why = notCheckedWhy(result);
  if (why === null) return null;
  return why === SET_VALUE_WHY ? NOT_CHECKED_SET_VALUE : `Not checked: ${why}`;
}

/**
 * The Ask as stored and shown conflicts. `basis: 'model'` so it can never deny an edit: an Ask is a question for a
 * person. Never empty, because an empty list is stored as "found no conflict".
 */
export function clashConflicts(result: AlignmentResult, ask: Ask): Array<VerdictConflict & { refused?: true }> {
  const byId = new Map((result.relevant_decisions ?? []).map((d) => [d.id, d]));
  const clashes = ask.clashes.length ? ask.clashes : [{ decision_id: '', title: 'This change' }];
  return clashes.map((c) => {
    const known = byId.get(c.decision_id);
    return {
      decision_id: c.decision_id,
      title: c.title ?? HIDDEN_TITLE,
      reason: ask.text,
      severity: 'warning' as const,
      basis: 'model' as const,
      ...(ask.refused ? { refused: true as const } : {}),
      ...(known?.url ? { url: known.url } : {}),
      ...(known?.decision_url ? { decision_url: known.decision_url } : {}),
    };
  });
}

export type CheckReply = AlignmentResult & { result?: 'Stop' | 'Ask' | 'Not checked'; do?: string; why?: string; not_checked?: string };

/**
 * The reply an agent reads (align mcp and dispatchTool's other callers). The word and the instruction come first, and
 * `status` stops reading `aligned` when it is an Ask (`question`) or Not checked (`unknown`). A clean reply is untouched.
 */
export function withCheckWord(result: AlignmentResult): CheckReply {
  const refused = ownerRefused(result);
  if (result.status === 'conflicting') return { result: 'Stop', ...(refused ? { do: REFUSED } : {}), ...result };
  const why = notCheckedWhy(result);
  const unfinished = result.status === 'unknown' || result.status === 'retrieved' || result.status === 'no-context';
  if (askOf(result) || result.status === 'question') {
    const saidYes = 'ownerVerdict' in result && !refused;
    const missed = why ?? (unfinished ? result.message : null);
    return {
      result: 'Ask',
      ...(refused ? { do: REFUSED } : saidYes ? {} : { do: ASK_DO }),
      ...result,
      status: unfinished ? result.status : why === null ? 'question' : 'unknown',
      ...(missed ? { not_checked: missed } : {}),
    };
  }
  if (why !== null) return { result: 'Not checked', why, ...result, status: 'unknown' };
  if (unfinished) return { result: 'Not checked', ...result };
  return result;
}
