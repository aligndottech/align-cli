/**
 * Does the change itself say it replaces this decision? Then going against it is the point, not a finding.
 * Decided from the change's own words, and narrowly, since a wrong yes hides a finding from the count: it must say
 * replace or supersede, and either name the decision's ticket or say the new choice was itself decided.
 */
import { subjectTerms } from '../rule-subject.js';

const REPLACES = /\b(replac\w+|supersed\w+)\b/i;
const DENIED = /\b(not|never|n't|without)\s+(\w+\s+)?(replac|supersed)/i;
/** The new choice is one somebody made: removing or ignoring a decision is not replacing it. */
const NEW_CHOICE = /\b(decided|decision|ratified)\b/i;

export function saysItReplaces(pr: { title: string; body?: string }, d: { title: string; sourceUrl: string | null }): boolean {
  const key = /\/(?:issue|issues|browse)\/([A-Z][A-Z0-9]+-\d+)\b/.exec(d.sourceUrl ?? '')?.[1];
  const subject = subjectTerms(d.title);
  const shared = (sentence: string) => [...subjectTerms(sentence)].filter((t) => subject.has(t)).length;
  const names = (sentence: string) => key !== undefined && new RegExp(`\\b${key}\\b`).test(sentence);
  return [pr.title, ...(pr.body ?? '').split(/\n|(?<=[.!?])\s/)].some(
    (s, i) => REPLACES.test(s) && !DENIED.test(s) && (names(s) || (NEW_CHOICE.test(s) && shared(s) >= (i === 0 ? 2 : 3))),
  );
}
