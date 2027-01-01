import type { VerdictConflict } from './advisory-verdict.js';
import type { AlignmentResult } from './gateway-client.js';

/**
 * What a person is told about a reply that reads `aligned` (or `unknown`) and is still not a clean pass.
 * People read four words: Stop, Ask, Clear, Not checked. Stop is `status: 'conflicting'` and is handled where it
 * always was; this file holds the Ask and the Not checked that hide inside a reply of another status. No I/O.
 */

export const NOT_CHECKED_SET_VALUE = 'Not checked: a set value matched. No other rule was judged, so another rule may apply.';
export const REFUSED = "The owner's answer does not allow this. Do not do this.";

/** The only two owner answers that are a yes. Any other value, including none, is a no. */
const OWNER_YES = new Set(['allow_once', 'not_a_conflict']);
const HIDDEN_TITLE = 'a rule you cannot see';

type Clash = NonNullable<AlignmentResult['possible_clash']>[number];

export interface Ask {
  /** One line, without the leading "Ask:". */
  text: string;
  /** The owner answered, and not with a yes: never tell anyone to carry on. */
  refused: boolean;
  clashes: Clash[];
}

// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();

/** Null when nothing asks, and for a `conflicting` result: Stop beats Ask. */
export function askOf(result: AlignmentResult): Ask | null {
  const clashes = result.possible_clash;
  if (result.status === 'conflicting' || !Array.isArray(clashes) || clashes.length === 0) return null;
  const refused = 'ownerVerdict' in result && !OWNER_YES.has(result.ownerVerdict?.verdict ?? '');
  // An aligned reply's message is the gateway's sentence about the clash. Any other status uses its message for
  // why the check did not run, so the sentence is built here.
  if (result.status === 'aligned' && result.message) return { text: oneLine(result.message), refused, clashes };
  const first = clashes[0]!;
  const more = clashes.length > 1 ? ` and ${clashes.length - 1} more` : '';
  const next = 'ownerVerdict' in result
    ? `Its owner said ${refused ? 'no' : 'yes'}.`
    : `Ask ${first.owner ?? "the rule's owner"} before relying on this.`;
  return { text: oneLine(`Possible clash with "${first.title ?? HIDDEN_TITLE}"${more}. ${next}`), refused, clashes };
}

/** A typed value matched exactly and nothing else was judged, so the `aligned` says nothing about other rules. */
export function isSetValueMatchOnly(result: AlignmentResult): boolean {
  return result.status === 'aligned' && result.deterministic === true;
}

/**
 * The Ask as stored and shown conflicts. `basis: 'model'` so it can never deny an edit: an Ask is a question for a
 * person. REFUSED goes first, because the store caps a reason's length and the end is what it cuts.
 */
export function clashConflicts(result: AlignmentResult, ask: Ask): VerdictConflict[] {
  const byId = new Map((result.relevant_decisions ?? []).map((d) => [d.id, d]));
  return ask.clashes.map((c) => {
    const known = byId.get(c.decision_id);
    return {
      decision_id: c.decision_id,
      title: c.title ?? HIDDEN_TITLE,
      reason: ask.refused ? `${REFUSED} ${ask.text}` : ask.text,
      severity: 'warning' as const,
      basis: 'model' as const,
      ...(known?.url ? { url: known.url } : {}),
      ...(known?.decision_url ? { decision_url: known.decision_url } : {}),
    };
  });
}
