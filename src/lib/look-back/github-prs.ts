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
  parents?: Array<{ sha: string }>;
}

/** A pull request's merge: at `at`, everything this commit is built on was on the default branch. */
export interface MergePoint {
  sha: string;
  at: string;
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
  /** Undefined when GitHub says there is no such thing, or this token cannot see it. Any other failure throws. */
  const maybe = async <T>(path: string): Promise<T | undefined> => {
    try {
      return await json<T>(path);
    } catch (err) {
      if (err instanceof GitHubError && err.status === 404) return undefined;
      throw err;
    }
  };

  let branchName: Promise<string> | undefined;
  const branch = () => (branchName ??= json<{ default_branch: string }>(`/repos/${opts.repo}`).then((r) => r.default_branch));
  const commitsPage = async (query: string, page: number) =>
    json<CommitRow[]>(`/repos/${opts.repo}/commits?sha=${encodeURIComponent(await branch())}&per_page=100&page=${page}${query}`);

  const branches = new Map<string, Promise<boolean>>();
  const isBranch = (name: string) => {
    if (!branches.has(name)) {
      branches.set(name, maybe(`/repos/${opts.repo}/git/ref/heads/${name.split('/').map(encodeURIComponent).join('/')}`).then((r) => r !== undefined));
    }
    return branches.get(name)!;
  };

  return {
    repo: opts.repo,

    /**
     * A time by which each wanted commit was on the default branch: the earliest of `merges` built on it. A commit
     * carries no date for that itself (its own dates say when it was written, which can be months before a direct
     * push or a merge). A sha not returned is not shown to have been there.
     */
    async landedBy(wanted: ReadonlySet<string>, merges: readonly MergePoint[]): Promise<Map<string, string>> {
      const parents = new Map<string, string[]>();
      let missing = wanted.size;
      for (let page = 1; page <= MAX_COMMIT_PAGES && missing > 0; page++) {
        const rows = await commitsPage('', page);
        for (const r of rows) {
          if (wanted.has(r.sha) && !parents.has(r.sha)) missing--;
          parents.set(r.sha, (r.parents ?? []).map((p) => p.sha));
        }
        if (rows.length < 100) break;
      }
      const found = new Map<string, string>();
      const seen = new Set<string>();
      for (const merge of [...merges].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
        // Only a merge that is still in the default branch's history says anything about it.
        const next = parents.has(merge.sha) ? [merge.sha] : [];
        for (let sha = next.pop(); sha !== undefined; sha = next.pop()) {
          if (seen.has(sha)) continue;
          seen.add(sha);
          if (wanted.has(sha)) found.set(sha, merge.at);
          next.push(...(parents.get(sha) ?? []));
        }
      }
      return found;
    },

    /** The oldest commit on the default branch that touched `path`. Null: none did. Undefined: too many to read them all. */
    async firstCommitOf(path: string): Promise<string | null | undefined> {
      let oldest: string | null = null;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const rows = await commitsPage(`&path=${encodeURIComponent(path)}`, page);
        oldest = rows[rows.length - 1]?.sha ?? oldest;
        if (rows.length < 100) return oldest;
      }
      return undefined;
    },

    /**
     * Splits `<branch>/<path>` from a file's URL. A branch name can hold slashes, so GitHub is asked which one
     * exists (git never has both `a` and `a/b`). `sure` is false when none does: the branch is gone, and the
     * path is what follows its first part, which is only a guess.
     */
    async fileIn(rest: string): Promise<{ path: string; sure: boolean }> {
      const parts = rest.split('/');
      const names = parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('/'));
      const base = await branch();
      const name = names.includes(base) ? base : await names.reduce<Promise<string | undefined>>(
        async (known, n) => (await known) ?? ((await isBranch(n)) ? n : undefined), Promise.resolve(undefined));
      return { path: rest.slice((name ?? parts[0]!).length + 1), sure: name !== undefined };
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
     * When the PR at this URL merged into its repo's default branch; null if it was never merged; undefined if this
     * token cannot see it or it merged into another branch, which does not say when it reached the default one. Any
     * other failure throws: a rate limit read as "never merged" would change which decisions count.
     */
    async mergedAt(prUrl: string): Promise<string | null | undefined> {
      const m = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/i.exec(prUrl);
      if (!m) return undefined;
      const pr = await maybe<{ merged_at?: string | null; base?: { ref: string; repo?: { default_branch?: string } } }>(`/repos/${m[1]}/${m[2]}/pulls/${m[3]}`);
      if (!pr) return undefined;
      if (!pr.merged_at) return null;
      return pr.base && pr.base.ref === pr.base.repo?.default_branch ? pr.merged_at : undefined;
    },
  };
}

export type PrReader = ReturnType<typeof createPrReader>;
