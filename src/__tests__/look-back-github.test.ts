/** The GitHub reads behind `align look-back`: GET only, the last N merged PRs of the default branch. */
import { describe, expect, it } from 'vitest';
import { createPrReader } from '../lib/look-back/github-prs.js';

type Call = { url: string; method: string; headers: Record<string, string> };

function fake(route: (path: string, call: Call) => unknown) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL, init?: Parameters<typeof fetch>[1]) => {
    const call = { url: String(input), method: init?.method ?? 'GET', headers: (init?.headers ?? {}) as Record<string, string> };
    calls.push(call);
    const body = route(call.url.replace('https://api.github.com', ''), call);
    if (body instanceof Response) return body;
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  return { calls, reader: createPrReader({ repo: 'acme/shop', token: 'ghp_made_up', fetchImpl }) };
}

const row = (number: number, merged_at: string | null, updated_at = merged_at ?? '2026-01-01T00:00:00Z', base = 'main') => ({
  number, title: `PR ${number}`, html_url: `https://github.com/acme/shop/pull/${number}`,
  merged_at, updated_at, base: { ref: base }, merge_commit_sha: 'f'.repeat(40),
});

describe('listing merged pull requests', () => {
  it('returns the most recently merged first, without closed-unmerged or other-branch PRs, up to the limit', async () => {
    const { reader } = fake((path) => {
      if (path === '/repos/acme/shop') return { default_branch: 'main' };
      return [
        row(4, '2026-03-04T00:00:00Z'), row(3, null), row(2, '2026-03-02T00:00:00Z', undefined, 'release'),
        row(1, '2026-03-01T00:00:00Z'), row(5, '2026-03-05T00:00:00Z'),
      ];
    });
    const got = await reader.listMerged(2);
    expect(got.map((p) => p.number)).toEqual([5, 4]);
  });

  it('keeps paging while an unread page could hold a newer merge, and counts a repeated PR once', async () => {
    // Sorted by last update: PR 1 merged long ago but was commented on recently.
    const page1 = Array.from({ length: 100 }, (_, i) => row(1000 + i, '2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z'));
    const page2 = [row(1000, '2026-01-01T00:00:00Z', '2026-05-30T00:00:00Z'), row(7, '2026-05-01T00:00:00Z')];
    const { reader, calls } = fake((path) => {
      if (path === '/repos/acme/shop') return { default_branch: 'main' };
      return path.includes('&page=2') ? page2 : page1;
    });
    const got = await reader.listMerged(100);
    expect(got[0]!.number).toBe(7);
    expect(new Set(got.map((p) => p.number)).size).toBe(got.length);
    expect(calls.filter((c) => c.url.includes('/pulls?')).length).toBe(2);
  });

  it('stops paging once nothing older can matter', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => row(1000 + i, '2026-04-01T00:00:00Z'));
    const { reader, calls } = fake((path) => (path === '/repos/acme/shop' ? { default_branch: 'main' } : page1));
    await reader.listMerged(50);
    expect(calls.filter((c) => c.url.includes('/pulls?')).length).toBe(1);
  });
});

describe('reading one pull request', () => {
  it('returns its commit shas with the merge commit, and its diff', async () => {
    const { reader } = fake((path, call) => {
      if (path.includes('/commits')) return [{ sha: 'a'.repeat(40) }];
      return call.headers['Accept'] === 'application/vnd.github.diff' ? 'diff --git a/x b/x' : {};
    });
    expect(await reader.commitShas({ number: 4, mergeCommitSha: 'f'.repeat(40) })).toEqual(['a'.repeat(40), 'f'.repeat(40)]);
    expect(await reader.diff(4)).toBe('diff --git a/x b/x');
  });

  it('tells merged, never merged and cannot see apart', async () => {
    const { reader } = fake((path) => {
      const into = (ref: string) => ({ ref, repo: { default_branch: 'main' } });
      if (path === '/repos/acme/lib/pulls/2') return { merged_at: '2026-01-02T00:00:00Z', base: into('main') };
      if (path === '/repos/acme/lib/pulls/4') return { merged_at: null, base: into('main') };
      if (path === '/repos/acme/lib/pulls/5') return { merged_at: '2026-01-02T00:00:00Z', base: into('release') };
      return new Response('no', { status: 404 });
    });
    expect(await reader.mergedAt('https://github.com/acme/lib/pull/2')).toBe('2026-01-02T00:00:00Z');
    expect(await reader.mergedAt('https://github.com/acme/lib/pull/4')).toBeNull();
    expect(await reader.mergedAt('https://github.com/acme/lib/pull/3')).toBeUndefined();
    // Merged into another branch: nobody can say from this when, or if, it reached the default one.
    expect(await reader.mergedAt('https://github.com/acme/lib/pull/5')).toBeUndefined();
  });

  it('fails rather than reading a rate limit as never merged', async () => {
    const { reader } = fake(() => new Response('slow down', { status: 403 }));
    await expect(reader.mergedAt('https://github.com/acme/lib/pull/2')).rejects.toThrow(/403/);
  });

  const id = (c: string) => c.repeat(40);
  const commit = (c: string, parents: string[], date = '2026-02-01T00:00:00Z') =>
    ({ sha: id(c), parents: parents.map((p) => ({ sha: id(p) })), commit: { committer: { date } } });
  const history = (rows: unknown[]) => fake((path) => (path === '/repos/acme/shop' ? { default_branch: 'main' } : rows)).reader;

  it('dates a commit by the first merge built on it, never by the date it carries', async () => {
    // b was written on a branch in February. The branch was merged by hand into main (m), after PR merge 1 and before PR merge 2.
    const rows = [commit('2', ['m'], '2026-04-02T00:00:00Z'), commit('m', ['1', 'b'], '2026-04-01T00:00:00Z'), commit('1', ['a'], '2026-03-01T00:00:00Z'), commit('b', ['a']), commit('a', [])];
    const merges = [{ sha: id('2'), at: '2026-04-02T00:00:00Z' }, { sha: id('1'), at: '2026-03-01T00:00:00Z' }];
    expect(await history(rows).landedBy(new Set([id('a'), id('b'), id('c')]), merges)).toEqual(new Map([[id('a'), '2026-03-01T00:00:00Z'], [id('b'), '2026-04-02T00:00:00Z']]));
  });

  it('does not date a commit no listed merge is built on, or one after the last merge', async () => {
    const reader = history([commit('b', ['1']), commit('1', ['a']), commit('a', [])]);
    expect(await reader.landedBy(new Set([id('b')]), [{ sha: id('1'), at: '2026-03-01T00:00:00Z' }])).toEqual(new Map());
    // A merge whose commit is no longer in the branch's history says nothing about it.
    expect(await reader.landedBy(new Set([id('a')]), [{ sha: id('9'), at: '2026-03-01T00:00:00Z' }])).toEqual(new Map());
  });

  it('finds the first commit of a file, tells none apart, and says nothing when it cannot read them all', async () => {
    expect(await history([commit('b', ['a']), commit('a', [])]).firstCommitOf('docs/adr/7.md')).toBe(id('a'));
    expect(await history([]).firstCommitOf('docs/adr/7.md')).toBeNull();
    expect(await history(Array.from({ length: 100 }, () => commit('a', []))).firstCommitOf('docs/adr/7.md')).toBeUndefined();
  });

  it('tells a branch name with slashes from the folders after it', async () => {
    const { reader, calls } = fake((path) => {
      if (path === '/repos/acme/shop') return { default_branch: 'main' };
      if (path === '/repos/acme/shop/git/ref/heads/feature/rules') return { ref: 'refs/heads/feature/rules' };
      return new Response('{}', { status: 404 });
    });
    expect(await reader.fileIn('feature/rules/docs/adr/7.md')).toEqual({ path: 'docs/adr/7.md', sure: true });
    expect(await reader.fileIn('main/docs/adr/7.md')).toEqual({ path: 'docs/adr/7.md', sure: true });
    expect(await reader.fileIn('gone/docs/adr/7.md')).toEqual({ path: 'docs/adr/7.md', sure: false });
    const asked = calls.length;
    await reader.fileIn('feature/rules/docs/adr/8.md');
    expect(calls.length).toBe(asked);
  });

  it('only ever reads, and only from api.github.com', async () => {
    const { reader, calls } = fake((path) => (path === '/repos/acme/shop' ? { default_branch: 'main' } : path.startsWith('/repos/acme/shop/pulls?') ? [] : []));
    await reader.listMerged(5);
    await reader.commitShas({ number: 1, mergeCommitSha: null });
    await reader.diff(1);
    await reader.mergedAt('https://github.com/acme/shop/pull/9');
    expect(calls.length).toBeGreaterThanOrEqual(5);
    expect([...new Set(calls.map((c) => c.method))]).toEqual(['GET']);
    expect(calls.every((c) => c.url.startsWith('https://api.github.com/'))).toBe(true);
    expect(calls.every((c) => c.headers['Authorization'] === 'Bearer ghp_made_up')).toBe(true);
  });

  it('says which permission is missing when GitHub refuses', async () => {
    const { reader } = fake(() => new Response('{}', { status: 404 }));
    await expect(reader.listMerged(5)).rejects.toThrow(/404.*Pull requests: read/s);
  });
});
