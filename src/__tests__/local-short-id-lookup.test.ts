import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

vi.mock('../lib/similarity/embedding-matrix.js', async () =>
  (await import('./helpers/mocked-cosine-matrix.js')).mockedCosineMatrixModule());
vi.mock('../lib/local-embeddings.js', () => ({
  getEmbedding: vi.fn(async () => new Float32Array(384).fill(0.25)),
  cosineSimilarity: vi.fn(() => 0.85),
  EMBEDDING_MODEL_ID: 'Xenova/all-MiniLM-L6-v2',
}));
vi.mock('../lib/local-relationship-classifier.js', () => ({
  classifyRelationship: vi.fn().mockResolvedValue({ ok: false, reason: 'no_llm_key' }),
  RELATIONSHIP_TYPES: ['supersedes', 'conflicts_with', 'contradicts', 'duplicates', 'refines', 'implements', 'depends_on', 'relates_to'],
}));

import { createLocalDb } from '../lib/local-db.js';
import { createLocalGatewayClient } from '../lib/local-gateway-client.js';
import { dispatchTool } from '../commands/mcp.js';
import { applyJudgement } from '../lib/curation/mark.js';
import { listJudgements } from '../lib/curation/judgements-db.js';
import { runMarkCommand } from '../commands/mark.js';
import type { EnvironmentConfig } from '../lib/config.js';
import { rmDir } from './helpers/rm-dir.js';

vi.setConfig({ testTimeout: process.platform === 'win32' ? 60_000 : 30_000 });

function seedRow(dbPath: string, id: string, title: string, summary = 'Decision rationale details.'): void {
  const raw = new DatabaseSync(dbPath);
  try {
    raw.prepare(`INSERT INTO decisions (id, title, summary, platform) VALUES (?, ?, ?, 'git')`).run(id, title, summary);
  } finally {
    raw.close();
  }
}

describe('local short UUID prefix lookup', () => {
  let root: string;
  let dbPath: string;
  let localEnv: EnvironmentConfig;

  const idMain = '5021c641-46a3-436b-be90-7ec8c252121b';
  const idOther = '9f8e7d6c-1111-4222-8333-444455556666';
  const idEdgeF = 'fffffff0-aaaa-4bbb-8ccc-dddddddddddd';
  const idAmbig1 = '12345670-0000-4000-8000-000000000001';
  const idAmbig2 = '12345670-0000-4000-8000-000000000002';
  const idNonUuid = 'custom-legacy-id';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'align-short-id-'));
    dbPath = path.join(root, 'local.db');
    localEnv = { mode: 'local-embedded', localDbPath: dbPath, gatewayUrl: '' };

    const db = createLocalDb(dbPath);
    db.close();
    seedRow(dbPath, idMain, 'Primary check verdict decision');
    seedRow(dbPath, idOther, 'Linked downstream decision');
    seedRow(dbPath, idEdgeF, 'All-f boundary prefix decision');
    seedRow(dbPath, idAmbig1, 'Ambiguous alpha');
    seedRow(dbPath, idAmbig2, 'Ambiguous beta');
    seedRow(dbPath, idNonUuid, 'Legacy non-UUID decision');

    const db2 = createLocalDb(dbPath);
    try {
      db2.setEmbedding(idMain, new Float32Array(384).fill(0.25), 'Xenova/all-MiniLM-L6-v2');
      db2.insertLink({ sourceId: idMain, targetId: idOther, relation: 'supersedes', confidence: 0.95 });
    } finally {
      db2.close();
    }
  });

  afterEach(() => {
    rmDir(root);
  });

  it('resolves 7-char, uppercase, hyphen-crossing, and f-boundary prefixes while keeping exact non-UUID lookup', () => {
    const db = createLocalDb(dbPath);
    try {
      expect(db.getDecisionById(idMain)?.id).toBe(idMain);
      expect(db.getDecisionById(idNonUuid)?.id).toBe(idNonUuid);
      expect(db.getDecisionById('5021c64')?.id).toBe(idMain);
      expect(db.getDecisionById('5021C64')?.id).toBe(idMain);
      expect(db.getDecisionById('5021c641-')?.id).toBe(idMain);
      expect(db.getDecisionById('5021C641-46A3')?.id).toBe(idMain);
      expect(db.getDecisionById(idMain.toUpperCase())?.id).toBe(idMain);
      expect(db.getDecisionById('fffffff')?.id).toBe(idEdgeF);
    } finally {
      db.close();
    }
  });

  it('rejects prefixes shorter than 7 chars, non-hex strings, and SQL LIKE wildcards', () => {
    const db = createLocalDb(dbPath);
    try {
      expect(db.getDecisionById('5021c6')).toBeNull();
      expect(db.getDecisionById('5021c6%')).toBeNull();
      expect(db.getDecisionById('5021c6_')).toBeNull();
      expect(db.getDecisionById('_______')).toBeNull();
      expect(db.getDecisionById('%%%%%%%')).toBeNull();
      expect(db.getDecisionById('custom-')).toBeNull();
      expect(db.getDecisionById('deadbee')).toBeNull();
    } finally {
      db.close();
    }
  });

  it('resolves short prefixes across getDecision, ratifyDecision, checkDrift, getImpact, and MCP tools', async () => {
    const client = createLocalGatewayClient(dbPath, { cwd: root });
    try {
      const shown = await client.getDecision('5021c64');
      expect(shown.id).toBe(idMain);

      const rationale = (await dispatchTool('align_get_decision_rationale', { decision_id: '5021c64' }, client as never, localEnv)) as Record<string, unknown>;
      expect(rationale['decision_id']).toBe(idMain);
      expect(rationale['title']).toBe('Primary check verdict decision');

      const impact = (await dispatchTool('align_get_impact', { decision_id: '5021c64' }, client as never, localEnv)) as { upstream: unknown[]; downstream: unknown[] };
      expect(impact.downstream).toHaveLength(1);

      const drift = (await dispatchTool('align_check_drift', { decision_id: '5021c64', content: 'proposed code' }, client as never, localEnv)) as { decisionId: string; score: number | null; drifted: boolean | null };
      expect(drift.decisionId).toBe(idMain);
      expect(drift.score).not.toBeNull();
      expect(drift.drifted).toBe(false);

      const ratified = await client.ratifyDecision('5021c64', { ratifiedBy: 'dev@example.com' });
      expect(ratified.alreadyRatified).toBe(false);
      const second = await client.ratifyDecision('5021c64', { ratifiedBy: 'other@example.com' });
      expect(second.alreadyRatified).toBe(true);
      expect(second.ratifiedBy).toBe('dev@example.com');
    } finally {
      client.close();
    }
  });

  it('resolves short prefixes in align_mark and align mark and stores canonical full UUIDs in local_judgements', async () => {
    const judge = { judgeId: 'judge-1', judgeLabel: 'Dev' };
    const client = createLocalGatewayClient(dbPath, { cwd: root });
    try {
      const out = (await dispatchTool(
        'align_mark',
        { decision_id: '5021c64', kind: 'note', text: 'Verified via short prefix' },
        client as never,
        localEnv,
        undefined,
        { judge: async () => judge },
      )) as { recorded: boolean };
      expect(out.recorded).toBe(true);

      // Stored row must carry the canonical 36-char UUID, never the 7-char prefix
      const rows = listJudgements(dbPath, judge.judgeId, idMain);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.decision_id).toBe(idMain);

      // CLI --list accepts the short prefix too
      const printed: string[] = [];
      const code = await runMarkCommand(['5021c64'], { list: true }, {
        out: (l) => printed.push(l),
        err: (l) => printed.push(l),
        graphPath: () => dbPath,
        judge: async () => judge,
        lastCheck: () => null,
        isTty: () => true,
        head: async () => null,
      });
      expect(code).toBe(0);
      expect(printed.some((l) => l.includes('Verified via short prefix'))).toBe(true);

      // Self-replacement via short vs full UUID must be caught after canonical resolution
      expect(() => applyJudgement(
        { dbPath, judge, origin: { via: 'cli' } },
        { action: 'replaces', newer: '5021c64', older: idMain },
      )).toThrow(/two different decisions/i);
    } finally {
      client.close();
    }
  });

  it('throws a clear ambiguity error across all lookup paths when a prefix matches multiple decisions', async () => {
    const client = createLocalGatewayClient(dbPath, { cwd: root });
    const judge = { judgeId: 'judge-1', judgeLabel: 'Dev' };
    try {
      await expect(client.getDecision('1234567')).rejects.toThrow(/ambiguous/i);
      await expect(client.ratifyDecision('1234567', { ratifiedBy: 'dev@example.com' })).rejects.toThrow(/ambiguous/i);
      await expect(client.checkDrift('1234567', 'code')).rejects.toThrow(/ambiguous/i);
      await expect(client.getImpact('1234567')).rejects.toThrow(/ambiguous/i);
      await expect(dispatchTool('align_get_decision_rationale', { decision_id: '1234567' }, client as never, localEnv)).rejects.toThrow(/ambiguous/i);
      await expect(dispatchTool(
        'align_mark',
        { decision_id: '1234567', kind: 'note', text: 'note' },
        client as never,
        localEnv,
        undefined,
        { judge: async () => judge },
      )).rejects.toThrow(/ambiguous/i);
    } finally {
      client.close();
    }
  });

  it('uses the PRIMARY KEY B-tree index rather than scanning the decisions table for prefix ranges', () => {
    const raw = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const plan = raw
        .prepare('EXPLAIN QUERY PLAN SELECT id FROM decisions WHERE id >= ? AND id < ? ORDER BY id LIMIT 2')
        .all('5021c64', '5021c65') as Array<{ detail: string }>;
      const text = plan.map((r) => r.detail).join(' ');
      expect(text).toMatch(/SEARCH decisions USING .*INDEX/i);
      expect(text).not.toMatch(/SCAN decisions/i);
    } finally {
      raw.close();
    }
  });
});
