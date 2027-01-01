/**
 * The v1 local relationship classifier (ALIGN_DETECTOR=v1): ONE model call per check over every
 * candidate, using the shared detector prompt (src/detector), parsed with the shared contract, and
 * with `incompatible` resolved to `supersedes` or `conflicts_with` by the deterministic resolver,
 * never by the model's own label.
 *
 * Authorship: the local graph stores no author per decision, so every side is passed with
 * author null. The resolver reads null as UNKNOWN, and two unknown authors are never the same
 * author, so the same-author supersession rule cannot fire locally; only a replacement claim
 * that agrees with the clock can earn `supersedes`. Standing is also null on both sides, which
 * the resolver treats as equal.
 *
 * A candidate the model omits gets `relation: null`: it was judged and has no typed relationship.
 * An entry that names a candidate but fails the contract (an `incompatible` without its evidence
 * quotes, a type outside the offer) also gets `relation: null`, marked `discarded`. An entry that
 * names no candidate, or a repeat that disagrees with the first entry for its candidate, is counted
 * in `unattributed`. Both are the judge saying something we did not use, which a check must not
 * report as "nothing related". A whole-call failure is reported once, for the set.
 */
import { DETERMINISTIC_TEMPERATURE } from '@aligndottech/connector-core';
import { parseRelationshipItem } from '../detector/relationship-contract.js';
import { buildV1SystemPrompt, buildV1UserPrompt, type PromptCuts, v1MaxTokens, v1PromptCuts } from '../detector/relationship-prompt.js';
import { NEW_DECISION_REF, resolveSimilarItem } from '../detector/similar-item.js';
import { callChatDetailed, type LlmFailure } from './local-llm.js';
import { type ClassifierFailureReason, failureReason } from './local-relationship-classifier.js';

export interface SetSubject {
  title: string;
  summary: string;
  /** null for a proposed change: nothing has decided it yet, so the resolver refuses supersedes. */
  decidedAt: string | null;
  platform?: string | null;
  /** Where a docs subject lives: its file type decides how its declared status is read (doc-status.ts). */
  sourceUrl?: string | null;
}

export interface SetCandidate {
  id: string;
  title: string;
  summary: string;
  similarity: number;
  platform?: string | null;
  decidedAt: string | null;
  status?: string | null;
}

export interface SetVerdict {
  /** The edge to write, or null when the model gave this candidate no relationship. */
  relation: string | null;
  confidence: number;
  reason?: string;
  evidence?: { new_quote: string; existing_quote: string };
  /** The model answered for this candidate and the contract refused the entry, so `relation` is null for want of a readable verdict. */
  discarded?: true;
}

export type SetOutcome =
  /** `cuts`: what the prompt left out of the change and of each candidate at the window the call was built for. */
  /** `unattributed`: entries in the answer that name no candidate, so no verdict could hold them. */
  | { ok: true; verdicts: SetVerdict[]; cuts?: PromptCuts; unattributed?: number }
  | { ok: false; reason: ClassifierFailureReason; failure?: LlmFailure };

type Call = typeof callChatDetailed;

/** The `similar` array from the model's answer, or null when there is none to read. */
export function similarEntries(text: string): unknown[] | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (typeof obj !== 'object' || obj === null) return null;
  const record = obj as Record<string, unknown>;
  const rel = record['relationships'];
  const similar = typeof rel === 'object' && rel !== null ? (rel as Record<string, unknown>)['similar'] : record['similar'];
  return Array.isArray(similar) ? similar : null;
}

/** 1-based ordinal as printed in the prompt, as a number or a digit string; anything else is null. */
export function ordinal(value: unknown, count: number): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= count ? n : null;
}

export async function classifyCandidateSet(subject: SetSubject, candidates: readonly SetCandidate[], call: Call = callChatDetailed): Promise<SetOutcome> {
  if (!candidates.length) return { ok: true, verdicts: [] };
  const maxTokens = v1MaxTokens(candidates.length);
  // The last prompt built is the one the answering model read (a fallback model may build its own).
  let cuts: PromptCuts | undefined;
  const result = await call(
    buildV1SystemPrompt(),
    (windowTokens: number) => {
      cuts = v1PromptCuts(subject, candidates, windowTokens, maxTokens);
      return buildV1UserPrompt(subject, candidates, windowTokens, maxTokens);
    },
    { temperature: DETERMINISTIC_TEMPERATURE, maxTokens },
  );
  if (!result.ok) return { ok: false, reason: failureReason(result.failure), failure: result.failure };
  const entries = similarEntries(result.text);
  if (entries === null) return { ok: false, reason: 'classifier_unparseable' };

  const verdicts: SetVerdict[] = candidates.map((c) => ({ relation: null, confidence: c.similarity }));
  // The first entry for a ref wins. What it said, as a key, so a later entry for the same ref can be compared to it.
  const firstSaid = new Map<number, string>();
  let unattributed = 0;
  const newSide = { id: NEW_DECISION_REF, decidedAt: subject.decidedAt, author: null };
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) { unattributed++; continue; }
    const ref = ordinal((entry as Record<string, unknown>)['decision_ref'], candidates.length);
    if (ref === null) { unattributed++; continue; }
    // The shared schema asks for "reasons": [...]; the contract parser reads one "reason" string.
    const raw = entry as Record<string, unknown>;
    const reasons = Array.isArray(raw['reasons']) ? raw['reasons'].filter((r): r is string => typeof r === 'string') : [];
    const item = parseRelationshipItem(JSON.stringify(raw['reason'] === undefined && reasons.length ? { ...raw, reason: reasons.join('; ') } : raw), 'v1Candidate');
    const c = candidates[ref - 1]!;
    const resolved = item === null ? null : resolveSimilarItem(item, newSide, { id: c.id, decidedAt: c.decidedAt, author: null, status: c.status ?? null });
    const said = item === null ? 'discarded' : resolved?.type ?? 'none';
    // A later entry that says the same thing loses nothing. One that says something else (an
    // incompatible after a relates) is an answer the check did not use, so it is counted, not dropped.
    if (firstSaid.has(ref)) {
      if (firstSaid.get(ref) !== said) unattributed++;
      continue;
    }
    firstSaid.set(ref, said);
    if (item === null) {
      verdicts[ref - 1] = { ...verdicts[ref - 1]!, discarded: true };
      continue;
    }
    if (resolved === null) continue;
    verdicts[ref - 1] = { relation: resolved.type, confidence: resolved.confidence, ...(resolved.reason ? { reason: resolved.reason } : {}), ...(item.evidence ? { evidence: item.evidence } : {}) };
  }
  return { ok: true, verdicts, unattributed, ...(cuts ? { cuts } : {}) };
}
