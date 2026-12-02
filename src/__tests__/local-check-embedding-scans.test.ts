import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Ranking is driven by the mocked cosineSimilarity below; see helpers/mocked-cosine-matrix.ts.
vi.mock('../lib/similarity/embedding-matrix.js', async () =>
  (await import('./helpers/mocked-cosine-matrix.js')).mockedCosineMatrixModule());
vi.mock('../lib/local-embeddings.js', () => ({
  getEmbedding: vi.fn().mockResolvedValue(new Float32Array(384).fill(0.1)),
  // Above every retrieval floor, so every stored row is a candidate.
  cosineSimilarity: vi.fn().mockReturnValue(0.9),
  EMBEDDING_MODEL_ID: 'Xenova/all-MiniLM-L6-v2',
}));
vi.mock('../lib/local-relationship-classifier.js', () => ({
  classifyRelationship: vi.fn().mockResolvedValue({ ok: false, reason: 'no_llm_key' }),
  RELATIONSHIP_TYPES: ['relates_to'],
}));

import { createLocalGatewayClient } from '../lib/local-gateway-client.js';
import { rmDir } from './helpers/rm-dir.js';

/**
 * One check asks up to three questions of the same stored vectors (the diff, its changed lines or the edit's intent,
 * and later_on_topic for each hit). Each used to read and decode every vector in scope again, about 2.5 MB per read on
 * a 4,421-row graph. The vectors are read once per check, and never kept from one check to the next.
 */
const DIFF = [
  'diff --git a/src/cache.ts b/src/cache.ts',
  '--- a/src/cache.ts',
  '+++ b/src/cache.ts',
  '@@ -1,2 +1,2 @@',
  ' export const cache = new Map();',
  '-export const TTL_MS = 60_000;',
  '+export const TTL_MS = 3_600_000;',
].join('\n');

let dir: string;
let client: ReturnType<typeof createLocalGatewayClient>;
beforeEach(() => {
  vi.stubEnv('ALIGN_DETECTOR', 'v0');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'align-check-scans-'));
  // Outside any git repo, so the check is unscoped and blame finds nothing.
  client = createLocalGatewayClient(path.join(dir, 'graph.db'), { cwd: dir });
});
afterEach(() => {
  client.close();
  vi.unstubAllEnvs();
  rmDir(dir);
});

async function seed(...titles: string[]): Promise<string[]> {
  const { snapshots } = await client.ingestBatch(titles.map((title, i) => ({
    source_url: `https://github.com/acme/api/commit/${String(i + 1).repeat(40)}`,
    platform: 'git',
    raw_text: `${title} because the cache must stay warm`,
    title,
  })));
  return snapshots.map((s) => s.id);
}

async function vectorReads(run: () => Promise<unknown>): Promise<number> {
  const spy = vi.spyOn(DatabaseSync.prototype, 'prepare');
  try {
    await run();
    return spy.mock.calls.filter((a) => String(a[0]).includes('FROM decision_embeddings e')).length;
  } finally {
    spy.mockRestore();
  }
}

describe('checkAlignment reads the stored vectors once per check', () => {
  it('the edit hook with an intent line: diff, intent and later_on_topic share one read', async () => {
    await seed('Cache TTL is one minute', 'Keep the cache in memory');
    let hits = 0;
    const reads = await vectorReads(async () => {
      hits = (await client.checkAlignment(DIFF, undefined, { depth: 'related', intent: 'raise the cache TTL to one hour' })).relevant_decisions.length;
    });
    expect(hits).toBe(2);
    expect(reads).toBe(1);
  });

  it('a full check: diff, changed lines and later_on_topic share one read', async () => {
    await seed('Cache TTL is one minute', 'Keep the cache in memory');
    let hits = 0;
    const reads = await vectorReads(async () => {
      hits = (await client.checkAlignment(DIFF)).relevant_decisions.length;
    });
    expect(hits).toBe(2);
    expect(reads).toBe(1);
  });

  it('an empty graph returns no candidates', async () => {
    const res = await client.checkAlignment(DIFF, undefined, { depth: 'related', intent: 'raise the cache TTL' });
    expect(res.relevant_decisions).toEqual([]);
  });

  it('a decision stored between two checks is seen by the second', async () => {
    const [first] = await seed('Cache TTL is one minute');
    const before = await client.checkAlignment(DIFF, undefined, { depth: 'related', intent: 'raise the cache TTL' });
    expect(before.relevant_decisions.map((d) => d.id)).toEqual([first]);
    const { snapshots } = await client.ingestBatch([{ source_url: 'https://github.com/acme/api/pull/7', platform: 'github', raw_text: 'Cache TTL is one hour now', title: 'Cache TTL is one hour' }]);
    const after = await client.checkAlignment(DIFF, undefined, { depth: 'related', intent: 'raise the cache TTL' });
    expect(after.relevant_decisions.map((d) => d.id).sort()).toEqual([first, snapshots[0]!.id].sort());
  });
});
