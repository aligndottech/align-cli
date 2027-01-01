/**
 * ALI-2302: a merge commit whose body opens with a trailer was promoted under that trailer, so the graph held a
 * decision titled "Signed-off-by: ...". Real git, with the message shape of fastify/fastify 4a3530f.
 *
 * Test List:
 * 1. the 4a3530f shape (Signed-off-by, then git's "# Conflicts:" block) is not returned
 * 2. second example: a merge that opens with a "Fixes: <url>" or "Co-authored-by:" line is not returned
 * 3. pair: a merge whose first line is a real conventional title is still promoted under it
 * 4. pair: a title written as "Word: ..." that is not a trailer is still promoted
 * 5. a graph that already holds such a row loses it on the next git import
 * 6. pair: a ratified one, an ordinary commit and a hand capture all stay
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execa } from 'execa';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../lib/similarity/embedding-matrix.js', async () =>
  (await import('./helpers/mocked-cosine-matrix.js')).mockedCosineMatrixModule());
vi.mock('../lib/local-embeddings.js', () => ({
  getEmbedding: vi.fn().mockResolvedValue(new Float32Array(384).fill(0.1)),
  cosineSimilarity: vi.fn().mockReturnValue(0.1),
  EMBEDDING_MODEL_ID: 'Xenova/all-MiniLM-L6-v2',
}));

import { getCommitHistoryDetailed } from '../lib/git.js';
import { createLocalDb } from '../lib/local-db.js';
import { createLocalGatewayClient } from '../lib/local-gateway-client.js';

vi.setConfig({ testTimeout: process.platform === 'win32' ? 60_000 : 30_000 });

const CONFLICTS = '# Conflicts:\n#\tdocs/Reference/Errors.md\n#\tlib/route.js';
const SIGNED = 'Signed-off-by: KaKa <kaka@kakang.dev>';

describe('a merge commit never takes a trailer as its title', () => {
  let repo: string;
  let n = 0;
  const git = (args: string[]) =>
    execa('git', args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' } });
  const commit = async (message: string) => {
    writeFileSync(join(repo, `f${n}.txt`), String(n++));
    await git(['add', '.']);
    await git(['commit', '-qm', message]);
  };
  const merge = async (...paragraphs: string[]) => {
    const branch = `b${n}`;
    await git(['checkout', '-q', '-b', branch]);
    await commit('chore: work on the side branch');
    await git(['checkout', '-q', 'main']);
    await git(['merge', '--no-ff', '-q', branch, ...paragraphs.flatMap((p) => ['-m', p])]);
  };
  const subjects = async () => (await getCommitHistoryDetailed({ limit: 100, cwd: repo })).commits.map((c) => c.subject);

  beforeEach(async () => {
    repo = mkdtempSync(join(tmpdir(), 'align-merge-trailer-'));
    await git(['init', '-q', '-b', 'main']);
    await commit('chore: initial layout of the repository');
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it('does not return a merge whose body is a sign-off and a conflicts block', async () => {
    await merge("Merge branch 'main' into next", SIGNED, CONFLICTS);
    expect(await subjects()).toEqual([]);
  });

  it('does not return a merge that opens with a fixes line or a co-author line', async () => {
    await merge('Merge pull request #7 from x/a', 'Fixes: https://github.com/fastify/fastify/issues/5012');
    await merge("Merge branch 'main' into next", 'Co-authored-by: Matteo Collina <hello@matteocollina.com>');
    expect(await subjects()).toEqual([]);
  });

  it('still promotes a conventional title that has a sign-off under it', async () => {
    await merge('Merge pull request #8 from x/b', 'feat: route error statusCode through one shared helper', SIGNED);
    expect(await subjects()).toEqual(['feat: route error statusCode through one shared helper']);
  });

  it('still promotes a title that reads "Word: ..." and is not a trailer', async () => {
    await merge('Merge pull request #9 from x/c', 'RFC: adopt token-bucket rate limiting on public endpoints');
    expect(await subjects()).toEqual(['RFC: adopt token-bucket rate limiting on public endpoints']);
  });
});

describe('a graph that already holds a trailer-titled merge row', () => {
  let dir: string;
  let dbPath: string;
  const url = (c: string) => `https://github.com/fastify/fastify/commit/${c.repeat(40)}`;
  const mergeText = `${SIGNED}\nMerge branch 'main' into next\n${CONFLICTS}\n\nAuthor: KaKa\n\nDate: 2024-01-01T00:00:00Z`;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'align-2302-'));
    dbPath = join(dir, 'graph.db');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const seed = () => {
    const db = createLocalDb(dbPath);
    try {
      const junk = db.insertDecision({ title: SIGNED, summary: mergeText, sourceUrl: url('a'), platform: 'git', keyed: true });
      const ratified = db.insertDecision({ title: SIGNED, summary: mergeText, sourceUrl: url('b'), platform: 'git', keyed: true });
      db.markRatified(ratified, 'tom');
      const captured = db.insertDecision({ title: SIGNED, summary: mergeText, sourceUrl: null, platform: 'cli' });
      const plain = db.insertDecision({ title: 'feat: use WAL for the local graph', summary: 'Readers must not block the writer.', sourceUrl: url('c'), platform: 'git', keyed: true });
      return { junk, ratified, captured, plain };
    } finally { db.close(); }
  };
  const ids = () => {
    const db = createLocalDb(dbPath);
    try { return new Set(db.listDecisions().map((d) => d.id)); } finally { db.close(); }
  };
  const importOneCommit = async () => {
    const client = createLocalGatewayClient(dbPath);
    try {
      await client.ingestBatch(
        [{ raw_text: 'feat: pin the minimum Node version\n\nOlder versions lack node:sqlite.', title: 'feat: pin the minimum Node version', source_url: url('d'), platform: 'git' }],
        { classify: false, keyed: true },
      );
    } finally { client.close(); }
  };

  it('drops the unratified git row on the next git import and keeps the rest', async () => {
    const seeded = seed();
    expect(ids().has(seeded.junk)).toBe(true);
    await importOneCommit();
    const left = ids();
    expect(left.has(seeded.junk)).toBe(false);
    expect(left.has(seeded.ratified)).toBe(true);
    expect(left.has(seeded.captured)).toBe(true);
    expect(left.has(seeded.plain)).toBe(true);
  });
});
