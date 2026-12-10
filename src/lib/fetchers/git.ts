import { GitFetcher } from '@aligndottech/connector-core';
import type { EnvironmentConfig } from '../config.js';
import { dropCommitsOfStoredPrs } from '../first-run-pr-import.js';
import { buildCommitUrl, formatCommitAsText, getCommitHistoryDetailed, getRemoteUrl, type GitCommit } from '../git.js';
import { createLocalDb } from '../local-db.js';
import type { PersonalImportItem } from '../personal-import.js';
import { repoFromRemoteUrl } from '../repo-identity.js';
import { MECHANICAL_SUBJECT_PREFIXES } from '../commit-shape.js';
import type { CaptureFetchReport, CaptureFetchResult, CaptureSkip } from './capture.js';

/**
 * Git's two drop reasons, kept apart. A commit whose SUBJECT is mechanical
 * (isDecisionCommit: a prefix from MECHANICAL_SUBJECT_PREFIXES, or too short) never
 * reaches the rationale gate at all, so folding it into "stated no reason" overstates
 * what that gate did (Copilot review, PR #223). `scanned - kept - rejectedByRationale`
 * is exactly the subject-shape count, because getCommitHistoryDetailed counts every
 * scanned commit into one of those three buckets and nothing else.
 */
export function gitCaptureSkips(counts: { scanned: number; kept: number; rejectedByRationale: number; droppedByCap?: number; mergeDuplicates?: number }): CaptureSkip[] {
  const capped = counts.droppedByCap ?? 0;
  const merges = counts.mergeDuplicates ?? 0;
  const mechanical = counts.scanned - counts.kept - counts.rejectedByRationale - capped - merges;
  return [
    ...(capped > 0
      ? [{ count: capped, detail: 'older commits that state a reason, not imported (a first import keeps the newest; `align connect git --limit` reads further)' }]
      : []),
    ...(merges > 0
      ? [{ count: merges, detail: 'skipped: merge commits that only repeat a commit imported beside them' }]
      : []),
    ...(counts.rejectedByRationale > 0
      ? [{ count: counts.rejectedByRationale, detail: 'skipped: commit message states no reason beyond the subject' }]
      : []),
    ...(mechanical > 0
      ? [{
          count: mechanical,
          // The list is the one the predicate is built from, so the line cannot name a
          // different set than the one that did the rejecting.
          detail: `skipped as housekeeping: mechanical or too-short subject (${MECHANICAL_SUBJECT_PREFIXES.join(', ')}; also version bumps and releases)`,
        }]
      : []),
  ];
}

/**
 * The whole git report, one writer for `align setup` and `align connect git`. `--limit`
 * bounds what `git log` SCANS, not what comes back, so the cap is echoed only when the
 * scan reached it: on a 40-commit repo "12 commits of up to 500 requested" would be
 * printed on every run and says nothing, while on a 2,000-commit repo it is the one
 * line that tells the user a bigger --limit reaches further back.
 */
export function gitCaptureReport(counts: {
  scanned: number; kept: number; rejectedByRationale: number; limit: number; droppedByCap?: number; mergeDuplicates?: number;
}): CaptureFetchReport {
  return {
    scanned: counts.scanned,
    // L3: a scan that stopped short of its bound read the whole window; one that hit it did not.
    complete: counts.scanned < counts.limit,
    ...(counts.scanned >= counts.limit ? { requested: counts.limit } : {}),
    skips: gitCaptureSkips(counts),
  };
}

/** Read-only local-git import. The canonical GitFetcher in connector-core is
 *  pure; the CLI injects the actual git I/O (log/remote) here. */
export async function fetchGitItems(opts: { limit: number; since?: string; keep?: number }): Promise<CaptureFetchResult> {
  // Read ONCE and hand the commits to the pure GitFetcher, rather than letting it call
  // git again: two reads of a moving history are two different answers, and the scanned
  // and rejected counts have to describe the same read the items came from.
  const { commits, scanned, rejectedByRationale, droppedByCap, mergeDuplicates } = await getCommitHistoryDetailed({ limit: opts.limit, ...(opts.since !== undefined ? { from: opts.since } : {}), ...(opts.keep !== undefined ? { keep: opts.keep } : {}) });
  const items = await new GitFetcher({ getCommitHistory: async () => commits, getRemoteUrl })
    .fetch({ token: '', limit: opts.limit });
  return {
    items,
    report: gitCaptureReport({ scanned, kept: commits.length, rejectedByRationale, limit: opts.limit, droppedByCap, mergeDuplicates }),
  };
}

/**
 * The items a git import stores, one per commit. On a local graph a commit that is the squash of a PR already stored is
 * left out, so a refresh does not bring back a commit the first run replaced with its PR. One writer for
 * `align connect git` and the background refresh, so the two cannot store the same commit differently.
 */
export function gitImportItems(commits: GitCommit[], remoteUrl: string | null, env: EnvironmentConfig): { items: PersonalImportItem[]; coveredByPr: number } {
  let commitsToImport = commits;
  let coveredByPr = 0;
  if (env.mode === 'local-embedded' && env.localDbPath && (remoteUrl ?? '').includes('github.com')) {
    const repo = repoFromRemoteUrl(remoteUrl)?.replace(/^github\.com\//, '');
    if (repo) {
      const db = createLocalDb(env.localDbPath);
      try {
        ({ items: commitsToImport, covered: coveredByPr } = dropCommitsOfStoredPrs(commits, db.listDecisions().filter((d) => d.platform === 'github').map((d) => d.sourceUrl ?? ''), repo));
      } finally { db.close(); }
    }
  }
  const items = commitsToImport.map((c) => {
    const url = buildCommitUrl(remoteUrl, c.sha);
    return {
      source_url: url,
      platform: 'git',
      raw_text: formatCommitAsText(c, url),
      title: c.subject,
      // The commit's own date (`%aI`, strict ISO-8601) becomes decided_at at
      // ingest. Absent rather than a fabricated now when git gave none.
      ...(c.date ? { created_at: c.date } : {}),
    };
  });
  return { items, coveredByPr };
}
