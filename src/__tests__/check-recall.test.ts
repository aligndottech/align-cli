/**
 * Recall of `align check` on written rules (src/__tests__/fixtures/check-recall.ts): three changes that
 * each break one ADR, three that touch the same code and keep it.
 *
 * What was wrong: in graph mode a rule reached the judge only through embedding similarity over a 0.30
 * floor, and prose rules score 0.14 to 0.28 against the code that breaks them (measured with the real
 * on-device model), so all three breaking changes came back "no related decisions" and exit 0.
 *
 * Here similarity is pinned BELOW both floors (0.1), the way the real model scored these changes, so
 * any rule that reaches the judge got there by the names it shares with the change. The provider is the
 * only other fake: an oracle that flags the rule a case breaks only when that rule is in its prompt,
 * quoting the breaking line. So this pins the pipeline (retrieval, prompt, parsing, verdict mapping),
 * not a model's judgement, which needs a real model.
 *
 * Test List:
 * 1. graph mode: each breaking change -> question naming the rule it breaks, and the judge saw that rule and the line under its file
 * 2. graph mode: each control -> aligned, no conflict
 * 3. --decisions-file: the same three caught, the controls aligned, in fewer calls than one per decision
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type * as LocalLlm from '../lib/local-llm.js';
import { RECALL_BASE, RECALL_CASES, RECALL_RULES, type RecallCase } from './fixtures/check-recall.js';

const { mockProvider } = vi.hoisted(() => ({ mockProvider: vi.fn() }));
vi.mock('../lib/similarity/embedding-matrix.js', async () => (await import('./helpers/mocked-cosine-matrix.js')).mockedCosineMatrixModule());
vi.mock('../lib/local-embeddings.js', () => ({
  getEmbedding: vi.fn().mockResolvedValue(new Float32Array(384).fill(0.1)),
  // Under the 0.30 retrieval floor and the 0.20 rule floor: similarity finds nothing, as it did for real.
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
import { judgeAgainstDecisionsFile } from '../lib/decisions-file-check.js';

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: 'dev@example.test', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: 'dev@example.test' };
let dir: string;
let repo: string;
let client: ReturnType<typeof createLocalGatewayClient>;

const write = (files: Record<string, string>) => {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
    writeFileSync(path.join(repo, p), c);
  }
};
const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { env: GIT_ENV, encoding: 'utf8' });

function diffFor(c: RecallCase): string {
  git('checkout', '-q', '--', '.');
  write(c.edits);
  return git('diff', 'HEAD');
}

const promptOf = (call: unknown[]): string => {
  const u = call[1] as string | ((w: number) => string);
  return typeof u === 'function' ? u(200_000) : u;
};

/** Flags the rule this case breaks when, and only when, that rule is in the prompt; everything else does not apply. */
function oracleFor(c: RecallCase) {
  const broken = RECALL_RULES.find(r => r.path === c.breaks);
  mockProvider.mockImplementation(async (_system: string, user: string | ((w: number) => string)) => {
    const text = typeof user === 'function' ? user(200_000) : user;
    const rules = [...text.matchAll(/^Rule (\d+): (.*)$/gm)].map(m => m[2]!);
    return {
      ok: true,
      text: JSON.stringify({
        rules: rules.map((title, i) => broken && title.includes(broken.title)
          ? { rule: i + 1, verdict: 'violates', line: c.breakingLine, reason: 'breaks the rule', confidence: 0.9 }
          : { rule: i + 1, verdict: 'not_applicable', line: '', reason: 'not touched' }),
      }),
    };
  });
}

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'align-check-recall-'));
  repo = path.join(dir, 'repo');
  mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  write(RECALL_BASE);
  for (const r of RECALL_RULES) write({ [r.path]: r.content });
  git('add', '.');
  git('commit', '-q', '-m', 'orders service and its ADRs');
  const dbPath = path.join(dir, '.graph.db');
  const db = createLocalDb(dbPath);
  for (const r of RECALL_RULES) {
    const id = db.insertDecision({ title: r.content.split('\n')[0]!.replace(/^#\s*/, ''), summary: r.content, sourceUrl: `file:///${r.path}`, platform: 'docs' });
    db.setEmbedding(typeof id === 'string' ? id : (id as { id: string }).id, new Float32Array(384).fill(0.1), 'Xenova/all-MiniLM-L6-v2');
  }
  db.close();
  client = createLocalGatewayClient(dbPath, { cwd: repo });
});
afterAll(() => {
  client.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  mockProvider.mockReset();
  vi.stubEnv('ALIGN_DETECTOR', 'v0');
});

const breaking = RECALL_CASES.filter(c => c.breaks);
const controls = RECALL_CASES.filter(c => !c.breaks);

describe('graph mode: a change that breaks a written rule reaches the judge by the names it shares with it', () => {
  it('the fixture has three breaking changes and three controls', () => {
    expect(breaking).toHaveLength(3);
    expect(controls).toHaveLength(3);
  });

  it.each(breaking.map(c => [c.name, c] as const))('%s -> a question naming the rule it breaks', async (_name, c) => {
    const diff = diffFor(c);
    oracleFor(c);
    const r = await client.checkAlignment(diff, 'main');
    const rule = RECALL_RULES.find(x => x.path === c.breaks)!;
    expect(r.status).toBe('question');
    expect(r.conflicts.map(x => x.title)).toEqual([expect.stringContaining(rule.title)]);
    expect(r.conflicts[0]!.reason).toContain(c.breakingLine!);
    // The judge was shown the rule, and the breaking line under the file it is in.
    const prompts = mockProvider.mock.calls.map(promptOf).join('\n');
    // Once: the rule's title heads its entry and is not repeated inside its text.
    expect(prompts.split(rule.title).length - 1).toBe(1);
    const file = Object.keys(c.edits).find(f => c.edits[f]!.includes(c.breakingLine!))!;
    expect(prompts).toMatch(new RegExp(`File ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*\\+ ${c.breakingLine!.slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  });

  it.each(controls.map(c => [c.name, c] as const))('%s -> aligned, no conflict', async (_name, c) => {
    const diff = diffFor(c);
    oracleFor(c);
    const r = await client.checkAlignment(diff, 'main');
    expect(mockProvider).toHaveBeenCalled();
    expect(r.conflicts).toEqual([]);
    expect(r.status).toBe('aligned');
  });
});

describe('--decisions-file: the same rules, every one judged, several per call', () => {
  const decisions = RECALL_RULES.map(r => ({ kind: 'rule' as const, title: r.title, why: r.content.split('## Decision')[1]!.split('##')[0]!.trim() }));

  it.each(breaking.map(c => [c.name, c] as const))('%s -> a question naming the rule it breaks', async (_name, c) => {
    const diff = diffFor(c);
    oracleFor(c);
    const r = await judgeAgainstDecisionsFile(diff, decisions, { file: 'DECISIONS.md' });
    expect(r.status).toBe('question');
    expect(r.conflicts.map(x => x.title)).toEqual([RECALL_RULES.find(x => x.path === c.breaks)!.title]);
    // Five decisions in fewer calls than five.
    expect(mockProvider.mock.calls.length).toBeLessThan(decisions.length);
  });

  it.each(controls.map(c => [c.name, c] as const))('%s -> aligned', async (_name, c) => {
    const diff = diffFor(c);
    oracleFor(c);
    const r = await judgeAgainstDecisionsFile(diff, decisions, { file: 'DECISIONS.md' });
    expect(r.status).toBe('aligned');
    expect(r.conflicts).toEqual([]);
  });
});
