/**
 * The few decisions one change is compared with. Pure: the vectors come from the caller.
 *
 * Only rows that can state a choice are candidates; a plain fix, tidy-up or bump decides nothing. They are ranked by rare
 * words shared with the change (BM25) and, when the caller has vectors, by closeness of meaning, and the two
 * ranks are fused. A ticket the change names by key goes first.
 */
import { reciprocalRankFusion } from '../hybrid-rank.js';
import { tokenize } from '../lexical-terms.js';
import { changedLines } from '../rule-subject.js';
import type { DatedDecision } from './as-of-decisions.js';

export const CHOSEN = 8;
/** A change names many tickets; only the first few are given a place without being ranked. */
const NAMED_PLACES = 3;

/** Commits that decide nothing by themselves: repairs, tidying, merges and version bumps. A `ci:` or `docs:` commit can. */
const PLAIN = /^(merge (pull request|branch|remote)|(test|style|refactor|perf|fix)(\([^)]*\))?!?:|fix(es|ed)?\b|bump |chore\(deps[^)]*\)|chore(\([^)]*\))?!?: (update|bump|refresh|renew)\b)/i;
const STATES =
  /\b(decided|decision|must|never|always|only|instead of|rather than|no longer|replaces?|retires?|supersedes?|drops?|switch(es|ed)? (to|from|off|on)|requires?|enforces?|refuses?|forbids?|default(s|ed)? (to|off|on)|(off|on) by default|we (will|use|chose))\b|\buse\b[^.]{0,60}\bnot\b|\$\d|\b\d+[- ](days?|seconds?|minutes?|hours?|people|users?|seats?|replicas)\b/i;

export function statesChoice(d: Pick<DatedDecision, 'title' | 'summary' | 'platform' | 'ratifiedAt'>): boolean {
  if (d.ratifiedAt || d.platform === 'docs') return true;
  if (d.platform === 'git' || d.platform === 'github' || d.platform === 'gitlab') {
    return !PLAIN.test(d.title) || STATES.test(d.title);
  }
  return STATES.test(`${d.title}\n${d.summary.slice(0, 600)}`);
}

export interface Change {
  title: string;
  body: string;
  pieces: readonly string[];
  /** Vectors of the change, the first of its title and description. */
  queries?: readonly Float32Array[];
}

interface Doc {
  tf: Map<string, number>;
  length: number;
}
export type DocCache = Map<string, Doc>;

function docOf(d: DatedDecision, cache: DocCache): Doc {
  let doc = cache.get(d.id);
  if (!doc) {
    const terms = tokenize(`${d.title}\n${d.title}\n${d.title}\n${d.summary.slice(0, 2000)}`);
    const tf = new Map<string, number>();
    for (const t of terms) tf.set(t, (tf.get(t) ?? 0) + 1);
    cache.set(d.id, (doc = { tf, length: terms.length }));
  }
  return doc;
}

function changeTerms(change: Change): Map<string, number> {
  const weights = new Map<string, number>();
  const add = (text: string, weight: number) => {
    for (const t of tokenize(text)) weights.set(t, Math.max(weights.get(t) ?? 0, weight));
  };
  for (const piece of change.pieces) {
    const lines = changedLines(piece);
    add(lines.map((l) => `${l.path} ${l.text}`).join('\n').slice(0, 20_000), 0.3);
  }
  add(change.body.slice(0, 2000), 1);
  add(change.title, 3);
  return weights;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const ranked = (scores: Array<[string, number]>) => scores.sort((a, b) => b[1] - a[1] || byText(a[0], b[0])).map(([id]) => id);

function lexicalOrder(rows: readonly DatedDecision[], change: Change, cache: DocCache): string[] {
  const docs = rows.map((r) => docOf(r, cache));
  const wanted = changeTerms(change);
  const df = new Map<string, number>();
  for (const doc of docs) for (const t of doc.tf.keys()) if (wanted.has(t)) df.set(t, (df.get(t) ?? 0) + 1);
  const n = rows.length;
  const average = docs.reduce((s, d) => s + d.length, 0) / Math.max(1, n);
  const scores: Array<[string, number]> = [];
  for (const [i, doc] of docs.entries()) {
    let score = 0;
    for (const [term, weight] of wanted) {
      const f = doc.tf.get(term);
      if (!f) continue;
      const seen = df.get(term)!;
      score += weight * Math.log(1 + (n - seen + 0.5) / (seen + 0.5)) * ((f * 2.2) / (f + 1.2 * (0.25 + (0.75 * doc.length) / average)));
    }
    if (score > 0) scores.push([rows[i]!.id, score]);
  }
  return ranked(scores);
}

function denseOrder(rows: readonly DatedDecision[], queries: readonly Float32Array[], vectors: ReadonlyMap<string, Float32Array>): string[] {
  const scores: Array<[string, number]> = [];
  for (const r of rows) {
    const v = vectors.get(r.id);
    if (!v) continue;
    // Both sides are unit length, so the dot product is the cosine.
    let best = -Infinity;
    for (const q of queries) {
      let dot = 0;
      for (let i = 0; i < v.length; i++) dot += v[i]! * q[i]!;
      if (dot > best) best = dot;
    }
    scores.push([r.id, best]);
  }
  return ranked(scores);
}

const KEY = /\b[A-Z][A-Z0-9]+-\d+\b/g;

export function chooser(rows: readonly DatedDecision[], vectors?: ReadonlyMap<string, Float32Array>, cache: DocCache = new Map()) {
  return {
    pick(change: Change): DatedDecision[] {
      const candidates = rows.filter(statesChoice);
      const lists = [{ ids: lexicalOrder(candidates, change, cache), weight: 1 }];
      const queries = change.queries ?? [];
      if (vectors && queries.length) {
        lists.push({ ids: denseOrder(candidates, queries.slice(0, 1), vectors), weight: 1 });
        if (queries.length > 1) lists.push({ ids: denseOrder(candidates, queries.slice(1), vectors), weight: 0.5 });
      }
      const keys = [...new Set(`${change.title}\n${change.body}`.match(KEY) ?? [])];
      const named = keys.flatMap((k) => candidates.filter((c) => new RegExp(`/(issue|issues|browse)/${k}(\\b|/)`).test(c.sourceUrl ?? '')).map((c) => c.id));
      const byId = new Map(candidates.map((c) => [c.id, c]));
      const order = [...new Set([...named.slice(0, NAMED_PLACES), ...reciprocalRankFusion(lists)])];
      return order.slice(0, CHOSEN).map((id) => byId.get(id)!);
    },
  };
}
