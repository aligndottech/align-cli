import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

vi.mock('../lib/similarity/embedding-matrix.js', async () =>
  (await import('./helpers/mocked-cosine-matrix.js')).mockedCosineMatrixModule());
vi.mock('../lib/local-embeddings.js', () => ({
  getEmbedding: vi.fn(async () => new Float32Array(384).fill(0.1)),
  cosineSimilarity: vi.fn(() => 0.9),
  EMBEDDING_MODEL_ID: 'Xenova/all-MiniLM-L6-v2',
}));
vi.mock('../lib/local-relationship-classifier.js', () => ({
  classifyRelationship: vi.fn().mockResolvedValue({ ok: false, reason: 'no_llm_key' }),
  RELATIONSHIP_TYPES: ['supersedes', 'conflicts_with', 'contradicts', 'duplicates', 'refines', 'implements', 'depends_on', 'relates_to'],
}));

import { fetchDocsItems } from '../lib/fetchers/docs.js';
import { createLocalGatewayClient } from '../lib/local-gateway-client.js';
import { createLocalDb } from '../lib/local-db.js';
import { decisionsFromLocalGraph } from '../lib/context-from-graph.js';
import { currentRepoIdentity, repoFromSourceUrl } from '../lib/repo-identity.js';
import { refIdentityFor } from '../lib/decision-refs.js';
import { scanSourceUrl } from '../lib/share/secret-scan.js';
import { rmDir } from './helpers/rm-dir.js';

vi.setConfig({ testTimeout: process.platform === 'win32' ? 60_000 : 30_000 });

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo(dir: string, remote: string | null, agentsBody: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-b', 'main', '-q'], dir);
  git(['config', 'user.email', 'dev@example.com'], dir);
  git(['config', 'user.name', 'Dev'], dir);
  if (remote) git(['remote', 'add', 'origin', remote], dir);
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), agentsBody);
  git(['add', 'AGENTS.md'], dir);
  git(['commit', '-q', '-m', 'docs: add agent instructions because rules must be explicit'], dir);
}

describe('remoteless repo docs scoping and collision safety', () => {
  let root: string;
  let dbPath: string;
  let savedGitEnv: Array<[string, string | undefined]>;

  // The fixtures commit and the code under test runs git in this process, so a GIT_DIR or GIT_WORK_TREE
  // inherited from a hook would aim both at the invoking repo whatever the cwd.
  beforeEach(() => {
    savedGitEnv = Object.entries(process.env).filter(([key]) => key.startsWith('GIT_'));
    for (const [key] of savedGitEnv) delete process.env[key];
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'align-remoteless-docs-'));
    dbPath = path.join(root, 'local.db');
  });

  afterEach(() => {
    for (const [key, value] of savedGitEnv) process.env[key] = value;
    rmDir(root);
  });

  it('keeps identical AGENTS.md sections from two remoteless repos distinct and isolated from hosted repos', async () => {
    const repoA = path.join(root, 'repo-alpha');
    const repoB = path.join(root, 'repo-beta');
    const repoHosted = path.join(root, 'repo-hosted');
    initRepo(repoA, null, '# Alpha\n\n## Testing\n\nAlpha requires pytest with -x and no network mocks.\n');
    initRepo(repoB, null, '# Beta\n\n## Testing\n\nBeta requires go test -race across every package.\n');
    initRepo(repoHosted, 'https://github.com/example/hosted-app.git', '# Hosted\n\n## Deployment\n\nDeploy only from tagged release branches.\n');

    for (const dir of [repoA, repoB, repoHosted]) {
      const { items } = await fetchDocsItems({ limit: 50, cwd: dir });
      const client = createLocalGatewayClient(dbPath, { cwd: dir });
      try {
        await client.ingestBatch(items, { classify: false });
      } finally {
        client.close();
      }
    }

    const raw = new DatabaseSync(dbPath, { readOnly: true });
    let rows: Array<{ repo: string | null; source_url: string; title: string; summary: string }>;
    try {
      rows = raw.prepare('SELECT repo, source_url, title, summary FROM decisions ORDER BY rowid').all() as typeof rows;
    } finally {
      raw.close();
    }

    const testingRows = rows.filter((r) => r.title === 'Testing');
    expect(testingRows).toHaveLength(2);
    expect(testingRows.some((r) => r.summary.includes('pytest'))).toBe(true);
    expect(testingRows.some((r) => r.summary.includes('go test -race'))).toBe(true);
    expect(testingRows[0]!.source_url).not.toBe(testingRows[1]!.source_url);
    expect(testingRows[0]!.repo).not.toBeNull();
    expect(testingRows[1]!.repo).not.toBeNull();
    expect(testingRows[0]!.repo).not.toBe(testingRows[1]!.repo);

    // Hosted repo URL format stays unchanged
    const hostedRow = rows.find((r) => r.title === 'Deployment');
    expect(hostedRow?.source_url).toBe('https://github.com/example/hosted-app/blob/main/AGENTS.md#deployment');
    expect(hostedRow?.repo).toBe('github.com/example/hosted-app');

    // Downstream readers stay clean on the scoped git://blob URL
    for (const r of testingRows) {
      expect(r.source_url).toMatch(/^git:\/\/blob\/local-[0-9a-f]{12}\/main\/AGENTS\.md#testing$/);
      expect(repoFromSourceUrl(r.source_url)).toBeNull();
      expect(refIdentityFor('docs', r.source_url)).toEqual([]);
      expect(scanSourceUrl(r.source_url)).toEqual([]);
    }

    // Hosted repo SessionStart and searchDecisions see zero leaked rows from remoteless repos
    const sessionCtx = await decisionsFromLocalGraph(repoHosted, {
      env: () => ({ mode: 'local-embedded', localDbPath: dbPath }),
    });
    expect(sessionCtx ?? '').not.toContain('pytest');
    expect(sessionCtx ?? '').not.toContain('go test -race');

    const hostedClient = createLocalGatewayClient(dbPath, { cwd: repoHosted });
    try {
      const search = await hostedClient.searchDecisions('pytest go test race', 10);
      expect(search.results.some((r) => r.summary.includes('pytest') || r.summary.includes('go test -race'))).toBe(false);
    } finally {
      hostedClient.close();
    }

    // hasDocsForRepo recognizes imported remoteless repos and hosted repos alike
    const [idA, idB, idHosted] = await Promise.all([
      currentRepoIdentity({ cwd: repoA }),
      currentRepoIdentity({ cwd: repoB }),
      currentRepoIdentity({ cwd: repoHosted }),
    ]);
    const db = createLocalDb(dbPath);
    try {
      expect(db.hasDocsForRepo(idA!)).toBe(true);
      expect(db.hasDocsForRepo(idB!)).toBe(true);
      expect(db.hasDocsForRepo(idHosted!)).toBe(true);
      expect(db.hasDocsForRepo(path.join(root, 'never-imported'))).toBe(false);
    } finally {
      db.close();
    }
  });

  it('gives a linked worktree of a remoteless repo the same doc URL and repo identity as the main checkout', async () => {
    const mainDir = path.join(root, 'main-repo');
    const wtDir = path.join(root, 'wt-repo');
    initRepo(mainDir, null, '# Main\n\n## Policy\n\nAlways validate inputs at the boundary.\n');
    git(['worktree', 'add', '-b', 'feature', wtDir], mainDir);

    // Worktrees cannot share a branch, so only the scope segment of the URL and the repo identity are compared.
    const mainDocs = await fetchDocsItems({ limit: 50, cwd: mainDir });
    const wtDocs = await fetchDocsItems({ limit: 50, cwd: wtDir });

    const scopeOf = (url: string) => /^git:\/\/blob\/(local-[0-9a-f]{12})\//.exec(url)?.[1];
    expect(scopeOf(mainDocs.items[0]!.source_url!)).toBeTruthy();
    expect(scopeOf(wtDocs.items[0]!.source_url!)).toBe(scopeOf(mainDocs.items[0]!.source_url!));

    const mainClient = createLocalGatewayClient(dbPath, { cwd: mainDir });
    try {
      await mainClient.ingestBatch(mainDocs.items, { classify: false });
    } finally {
      mainClient.close();
    }
    const wtClient = createLocalGatewayClient(dbPath, { cwd: wtDir });
    try {
      await wtClient.ingestBatch(wtDocs.items, { classify: false });
    } finally {
      wtClient.close();
    }

    const db = createLocalDb(dbPath);
    try {
      const repos = db.listRepos();
      expect(repos).toHaveLength(1);
      expect(db.hasDocsForRepo(repos[0]!)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('canonicalizes symlinked checkouts to the same local scope token', async (ctx) => {
    const realDir = path.join(root, 'real-repo');
    const linkDir = path.join(root, 'link-repo');
    initRepo(realDir, null, '# Symlink\n\n## Rules\n\nAlways resolve canonical paths before hashing.\n');
    try {
      fs.symlinkSync(realDir, linkDir, 'junction');
    } catch {
      ctx.skip();
    }

    const a = await fetchDocsItems({ limit: 50, cwd: realDir });
    const b = await fetchDocsItems({ limit: 50, cwd: linkDir });
    expect(a.items[0]!.source_url).toMatch(/^git:\/\/blob\/local-[0-9a-f]{12}\/main\/AGENTS\.md#rules$/);
    expect(a.items[0]!.source_url).toBe(b.items[0]!.source_url);
  });

  it('degrades gracefully to unscoped git://blob and null repo outside a git repository and in a bare repo', async () => {
    const plainDir = path.join(root, 'plain-dir');
    fs.mkdirSync(plainDir, { recursive: true });
    fs.writeFileSync(path.join(plainDir, 'AGENTS.md'), '# Plain\n\n## Notes\n\nPlain directory instructions long enough to keep.\n');

    const { items } = await fetchDocsItems({ limit: 50, cwd: plainDir });
    expect(items).toHaveLength(1);
    expect(items[0]!.source_url).toBe('git://blob/main/AGENTS.md#notes');

    const client = createLocalGatewayClient(dbPath, { cwd: plainDir });
    try {
      await client.ingestBatch(items, { classify: false });
    } finally {
      client.close();
    }
    const db = createLocalDb(dbPath);
    try {
      const rows = db.listDecisions();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.repo).toBeNull();
    } finally {
      db.close();
    }

    const bareDir = path.join(root, 'bare.git');
    fs.mkdirSync(bareDir, { recursive: true });
    git(['init', '--bare', '-q'], bareDir);
    expect(await currentRepoIdentity({ cwd: bareDir })).toBeNull();
  });

  it('keeps the repo of a remoteless docs row when a sync from another repo finishes its unfinished ingest', async () => {
    const repoA = path.join(root, 'repo-alpha');
    const repoHosted = path.join(root, 'repo-hosted');
    initRepo(repoA, null, '# Alpha\n\n## Testing\n\nAlpha requires pytest with -x and no network mocks.\n');
    initRepo(repoHosted, 'https://github.com/example/hosted-app.git', '# Hosted\n\n## Deployment\n\nDeploy only from tagged release branches.\n');

    const { items } = await fetchDocsItems({ limit: 50, cwd: repoA });
    const importer = createLocalGatewayClient(dbPath, { cwd: repoA });
    try {
      await importer.ingestBatch(items, { classify: false });
    } finally {
      importer.close();
    }

    const raw = new DatabaseSync(dbPath);
    let stored: Array<{ id: string; repo: string | null }>;
    try {
      raw.exec('UPDATE decisions SET enriched_at = NULL; DELETE FROM decision_embeddings;');
      stored = raw.prepare('SELECT id, repo FROM decisions').all() as typeof stored;
    } finally {
      raw.close();
    }
    expect(stored).toHaveLength(1);
    expect(stored[0]!.repo).toBe(await currentRepoIdentity({ cwd: repoA }));

    const sync = createLocalGatewayClient(dbPath, { cwd: repoHosted });
    try {
      expect(await sync.relinkUnfinished([{ id: stored[0]!.id, keyed: false }])).toMatchObject({ embedded: 1 });
    } finally {
      sync.close();
    }

    const after = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(after.prepare('SELECT repo FROM decisions WHERE id = ?').get(stored[0]!.id)).toEqual({ repo: stored[0]!.repo });
    } finally {
      after.close();
    }
  });
});
