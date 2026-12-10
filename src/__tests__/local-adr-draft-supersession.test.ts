import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// The same boundary mocks as local-adr-partial-supersession.test.ts: the link under test is read from the text, with no model.
vi.mock('../lib/similarity/embedding-matrix.js', async () =>
  (await import('./helpers/mocked-cosine-matrix.js')).mockedCosineMatrixModule());
vi.mock('../lib/local-embeddings.js', () => ({
  getEmbedding: vi.fn(async (text: string) => new Float32Array(384).fill(text.includes('Supersedes') ? 2 : 1)),
  cosineSimilarity: vi.fn((a: Float32Array, b: Float32Array) => (a[0] === b[0] ? 0.9 : 0)),
  EMBEDDING_MODEL_ID: 'Xenova/all-MiniLM-L6-v2',
}));
vi.mock('../lib/local-relationship-classifier.js', () => ({
  classifyRelationship: vi.fn().mockResolvedValue({ ok: false, reason: 'no_llm_key' }),
  RELATIONSHIP_TYPES: ['relates'],
}));

import { createLocalGatewayClient } from '../lib/local-gateway-client.js';

vi.setConfig({ testTimeout: process.platform === 'win32' ? 60_000 : 30_000 });

/*
 * TEST LIST (found by an outside audit of v0.96.0: a draft ADR retired an accepted rule)
 *
 * 1. Given an ADR saying "Supersedes the REST-only rule in CLAUDE.md" and the CLAUDE.md rule row, when both are
 *    ingested, then a partial supersession is recorded only when the ADR is, or was, accepted:
 *    draft, proposed and rejected record none; accepted (the control), no status, and deprecated record one (a
 *    deprecated ADR was accepted when it replaced the rule, and deprecating it does not bring the rule back).
 *    A quoted front-matter status (MADR 3) is read too: the stored text starts with the title line.
 * 2. The same for the other sentence form, a part of another ADR ("supersedes the X bullet of ADR-0001").
 * 3. Re-importing the ADR after its status changes moves the link with it: draft -> accepted adds it,
 *    accepted -> draft removes it.
 * 4. The CLAUDE.md row arriving AFTER a draft ADR (the namer path) records none either.
 */

const ADR_URL = 'https://github.com/acme/app/blob/main/docs/adr/0002-graphql.md';
const CLAUDE_URL = 'https://github.com/acme/app/blob/main/CLAUDE.md#conventions';
const CLAUDE_TEXT = ['- Use moment for dates.', '- Use REST routes for new endpoints.', '- Use Jest for tests.'].join('\n');
const adrText = (status: string | null, sentence = 'New endpoints are GraphQL. Supersedes the REST-only rule in CLAUDE.md.') =>
  `# ADR 0002: GraphQL for new endpoints\n\n${status === null ? '' : `Status: ${status}\n\n`}## Decision\n\n${sentence}\n`;

let dir: string;
let dbPath: string;
const opened: Array<{ close(): void }> = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adr-draft-'));
  dbPath = path.join(dir, 'graph.db');
});
afterEach(() => {
  for (const h of opened.splice(0)) h.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const client = () => {
  const c = createLocalGatewayClient(dbPath, { cwd: dir });
  opened.push(c);
  return c;
};
type Item = { source_url: string; title: string; raw_text: string };
const doc = (i: Item) => ({ ...i, platform: 'docs', created_at: undefined });
const adr = (text: string): Item => ({ source_url: ADR_URL, title: 'ADR 0002: GraphQL for new endpoints', raw_text: text });
const claude = (): Item => ({ source_url: CLAUDE_URL, title: 'Conventions', raw_text: CLAUDE_TEXT });

async function ingest(c: ReturnType<typeof client>, ...items: Item[]): Promise<void> {
  await c.ingestBatch(items.map(doc));
}

/** Rows in the partial-supersession table; 0 when the table does not exist yet. */
function storedLinks(): number {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const t = raw.prepare(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'decision_partial_supersessions'`).get();
    return t === undefined ? 0 : (raw.prepare('SELECT COUNT(*) AS n FROM decision_partial_supersessions').get() as { n: number }).n;
  } finally { raw.close(); }
}

describe('1. only a standing ADR records a partial supersession', () => {
  it.each(['Draft', 'Proposed', 'Rejected'])('a %s ADR records none', async (status) => {
    await ingest(client(), adr(adrText(status)), claude());
    expect(storedLinks()).toBe(0);
  });

  it('a MADR front-matter status: "proposed" records none', async () => {
    const text = '---\nstatus: "proposed"\n---\n# ADR 0002: GraphQL for new endpoints\n\nNew endpoints are GraphQL. Supersedes the REST-only rule in CLAUDE.md.\n';
    await ingest(client(), adr(text), claude());
    expect(storedLinks()).toBe(0);
  });

  it('front matter is read from the summary: a "Status: Draft" inside an accepted ADR\'s description does not block it', async () => {
    const text = '---\ndescription: |\n  Status: Draft of this note was reviewed.\nstatus: accepted\n---\n# ADR 0002: GraphQL for new endpoints\n\nNew endpoints are GraphQL. Supersedes the REST-only rule in CLAUDE.md.\n';
    await ingest(client(), adr(text), claude());
    expect(storedLinks()).toBe(1);
  });

  it('front matter is read from the summary: a "## Background" line in the description does not hide status: proposed', async () => {
    const text = '---\ndescription: |\n  ## Background\n  Why we looked.\nstatus: proposed\n---\n# ADR 0002: GraphQL for new endpoints\n\nNew endpoints are GraphQL. Supersedes the REST-only rule in CLAUDE.md.\n';
    await ingest(client(), adr(text), claude());
    expect(storedLinks()).toBe(0);
  });

  it('a Deprecated ADR records one: it replaced the rule while it was accepted', async () => {
    await ingest(client(), adr(adrText('Deprecated')), claude());
    expect(storedLinks()).toBe(1);
  });

  it('control: an Accepted ADR records one', async () => {
    await ingest(client(), adr(adrText('Accepted')), claude());
    expect(storedLinks()).toBe(1);
  });

  it('control: an ADR that declares no status records one, as before', async () => {
    await ingest(client(), adr(adrText(null)), claude());
    expect(storedLinks()).toBe(1);
  });
});

describe('2. the same for a part of another ADR', () => {
  const ADR1 = { source_url: 'https://github.com/acme/app/blob/main/docs/adr/0001-rest.md', title: 'ADR 0001: REST', raw_text: '# ADR 0001: REST\n\nStatus: Accepted\n\n- Use REST routes for new endpoints.\n- No retries on writes.\n' };
  const part = (status: string) => adrText(status, 'Supersedes the "No retries on writes" bullet of ADR-0001.');

  it('a Draft records none', async () => {
    await ingest(client(), ADR1, adr(part('Draft')));
    expect(storedLinks()).toBe(0);
  });

  it('control: an Accepted one records one', async () => {
    await ingest(client(), ADR1, adr(part('Accepted')));
    expect(storedLinks()).toBe(1);
  });
});

describe('3. a re-import moves the link with the status', () => {
  it('draft, then accepted: the link appears', async () => {
    const c = client();
    await ingest(c, adr(adrText('Draft')), claude());
    expect(storedLinks()).toBe(0);
    await ingest(c, adr(adrText('Accepted')));
    expect(storedLinks()).toBe(1);
  });

  it('accepted, then back to draft: the link goes', async () => {
    const c = client();
    await ingest(c, adr(adrText('Accepted')), claude());
    expect(storedLinks()).toBe(1);
    await ingest(c, adr(adrText('Draft')));
    expect(storedLinks()).toBe(0);
  });
});

describe('4. the rule row arriving after a draft ADR', () => {
  it('records none', async () => {
    const c = client();
    await ingest(c, adr(adrText('Draft')));
    await ingest(c, claude());
    expect(storedLinks()).toBe(0);
  });
});
