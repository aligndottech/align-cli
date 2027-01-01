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
 *  - a commit or a repo document is dated by when it reached the default branch, never by the date written in
 *    it. What is known is a day it was there by, so it counts from that day. One that cannot be shown to be
 *    there, or one section of a file, whose own arrival is not known: out.
 *  - an agent's claim counts from when a person ratified it.
 *  - replaced by a decision that could have stood before the merge (its earliest possible date, or no known
 *    date): out. Replaced later: in.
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
   * For each cited source outside `prs`, by `sourceKey`: when a PR merged, or a time by which a commit or file was
   * on the default branch. Null if it never got there (a proposal), absent if that could not be shown.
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

/** A whole file. With a `#section` the file's own arrival says nothing about when the section was added. */
const DOC_URL = /^https?:\/\/github\.com\/[^/]+\/[^/]+\/blob\/[^#?]+$/i;

/** Does this decision live in a code repository, on any host? Then only reaching the default branch dates it. */
const IN_REPO_URL = /\/(?:pull|pull-requests|pullrequest|merge_requests|commit|commits|blob)\//i;
const livesInRepo = (d: Pick<PastDecision, 'sourceUrl' | 'platform'>): boolean =>
  d.platform === 'docs' || d.platform === 'git' || IN_REPO_URL.test(d.sourceUrl ?? '');

/** The key a decision's place on the default branch is looked up by, or null when there is none to look up. */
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

/** Could `at` have been before `merged`? The doubtful cases `before` calls no are a yes here. */
function maybeBefore(at: string, merged: string): boolean {
  const day = new Date(Date.parse(merged)).toISOString().slice(0, 10);
  return DATE_ONLY.test(at) ? at.slice(0, 10) <= day : Date.parse(at) <= Date.parse(merged);
}

const later = (a: string, b: string) => (Date.parse(b) > Date.parse(a) ? b : a);

/**
 * The date each decision counts from, and the earliest it can have stood (what it replaced may be gone from then).
 * `never`: a proposal that did not happen. `unknown`: no usable date.
 */
type Effective = { at: string; from: string } | 'never' | 'unknown';

function effectiveDates(ctx: AsOfContext): Map<string, Effective> {
  const known = new Map<string, string | null>(ctx.landed);
  const merges = new Set<string>();
  for (const pr of [...ctx.prs].sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt))) {
    const key = prUrlKey(pr.url);
    if (key) known.set(key, pr.mergedAt);
    // Oldest last, so a commit carried by two PRs is dated by the first of them.
    for (const sha of pr.commitShas) {
      known.set(`commit:${sha.toLowerCase()}`, pr.mergedAt);
      merges.add(`commit:${sha.toLowerCase()}`);
    }
  }
  return new Map([...(ctx.superseders ?? []), ...ctx.decisions].map((d): [string, Effective] => {
    const key = sourceKey(d);
    let landed: string | undefined;
    if (!key && livesInRepo(d)) return [d.id, 'unknown'];
    if (key) {
      const at = known.get(key);
      if (at === null) return [d.id, 'never'];
      if (at === undefined) return [d.id, 'unknown'];
      landed = at;
    }
    if (!d.decidedAt || Number.isNaN(Date.parse(d.decidedAt))) return [d.id, 'unknown'];
    let at = landed ? later(d.decidedAt, landed) : d.decidedAt;
    // A merge is an exact time. Anything else in a repo may have been there since the day it was written.
    const from = key && (merges.has(key) || prUrlKey(d.sourceUrl)) ? at : d.decidedAt;
    if (d.deciderKind === 'agent' && d.ratifiedAt) at = later(at, d.ratifiedAt);
    return [d.id, { at, from }];
  }));
}

/** How many decisions are never used because nothing shows when they were made or reached the default branch. */
export function undatedCount(ctx: AsOfContext): number {
  const dates = effectiveDates(ctx);
  return ctx.decisions.filter((d) => dates.get(d.id) === 'unknown').length;
}

const sameText = (d: PastDecision) => `${d.title}\n${d.summary}`.toLowerCase().replace(/\s+/g, ' ');

export function decisionsAsOf(pr: PastPr, ctx: AsOfContext): DatedDecision[] {
  const dates = effectiveDates(ctx);
  const replaced = new Set<string>();
  for (const { sourceId, targetId } of ctx.supersessions) {
    const by = dates.get(sourceId);
    // A link from a decision that is not there (deleted, or marked not a decision) replaces nothing.
    if (by === 'unknown' || (by !== undefined && by !== 'never' && maybeBefore(by.from, pr.mergedAt))) replaced.add(targetId);
  }
  const kept = ctx.decisions.flatMap((d): DatedDecision[] => {
    const e = dates.get(d.id);
    if (e === undefined || e === 'never' || e === 'unknown' || !before(e.at, pr.mergedAt)) return [];
    if (replaced.has(d.id)) return [];
    if (d.deciderKind === 'agent' && !d.ratifiedAt) return [];
    if (docStanding(d.platform, d.summary, d.sourceUrl) !== 'standing') return [];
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
