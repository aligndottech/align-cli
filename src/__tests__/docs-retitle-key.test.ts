/**
 * ALI-2118: a docs item was keyed on (source_url, title), so editing a title added a second row and left the old one.
 * Where the url names one entry (a file, or a file plus an anchor nothing else in the read shares), the url is the key.
 *
 * Test List:
 * 1. an ADR whose heading is renamed stays one row, with the new title
 * 2. two entries in one decision log stay two rows; renaming one updates only it
 * 3. a graph an older CLI wrote (no key, including twins it had already made) ends with one row per entry
 * 4. a ratified row keeps the text a person attested, and no second row appears
 * 5. pair: sections whose urls differ only by their order are not keyed, so a reorder drops neither
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { rmDir } from './helpers/rm-dir.js';

vi.mock('../lib/local-embeddings.js', () => ({
  getEmbedding: vi.fn().mockResolvedValue(new Float32Array(384).fill(0.1)),
  cosineSimilarity: vi.fn().mockReturnValue(0.1),
  EMBEDDING_MODEL_ID: 'Xenova/all-MiniLM-L6-v2',
}));

import { fetchDocsItems } from '../lib/fetchers/docs.js';
import { createLocalGatewayClient } from '../lib/local-gateway-client.js';
import { createLocalDb } from '../lib/local-db.js';

let dir: string;
let repo: string;
let dbPath: string;

const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
const write = (rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), content);
};
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'align-2118-'));
  repo = path.join(dir, 'repo');
  dbPath = path.join(dir, 'graph.db');
  fs.mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/o/r.git');
});
afterEach(() => rmDir(dir));

/** `older`: the items as a CLI before the url key sent them. */
async function importDocs(o: { older?: boolean } = {}) {
  const { items } = await fetchDocsItems({ limit: 100, cwd: repo });
  const sent = o.older ? items.map(({ url_is_identity: _new, ...rest }: Record<string, unknown>) => rest) : items;
  const client = createLocalGatewayClient(dbPath, { cwd: repo });
  try { await client.ingestBatch(sent as never, { classify: false, keyed: true }); } finally { client.close(); }
}
function rows() {
  const db = createLocalDb(dbPath);
  try {
    return db.listDecisions({}).map((r) => ({ id: r.id, title: r.title, url: r.sourceUrl ?? '', summary: r.summary }))
      .sort((a, b) => a.url.localeCompare(b.url) || a.title.localeCompare(b.title));
  } finally { db.close(); }
}
const titles = () => rows().map((r) => r.title).sort();

const adr = (title: string) => `# ${title}\n\n## Decision\n\nWe use Postgres for the queue because one store is enough for now.\n`;
const log = (first: string) => `# Decision log\n\n## D-001 - ${first}\n\nEvery service writes structured logs so that they can be searched.\n\n## D-002 - Use pnpm\n\nOne lockfile for every package, because two drifted apart.\n`;

describe('a docs entry whose title is edited', () => {
  it('stays one ADR row, with the new title', async () => {
    write('docs/adr/0001-queue.md', adr('Queue in Postgres'));
    await importDocs();
    write('docs/adr/0001-queue.md', adr('Queue lives in Postgres, not Redis'));
    await importDocs();
    expect(titles()).toEqual(['Queue lives in Postgres, not Redis']);
  });

  it('keeps two log entries as two rows, and renames only the edited one', async () => {
    write('DECISIONS.md', log('Log as JSON'));
    await importDocs();
    const before = rows();
    write('DECISIONS.md', log('Log as JSON lines'));
    await importDocs();
    expect(titles()).toEqual(['D-001 - Log as JSON lines', 'D-002 - Use pnpm']);
    expect(rows().map((r) => r.id)).toEqual(before.map((r) => r.id));
  });

  it('folds the rows an older CLI made, twins included, into one per entry', async () => {
    write('docs/adr/0001-queue.md', adr('Queue in Postgres'));
    await importDocs({ older: true });
    write('docs/adr/0001-queue.md', adr('Queue stays in Postgres'));
    await importDocs({ older: true });
    expect(titles()).toHaveLength(2);
    write('docs/adr/0001-queue.md', adr('Queue lives in Postgres, not Redis'));
    await importDocs();
    expect(titles()).toEqual(['Queue lives in Postgres, not Redis']);
  });

  it('folds the twins an older CLI made even when nothing changed since', async () => {
    write('docs/adr/0001-queue.md', adr('Queue in Postgres'));
    await importDocs({ older: true });
    write('docs/adr/0001-queue.md', adr('Queue stays in Postgres'));
    await importDocs({ older: true });
    await importDocs();
    expect(titles()).toEqual(['Queue stays in Postgres']);
  });

  it('adopts an older row whose title is unchanged, and keys it for the next edit', async () => {
    write('docs/adr/0001-queue.md', adr('Queue in Postgres'));
    await importDocs({ older: true });
    const [old] = rows();
    await importDocs();
    write('docs/adr/0001-queue.md', adr('Queue lives in Postgres'));
    await importDocs();
    expect(rows().map((r) => [r.id, r.title])).toEqual([[old!.id, 'Queue lives in Postgres']]);
  });

  it('keeps the text a person ratified, and adds no second row', async () => {
    write('docs/adr/0001-queue.md', adr('Queue in Postgres'));
    await importDocs();
    const db = createLocalDb(dbPath);
    try { db.markRatified(rows()[0]!.id, 'tom@example.com'); } finally { db.close(); }
    write('docs/adr/0001-queue.md', adr('Queue lives in Redis'));
    await importDocs();
    expect(titles()).toEqual(['Queue in Postgres']);
  });

  it('does not key sections whose urls differ only by their order, so a reorder drops neither', async () => {
    // "Tests!" and "Tests?" share one slug: `#tests` and `#tests-2` go to whichever comes first and second.
    const section = (heading: string, text: string) => `## ${heading}\n\n${text}\n\n`;
    const gateway = 'Run the gateway suite before every push, because CI shards it.';
    const brain = 'Run the brain suite with a real database, never a mock.';
    write('CLAUDE.md', section('Tests!', gateway) + section('Tests?', brain));
    await importDocs();
    // A ratified row keeps its text. Keyed by a positional url, it would then swallow whatever moved into its place.
    const db = createLocalDb(dbPath);
    try { db.markRatified(rows().find((r) => r.summary.includes(gateway))!.id, 'tom@example.com'); } finally { db.close(); }
    write('CLAUDE.md', section('Tests?', brain) + section('Tests!', gateway));
    await importDocs();
    const stored = rows().map((r) => r.summary);
    expect(stored.some((s) => s.includes(gateway))).toBe(true);
    expect(stored.some((s) => s.includes(brain))).toBe(true);
  });
});
