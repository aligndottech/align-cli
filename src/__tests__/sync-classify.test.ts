import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { createLocalDb } from '../lib/local-db.js';

const llm = vi.hoisted(() => ({ configured: true, preferred: undefined as string | undefined }));
vi.mock('../lib/local-llm.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  hasConfiguredProvider: () => llm.configured,
  preferredProvider: () => llm.preferred,
}));

import { CLASSIFY_AUDIT_ACTION, classifyUnclassified, estimateClassify, unclassifiedItems } from '../lib/sync/classify.js';

/**
 * L5 Test List (--classify, Decision 1; the ONLY path that types imported items):
 * - Given 40 unclassified items, the estimate is "up to 120 calls" (min(N, unclassified) x 3) and no call is made by estimating.
 * - Given --max 10 with 40 available, 10 items, 30 calls; newest first. Given no provider, the estimate says so.
 * - Typed edges replace the free `relates` edge through the existing writer; an item is attempted once (a `relates` verdict is not "never asked").
 * - A stopped provider ends the run and leaves the unfinished item eligible.
 */
vi.setConfig({ testTimeout: 60_000 });
let dir: string;
let dbPath: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'align-l5-classify-'));
  dbPath = path.join(dir, 'graph.db');
  llm.configured = true;
  llm.preferred = undefined;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** n items, each with `perItem` high-confidence relates edges to a shared pool of older targets. */
function seed(n: number, perItem = 3): void {
  const db = createLocalDb(dbPath);
  const targets = Array.from({ length: perItem }, (_, k) => db.insertDecision({ title: `old ${k}`, summary: `old summary ${k}`, sourceUrl: `https://github.com/o/r/pull/${1000 + k}`, platform: 'github' }));
  for (let i = 0; i < n; i++) {
    const id = db.insertDecision({ title: `item ${i}`, summary: `summary ${i}`, sourceUrl: `https://github.com/o/r/pull/${i + 1}`, platform: 'github' });
    for (const t of targets) db.insertLink({ sourceId: id, targetId: t, relation: 'relates', confidence: 0.9 });
  }
  db.close();
}
function sql<T = Record<string, unknown>>(q: string): T[] {
  const x = new DatabaseSync(dbPath);
  try { return x.prepare(q).all() as T[]; } finally { x.close(); }
}
const ok = (type: string) => async () => ({ ok: true as const, relationship: { type: type as never, confidence: 0.8 } });

describe('estimateClassify', () => {
  it('40 unclassified items: up to 120 calls, and estimating calls nothing', () => {
    seed(40);
    llm.preferred = 'anthropic';
    const e = estimateClassify(dbPath, 40);
    expect(e).toMatchObject({ items: 40, calls: 120, available: 40, provider: 'Anthropic' });
  });

  it('--max 10 with 40 available: 10 items, up to 30 calls (second example)', () => {
    seed(40);
    expect(estimateClassify(dbPath, 10)).toMatchObject({ items: 10, calls: 30, available: 40 });
  });

  it('fewer unclassified than --max: the estimate is the real number', () => {
    seed(4);
    expect(estimateClassify(dbPath, 50)).toMatchObject({ items: 4, calls: 12 });
  });

  it('no provider configured: the estimate carries no provider so the caller can name `align ai`', () => {
    seed(3);
    llm.configured = false;
    expect(estimateClassify(dbPath, 3).provider).toBeUndefined();
  });

  it('items with a typed edge, or with only a weak relates edge, are not unclassified', () => {
    seed(2);
    const db = createLocalDb(dbPath);
    // By title, not by list position: listDecisions orders by a one-second created_at, so rows seeded in the same second tie.
    const all = db.listDecisions();
    const ids = ['item 0', 'item 1'].map((t) => all.find((d) => d.title === t)!);
    db.replaceLink({ sourceId: ids[0]!.id, targetId: db.listDecisions().find((d) => d.title === 'old 0')!.id, relation: 'supersedes', confidence: 0.8 });
    const weak = db.insertDecision({ title: 'weak', summary: 'w', sourceUrl: 'https://github.com/o/r/pull/99', platform: 'github' });
    db.insertLink({ sourceId: weak, targetId: ids[1]!.id, relation: 'relates', confidence: 0.4 });
    db.close();
    expect(unclassifiedItems(dbPath, 100).map((u) => u.title)).toEqual(['item 1']);
  });

  it('counts the items without reading their text', () => {
    seed(30);
    const all = vi.spyOn(StatementSync.prototype, 'all');
    const get = vi.spyOn(StatementSync.prototype, 'get');
    try {
      expect(estimateClassify(dbPath, 5).available).toBe(30);
      const rows = [...all.mock.results, ...get.mock.results].flatMap((r) => (r.type === 'return' ? [r.value].flat() : []));
      expect(rows.filter((row) => typeof row === 'object' && row !== null && 'summary' in row)).toEqual([]);
    } finally {
      all.mockRestore();
      get.mockRestore();
    }
  });

  it('the estimate is the number of items a run would pick, whatever excludes the others', () => {
    seed(7);
    const db = createLocalDb(dbPath);
    const id = (t: string) => db.listDecisions().find((d) => d.title === t)!.id;
    const old0 = id('old 0');
    db.replaceLink({ sourceId: id('item 0'), targetId: old0, relation: 'supersedes', confidence: 0.8 });
    db.insertLink({ sourceId: id('old 1'), targetId: id('item 1'), relation: 'contradicts', confidence: 0.8 });
    const weak = db.insertDecision({ title: 'weak', summary: 'w', sourceUrl: 'https://github.com/o/r/pull/98', platform: 'github' });
    db.insertLink({ sourceId: weak, targetId: old0, relation: 'relates', confidence: 0.4 });
    const certain = db.insertDecision({ title: 'certain', summary: 'c', sourceUrl: 'https://github.com/o/r/pull/99', platform: 'github' });
    db.insertLink({ sourceId: certain, targetId: old0, relation: 'relates', confidence: 1, detectorVersion: 'ref' });
    db.insertAudit({ decisionId: id('item 2'), action: CLASSIFY_AUDIT_ACTION, actor: null });
    db.close();
    const picked = unclassifiedItems(dbPath, Number.MAX_SAFE_INTEGER).map((u) => u.title).sort();
    expect(picked).toEqual(['item 3', 'item 4', 'item 5', 'item 6']);
    expect(estimateClassify(dbPath, 2)).toMatchObject({ items: 2, available: picked.length });
  });

  it('an empty graph, or a file with no tables yet, estimates nothing', () => {
    new DatabaseSync(dbPath).close();
    expect(estimateClassify(dbPath, 5)).toMatchObject({ items: 0, calls: 0, available: 0 });
    createLocalDb(dbPath).close();
    expect(estimateClassify(dbPath, 5)).toMatchObject({ items: 0, calls: 0, available: 0 });
  });
});

describe('classifyUnclassified', () => {
  it('classifies at most --max items, newest first, with one call per candidate (max 3 per item)', async () => {
    seed(5);
    const seen: string[] = [];
    const classify = vi.fn(async (_a: { title: string }, b: { title: string }) => { seen.push(b.title); return ok('supersedes')(); });
    const r = await classifyUnclassified(dbPath, 2, classify);
    expect(r).toMatchObject({ items: 2, calls: 6, typed: 6 });
    expect(new Set(seen)).toEqual(new Set(['item 4', 'item 3']));
  });

  it('at most 3 candidates per item are classified, however many close matches it has (the capture-time budget)', async () => {
    seed(2, 5);
    const classify = vi.fn(ok('supersedes'));
    const r = await classifyUnclassified(dbPath, 10, classify);
    expect(r).toMatchObject({ items: 2, calls: 6 });
    expect(classify).toHaveBeenCalledTimes(6);
  });

  it('the strongest candidates are the ones asked about', async () => {
    const db = createLocalDb(dbPath);
    const item = db.insertDecision({ title: 'item', summary: 's', sourceUrl: 'https://github.com/o/r/pull/1', platform: 'github' });
    [0.66, 0.99, 0.8, 0.7].forEach((conf, k) => {
      const t = db.insertDecision({ title: `old ${k}`, summary: 'o', sourceUrl: `https://github.com/o/r/pull/${100 + k}`, platform: 'github' });
      db.insertLink({ sourceId: item, targetId: t, relation: 'relates', confidence: conf });
    });
    db.close();
    const asked: string[] = [];
    await classifyUnclassified(dbPath, 1, async (a) => { asked.push(a.title); return ok('relates')(); });
    expect(asked).toEqual(['old 1', 'old 2', 'old 3']);
  });

  it('writes the typed edge through the existing writer: the pair keeps ONE edge, now typed', async () => {
    seed(1, 1);
    await classifyUnclassified(dbPath, 1, ok('conflicts_with'));
    expect(sql<{ relation: string }>('SELECT relation FROM decision_links')).toEqual([{ relation: 'conflicts_with' }]);
  });

  it('an item is attempted once: a `relates` verdict does not make it eligible again', async () => {
    seed(2, 1);
    const classify = vi.fn(ok('relates'));
    await classifyUnclassified(dbPath, 10, classify);
    const again = await classifyUnclassified(dbPath, 10, classify);
    expect(again.items).toBe(0);
    expect(classify).toHaveBeenCalledTimes(2);
  });

  it('a stopped provider ends the run and leaves the item eligible; an unparseable answer is counted and the item is done', async () => {
    seed(2, 1);
    const stopped = await classifyUnclassified(dbPath, 10, async () => ({ ok: false as const, reason: 'classifier_error' as const, failure: { kind: 'provider_stopped' } as never }));
    expect(stopped.stopped).toMatch(/stopped answering/);
    expect(stopped.items).toBe(0);
    expect(unclassifiedItems(dbPath, 10)).toHaveLength(2);
    const bad = await classifyUnclassified(dbPath, 10, async () => ({ ok: false as const, reason: 'classifier_unparseable' as const }));
    expect(bad).toMatchObject({ items: 2, typed: 0, unparsed: 2 });
  });
});

// Links between tools mostly score 0.45 to 0.62 (local-thresholds.ts): the old 0.65 floor skipped them.
describe('cross-tool links are typed', () => {
  it('an item whose only link crosses tools at 0.5 is classified; one at 0.3 (below the link floor) is not', async () => {
    const db = createLocalDb(dbPath);
    const issue = db.insertDecision({ title: 'Retry three times', summary: 'Linear issue', sourceUrl: 'https://linear.app/a/issue/APP-1/x', platform: 'linear' });
    const commit = db.insertDecision({ title: 'Retry five times', summary: 'commit', sourceUrl: null, platform: 'git' });
    const faint = db.insertDecision({ title: 'Unrelated', summary: 'commit', sourceUrl: null, platform: 'git' });
    db.insertLink({ sourceId: commit, targetId: issue, relation: 'relates', confidence: 0.5 });
    db.insertLink({ sourceId: faint, targetId: issue, relation: 'relates', confidence: 0.3 });
    db.close();

    const classify = vi.fn(ok('supersedes'));
    const r = await classifyUnclassified(dbPath, 10, classify);

    expect(r).toMatchObject({ items: 1, calls: 1, typed: 1 });
    expect(sql<{ source_id: string; relation: string }>(`SELECT source_id, relation FROM decision_links WHERE relation = 'supersedes'`))
      .toEqual([{ source_id: commit, relation: 'supersedes' }]);
  });

  it('pairs that cross tools are asked about first, ahead of a same-tool pair with a higher score', async () => {
    const db = createLocalDb(dbPath);
    const item = db.insertDecision({ title: 'item', summary: 'git commit', sourceUrl: null, platform: 'git' });
    const sameTool = Array.from({ length: 3 }, (_, k) => db.insertDecision({ title: `git ${k}`, summary: 's', sourceUrl: null, platform: 'git' }));
    const otherTool = db.insertDecision({ title: 'linear one', summary: 's', sourceUrl: 'https://linear.app/a/issue/APP-2/x', platform: 'linear' });
    for (const t of sameTool) db.insertLink({ sourceId: item, targetId: t, relation: 'relates', confidence: 0.9 });
    db.insertLink({ sourceId: item, targetId: otherTool, relation: 'relates', confidence: 0.5 });
    db.close();

    const asked: string[] = [];
    await classifyUnclassified(dbPath, 1, async (existing) => { asked.push(existing.title); return { ok: true as const, relationship: { type: 'relates' as never, confidence: 0.8 } }; });

    expect(asked[0]).toBe('linear one');
    expect(asked).toHaveLength(3);
  });
});

describe('what an unattended run never sends to the model', () => {
  it('a certain reference link: it is already known, while a guessed link of the same item is still asked about', async () => {
    const db = createLocalDb(dbPath);
    const issue = db.insertDecision({ title: 'APP-7', summary: 'issue', sourceUrl: 'https://linear.app/a/issue/APP-7/x', platform: 'linear' });
    const other = db.insertDecision({ title: 'guessed', summary: 'doc', sourceUrl: null, platform: 'notion' });
    const commit = db.insertDecision({ title: 'commit', summary: 'Fixes APP-7', sourceUrl: null, platform: 'git' });
    db.insertLink({ sourceId: commit, targetId: issue, relation: 'relates', confidence: 1, detectorVersion: 'ref' });
    db.insertLink({ sourceId: commit, targetId: other, relation: 'relates', confidence: 0.5 });
    db.close();
    const asked: string[] = [];
    await classifyUnclassified(dbPath, 10, async (existing) => { asked.push(existing.title); return { ok: true as const, relationship: { type: 'relates' as never, confidence: 0.8 } }; });
    expect(asked).toEqual(['guessed']);
  });

  it('an item whose only link is certain is not picked at all', async () => {
    const db = createLocalDb(dbPath);
    const issue = db.insertDecision({ title: 'APP-8', summary: 'issue', sourceUrl: 'https://linear.app/a/issue/APP-8/x', platform: 'linear' });
    const commit = db.insertDecision({ title: 'commit', summary: 'Fixes APP-8', sourceUrl: null, platform: 'git' });
    db.insertLink({ sourceId: commit, targetId: issue, relation: 'relates', confidence: 1, detectorVersion: 'ref' });
    db.close();
    expect(unclassifiedItems(dbPath, 10)).toEqual([]);
  });

  it('a pair the person already judged, while an unjudged pair of the same item is still asked about', async () => {
    const db = createLocalDb(dbPath);
    const item = db.insertDecision({ title: 'item', summary: 's', sourceUrl: null, platform: 'git' });
    const judgedTarget = db.insertDecision({ title: 'judged', summary: 's', sourceUrl: null, platform: 'linear' });
    const freshTarget = db.insertDecision({ title: 'fresh', summary: 's', sourceUrl: null, platform: 'linear' });
    db.insertLink({ sourceId: item, targetId: judgedTarget, relation: 'relates', confidence: 0.9 });
    db.insertLink({ sourceId: item, targetId: freshTarget, relation: 'relates', confidence: 0.5 });
    db.close();
    const raw = new DatabaseSync(dbPath);
    raw.prepare(`INSERT INTO local_judgements (id, decision_id, counterpart_id, kind, value, judge_id, via, judged_at) VALUES ('j1', ?, ?, 'conflict_verdict', 'false', 'me', 'cli', datetime('now'))`).run(judgedTarget, item);
    raw.close();
    const asked: string[] = [];
    await classifyUnclassified(dbPath, 10, async (existing) => { asked.push(existing.title); return { ok: true as const, relationship: { type: 'relates' as never, confidence: 0.8 } }; });
    expect(asked).toEqual(['fresh']);
  });
});
