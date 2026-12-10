// The model path. A classifier can call a draft ADR the replacement of an accepted decision, and a
// `supersedes` edge retires that decision (isSuperseded). A doc that is not standing never writes one: the verdict is
// written as conflicts_with, the answer the pair resolver gives any change nothing has decided yet. The classifiers are
// faked at their own boundary; the edge is written through the real writers.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyCandidates } from '../lib/local-candidate-classify.js';
import { createLocalDb } from '../lib/local-db.js';
import { relinkWithV1 } from '../lib/local-relink.js';
import type { SetOutcome } from '../lib/local-set-classifier.js';

/*
 * TEST LIST
 * 1. classifyCandidates, v1 and v0: a Draft ADR subject whose verdict is supersedes comes back conflicts_with;
 *    a Rejected one's partially_supersedes likewise. Control: an Accepted ADR keeps supersedes.
 * 2. relinkWithV1 --apply: a Draft ADR source re-typed to supersedes is written as conflicts_with, and the accepted
 *    decision is not retired. Control: an Accepted source is written as supersedes.
 */

const adrText = (status: string) => `# ADR 0002: GraphQL\n\nStatus: ${status}\n\n## Decision\n\nNew endpoints are GraphQL. They replace REST.\n`;
const subject = (status: string) => ({ title: 'ADR 0002: GraphQL', summary: adrText(status), decidedAt: '2026-02-01T00:00:00Z', platform: 'docs' });
const CANDIDATE = [{ id: 'old', title: 'ADR 0001: REST', summary: 'Status: Accepted\n\nThe API is REST.', similarity: 0.9, platform: 'docs', decidedAt: '2026-01-01T00:00:00Z' }];

const setSays = (relation: string) => vi.fn(async (): Promise<SetOutcome> => ({ ok: true, verdicts: [{ relation, confidence: 0.9 }] }));
const pairSays = (type: string) => vi.fn(async () => ({ ok: true as const, relationship: { type, confidence: 0.9 } }));
const typed = async (status: string, version: 'v0' | 'v1', relation: string) => {
  vi.stubEnv('ALIGN_DETECTOR', version);
  const set = setSays(relation);
  const pair = pairSays(relation);
  const out = await classifyCandidates(subject(status), CANDIDATE, 'candidate-first', { set: set as never, pair: pair as never });
  // The detector the case names is the one that ran, or the v0 case would be a second v1 case.
  expect([out.version, set.mock.calls.length, pair.mock.calls.length]).toEqual(version === 'v1' ? ['v1', 1, 0] : ['v0', 0, 1]);
  const o = out.outcomes[0]!;
  return o.ok ? o.relationship.type : `failed:${o.reason}`;
};

afterEach(() => { vi.unstubAllEnvs(); });

describe('1. classifyCandidates never lets a doc that is not standing supersede', () => {
  it.each(['v1', 'v0'] as const)('%s: a Draft ADR\'s supersedes is written as conflicts_with', async (v) => {
    expect(await typed('Draft', v, 'supersedes')).toBe('conflicts_with');
  });
  it('a Rejected ADR\'s partially_supersedes is written as conflicts_with', async () => {
    expect(await typed('Rejected', 'v1', 'partially_supersedes')).toBe('conflicts_with');
  });
  it.each(['v1', 'v0'] as const)('control, %s: an Accepted ADR keeps supersedes', async (v) => {
    expect(await typed('Accepted', v, 'supersedes')).toBe('supersedes');
  });
});

describe('2. relink writes the same rule', () => {
  let dir: string;
  let dbPath: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'align-draft-relink-'));
    dbPath = path.join(dir, 'graph.db');
    createLocalDb(dbPath).close();
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const seed = (status: string) => {
    const x = new DatabaseSync(dbPath);
    try {
      x.prepare(`INSERT INTO decisions (id, title, summary, platform, decided_at) VALUES (?, ?, ?, 'docs', ?)`).run('new', 'ADR 0002: GraphQL', adrText(status), '2026-02-01T00:00:00Z');
      x.prepare(`INSERT INTO decisions (id, title, summary, platform, decided_at) VALUES (?, ?, ?, 'docs', ?)`).run('old', 'ADR 0001: REST', 'Status: Accepted\n\nThe API is REST.', '2026-01-01T00:00:00Z');
    } finally { x.close(); }
    const db = createLocalDb(dbPath);
    try { db.replaceLink({ sourceId: 'new', targetId: 'old', relation: 'relates', confidence: 0.6 }); } finally { db.close(); }
  };
  const relationAndRetired = () => {
    const db = createLocalDb(dbPath);
    try {
      return { relations: db.listLinks({ decisionId: 'old' }).map((l) => l.relation), retired: db.isSuperseded('old') };
    } finally { db.close(); }
  };

  it('a Draft source is written as conflicts_with, and the accepted decision is not retired', async () => {
    seed('Draft');
    await relinkWithV1(dbPath, { apply: true, replace: true, maxCalls: 5 }, setSays('supersedes'));
    expect(relationAndRetired()).toEqual({ relations: ['conflicts_with'], retired: false });
  });

  it('a Draft source with an old v0 supersedes: additive --apply writes nothing, so a later --replace can repair the pair', async () => {
    seed('Draft');
    const db = createLocalDb(dbPath);
    try { db.replaceLink({ sourceId: 'new', targetId: 'old', relation: 'supersedes', confidence: 0.9 }); } finally { db.close(); }
    expect(relationAndRetired()).toEqual({ relations: ['supersedes'], retired: true });
    const additive = await relinkWithV1(dbPath, { apply: true, replace: false, maxCalls: 5 }, setSays('supersedes'));
    expect([additive.proposed.length, additive.written.length, additive.heldForReplace]).toEqual([1, 0, 1]);
    expect(relationAndRetired()).toEqual({ relations: ['supersedes'], retired: true });
    await relinkWithV1(dbPath, { apply: true, replace: true, maxCalls: 5 }, setSays('supersedes'));
    expect(relationAndRetired()).toEqual({ relations: ['conflicts_with'], retired: false });
  });

  it('control: additive --apply still writes a verdict the model gave as is', async () => {
    seed('Draft');
    await relinkWithV1(dbPath, { apply: true, replace: false, maxCalls: 5 }, setSays('conflicts_with'));
    expect(relationAndRetired().relations.sort()).toEqual(['conflicts_with', 'relates']);
  });

  it('control: an Accepted source is written as supersedes, and retires the old one', async () => {
    seed('Accepted');
    await relinkWithV1(dbPath, { apply: true, replace: true, maxCalls: 5 }, setSays('supersedes'));
    expect(relationAndRetired()).toEqual({ relations: ['supersedes'], retired: true });
  });
});
