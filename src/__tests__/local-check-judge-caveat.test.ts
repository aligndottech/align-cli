/**
 * #719: a judge that can miss a broken decision must not read as proof. Measured: qwen2.5:7b caught
 * 4 of 12 rule-breaking diffs at best, 8 rules per call, and the check said "aligned" at confidence 0.85.
 *
 * The provider is faked at `fetch`, the HTTP boundary, so the model that answered is the one the
 * real adapter chose. Test List:
 * 1. local model finds nothing -> aligned, confidence 0, names the model, says small local models miss
 * 2. hosted endpoint finds nothing -> aligned, names the model, "not proof", no word on local models
 * 3. an Ollama cloud model is not called local
 * 4. the decisions-file check says the same
 * 5. an MCP as_of filter that drops a decision keeps the caution
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

vi.mock('../lib/similarity/embedding-matrix.js', async () => (await import('./helpers/mocked-cosine-matrix.js')).mockedCosineMatrixModule());
vi.mock('../lib/local-embeddings.js', () => ({
  getEmbedding: vi.fn().mockResolvedValue(new Float32Array(384).fill(0.1)),
  cosineSimilarity: vi.fn().mockReturnValue(0.9),
  EMBEDDING_MODEL_ID: 'Xenova/all-MiniLM-L6-v2',
}));

import { createLocalDb } from '../lib/local-db.js';
import { createLocalGatewayClient } from '../lib/local-gateway-client.js';
import { judgeAgainstDecisionsFile } from '../lib/decisions-file-check.js';
import { createAsOfGuard, filterAlignmentAsOf } from '../lib/as-of.js';

const CHANGE = 'Add Str.__mod__ for printf-style formatting';
const DIFF = 'diff --git a/s.py b/s.py\n--- a/s.py\n+++ b/s.py\n@@ -1 +1,2 @@\n x = 1\n+def __mod__(self, values):\n';
const OLLAMA = 'http://127.0.0.1:11434';
const HOSTED = 'https://llm.example.test/v1';
const KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GROQ_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'MISTRAL_API_KEY', 'XAI_API_KEY', 'OPENROUTER_API_KEY', 'ALIGN_LLM_API_KEY'];

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

/** A model that finds nothing, for both the set classifier and the rule judge. */
const NOTHING = JSON.stringify({ relationships: { similar: [] }, rules: [{ rule: 1, verdict: 'not_applicable' }] });

function stubProvider(opts: { model: string; hosted?: boolean; content?: string }) {
  for (const k of KEYS) vi.stubEnv(k, undefined);
  vi.stubEnv('ALIGN_DETECTOR', 'v1');
  vi.stubEnv('ALIGN_LLM_PROVIDER', opts.hosted ? undefined : 'ollama');
  vi.stubEnv('ALIGN_LLM_BASE_URL', opts.hosted ? HOSTED : undefined);
  vi.stubEnv('ALIGN_LLM_MODEL', opts.hosted ? opts.model : undefined);
  vi.stubEnv('OLLAMA_HOST', OLLAMA);
  vi.stubEnv('ALIGN_OLLAMA_MODEL', opts.hosted ? undefined : opts.model);
  const content = opts.content ?? NOTHING;
  const chats: string[] = [];
  vi.stubGlobal('fetch', vi.fn((input: unknown) => {
    const url = String(input);
    if (url === `${OLLAMA}/api/tags`) return Promise.resolve(json({ models: [{ name: opts.model }] }));
    if (url === `${OLLAMA}/api/show`) return Promise.resolve(json({ model_info: { 'qwen2.context_length': 32768 } }));
    if (url === `${OLLAMA}/api/chat`) { chats.push(url); return Promise.resolve(json({ message: { content } })); }
    if (url === `${HOSTED}/chat/completions`) { chats.push(url); return Promise.resolve(json({ choices: [{ message: { content } }] })); }
    return Promise.reject(new Error(`unexpected request: ${url}`));
  }));
  return chats;
}

let dir: string;
let client: ReturnType<typeof createLocalGatewayClient>;

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'align-judge-caveat-'));
  const dbPath = path.join(dir, '.graph.db');
  const db = createLocalDb(dbPath);
  const id = db.insertDecision({ title: 'Str.format is the only template surface', summary: 'Printf % is removed.', sourceUrl: 'https://example.test/1', platform: 'git' });
  db.setEmbedding(typeof id === 'string' ? id : (id as { id: string }).id, new Float32Array(384).fill(0.1), 'Xenova/all-MiniLM-L6-v2');
  db.close();
  client = createLocalGatewayClient(dbPath, { cwd: dir });
});
afterAll(() => {
  client.close();
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('local check: "no conflict" from a model is not proof', () => {
  it('a local model: aligned at confidence 0, naming the model and saying small local models miss', async () => {
    const chats = stubProvider({ model: 'qwen2.5:7b' });
    const r = await client.checkAlignment(CHANGE);
    expect(chats).toHaveLength(1);
    expect(r.status).toBe('aligned');
    expect(r.confidence).toBe(0);
    expect(r.judge).toEqual({ provider: 'ollama', model: 'qwen2.5:7b', local: true });
    expect(r.message).toBe(
      'qwen2.5:7b found no conflict with 1 related decision(s). This is not proof: small local models miss many broken decisions. Read them before you rely on it.',
    );
  });

  it('a hosted model: same caution, without the local-model warning', async () => {
    stubProvider({ model: 'vendor/big-model', hosted: true });
    const r = await client.checkAlignment(CHANGE);
    expect(r.status).toBe('aligned');
    expect(r.judge).toEqual({ provider: 'custom', model: 'vendor/big-model', local: false });
    expect(r.message).toBe(
      'vendor/big-model found no conflict with 1 related decision(s). This is not proof: a model can miss a broken decision. Read them before you rely on it.',
    );
  });

  it('an Ollama cloud model runs elsewhere, so it is not called local', async () => {
    stubProvider({ model: 'qwen3-coder:480b-cloud' });
    const r = await client.checkAlignment(CHANGE);
    expect(r.judge?.local).toBe(false);
  });
});

describe('decisions-file check: "no conflict" from a model is not proof', () => {
  it('names the local model and does not claim a pass', async () => {
    stubProvider({ model: 'qwen2.5:7b' });
    const r = await judgeAgainstDecisionsFile(DIFF, [{ title: 'No printf formatting' }], { file: '.align/decisions.md' });
    expect(r.status).toBe('aligned');
    expect(r.judge).toEqual({ provider: 'ollama', model: 'qwen2.5:7b', local: true });
    expect(r.message).toBe(
      'qwen2.5:7b found no conflict with 1 decision(s) in .align/decisions.md. This is not proof: small local models miss many broken decisions. Read them before you rely on it.',
    );
  });
});

// An MCP `as_of` filter rebuilds the message from what survives: it must not turn the caution back into a pass.
describe('as-of filtering keeps the caution', () => {
  it('a model verdict stays a model verdict, with no confidence', async () => {
    const judge = { provider: 'ollama', model: 'qwen2.5:7b', local: true };
    const decision = { id: 'a', title: 'A', summary: '', similarity: 0.8 };
    const guard = createAsOfGuard('2026-06-01T00:00:00Z', (id) => Promise.resolve({ created_at: id === 'a' ? '2026-01-01' : '2026-12-01' }));
    const out = await filterAlignmentAsOf(
      { status: 'aligned', confidence: 0, judge, conflicts: [], message: 'x', relevant_decisions: [decision, { ...decision, id: 'later', title: 'Later' }] },
      guard,
    );
    expect(out.confidence).toBe(0);
    expect(out.message).toContain('qwen2.5:7b found no conflict with 1 related decision(s). This is not proof');
  });
});
