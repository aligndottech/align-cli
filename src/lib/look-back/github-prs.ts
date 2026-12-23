/** The GitHub reads `align look-back` needs. Every request is a GET to api.github.com: it cannot write. */

const API = 'https://api.github.com';
/** 100 per page: enough for any window on a busy repo, and a bound on a runaway loop. */
const MAX_PAGES = 30;
/** How far back on the default branch a commit is looked for. */
const MAX_COMMIT_PAGES = 50;

export interface ListedPr {
  number: number;
  title: string;
  body: string;
  url: string;
  mergedAt: string;
  mergeCommitSha: string | null;
}

interface PullRow {
  number: number;
  title: string;
  body?: string | null;
  html_url: string;
  merged_at: string | null;
  updated_at: string;
  merge_commit_sha: string | null;
  base: { ref: string };
}

class GitHubError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

interface CommitRow {
  sha: string;
  commit: { committer: { date: string } };
}

export function createPrReader(opts: { repo: string; token: string; fetchImpl?: typeof fetch }) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const get = async (path: string, accept = 'application/vnd.github+json'): Promise<Response> => {
    const res = await fetchImpl(`${API}${path}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${opts.token}`, Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'align-cli' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      throw new GitHubError(res.status, `GitHub answered ${res.status} for ${path.split('?')[0]}. The token needs read access to this repo (Pull requests: read, Contents: read).`);
    }
    return res;
  };
  const json = async <T>(path: string): Promise<T> => (await get(path)).json() as Promise<T>;

  let branchName: Promise<string> | undefined;
  const branch = () => (branchName ??= json<{ default_branch: string }>(`/repos/${opts.repo}`).then((r) => r.default_branch));
  const commitsPage = async (query: string, page: number) =>
    json<CommitRow[]>(`/repos/${opts.repo}/commits?sha=${encodeURIComponent(await branch())}&per_page=100&page=${page}${query}`);

  return {
    repo: opts.repo,
    defaultBranch: branch,

    /** The committer date of each wanted sha that is on the default branch. A sha not returned is not shown to be. */
    async landed(wanted: ReadonlySet<string>): Promise<Map<string, string>> {
      const found = new Map<string, string>();
      for (let page = 1; page <= MAX_COMMIT_PAGES && found.size < wanted.size; page++) {
        const rows = await commitsPage('', page);
        for (const r of rows) if (wanted.has(r.sha)) found.set(r.sha, r.commit.committer.date);
        if (rows.length < 100) break;
      }
      return found;
    },

    /** The oldest commit on the default branch that touched `path`, or null if none did. */
    async firstCommitOf(path: string): Promise<{ sha: string; date: string } | null> {
      let oldest: CommitRow | undefined;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const rows = await commitsPage(`&path=${encodeURIComponent(path)}`, page);
        oldest = rows[rows.length - 1] ?? oldest;
        if (rows.length < 100) break;
      }
      return oldest ? { sha: oldest.sha, date: oldest.commit.committer.date } : null;
    },

    /** The `limit` most recently merged PRs into the default branch, newest first. */
    async listMerged(limit: number): Promise<ListedPr[]> {
      const base = await branch();
      const found = new Map<number, ListedPr>();
      const newest = () => [...found.values()].sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt)).slice(0, limit);
      for (let page = 1; page <= MAX_PAGES; page++) {
        const rows = await json<PullRow[]>(
          `/repos/${opts.repo}/pulls?state=closed&base=${encodeURIComponent(base)}&sort=updated&direction=desc&per_page=100&page=${page}`,
        );
        for (const r of rows) {
          if (!r.merged_at || r.base.ref !== base) continue;
          found.set(r.number, { number: r.number, title: r.title, body: r.body ?? '', url: r.html_url, mergedAt: r.merged_at, mergeCommitSha: r.merge_commit_sha });
        }
        if (rows.length < 100) break;
        // The list is by last update, and a PR is updated no earlier than it merged: once a page's oldest
        // update is no later than the last PR kept, no later page can hold a newer merge.
        const top = newest();
        if (top.length === limit && Date.parse(rows[rows.length - 1]!.updated_at) <= Date.parse(top[limit - 1]!.mergedAt)) break;
      }
      return newest();
    },

    async commitShas(pr: { number: number; mergeCommitSha: string | null }): Promise<string[]> {
      // GitHub returns at most 250 commits for a PR.
      const shas: string[] = [];
      for (let page = 1; page <= 3; page++) {
        const rows = await json<Array<{ sha: string }>>(`/repos/${opts.repo}/pulls/${pr.number}/commits?per_page=100&page=${page}`);
        shas.push(...rows.map((r) => r.sha));
        if (rows.length < 100) break;
      }
      return pr.mergeCommitSha ? [...shas, pr.mergeCommitSha] : shas;
    },

    async diff(number: number): Promise<string> {
      return (await get(`/repos/${opts.repo}/pulls/${number}`, 'application/vnd.github.diff')).text();
    },

    /**
     * When the PR at this URL merged; null if it did not; undefined if this token cannot see it. Any other
     * failure throws: a rate limit read as "never merged" would change which decisions count.
     */
    async mergedAt(prUrl: string): Promise<string | null | undefined> {
      const m = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/i.exec(prUrl);
      if (!m) return undefined;
      try {
        return (await json<{ merged_at?: string | null }>(`/repos/${m[1]}/${m[2]}/pulls/${m[3]}`)).merged_at ?? null;
      } catch (err) {
        if (err instanceof GitHubError && err.status === 404) return undefined;
        throw err;
      }
    },
  };
}

export type PrReader = ReturnType<typeof createPrReader>;
