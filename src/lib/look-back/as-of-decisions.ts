/**
 * The decisions that existed when a pull request merged. Pure, no I/O.
 *
 * A later decision reaching the judge accuses a team of going against something it had not decided yet,
 * so every rule here errs towards leaving a decision out:
 *  - no readable source date: out. The import time is never a stand-in.
 *  - a date at midnight UTC may be a date with no time, so its whole day must be before the merge day.
 *  - a decision taken from a pull request, or from one of its commits, is dated when that PR MERGED.
 *    Opened before and merged after is not a decision the team had made. Never merged: out. This also keeps
 *    a PR from being judged against its own description and commits.
 *  - a commit or a repo document is dated by when it reached the default branch, not when it was written.
 *    One that cannot be shown to be on it: out.
 *  - replaced by a decision dated before the merge (or on an unknown date): out. Replaced later: in.
 */
import { docStanding } from '../doc-status.js';

export interface PastPr {
  number: number;
  title: string;
  /** The description: read on this machine, never sent to the model. */
  body?: string;
  url: string;
  mergedAt: string;
  /** The PR's own commits and its merge commit. */
  commitShas: string[];
}

export interface PastDecision {
  id: string;
  title: string;
  summary: string;
  sourceUrl: string | null;
  platform: string;
  repo: string | null;
  decidedAt: string | null;
  deciderKind: string | null;
  ratifiedAt: string | null;
}

export interface AsOfContext {
  decisions: readonly PastDecision[];
  /** Every merged PR that was listed, the judged one included. */
  prs: readonly PastPr[];
  supersessions: ReadonlyArray<{ sourceId: string; targetId: string }>;
  /**
   * When each cited source outside `prs` reached the default branch, by `sourceKey`: an ISO date, null if it
   * never did (a proposal), absent if it could not be read.
   */
  landed: ReadonlyMap<string, string | null>;
  /** Decisions that are not candidates here but may have replaced one. */
  superseders?: readonly PastDecision[];
}

export type DatedDecision = PastDecision & {
  /** The date it counts from. */
  at: string;
};

const PR_URL = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/i;
const COMMIT_URL = /\/commit\/([0-9a-f]{40})(?![0-9a-f])/i;

/** One spelling per pull request, or null when the URL is not one. */
export function prUrlKey(url: string | null | undefined): string | null {
  const m = url ? PR_URL.exec(url) : null;
  return m ? `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}`.toLowerCase() : null;
}

const DOC_URL = /^https?:\/\/github\.com\/[^/]+\/[^/]+\/blob\/[^#?]+/i;

/**
 * The key a decision's source is dated by, or null when its own date is the only one there is (a ticket, a
 * thread). A PR, a commit or a repo file is dated by when it reached the default branch.
 */
export function sourceKey(d: Pick<PastDecision, 'sourceUrl' | 'platform'>): string | null {
  const pr = prUrlKey(d.sourceUrl);
  if (pr) return pr;
  const sha = COMMIT_URL.exec(d.sourceUrl ?? '')?.[1];
  if (sha) return `commit:${sha.toLowerCase()}`;
  const doc = d.platform === 'docs' ? DOC_URL.exec(d.sourceUrl ?? '')?.[0] : undefined;
  return doc ? `doc:${doc}` : null;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}(?:T00:00(?::00(?:\.0+)?)?(?:Z|\+00:00))?$/;

/** Was `at` certainly before `merged`? False for anything unreadable. */
function before(at: string, merged: string): boolean {
  const a = Date.parse(at);
  const m = Date.parse(merged);
  if (Number.isNaN(a) || Number.isNaN(m)) return false;
  if (DATE_ONLY.test(at)) return at.slice(0, 10) < new Date(m).toISOString().slice(0, 10);
  return a < m;
}

const later = (a: string, b: string) => (Date.parse(b) > Date.parse(a) ? b : a);

/** The date each decision counts from. `never`: a proposal that did not happen. `unknown`: no usable date. */
type Effective = { at: string } | 'never' | 'unknown';

function effectiveDates(ctx: AsOfContext): Map<string, Effective> {
  const known = new Map<string, string | null>(ctx.landed);
  for (const pr of [...ctx.prs].sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt))) {
    const key = prUrlKey(pr.url);
    if (key) known.set(key, pr.mergedAt);
    // Oldest last, so a commit carried by two PRs is dated by the first of them.
    for (const sha of pr.commitShas) known.set(`commit:${sha.toLowerCase()}`, pr.mergedAt);
  }
  return new Map([...(ctx.superseders ?? []), ...ctx.decisions].map((d): [string, Effective] => {
    const key = sourceKey(d);
    let landed: string | undefined;
    if (key) {
      const at = known.get(key);
      if (at === null) return [d.id, 'never'];
      if (at === undefined) return [d.id, 'unknown'];
      landed = at;
    }
    if (!d.decidedAt || Number.isNaN(Date.parse(d.decidedAt))) return [d.id, 'unknown'];
    return [d.id, { at: landed ? later(d.decidedAt, landed) : d.decidedAt }];
  }));
}

const sameText = (d: PastDecision) => `${d.title}\n${d.summary}`.toLowerCase().replace(/\s+/g, ' ');

export function decisionsAsOf(pr: PastPr, ctx: AsOfContext): DatedDecision[] {
  const dates = effectiveDates(ctx);
  const replaced = new Set<string>();
  for (const { sourceId, targetId } of ctx.supersessions) {
    const by = dates.get(sourceId);
    // A link from a decision that is not there (deleted, or marked not a decision) replaces nothing.
    if (by === 'unknown' || (by !== undefined && by !== 'never' && before(by.at, pr.mergedAt))) replaced.add(targetId);
  }
  const kept = ctx.decisions.flatMap((d): DatedDecision[] => {
    const e = dates.get(d.id);
    if (e === undefined || e === 'never' || e === 'unknown' || !before(e.at, pr.mergedAt)) return [];
    if (replaced.has(d.id)) return [];
    if (d.deciderKind === 'agent' && !d.ratifiedAt) return [];
    if (docStanding(d.platform, d.summary) !== 'standing') return [];
    return [{ ...d, at: e.at }];
  });
  // The same decision imported twice is one decision, dated from its earliest copy.
  const first = new Map<string, DatedDecision>();
  for (const d of kept) {
    const known = first.get(sameText(d));
    if (!known || Date.parse(d.at) < Date.parse(known.at)) first.set(sameText(d), d);
  }
  return [...first.values()];
}
