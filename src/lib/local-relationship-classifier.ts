// Stage 2 of local relationship detection: type a candidate edge (found cheaply
// via embeddings) using an LLM with the user's OWN key. Embedding similarity says
// two decisions are related; only an LLM reading both can say HOW (the taxonomy).
// Uses the shared provider-agnostic resolver in local-llm.ts (any provider).
//
// When classification cannot happen this reports WHY. It previously
// returned a bare null for all three causes, and the caller - unable to tell them
// apart, or apart from "classified, no conflict" - reported `aligned`.

import {
  DECISION_RELATIONSHIPS,
  type DecisionRelationship,
  DETERMINISTIC_TEMPERATURE,
  isDecisionRelationship,
} from '@aligndottech/connector-core';

import {
  callChatDetailed,
  CLASSIFIER_MAX_TOKENS,
  hasConfiguredProvider,
  type LlmFailure,
  resolveMaxTokens,
} from './local-llm.js';
import { charsForTokens, estimateTokens } from './token-estimate.js';

// The canonical decision-graph vocabulary is the single source of truth
// (connector-core). The local classifier must only emit types the graph accepts,
// or a local edge is invalid on personal->org sync. Re-exported for callers/tests.
export const RELATIONSHIP_TYPES = DECISION_RELATIONSHIPS;

export type RelationshipType = DecisionRelationship;

export interface ClassifiedRelationship {
  type: RelationshipType;
  confidence: number;
  reason?: string;
  /** v1 only: the quotes the model gave for the verdict. v0 has none. */
  evidence?: { new_quote: string; existing_quote: string };
}

/**
 * Why a candidate edge could not be typed. This enum stays coarse on purpose: since
 * `callChat` CAN tell a timeout from a 429 from an empty body, but the finer
 * detail travels on the outcome's `failure` (provider, model, detail) rather than by adding
 * a reason per failure mode, so presenters name the model without this union growing
 * a member every time a provider invents a new way to fail.
 */
export type ClassifierFailureReason =
  /** Nothing to call: no provider key in the environment, no local Ollama. */
  | 'no_llm_key'
  /** A provider IS configured and the call did not come back usable. */
  | 'classifier_error'
  /** The model replied, but with no JSON or a type outside the canonical vocabulary. */
  | 'classifier_unparseable'
  /**
   * Ollama is running, but every installed model is outside the vetted set.
   * Distinct from `no_llm_key` because the remedy is the opposite: this user already has
   * a local provider, and telling them to run one reads as nonsense.
   */
  | 'unvetted_local_model';

export type ClassificationOutcome =
  | { ok: true; relationship: ClassifiedRelationship }
  /**
   * `failure` carries WHICH provider and model failed, when one did. It is on the
   * value rather than on a module getter so a presenter reads the diagnosis for the
   * candidate it actually asked about - the reason `align check` could previously
   * report classifier_error with no remedy attached.
   */
  | {
    ok: false; reason: ClassifierFailureReason; failure?: LlmFailure;
    /** The judge DID answer for this candidate, and the contract refused its entry (ALI-2464): set aside, not unrun. */
    discarded?: true;
  };

interface DecisionLite {
  title: string;
  summary: string;
}

const SYSTEM_PROMPT =
  "You classify how decision B relates to decision A in a software team's decision graph. " +
  `Respond ONLY with compact JSON: {"type": one of [${RELATIONSHIP_TYPES.join(', ')}], "confidence": number 0-1, "reason": short string}. ` +
  'Use "conflicts_with" or "contradicts" ONLY when B genuinely opposes A - high textual similarity alone is NOT a conflict ' +
  '(two decisions about the same topic often agree). Use "supersedes" when B replaces A, "relates" when merely related.';

/** The v0 system prompt, exported only so its bytes can be pinned (src/detector/__tests__/v0-prompt-bytes.test.ts). */
export const V0_SYSTEM_PROMPT = SYSTEM_PROMPT;

/**
 * Neither side was capped here - the asymmetry
 * lived one layer up, at the call site (see local-gateway-client.ts).
 * Both decisions get an equal share of the same budget, using the same estimator as
 * local-llm.ts's synthesis prompt. Exported so its cutting behaviour is pinned directly,
 * the same way the synthesis builder is.
 *
 * `outputTokens` is the CALLER'S ACTUAL resolved budget (post ALIGN_CLASSIFIER_MAX_TOKENS),
 * not the CLASSIFIER_MAX_TOKENS default - see buildUserPrompt's twin in local-llm.ts for why
 * reserving the default while the real request sends an override defeats the cap (found in
 * fresh-context review).
 *
 * The reserve also covers the "Decision A: <title>. " / "Decision B: <title>. " label wrapped
 * around each side, not just the system prompt and output budget (Copilot review, PR #258).
 * Titles are never cut, so a long enough title can otherwise exceed its side's share on its
 * own, before any summary is even considered.
 */
export function buildUserPrompt(a: DecisionLite, b: DecisionLite, windowTokens: number, outputTokens: number): string {
  const labelTokens = estimateTokens(`Decision A: ${a.title}. `) + estimateTokens(`\n\nDecision B: ${b.title}. `);
  const reserveTokens = estimateTokens(SYSTEM_PROMPT) + outputTokens + labelTokens;
  const budgetTokens = Math.max(0, windowTokens - reserveTokens);
  const perSideChars = charsForTokens(Math.floor(budgetTokens / 2));
  const cut = (d: DecisionLite) => (d.summary.length > perSideChars ? d.summary.slice(0, perSideChars) : d.summary);
  return `Decision A: ${a.title}. ${cut(a)}\n\nDecision B: ${b.title}. ${cut(b)}`;
}

/**
 * Design constraint for any future multi-model adjudication here: if two
 * models ever judge one question (a conflict verdict plus a second opinion, a jury),
 * the pair must span model FAMILIES. A family's leniency is systematic, so same-family
 * agreement is one opinion counted twice, not independent confirmation. Today exactly
 * one model answers, so there is nothing to enforce - this note is the requirement.
 */
export async function classifyRelationship(
  subject: DecisionLite,
  candidate: DecisionLite,
): Promise<ClassificationOutcome> {
  // Pin the shared deterministic temperature so the same decision
  // pair types the same way every run - offline relationship detection must be
  // deterministic, and the value is the one both paths share (connector-core).
  //
  // Resolved ONCE, then threaded into both the reserve calculation and the actual request -
  // see buildUserPrompt's docstring for why using the default in one place and this in the
  // other lets an override push the request over the window it was built against.
  const maxTokens = resolveMaxTokens('ALIGN_CLASSIFIER_MAX_TOKENS', CLASSIFIER_MAX_TOKENS);
  const result = await callChatDetailed(
    SYSTEM_PROMPT,
    (windowTokens: number) => buildUserPrompt(subject, candidate, windowTokens, maxTokens),
    { temperature: DETERMINISTIC_TEMPERATURE, maxTokens },
  );
  if (!result.ok) {
    // Each mapping below reads the failure the call RETURNED, so it describes this
    // candidate's attempt and nothing else. `hasConfiguredProvider()` is still the
    // tiebreak for no_provider, because it is env-only and so is the only thing that
    // can tell "keys exist but every one was rejected" from "nothing is configured".
    return { ok: false, reason: failureReason(result.failure), failure: result.failure };
  }
  const relationship = parseRelationship(result.text);
  return relationship ? { ok: true, relationship } : { ok: false, reason: 'classifier_unparseable' };
}

/** A failed call's reason, read from the failure it returned. Shared by the v0 and v1 classifiers. */
export function failureReason(failure: LlmFailure): ClassifierFailureReason {
  return failure.kind === 'unrecognised_local_models' ? 'unvetted_local_model'
    : failure.kind === 'provider_stopped' ? 'classifier_error'
      : hasConfiguredProvider() ? 'classifier_error' : 'no_llm_key';
}

function parseRelationship(text: string): ClassifiedRelationship | null {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const obj = JSON.parse(match[0]) as { type?: unknown; confidence?: unknown; reason?: unknown };
    // Drop anything outside the canonical vocabulary (the graph would reject it).
    if (!isDecisionRelationship(obj.type)) return null;
    const confidence = typeof obj.confidence === 'number' ? Math.max(0, Math.min(1, obj.confidence)) : 0.5;
    const result: ClassifiedRelationship = { type: obj.type, confidence };
    if (typeof obj.reason === 'string' && obj.reason.trim()) result.reason = obj.reason.trim();
    return result;
  } catch {
    return null;
  }
}

