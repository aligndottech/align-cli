/** `align look-back` over a real local graph, a made-up GitHub and a stubbed model. */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runLookBack, writeCase } from '../lib/look-back/command.js';
import { createLocalDb } from '../lib/local-db.js';

/** Windows has no mode bits: a writable file always reads 0o666 there. */
const expectPrivate = (file: string) => { if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600); };

const MONGO = 'const store = new MongoClient(url);';
let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'look-back-'));
  dbPath = path.join(dir, 'local.db');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function seed(rows: Array<{ title: string; decidedAt: string; url: string; repo?: string; platform?: string }>): string[] {
  const db = createLocalDb(dbPath);
  const ids = rows.map((r) => db.insertDecision({ title: r.title, summary: r.title, sourceUrl: r.url, platform: r.platform ?? 'jira', repo: r.repo ?? null, decidedAt: r.decidedAt }));
  db.close();
  return ids;
}

const gets: string[] = [];
const methods = new Set<string>();
/** What GitHub answers before the defaults below, for the tests that need a history. */
let github: (url: string) => unknown = () => undefined;
afterEach(() => { github = () => undefined; });
const fetchImpl = (async (input: string | URL, init?: Parameters<typeof fetch>[1]) => {
  const url = String(input).replace('https://api.github.com', '');
  gets.push(url);
  methods.add(init?.method ?? 'GET');
  const accept = (init?.headers as Record<string, string>)['Accept'];
  let body = github(url);
  if (body instanceof Response) return body;
  if (body !== undefined) return new Response(JSON.stringify(body));
  if (url === '/repos/acme/shop') body = { default_branch: 'main' };
  else if (url.startsWith('/repos/acme/shop/pulls?')) {
    body = [{ number: 8, title: 'Add a store', html_url: 'https://github.com/acme/shop/pull/8', merged_at: '2026-03-10T12:00:00Z', updated_at: '2026-03-10T12:00:00Z', base: { ref: 'main' }, merge_commit_sha: 'f'.repeat(40) }];
  } else if (url.includes('/commits')) body = [{ sha: 'a'.repeat(40) }];
  else if (accept === 'application/vnd.github.diff') {
    return new Response(`diff --git a/src/db.ts b/src/db.ts\n--- a/src/db.ts\n+++ b/src/db.ts\n@@ -1 +1,2 @@\n+${MONGO}\n`);
  } else return new Response('{}', { status: 404 });
  return new Response(JSON.stringify(body));
}) as typeof fetch;

const call = vi.fn(async (_s: string, user: string | ((w: number) => string)) => {
  const text = typeof user === 'function' ? user(1_000_000) : user;
  return { ok: true as const, text: JSON.stringify({ rules: [...text.matchAll(/^Rule (\d+):/gm)].map((m) => ({ rule: Number(m[1]), verdict: 'violates', line: MONGO })) }) };
});

const run = (over: Record<string, unknown> = {}) =>
  runLookBack({ repo: 'acme/shop', token: 'made-up', prs: 50, maxSpendUsd: 5, dbPath, reportDir: path.join(dir, 'reports'), ...over }, { fetchImpl, call });

describe('align look-back', () => {
  it('writes a private report of what may go against the decisions of the day, and changes nothing', async () => {
    const [oldId] = seed([
      { title: 'Use Postgres, never a MongoClient store', decidedAt: '2026-01-01T00:00:01.000Z', url: 'https://acme.atlassian.net/browse/A-1' },
      { title: 'Never a MongoClient store for orders', decidedAt: '2026-06-01T00:00:01.000Z', url: 'https://acme.atlassian.net/browse/A-2' },
      { title: 'Always use a MongoClient store in the lib repo', decidedAt: '2026-01-01T00:00:01.000Z', url: 'https://acme.atlassian.net/browse/A-3', repo: 'github.com/acme/lib' },
    ]);
    const count = () => { const db = createLocalDb(dbPath); const n = [db.listDecisions().length, db.listLinks().length]; db.close(); return n; };
    const was = count();

    const { file } = await run();

    const report = readFileSync(file, 'utf8');
    expect(report).toContain('May go against: Use Postgres');
    expect(report).not.toContain('for orders');
    expect(report).not.toContain('in the lib repo');
    expectPrivate(file);
    expect(count()).toEqual(was);
    expect(oldId).toBeTruthy();
    expect([...methods]).toEqual(['GET']);
  });

  it('leaves out a decision the graph says was replaced before the merge', async () => {
    const [oldId, newId] = seed([
      { title: 'Never a MongoClient store', decidedAt: '2026-01-01T00:00:01.000Z', url: 'https://acme.atlassian.net/browse/A-1' },
      { title: 'Always a MongoClient store from now', decidedAt: '2026-02-01T00:00:01.000Z', url: 'https://acme.atlassian.net/browse/A-2' },
    ]);
    const db = createLocalDb(dbPath);
    db.insertLink({ sourceId: newId!, targetId: oldId!, relation: 'supersedes', confidence: 1 });
    db.close();

    const report = readFileSync((await run()).file, 'utf8');
    expect(report).not.toContain('Never a MongoClient store');
    expect(report).toContain('Always a MongoClient store from now');
  });

  it.each([
    ['there is no local graph', { dbPath: '/nonexistent/align/local.db' }, /align connect/],
    ['no decision in it has a date', {}, /no dated decision/i],
    ['the repo is not owner/name', { repo: 'https://github.com/acme/shop' }, /owner\/name/],
    ['the spend limit is not a number', { maxSpendUsd: Number.NaN }, /spend/i],
  ])('stops before reading anything or writing a report when %s', async (_name, over, message) => {
    if (!('dbPath' in over)) createLocalDb(dbPath).close();
    if ('repo' in over || 'maxSpendUsd' in over) seed([{ title: 'x', decidedAt: '2026-01-01T00:00:01.000Z', url: 'https://acme.atlassian.net/browse/A-1' }]);
    gets.length = 0;
    await expect(run(over)).rejects.toThrow(message);
    expect(gets).toEqual([]);
    expect(() => readdirSync(path.join(dir, 'reports'))).toThrow();
  });
});

describe('when a commit or a repo document counts', () => {
  const id = (c: string) => c.repeat(40);
  const pull = (number: number, merged: string, sha: string) => ({
    number, title: `Add store ${number}`, html_url: `https://github.com/acme/shop/pull/${number}`, merged_at: merged, updated_at: merged, base: { ref: 'main' }, merge_commit_sha: id(sha),
  });
  const commit = (sha: string, parents: string[], date: string) => ({ sha: id(sha), parents: parents.map((p) => ({ sha: id(p) })), commit: { committer: { date } } });
  // PR 7 merged on 1 March, PR 8 on 10 March, PR 9 on 20 April.
  const pulls = [pull(9, '2026-04-20T12:00:00Z', '9'), pull(8, '2026-03-10T12:00:00Z', '8'), pull(7, '2026-03-01T12:00:00Z', '7')];
  const serve = (over: (url: string) => unknown, main: unknown[]) => {
    github = (url) => over(url) ?? (
      url.startsWith('/repos/acme/shop/pulls?') ? pulls
      : /\/pulls\/\d\/commits/.test(url) ? []
      : url.startsWith('/repos/acme/shop/commits?') ? main
      : undefined);
  };
  /** The pull requests the report raises the decision against. */
  const against = (report: string) => [...report.matchAll(/^### F\d+ PR #(\d+)/gm)].map((m) => Number(m[1])).sort();

  it('a commit written in February and merged by hand in April is not held against a change merged in March', async () => {
    seed([{ title: 'Never a MongoClient store', decidedAt: '2026-02-01T00:00:01.000Z', url: `https://github.com/acme/shop/commit/${id('b')}`, platform: 'git' }]);
    serve(() => undefined, [
      commit('9', ['c'], '2026-04-20T12:00:00Z'), commit('c', ['8', 'b'], '2026-04-01T00:00:00Z'), commit('8', ['7'], '2026-03-10T12:00:00Z'),
      commit('7', ['a'], '2026-03-01T12:00:00Z'), commit('b', ['a'], '2026-02-01T00:00:00Z'), commit('a', [], '2026-01-01T00:00:00Z'),
    ]);
    expect(against(readFileSync((await run()).file, 'utf8'))).toEqual([]);
  });

  it('one that was there by an earlier listed merge counts from that merge', async () => {
    seed([{ title: 'Never a MongoClient store', decidedAt: '2026-02-01T00:00:01.000Z', url: `https://github.com/acme/shop/commit/${id('b')}`, platform: 'git' }]);
    serve(() => undefined, [commit('9', ['8'], ''), commit('8', ['7'], ''), commit('7', ['b'], ''), commit('b', [], '')]);
    const report = readFileSync((await run()).file, 'utf8');
    expect(against(report)).toEqual([8, 9]);
    expect(report).toContain('On the default branch by: 2026-03-01');
    // A merge older than the ones asked for still dates it, and is not judged itself.
    expect(against(readFileSync((await run({ prs: 2 })).file, 'utf8'))).toEqual([8, 9]);
  });

  const adr = (branch: string) => [{ title: 'Never a MongoClient store', decidedAt: '2026-02-01T00:00:01.000Z', url: `https://github.com/acme/shop/blob/${branch}/docs/adr/7.md`, platform: 'docs' }];
  const file = encodeURIComponent('docs/adr/7.md');
  const history = [commit('9', ['8'], ''), commit('8', ['7'], ''), commit('7', ['b'], ''), commit('b', [], '')];

  it('finds a document on the default branch though it was imported from a branch with slashes in its name', async () => {
    seed(adr('feature/rules'));
    serve((url) => (url.endsWith('/git/ref/heads/feature/rules') ? { ref: 'x' } : url.includes(`&path=${file}`) ? [commit('b', [], '')] : url.includes('&path=') ? [] : undefined), history);
    expect(against(readFileSync((await run()).file, 'utf8'))).toEqual([8, 9]);
  });

  it('leaves out, and counts, a document whose history is too long to read or whose branch is gone', async () => {
    seed(adr('main'));
    serve((url) => (url.includes('&path=') ? Array.from({ length: 100 }, () => commit('b', [], '')) : undefined), history);
    const long = readFileSync((await run()).file, 'utf8');
    expect(against(long)).toEqual([]);
    expect(long).toContain('reached the default branch: 1');

    // Every reading of the path has history here, so a guess at where the branch name ends would date it.
    seed(adr('gone/away'));
    serve((url) => (url.includes('&path=') ? [commit('b', [], '')] : undefined), history);
    const gone = readFileSync((await run()).file, 'utf8');
    expect(gone).toContain('reached the default branch: 1');
    expect(gone).toContain('Import it again from the default branch');
  });
});

describe('the working list and the one-page case', () => {
  const DECISION = [{ title: 'Never a MongoClient store', decidedAt: '2026-01-01T00:00:01.000Z', url: 'https://acme.atlassian.net/browse/A-1' }];

  it('keeps the counts beside the report, without any changed line', async () => {
    seed(DECISION);
    const { file } = await run();
    const kept = readFileSync(`${file}.json`, 'utf8');
    expectPrivate(`${file}.json`);
    expect(JSON.parse(kept)).toMatchObject({ looked: 1, findings: [{ id: 'F1' }] });
    expect(kept).not.toContain(MONGO);
  });

  it('will not overwrite a list someone may have marked, and finds out before spending', async () => {
    seed(DECISION);
    const out = path.join(dir, 'mine.md');
    await run({ out });
    call.mockClear();
    await expect(run({ out })).rejects.toThrow(/already exists/);
    expect(call).not.toHaveBeenCalled();
  });

  it('will not start when only the numbers of an earlier list are still there, or the folder is not', async () => {
    seed(DECISION);
    const out = path.join(dir, 'mine.md');
    writeFileSync(`${out}.json`, 'kept');
    await expect(run({ out })).rejects.toThrow(/mine\.md\.json already exists/);
    expect(readFileSync(`${out}.json`, 'utf8')).toBe('kept');
    await expect(run({ out: path.join(dir, 'nowhere', 'mine.md') })).rejects.toThrow(/no folder/);
  });

  it.each([['the default place', {}], ['a chosen one', { out: 'mine.md' }]])('never writes over a list another run put in %s', async (_name, over) => {
    seed(DECISION);
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-05-01T10:00:00Z') });
    try {
      const at = 'out' in over ? { out: path.join(dir, over.out) } : {};
      // Both runs are under way before either writes, as two terminals would be.
      const [a, b] = await Promise.all([run(at), run(at)]);
      expect(a.file).not.toBe(b.file);
      writeFileSync(a.file, readFileSync(a.file, 'utf8').replace(/^Mark F1: .*$/m, 'Mark F1: real'));
      const third = await run();
      expect([a.file, b.file]).not.toContain(third.file);
      expect(readFileSync(a.file, 'utf8')).toContain('Mark F1: real\n');
      expect('file' in writeCase(a.file, {})).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('will not certify the finding of one run with the marks of another', async () => {
    seed(DECISION);
    const first = (await run({ out: path.join(dir, 'one.md') })).file;
    const second = (await run({ out: path.join(dir, 'two.md') })).file;
    writeFileSync(second, readFileSync(second, 'utf8').replace(/^Mark F1: .*$/m, 'Mark F1: real'));
    writeFileSync(`${second}.json`, readFileSync(`${first}.json`));
    expect(() => writeCase(second, {})).toThrow(/not from the same run/);
    expect(readdirSync(dir).filter((f) => f.endsWith('.html'))).toEqual([]);
  });

  it('writes the page from the marked list, and nothing when no mark says real', async () => {
    seed(DECISION);
    const { file } = await run();
    expect(writeCase(file, {})).toEqual({ none: expect.stringContaining('No finding is marked real') });
    expect(readdirSync(path.dirname(file)).filter((f) => f.endsWith('.html'))).toEqual([]);

    writeFileSync(file, readFileSync(file, 'utf8').replace(/^Mark F1: .*$/m, 'Mark F1: real'));
    const made = writeCase(file, { price: '£300' });
    const html = readFileSync('file' in made ? made.file : '', 'utf8');
    expect(html).toContain('Never a MongoClient store');
    expect(html).toContain('£300');
  });

  it('does not leave an older page standing once nothing is marked real', async () => {
    seed(DECISION);
    const { file } = await run();
    const marked = readFileSync(file, 'utf8').replace(/^Mark F1: .*$/m, 'Mark F1: real');
    writeFileSync(file, marked);
    const made = writeCase(file, {});
    writeFileSync(file, marked.replace('Mark F1: real', 'Mark F1: not real'));
    const again = writeCase(file, {});
    expect(again).toEqual({ none: expect.stringContaining('file' in made ? made.file : 'never') });
  });

  it('says so when there is no list to read', () => {
    expect(() => writeCase(path.join(dir, 'nothing.md'), {})).toThrow(/working list/);
  });
});
