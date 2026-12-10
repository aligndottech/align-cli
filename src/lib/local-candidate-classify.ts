import { createConfigStore } from './config.js';
/**
 * Type a set of candidate edges with whichever local detector ALIGN_DETECTOR selects.
 *
 * v0 (ALIGN_DETECTOR=v0): the pairwise classifier, one call per candidate, stopping after a
 * provider stop - moved here verbatim from `checkAlignment` and `linkPass` so both
 * callers share it.
 * v1 (the default): one call over the whole set (local-set-classifier.ts). A candidate v1 judged as having no
 * relationship comes back typed `relates` at its similarity, exactly what a judged, unrelated
 * pair reads as to every caller today; a whole-call failure is reported on every candidate, and an
 * entry the contract refused is a `classifier_unparseable` failure on its own candidate.
 *
 * `order` picks which side is A in v0's "how does B relate to A" prompt. Every caller now passes
 * 'candidate-first' (the recorded decision is A, the proposed change or new capture is B), so
 * `supersedes` always means the new side replaces the recorded one. v1 always puts the
 * new/proposed side as the NEW DECISION.
 */
import type { PromptCuts } from '../detector/relationship-prompt.js';
import { type DetectorVersion, resolveDetectorVersion } from '../detector/detector-version.js';
import { defaultDetectorForLocalModel } from '../detector/local-model-default.js';
import { hasConfiguredProvider, probeOllama } from './local-llm.js';
import { type ClassificationOutcome, classifyRelationship, type RelationshipType } from './local-relationship-classifier.js';
import { classifyCandidateSet, type SetCandidate, type SetSubject } from './local-set-classifier.js';
import { retiringRelationFor } from './doc-status.js';

// One local probe per process: the model on disk does not change mid-run, and every classification calls this.
let localModelProbe: Promise<string | null> | undefined;

/**
 * The detector for this call. An explicit choice (ALIGN_DETECTOR or `align config detector`) always wins. With
 * none, v1 is the default, except on a LOCAL route (no hosted key) where only a model that passed the
 * preregistered rule runs it and anything else runs v0 (detector/local-model-default.ts).
 */
async function chooseDetectorVersion(): Promise<DetectorVersion> {
  const store = createConfigStore();
  const explicit = (process.env['ALIGN_DETECTOR'] ?? '').trim() !== '' || store.getDetector() !== undefined;
  const version = resolveDetectorVersion(process.env, store.getDetector());
  if (explicit || version !== 'v1' || hasConfiguredProvider()) return version;
  localModelProbe ??= probeOllama();
  return defaultDetectorForLocalModel(await localModelProbe);
}

export interface CandidateClassification {
  version: DetectorVersion;
  outcomes: ClassificationOutcome[];
  /** v1 only: what its prompt left out for lack of window (#719). */
  cuts?: PromptCuts;
  /** v1 only: answer entries that named no candidate, so no outcome below holds them. */
  unattributed?: number;
}

/**
 * The verdicts, with a draft's (or any doc not standing's) supersedes written as conflicts_with: a person's work in
 * progress never retires a decision (doc-status.ts). Every caller passes the new side as `subject`.
 */
export async function classifyCandidates(
  subject: SetSubject,
  candidates: readonly SetCandidate[],
  order: 'subject-first' | 'candidate-first',
  deps: { pair?: typeof classifyRelationship; set?: typeof classifyCandidateSet } = {},
): Promise<CandidateClassification> {
  const out = await classifyUnchecked(subject, candidates, order, deps);
  return {
    ...out,
    outcomes: out.outcomes.map((o) => (o.ok
      ? { ...o, relationship: { ...o.relationship, type: retiringRelationFor(subject, o.relationship.type) as RelationshipType } }
      : o)),
  };
}

async function classifyUnchecked(
  subject: SetSubject,
  candidates: readonly SetCandidate[],
  order: 'subject-first' | 'candidate-first',
  deps: { pair?: typeof classifyRelationship; set?: typeof classifyCandidateSet },
): Promise<CandidateClassification> {
  const version = await chooseDetectorVersion();
  if (version === 'v1') {
    if (!candidates.length) return { version, outcomes: [] };
    const result = await (deps.set ?? classifyCandidateSet)(subject, candidates);
    if (!result.ok) {
      const failed: ClassificationOutcome = { ok: false, reason: result.reason, ...(result.failure ? { failure: result.failure } : {}) };
      return { version, outcomes: candidates.map(() => failed) };
    }
    return {
      version,
      ...(result.cuts ? { cuts: result.cuts } : {}),
      ...(result.unattributed ? { unattributed: result.unattributed } : {}),
      // A discarded entry is a failure, not `relates`: reading it as "judged, unrelated" is how an
      // `incompatible` without evidence turned into a clean pass.
      outcomes: result.verdicts.map((v): ClassificationOutcome => v.discarded
        ? { ok: false, reason: 'classifier_unparseable', discarded: true }
        : {
          ok: true,
          relationship: { type: (v.relation ?? 'relates') as RelationshipType, confidence: v.confidence, ...(v.reason ? { reason: v.reason } : {}), ...(v.evidence ? { evidence: v.evidence } : {}) },
        }),
    };
  }
  const pair = deps.pair ?? classifyRelationship;
  const outcomes: ClassificationOutcome[] = [];
  let chainStopped = false;
  for (const c of candidates) {
    // A recorded chain stop is a property of the PROVIDER, not of this candidate, so
    // asking again per candidate repeats one doomed call N times.
    const lite = { title: c.title, summary: c.summary };
    const outcome: ClassificationOutcome = chainStopped
      ? { ok: false, reason: 'classifier_error' }
      : await (order === 'subject-first' ? pair({ title: subject.title, summary: subject.summary }, lite) : pair(lite, { title: subject.title, summary: subject.summary }));
    if (!outcome.ok && outcome.failure?.kind === 'provider_stopped') chainStopped = true;
    outcomes.push(outcome);
  }
  return { version, outcomes };
}
