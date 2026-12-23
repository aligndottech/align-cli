/** `align look-back` over a real local graph, a made-up GitHub and a stubbed model. */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runLookBack, writeCase } from '../lib/look-back/command.js';
import { createLocalDb } from '../lib/local-db.js';

const MONGO = 'const store = new MongoClient(url);';
let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'look-back-'));
  dbPath = path.join(dir, 'local.db');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function seed(rows: Array<{ title: string; decidedAt: string; url: string; repo?: string }>): string[] {
  const db = createLocalDb(dbPath);
  const ids = rows.map((r) => db.insertDecision({ title: r.title, summary: r.title, sourceUrl: r.url, platform: 'jira', repo: r.repo ?? null, decidedAt: r.decidedAt }));
  db.close();
  return ids;
}

const gets: string[] = [];
const methods = new Set<string>();
const fetchImpl = (async (input: string | URL, init?: Parameters<typeof fetch>[1]) => {
  const url = String(input).replace('https://api.github.com', '');
  gets.push(url);
  methods.add(init?.method ?? 'GET');
  const accept = (init?.headers as Record<string, string>)['Accept'];
  let body: unknown;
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
      { title: 'MongoClient store is banned for orders', decidedAt: '2026-06-01T00:00:01.000Z', url: 'https://acme.atlassian.net/browse/A-2' },
      { title: 'MongoClient store is fine in the lib repo', decidedAt: '2026-01-01T00:00:01.000Z', url: 'https://acme.atlassian.net/browse/A-3', repo: 'github.com/acme/lib' },
    ]);
    const count = () => { const db = createLocalDb(dbPath); const n = [db.listDecisions().length, db.listLinks().length]; db.close(); return n; };
    const was = count();

    const { file } = await run();

    const report = readFileSync(file, 'utf8');
    expect(report).toContain('May go against: Use Postgres');
    expect(report).not.toContain('banned for orders');
    expect(report).not.toContain('fine in the lib repo');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(count()).toEqual(was);
    expect(oldId).toBeTruthy();
    expect([...methods]).toEqual(['GET']);
  });

  it('leaves out a decision the graph says was replaced before the merge', async () => {
    const [oldId, newId] = seed([
      { title: 'Never a MongoClient store', decidedAt: '2026-01-01T00:00:01.000Z', url: 'https://acme.atlassian.net/browse/A-1' },
      { title: 'A MongoClient store is allowed again', decidedAt: '2026-02-01T00:00:01.000Z', url: 'https://acme.atlassian.net/browse/A-2' },
    ]);
    const db = createLocalDb(dbPath);
    db.insertLink({ sourceId: newId!, targetId: oldId!, relation: 'supersedes', confidence: 1 });
    db.close();

    const report = readFileSync((await run()).file, 'utf8');
    expect(report).not.toContain('Never a MongoClient store');
    expect(report).toContain('A MongoClient store is allowed again');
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

describe('the working list and the one-page case', () => {
  const DECISION = [{ title: 'Never a MongoClient store', decidedAt: '2026-01-01T00:00:01.000Z', url: 'https://acme.atlassian.net/browse/A-1' }];

  it('keeps the counts beside the report, without any changed line', async () => {
    seed(DECISION);
    const { file } = await run();
    const kept = readFileSync(`${file}.json`, 'utf8');
    expect(statSync(`${file}.json`).mode & 0o777).toBe(0o600);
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
