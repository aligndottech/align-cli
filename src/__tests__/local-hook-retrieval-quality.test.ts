import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Ranking is driven by the mocked cosineSimilarity below; see helpers/mocked-cosine-matrix.ts.
vi.mock('../lib/similarity/embedding-matrix.js', async () =>
  (await import('./helpers/mocked-cosine-matrix.js')).mockedCosineMatrixModule());
// Two topics by text: anything with the word "schema" sits on topic 1, everything else on topic 2 ("schemas/v1/**" in front matter is not the word).
vi.mock('../lib/local-embeddings.js', () => ({
  getEmbedding: vi.fn(async (text: string) => new Float32Array(384).fill(/\bschema\b/i.test(text) ? 1 : 2)),
  cosineSimilarity: vi.fn((a: Float32Array, b: Float32Array) => (a[0] === b[0] ? 0.9 : 0)),
  EMBEDDING_MODEL_ID: 'Xenova/all-MiniLM-L6-v2',
}));
vi.mock('../lib/local-relationship-classifier.js', () => ({
  classifyRelationship: vi.fn().mockResolvedValue({ ok: false, reason: 'no_llm_key' }),
  RELATIONSHIP_TYPES: ['relates_to'],
}));

import { createLocalGatewayClient } from '../lib/local-gateway-client.js';

vi.setConfig({ testTimeout: process.platform === 'win32' ? 60_000 : 30_000 });

/*
 * TEST LIST (Minerva's field notes on 0.78.0; Vassiliy Lakhonin's ADR 0003 case, 2 Dec)
 * 1. An ADR and three doc-only commits that edited it all match: the hook's five hold the ADR once.
 * 2. A commit that changed the ADR and code is its own decision and keeps its place.
 * 3. An ADR whose front matter `affects:` covers the edited file is shown first, marked found_by 'affects',
 *    even when similarity alone would not retrieve it.
 * 4. The same ADR is not added for a file its globs do not cover.
 */

const ADR_URL = 'https://github.com/acme/app/blob/main/docs/adr/0003-breaking-schema.md';
const ADR_TEXT = '# ADR 0003: Breaking schema changes\n\nRenaming a required schema field needs a major version.';
const commitText = (subject: string, files: string[]) =>
  `${subject}\n\nAuthor: a\n\nDate: 2026-01-01T00:00:00Z\n\nFiles changed:\n${files.join('\n')}`;

let dir: string;
let dbPath: string;
const opened: Array<{ close(): void }> = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-rq-'));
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
type Item = { source_url: string; title: string; raw_text: string; platform: string };
const commit = (n: number, files: string[], subject = `schema commit ${n}`): Item => ({
  source_url: `https://github.com/acme/app/commit/${String(n).padStart(40, '0')}`,
  title: subject, raw_text: commitText(subject, files), platform: 'git',
});

async function ingest(c: ReturnType<typeof client>, items: Item[]): Promise<Map<string, string>> {
  const { snapshots } = await c.ingestBatch(items.map((i) => ({ ...i, created_at: undefined })));
  return new Map(items.map((i, n) => [i.title, snapshots[n]!.id]));
}

describe('the edit hook retrieval: one ADR takes one place', () => {
  it('folds the doc-only commits that edited a retrieved ADR into it', async () => {
    const c = client();
    const ids = await ingest(c, [
      { source_url: ADR_URL, title: 'ADR 0003: Breaking schema changes', raw_text: ADR_TEXT, platform: 'docs' },
      commit(1, ['docs/adr/0003-breaking-schema.md'], 'schema: draft ADR 0003'),
      commit(2, ['docs/adr/0003-breaking-schema.md'], 'schema: accept ADR 0003'),
      commit(3, ['docs/adr/0003-breaking-schema.md', 'docs/adr/README.md'], 'schema: index ADR 0003'),
      commit(4, ['src/a.ts'], 'schema validation for a'),
      commit(5, ['src/b.ts'], 'schema validation for b'),
      commit(6, ['src/c.ts'], 'schema validation for c'),
      commit(7, ['src/d.ts'], 'schema validation for d'),
    ]);
    const r = await c.checkAlignment('rename the schema field', 'schemas/v1/x.json', { depth: 'related' });
    const shown = r.relevant_decisions.map((d) => d.id);
    expect(shown.filter((id) => id === ids.get('ADR 0003: Breaking schema changes'))).toHaveLength(1);
    for (const t of ['schema: draft ADR 0003', 'schema: accept ADR 0003', 'schema: index ADR 0003']) expect(shown).not.toContain(ids.get(t));
    // The places the ADR's history would have taken go to other decisions.
    expect(shown.filter((id) => ['schema validation for a', 'schema validation for b', 'schema validation for c', 'schema validation for d'].map((t) => ids.get(t)).includes(id))).toHaveLength(4);
  });

  it('keeps a commit that changed the ADR and code', async () => {
    const c = client();
    const ids = await ingest(c, [
      { source_url: ADR_URL, title: 'ADR 0003: Breaking schema changes', raw_text: ADR_TEXT, platform: 'docs' },
      commit(1, ['docs/adr/0003-breaking-schema.md', 'src/schema.ts'], 'schema: ADR 0003 and its validator'),
    ]);
    const r = await c.checkAlignment('rename the schema field', 'schemas/v1/x.json', { depth: 'related' });
    expect(r.relevant_decisions.map((d) => d.id)).toContain(ids.get('schema: ADR 0003 and its validator'));
  });
});

describe('the edit hook retrieval: an ADR that names the file in affects:', () => {
  const GOVERNING = '---\nstatus: accepted\naffects:\n  - schemas/v1/**\n---\n# ADR 0009: Versioned payloads\n\nPayloads under v1 are frozen.';

  it('comes first for a governed file, though similarity would not find it', async () => {
    const c = client();
    const ids = await ingest(c, [
      { source_url: 'https://github.com/acme/app/blob/main/docs/adr/0009-payloads.md', title: 'ADR 0009: Versioned payloads', raw_text: GOVERNING, platform: 'docs' },
      commit(1, ['src/a.ts'], 'schema validation for a'),
    ]);
    // "Payloads under v1 are frozen" never says the word, so the mocked embedding puts it on the other topic.
    const r = await c.checkAlignment('rename the schema field', path.join(dir, 'schemas/v1/agenda.json'), { depth: 'related' });
    expect(r.relevant_decisions[0]?.id).toBe(ids.get('ADR 0009: Versioned payloads'));
    expect((r.relevant_decisions[0] as { found_by?: string }).found_by).toBe('affects');
    expect(r.relevant_decisions.map((d) => d.id)).toContain(ids.get('schema validation for a'));
  });

  it('is not added for a file its globs do not cover', async () => {
    const c = client();
    const ids = await ingest(c, [
      { source_url: 'https://github.com/acme/app/blob/main/docs/adr/0009-payloads.md', title: 'ADR 0009: Versioned payloads', raw_text: GOVERNING, platform: 'docs' },
      commit(1, ['src/a.ts'], 'schema validation for a'),
    ]);
    const r = await c.checkAlignment('rename the schema field', path.join(dir, 'src/other.ts'), { depth: 'related' });
    expect(r.relevant_decisions.map((d) => d.id)).not.toContain(ids.get('ADR 0009: Versioned payloads'));
  });
});

// #768 review: affects: hardening.
describe('the edit hook retrieval: affects: pins only what it should', () => {
  const adr = (n: number, affects: string, repo = 'acme/app') => ({
    source_url: `https://github.com/${repo}/blob/main/docs/adr/00${n}-rule.md`,
    title: `ADR 00${n}: rule ${n}`,
    raw_text: `---\naffects: ${affects}\n---\n# ADR 00${n}: rule ${n}\n\nPayloads stay frozen ${n}.`,
    platform: 'docs',
  });

  it('pins nothing for a catch-all ** glob', async () => {
    const c = client();
    const ids = await ingest(c, [adr(1, '"**"'), commit(1, ['src/a.ts'], 'schema validation for a')]);
    const r = await c.checkAlignment('rename the schema field', path.join(dir, 'src/other.ts'), { depth: 'related' });
    expect(r.relevant_decisions.map((d) => d.id)).not.toContain(ids.get('ADR 001: rule 1'));
  });

  it('pins nothing for a catch-all **/* glob', async () => {
    const c = client();
    const ids = await ingest(c, [adr(2, '"**/*"'), commit(1, ['src/a.ts'], 'schema validation for a')]);
    const r = await c.checkAlignment('rename the schema field', path.join(dir, 'lib/deep/x.ts'), { depth: 'related' });
    expect(r.relevant_decisions.map((d) => d.id)).not.toContain(ids.get('ADR 002: rule 2'));
  });

  it('pins at most two ADRs, so a retrieved decision still shows', async () => {
    const c = client();
    const ids = await ingest(c, [
      adr(1, 'schemas/**'), adr(2, 'schemas/v1/**'), adr(3, 'schemas/v1/*.json'), adr(4, '"schemas/**/*.json"'),
      commit(1, ['src/a.ts'], 'schema validation for a'),
    ]);
    const r = await c.checkAlignment('rename the schema field', path.join(dir, 'schemas/v1/agenda.json'), { depth: 'related' });
    const pinned = r.relevant_decisions.filter((d) => (d as { found_by?: string }).found_by === 'affects');
    expect(pinned).toHaveLength(2);
    expect(r.relevant_decisions.map((d) => d.id)).toContain(ids.get('schema validation for a'));
  });

  it('matches a repo-relative glob when the hook runs from a subfolder (absolute path)', async () => {
    fs.mkdirSync(path.join(dir, '.git'));
    const sub = path.join(dir, 'packages', 'app');
    fs.mkdirSync(sub, { recursive: true });
    const c = createLocalGatewayClient(dbPath, { cwd: sub });
    opened.push(c);
    const ids = await ingest(c, [adr(5, 'packages/app/src/**')]);
    const r = await c.checkAlignment('rename the schema field', path.join(sub, 'src/x.ts'), { depth: 'related' });
    expect(r.relevant_decisions.map((d) => d.id)).toContain(ids.get('ADR 005: rule 5'));
  });

  it('matches a repo-relative glob when the hook runs from a subfolder (relative path)', async () => {
    fs.mkdirSync(path.join(dir, '.git'));
    const sub = path.join(dir, 'packages', 'web');
    fs.mkdirSync(sub, { recursive: true });
    const c = createLocalGatewayClient(dbPath, { cwd: sub });
    opened.push(c);
    const ids = await ingest(c, [adr(6, 'packages/web/lib/**')]);
    const r = await c.checkAlignment('rename the schema field', 'lib/y.ts', { depth: 'related' });
    expect(r.relevant_decisions.map((d) => d.id)).toContain(ids.get('ADR 006: rule 6'));
  });
});

describe('the edit hook retrieval: affects: stays inside the current repo (#768 review)', () => {
  const adrFor = (repo: string, n: number) => ({
    source_url: `https://github.com/${repo}/blob/main/docs/adr/00${n}-rule.md`,
    title: `ADR 00${n} of ${repo}`,
    raw_text: `---\naffects: schemas/v1/**\n---\n# ADR 00${n}\n\nPayloads stay frozen.`,
    platform: 'docs',
  });

  it('does not pin an ADR from another repo whose glob matches the file', async () => {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/app.git'], { cwd: dir });
    const c = client();
    const ids = await ingest(c, [adrFor('acme/app', 1), adrFor('other/svc', 2)]);
    const r = await c.checkAlignment('rename the schema field', path.join(dir, 'schemas/v1/agenda.json'), { depth: 'related' });
    const shown = r.relevant_decisions.map((d) => d.id);
    expect(shown).toContain(ids.get('ADR 001 of acme/app'));
    expect(shown).not.toContain(ids.get('ADR 002 of other/svc'));
  });

  it('matches affects: across every path in opts.paths, deduplicates rows, and respects MAX_GOVERNING', async () => {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/app.git'], { cwd: dir });
    const c = client();
    const ids = await ingest(c, [
      {
        source_url: 'https://github.com/acme/app/blob/main/docs/adr/0010-auth.md',
        title: 'ADR 0010: Auth invariant',
        raw_text: '---\naffects:\n  - src/auth/**\n---\n# ADR 0010\n\nAuth tokens require rotation.',
        platform: 'docs',
      },
      {
        source_url: 'https://github.com/acme/app/blob/main/docs/adr/0011-billing.md',
        title: 'ADR 0011: Billing invariant',
        raw_text: '---\naffects:\n  - src/billing/**\n  - src/auth/**\n---\n# ADR 0011\n\nLedger entries stay append-only.',
        platform: 'docs',
      },
      {
        source_url: 'https://github.com/acme/app/blob/main/docs/adr/0012-extra.md',
        title: 'ADR 0012: Extra invariant',
        raw_text: '---\naffects:\n  - src/billing/**\n---\n# ADR 0012\n\nThird governing doc over cap.',
        platform: 'docs',
      },
      {
        source_url: 'https://github.com/other/svc/blob/main/docs/adr/0099-foreign.md',
        title: 'ADR 0099: Foreign repo',
        raw_text: '---\naffects:\n  - src/billing/**\n---\n# ADR 0099\n\nDifferent repo.',
        platform: 'docs',
      },
      commit(1, ['src/a.ts'], 'schema validation for a'),
    ]);

    // context is README.md (not covered), while paths covers src/auth/session.ts and src/billing/ledger.ts.
    const r = await c.checkAlignment('rename the schema field', path.join(dir, 'README.md'), {
      depth: 'related',
      paths: [path.join(dir, 'README.md'), path.join(dir, 'src/auth/session.ts'), path.join(dir, 'src/billing/ledger.ts')],
    });
    const pinned = r.relevant_decisions.filter((d) => (d as { found_by?: string }).found_by === 'affects');
    expect(pinned).toHaveLength(2);
    expect(new Set(pinned.map((d) => d.id)).size).toBe(2);
    expect(r.relevant_decisions.map((d) => d.id)).not.toContain(ids.get('ADR 0099: Foreign repo'));
    expect(r.relevant_decisions.map((d) => d.id)).toContain(ids.get('schema validation for a'));
  });
});
