/**
 * Reported against 0.96.0: a judge answer the contract refuses must not
 * read as a pass. The v1 judge named a decision `incompatible` without the evidence quotes the contract
 * requires; the set classifier dropped the entry and the local check said `aligned`, byte for byte
 * the same as a judge that found nothing.
 *
 * The provider is the only fake: the retrieval, the shared v1 prompt, parser, resolver and the
 * check's verdict mapping are real. Test List:
 * 1. incompatible with no evidence -> unknown, and the message counts the item that could not be verified
 * 2. a valid empty answer -> aligned (the control: nothing was set aside)
 * 3. an evidence-backed incompatible -> question (the same item, readable, still reaches the owner)
 * 4. a readable conflict beside an unreadable one -> unknown: a question does not refuse, so it must not hide an unverified item
 * 5. an entry naming no candidate beside a clean one -> unknown, counted
 * 6. a second entry for the same decision that disagrees with the first -> unknown, counted
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type * as LocalLlm from '../lib/local-llm.js';

const { mockProvider } = vi.hoisted(() => ({ mockProvider: vi.fn() }));
vi.mock('../lib/similarity/embedding-matrix.js', async () => (await import('./helpers/mocked-cosine-matrix.js')).mockedCosineMatrixModule());
vi.mock('../lib/local-embeddings.js', () => ({
  getEmbedding: vi.fn().mockResolvedValue(new Float32Array(384).fill(0.1)),
  cosineSimilarity: vi.fn().mockReturnValue(0.9),
  EMBEDDING_MODEL_ID: 'Xenova/all-MiniLM-L6-v2',
}));
vi.mock('../lib/local-llm.js', async (importOriginal) => ({
  ...(await importOriginal<typeof LocalLlm>()),
  callChatDetailed: (...a: unknown[]) => mockProvider(...a),
  hasConfiguredProvider: () => true,
  probeOllama: vi.fn(() => Promise.resolve(null)),
}));

import { createLocalDb } from '../lib/local-db.js';
import { createLocalGatewayClient } from '../lib/local-gateway-client.js';

const CHANGE = 'Add Str.__mod__ for printf-style formatting';
let dir: string;
let client: ReturnType<typeof createLocalGatewayClient>;

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'align-discarded-verdict-'));
  const dbPath = path.join(dir, '.graph.db');
  const db = createLocalDb(dbPath);
  for (const [title, summary] of [['Str.format is the only template surface', 'Printf % is removed.'], ['Templates are rendered on the server', 'No client-side formatting.']]) {
    const id = db.insertDecision({ title, summary, sourceUrl: `https://example.test/${title.length}`, platform: 'docs' });
    db.setEmbedding(typeof id === 'string' ? id : (id as { id: string }).id, new Float32Array(384).fill(0.1), 'Xenova/all-MiniLM-L6-v2');
  }
  db.close();
  client = createLocalGatewayClient(dbPath, { cwd: dir });
});
afterAll(() => {
  client.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  mockProvider.mockReset();
  vi.stubEnv('ALIGN_DETECTOR', 'v1');
});

const EV = { new_quote: 'Add Str.__mod__ for printf-style formatting', existing_quote: 'Printf % is removed.' };
const answer = (similar: unknown[]) => mockProvider.mockResolvedValue({ ok: true, text: JSON.stringify({ relationships: { similar } }) });

describe('local check: a judge item the contract refuses is never a pass', () => {
  it('incompatible with no evidence -> unknown, naming how many items could not be verified', async () => {
    answer([{ decision_ref: 1, type: 'incompatible', confidence: 0.95, reasons: ['reintroduces printf'], replaced: null }]);
    const r = await client.checkAlignment(CHANGE);
    expect(mockProvider).toHaveBeenCalledTimes(1);
    expect(r.status).toBe('unknown');
    expect(r.reason).toBe('classifier_unparseable');
    expect(r.message).toContain('Could not verify 1 of the judge');
    expect(r.message).toContain('NOT a pass');
  });

  it('a valid empty answer is still aligned, and says nothing about unverified items (control)', async () => {
    answer([]);
    const r = await client.checkAlignment(CHANGE);
    expect(mockProvider).toHaveBeenCalledTimes(1);
    expect(r.status).toBe('aligned');
    expect(r.message).not.toContain('Could not verify');
  });

  it('the same incompatible WITH evidence reaches the owner as a question (control)', async () => {
    answer([{ decision_ref: 1, type: 'incompatible', confidence: 0.95, reasons: ['reintroduces printf'], evidence: EV, replaced: null }]);
    const r = await client.checkAlignment(CHANGE);
    expect(r.status).toBe('question');
    expect(r.conflicts).toHaveLength(1);
  });

  it('a readable conflict beside an unreadable one is unknown: a question must not hide an unverified item', async () => {
    answer([
      { decision_ref: 1, type: 'incompatible', confidence: 0.95, reasons: ['reintroduces printf'], evidence: EV, replaced: null },
      { decision_ref: 2, type: 'incompatible', confidence: 0.9, reasons: ['formats on the client'], replaced: null },
    ]);
    const r = await client.checkAlignment(CHANGE);
    expect(r.status).toBe('unknown');
    expect(r.message).toContain('Could not verify 1 of the judge');
    expect(r.message).toMatch(/flagged 1 decision\(s\): "(Str\.format is the only template surface|Templates are rendered on the server)"/);
  });

  it('an entry that names no candidate, beside a clean one, is unknown and counted', async () => {
    answer([
      { decision_ref: 1, type: 'relates', confidence: 0.6, reasons: ['same area'] },
      { decision_ref: 9, type: 'incompatible', confidence: 0.9, reasons: ['x'], evidence: EV, replaced: null },
    ]);
    const r = await client.checkAlignment(CHANGE);
    expect(r.status).toBe('unknown');
    expect(r.message).toContain('Could not verify 1 of the judge');
  });

  it('a second entry for the same decision that disagrees with the first is unknown and counted', async () => {
    answer([
      { decision_ref: 1, type: 'relates', confidence: 0.6, reasons: ['same area'] },
      { decision_ref: 1, type: 'incompatible', confidence: 0.9, reasons: ['reintroduces printf'], evidence: EV, replaced: null },
    ]);
    const r = await client.checkAlignment(CHANGE);
    expect(r.status).toBe('unknown');
    expect(r.message).toContain('Could not verify 1 of the judge');
  });
});
