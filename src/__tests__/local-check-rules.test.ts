/**
 * The local graph check's written-rule path (check-rules.ts + rule-judge.ts inside checkAlignment): what it
 * judges, and that nothing it did not judge reads as a pass.
 *
 * Similarity is pinned under both floors, so every rule here reaches the judge by the names it shares with
 * the change. The provider is the only other fake.
 *
 * Test List:
 * 1. more rules sharing two terms than one check judges -> unknown / rules_not_checked, naming the count; exactly the cap -> aligned;
 *    rules past the cap that share ONE term -> a note, and still aligned
 * 6. a rejected or draft ADR is not judged as a rule; an accepted one is
 * 2. the cap does not hide a conflict's question status, but the result is still not aligned
 * 3. a file's proposed text (the edit gate, not a diff) -> the rule judge is not asked
 * 4. a rule the judge leaves out -> unknown; a rule cut by the window -> unknown, with a note
 * 5. a provider that does not answer -> unknown, never "no related decisions"
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type * as LocalLlm from '../lib/local-llm.js';

const { mockProvider } = vi.hoisted(() => ({ mockProvider: vi.fn() }));
vi.mock('../lib/similarity/embedding-matrix.js', async () => (await import('./helpers/mocked-cosine-matrix.js')).mockedCosineMatrixModule());
vi.mock('../lib/local-embeddings.js', () => ({
  getEmbedding: vi.fn().mockResolvedValue(new Float32Array(384).fill(0.1)),
  cosineSimilarity: vi.fn().mockReturnValue(0.1),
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
import { MAX_RULES_JUDGED } from '../lib/check-rules.js';
import { RULES_PER_CALL } from '../lib/rule-judge.js';
import { cosineSimilarity } from '../lib/local-embeddings.js';

const DIFF = [
  'diff --git a/src/web/OrderController.ts b/src/web/OrderController.ts',
  '--- a/src/web/OrderController.ts',
  '+++ b/src/web/OrderController.ts',
  '@@ -1,2 +1,3 @@ export class OrderController {',
  "+  const rows = await pool.query('SELECT 1');",
].join('\n');
const LINE = "const rows = await pool.query('SELECT 1');";

let dir: string;
let client: ReturnType<typeof createLocalGatewayClient>;

function graphWith(ruleCount: number, summary = (i: number) => `Controllers never touch the pool, rule ${i}.`, extra: Array<{ title: string; summary: string }> = []) {
  dir = mkdtempSync(path.join(tmpdir(), 'align-check-rules-'));
  const dbPath = path.join(dir, '.graph.db');
  const db = createLocalDb(dbPath);
  for (let i = 1; i <= ruleCount; i++) {
    const id = db.insertDecision({ title: `Controller rule ${i}`, summary: summary(i), sourceUrl: `https://example.test/adr/${i}`, platform: 'docs' });
    db.setEmbedding(typeof id === 'string' ? id : (id as { id: string }).id, new Float32Array(384).fill(0.1), 'Xenova/all-MiniLM-L6-v2');
  }
  for (const [n, e] of extra.entries()) {
    const id = db.insertDecision({ title: e.title, summary: e.summary, sourceUrl: `https://example.test/extra/${n}`, platform: 'docs' });
    db.setEmbedding(typeof id === 'string' ? id : (id as { id: string }).id, new Float32Array(384).fill(0.1), 'Xenova/all-MiniLM-L6-v2');
  }
  db.close();
  client = createLocalGatewayClient(dbPath, { cwd: dir });
}

/** Answers every rule in each prompt: `violatesTitle` violates, the rest are not applicable. */
const judgeAll = (violatesTitle?: string) => mockProvider.mockImplementation(async (_s: string, u: string | ((w: number) => string)) => {
  const text = typeof u === 'function' ? u(200_000) : u;
  const titles = [...text.matchAll(/^Rule (\d+): (.*)$/gm)].map(m => m[2]!);
  return { ok: true, text: JSON.stringify({ rules: titles.map((t, i) => t === violatesTitle ? { rule: i + 1, verdict: 'violates', line: LINE } : { rule: i + 1, verdict: 'not_applicable' }) }) };
});
const rulePrompts = () => mockProvider.mock.calls.filter(c => typeof c[0] === 'string' && (c[0]).includes("written rules")).length;

beforeEach(() => { mockProvider.mockReset(); vi.stubEnv('ALIGN_DETECTOR', 'v1'); });
afterEach(() => { client.close(); rmSync(dir, { recursive: true, force: true }); vi.unstubAllEnvs(); });

describe('local check: the cap on written rules', () => {
  it('one more word-matched rule than a check judges -> unknown, rules_not_checked, naming the count', async () => {
    graphWith(MAX_RULES_JUDGED + 1);
    judgeAll();
    const r = await client.checkAlignment(DIFF, 'main');
    expect(r.status).toBe('unknown');
    expect(r.reason).toBe('rules_not_checked');
    expect(r.message).toContain('1 more written rule(s)');
    expect(r.message).toContain('NOT a pass');
    expect(r.relevant_decisions).toHaveLength(MAX_RULES_JUDGED);
  });

  it('the caller is told after each judge call how many rules have been judged', async () => {
    graphWith(RULES_PER_CALL + 2);
    judgeAll();
    const progress: Array<[number, number]> = [];
    await client.checkAlignment(DIFF, 'main', { onProgress: (d, t) => progress.push([d, t]) });
    expect(progress).toEqual([[RULES_PER_CALL, RULES_PER_CALL + 2], [RULES_PER_CALL + 2, RULES_PER_CALL + 2]]);
  });

  it('rules past the cap that share one word only -> a note naming them, still aligned', async () => {
    graphWith(MAX_RULES_JUDGED + 2, (i) => (i <= MAX_RULES_JUDGED ? `Controllers never touch the pool, rule ${i}.` : `Controllers stay thin, rule ${i}.`));
    judgeAll();
    const r = await client.checkAlignment(DIFF, 'main');
    expect(r.status).toBe('aligned');
    expect(r.notes?.join('\n')).toContain('2 more written rule(s) share only one word with this change and were not judged');
  });

  it('exactly the cap -> every rule judged, aligned (control)', async () => {
    graphWith(MAX_RULES_JUDGED);
    judgeAll();
    const r = await client.checkAlignment(DIFF, 'main');
    expect(r.status).toBe('aligned');
    expect(rulePrompts()).toBe(Math.ceil(MAX_RULES_JUDGED / RULES_PER_CALL));
  });

  it('a conflict found under the cap is still not reported as a settled question while rules went unjudged', async () => {
    graphWith(MAX_RULES_JUDGED + 1);
    judgeAll('Controller rule 1');
    const r = await client.checkAlignment(DIFF, 'main');
    expect(r.status).toBe('unknown');
    expect(r.message).toContain('A model also flagged 1 decision(s): "Controller rule 1"'); // named, so the reader can open it
  });

  it('the same conflict with every rule judged is a question naming the rule (control)', async () => {
    graphWith(3);
    judgeAll('Controller rule 1');
    const r = await client.checkAlignment(DIFF, 'main');
    expect(r.status).toBe('question');
    expect(r.conflicts.map(c => c.title)).toEqual(['Controller rule 1']);
    expect(r.conflicts[0]!.basis).toBe('model');
  });
});

describe('local check: only a diff goes to the rule judge', () => {
  it("a file's proposed text (what the edit gate sends) does not ask the rule judge, even with rules over the similarity floor", async () => {
    graphWith(3);
    judgeAll();
    // Over the 0.20 rule floor and under the 0.30 retrieval floor: only the rule path could pick these.
    vi.mocked(cosineSimilarity).mockReturnValue(0.25);
    try {
      await client.checkAlignment("const rows = await pool.query('SELECT 1'); // OrderController", 'src/web/OrderController.ts', { depth: 'full' });
    } finally {
      vi.mocked(cosineSimilarity).mockReturnValue(0.1);
    }
    expect(rulePrompts()).toBe(0);
  });

  it('the same words as a diff do (control)', async () => {
    graphWith(3);
    judgeAll();
    await client.checkAlignment(DIFF, 'main', { depth: 'full' });
    expect(rulePrompts()).toBe(1);
  });
});

describe('local check: only a standing document is judged as a rule', () => {
  const adr = (status: string) => ({ title: `Pool rule (${status})`, summary: `# Pool rule\n\n## Status\n\n${status}\n\n## Decision\n\nControllers never touch the pool.` });
  it('a rejected, a deprecated and a proposed ADR are not judged; an accepted one is', async () => {
    graphWith(0, undefined, [adr('Rejected'), adr('Deprecated'), adr('Proposed'), adr('Accepted')]);
    judgeAll();
    const r = await client.checkAlignment(DIFF, 'main');
    expect(r.relevant_decisions.map(d => d.title)).toEqual(['Pool rule (Accepted)']);
  });
});

describe('local check: a rule the judge did not clear is never a pass', () => {
  it('a rule left out of the answer -> unknown', async () => {
    graphWith(2);
    mockProvider.mockResolvedValue({ ok: true, text: JSON.stringify({ rules: [{ rule: 1, verdict: 'not_applicable' }] }) });
    const r = await client.checkAlignment(DIFF, 'main');
    expect(r.status).toBe('unknown');
    expect(r.reason).toBe('classifier_unparseable');
  });

  it('a prompt that does not fit the window -> unknown, with a note naming the rules not judged', async () => {
    graphWith(2);
    mockProvider.mockImplementation(async (_s: string, u: (w: number) => string) => {
      u(200);
      return { ok: true, text: JSON.stringify({ rules: [{ rule: 1, verdict: 'not_applicable' }, { rule: 2, verdict: 'not_applicable' }] }) };
    });
    const r = await client.checkAlignment(DIFF, 'main');
    expect(r.status).toBe('unknown');
    expect(r.notes?.join('\n')).toContain("2 written rule(s) did not fit the model's window");
  });

  it('a provider that does not answer -> unknown, not "no related decisions"', async () => {
    graphWith(2);
    mockProvider.mockResolvedValue({ ok: false, failure: { kind: 'no_provider' } });
    const r = await client.checkAlignment(DIFF, 'main');
    expect(r.status).toBe('unknown');
    expect(r.message).toContain('NOT a pass');
  });
});
