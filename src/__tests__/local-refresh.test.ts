/**
 * The background refresh of an imported local graph (local-refresh.ts).
 *
 * Test list:
 *  Trigger (the edit hook's half, synchronous):
 *   1. A repository never imported starts nothing.
 *   2. ALIGN_AUTO_REFRESH=0 starts nothing.
 *   3. Up to date, or further behind than the cap, starts nothing (the stale line keeps saying `align up`).
 *   4. Behind within the cap starts one child: `check --refresh-local`, in the repo, with no provider key and no GIT_DIR.
 *   5. Eight hooks in one cooldown window start one child; the window passed, the next hook starts another.
 *   6. A start that fails gives the claim back, so the next hook tries again.
 *  Runner (the child's half, real git and a real local graph, embeddings faked):
 *   7. Reads the commits after the recorded head and the ADR they changed, with no network call (no provider, so not even
 *      the local model probe), and moves the record to HEAD. With a provider key exported it still calls nothing.
 *      A repo whose docs were never imported gets its commits only.
 *   8. A batch that fails leaves the record where it was.
 *   9. A recorded commit on another branch (a worktree that refreshed there): only the commits HEAD has and it lacks are
 *      read. A commit git does not know (gc after a force-push, a shallow clone): nothing read, record kept.
 *  9b. Started from a subfolder of the repo, the docs are read from the repo's root, under the same names.
 *  10. Further behind than the cap: nothing read, record kept.
 *  11. Never imported: nothing read, nothing recorded.
 *  12. A live holder of the repository's lock: nothing read. A dead holder's lock is taken over.
 *  13. A linked worktree is the same repository: same key, so its refresh waits on the main checkout's lock.
 *  14. Eight repositories recording at once, from eight processes, all keep their record in the one file.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('../lib/similarity/embedding-matrix.js', async () =>
  (await import('./helpers/mocked-cosine-matrix.js')).mockedCosineMatrixModule());
const embed = vi.hoisted(() => ({ fail: false }));
vi.mock('../lib/local-embeddings.js', () => ({
  getEmbedding: vi.fn(async () => { if (embed.fail) throw new Error('embedding failed'); return new Float32Array(384).fill(0.1); }),
  cosineSimilarity: vi.fn().mockReturnValue(0.1),
  EMBEDDING_MODEL_ID: 'Xenova/all-MiniLM-L6-v2',
}));
const graph = vi.hoisted(() => ({ dbPath: '' }));
vi.mock('../lib/config.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  createConfigStore: vi.fn(() => ({ getEnvironment: vi.fn(() => ({ mode: 'local-embedded', localDbPath: graph.dbPath, gatewayUrl: '', authToken: null, tenantId: null })) })),
}));

import { alignStateDir } from '../lib/backfill-state.js';
import { importedHead, recordImportedHead, unreadRange } from '../lib/import-head.js';
import { createLocalDb } from '../lib/local-db.js';
import { PROVIDER_ENV_VARS } from '../lib/llm-providers.js';
import { MAX_REFRESH_COMMITS, REFRESH_COOLDOWN_MS, refreshName, runLocalRefresh, startLocalRefresh } from '../lib/local-refresh.js';
import { acquireLock, lockFile } from '../lib/sync/lock.js';
import { rmDir } from './helpers/rm-dir.js';

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, env: gitEnv, encoding: 'utf8' }).trim();
let seq = 0;
/** A commit the git import keeps: a subject and a body that states why. */
function decide(cwd: string, file = `src/f${++seq}.ts`, content = `export const v${seq} = ${seq};\n`): string {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', `Keep value ${seq} in its own module`, '-m', `We split it out because the old file mixed two owners and kept conflicting (${seq}).`);
  return git(cwd, 'rev-parse', 'HEAD');
}
function newRepo(name: string): string {
  const dir = path.join(root, name);
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  decide(dir);
  return dir;
}
const gitRows = (): Array<{ title: string; platform: string }> => {
  const db = createLocalDb(graph.dbPath);
  try { return db.listDecisions().map((d) => ({ title: d.title, platform: d.platform })); } finally { db.close(); }
};

let root: string;
beforeAll(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'align-refresh-'))); });
afterAll(() => rmDir(root));

describe('the edit hook starts a refresh', () => {
  const head = (behind: number) => ({ key: path.join(root, 'k', '.git'), sha: 'a'.repeat(40), behind });
  let stateDir: string;
  let n = 0;
  beforeEach(() => { stateDir = path.join(root, `state-${++n}`); fs.mkdirSync(stateDir); });
  const deps = (start = vi.fn(async () => ({ ok: true })), now = 1_000_000_000) => ({ env: { HOME: '/h', OPENAI_API_KEY: 'sk-x', GIT_DIR: '/elsewhere' }, stateDir: () => stateDir, now: () => now, start });

  it('not for a repository never imported', () => {
    const d = deps();
    expect(startLocalRefresh(null, root, d)).toBe(false);
    expect(d.start).not.toHaveBeenCalled();
  });

  it('not when ALIGN_AUTO_REFRESH=0', () => {
    const d = deps();
    expect(startLocalRefresh(head(5), root, { ...d, env: { ...d.env, ALIGN_AUTO_REFRESH: '0' } })).toBe(false);
    expect(d.start).not.toHaveBeenCalled();
  });

  it('not when up to date, nor past the cap', () => {
    const d = deps();
    expect(startLocalRefresh(head(0), root, d)).toBe(false);
    expect(startLocalRefresh(head(MAX_REFRESH_COMMITS + 1), root, d)).toBe(false);
    expect(d.start).not.toHaveBeenCalled();
  });

  it('starts one child in the repo, with no provider key and no git pin', () => {
    const d = deps();
    expect(startLocalRefresh(head(MAX_REFRESH_COMMITS), root, d)).toBe(true);
    expect(d.start).toHaveBeenCalledTimes(1);
    const [, argv, , cmd, , env, cwd] = d.start.mock.calls[0] as unknown as [string, string[], undefined, { args: string[] }, string, Record<string, string>, string];
    expect(argv).toEqual(['check', '--refresh-local']);
    expect(cmd.args.slice(-2)).toEqual(['check', '--refresh-local']);
    expect(cwd).toBe(root);
    expect(env['HOME']).toBe('/h');
    expect(env['OPENAI_API_KEY']).toBeUndefined();
    expect(env['GIT_DIR']).toBeUndefined();
  });

  it('eight hooks in one window start one child; after the window the next starts another', () => {
    const d = deps();
    const started = Array.from({ length: 8 }, () => startLocalRefresh(head(3), root, d));
    expect(started.filter(Boolean)).toHaveLength(1);
    expect(d.start).toHaveBeenCalledTimes(1);
    expect(startLocalRefresh(head(3), root, deps(d.start, 1_000_000_000 + REFRESH_COOLDOWN_MS + 1))).toBe(true);
    expect(d.start).toHaveBeenCalledTimes(2);
  });

  it('gives the claim back when the child could not start', async () => {
    const d = deps(vi.fn(async () => ({ ok: false })));
    expect(startLocalRefresh(head(3), root, d)).toBe(true);
    await vi.waitFor(() => expect(fs.readdirSync(stateDir).filter((f) => f.endsWith('.bgclaim'))).toHaveLength(0), { timeout: 2000 });
    expect(startLocalRefresh(head(3), root, d)).toBe(true);
  });
});

describe('the refresh child', () => {
  let repo: string;
  const fetchSpy = vi.fn();
  beforeEach(() => {
    repo = newRepo(`repo-${++seq}`);
    graph.dbPath = path.join(root, `graph-${seq}.db`);
    embed.fail = false;
    fetchSpy.mockReset();
    vi.stubGlobal('fetch', fetchSpy);
    // No provider at all: the case where choosing a detector would probe the local model server.
    for (const k of PROVIDER_ENV_VARS) vi.stubEnv(k, '');
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  const adr = (n: string, title: string): string => decide(repo, `docs/adr/${n}.md`, `# ${title}\n\nWe decided this because the alternative failed under load twice and nobody could say why it would not again.\n`);

  it('reads the new commits and the changed ADR, calls nothing outside, and moves the record to HEAD', async () => {
    // The docs are already in the graph, read from inside the repo as `align connect docs` reads them.
    adr('0001-sessions-in-postgres', 'Sessions live in Postgres');
    const { fetchDocsItems } = await import('../lib/fetchers/docs.js');
    const { createGatewayClient } = await import('../lib/gateway-client.js');
    const startCwd = process.cwd();
    process.chdir(repo);
    try {
      const client = createGatewayClient({ mode: 'local-embedded', localDbPath: graph.dbPath } as never);
      await client.ingestBatch((await fetchDocsItems({ limit: 50, cwd: repo })).items, { classify: false, keyed: true });
      (client as unknown as { close(): void }).close();
      await recordImportedHead(repo);
      const before = (await importedHead(repo))!.sha;
      decide(repo); decide(repo);
      adr('0002-queue-in-redis', 'The job queue lives in Redis');
      const tip = git(repo, 'rev-parse', 'HEAD');
      expect((await importedHead(repo))!.behind).toBe(3);

      expect(await runLocalRefresh(repo)).toBe('refreshed');

      const rows = gitRows();
      expect(rows.filter((r) => r.platform === 'git')).toHaveLength(3);
      expect(rows.some((r) => r.platform === 'docs' && /Redis/.test(r.title))).toBe(true);
      const after = await importedHead(repo);
      expect(after).toMatchObject({ sha: tip, behind: 0 });
      expect(after!.sha).not.toBe(before);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      process.chdir(startCwd);
    }
  });

  it('leaves the docs alone in a repo whose docs were never imported', async () => {
    await recordImportedHead(repo);
    decide(repo);
    adr('0001-sessions-in-postgres', 'Sessions live in Postgres');
    expect(await runLocalRefresh(repo)).toBe('refreshed');
    expect(gitRows().filter((r) => r.platform === 'docs')).toHaveLength(0);
    expect(gitRows().filter((r) => r.platform === 'git')).toHaveLength(2);
  });

  it('calls no model with a provider key exported either', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-test-not-used');
    await recordImportedHead(repo);
    decide(repo); decide(repo);
    expect(await runLocalRefresh(repo)).toBe('refreshed');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('leaves the record where it was when a batch fails', async () => {
    await recordImportedHead(repo);
    const before = (await importedHead(repo))!.sha;
    decide(repo);
    embed.fail = true;
    expect(await runLocalRefresh(repo)).toBe('failed');
    expect(await importedHead(repo)).toMatchObject({ sha: before, behind: 1 });
  });

  it('reads only what HEAD lacks when the record is on another branch', async () => {
    git(repo, 'checkout', '-q', '-b', 'side');
    adr('0001-side-only', 'A side branch decision');
    await recordImportedHead(repo);
    git(repo, 'checkout', '-q', 'main');
    decide(repo);
    const tip = git(repo, 'rev-parse', 'HEAD');
    expect(await unreadRange(repo, (await importedHead(repo))!.sha)).toMatchObject({ tip, behind: 1, changed: [expect.stringMatching(/^src\//)] });
    expect(await runLocalRefresh(repo)).toBe('refreshed');
    expect(gitRows()).toHaveLength(1);
    expect(await importedHead(repo)).toMatchObject({ sha: tip, behind: 0 });
  });

  it('reads nothing when git does not know the recorded commit', async () => {
    await recordImportedHead(repo, { sha: 'f'.repeat(40) });
    decide(repo);
    expect(await unreadRange(repo, 'f'.repeat(40))).toBeNull();
    expect(await runLocalRefresh(repo)).not.toBe('refreshed');
    expect(gitRows()).toHaveLength(0);
  });

  it('reads the docs from the repo root when started in a subfolder', async () => {
    adr('0001-sessions-in-postgres', 'Sessions live in Postgres');
    const { fetchDocsItems } = await import('../lib/fetchers/docs.js');
    const { createGatewayClient } = await import('../lib/gateway-client.js');
    const startCwd = process.cwd();
    process.chdir(repo);
    try {
      const client = createGatewayClient({ mode: 'local-embedded', localDbPath: graph.dbPath } as never);
      await client.ingestBatch((await fetchDocsItems({ limit: 50, cwd: repo })).items, { classify: false, keyed: true });
      (client as unknown as { close(): void }).close();
      await recordImportedHead(repo);
      adr('0002-queue-in-redis', 'The job queue lives in Redis');
      // The hook runs wherever the agent's session sits, and a subfolder has no docs/adr of its own.
      const sub = path.join(repo, 'src');
      process.chdir(sub);
      expect(await runLocalRefresh(sub)).toBe('refreshed');
      expect(gitRows().some((r) => r.platform === 'docs' && /Redis/.test(r.title))).toBe(true);
    } finally {
      process.chdir(startCwd);
    }
  });

  it('reads nothing past the cap', async () => {
    await recordImportedHead(repo);
    for (let i = 0; i <= MAX_REFRESH_COMMITS; i++) git(repo, 'commit', '-q', '--allow-empty', '-m', `step ${i}`);
    expect(await runLocalRefresh(repo)).toBe('too-far');
    expect((await importedHead(repo))!.behind).toBe(MAX_REFRESH_COMMITS + 1);
  });

  it('does nothing for a repository never imported', async () => {
    decide(repo);
    expect(await runLocalRefresh(repo)).toBe('no-record');
    expect(await importedHead(repo)).toBeNull();
  });

  it('waits on a live lock holder, and takes over a dead one', async () => {
    await recordImportedHead(repo);
    decide(repo);
    const name = refreshName((await importedHead(repo))!.key);
    const held = acquireLock(name);
    expect(held.ok).toBe(true);
    expect(await runLocalRefresh(repo)).toBe('busy');
    if (held.ok) held.release();

    // A holder that died mid-run: its pid is gone, its lock is fresh.
    const dead = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
    fs.writeFileSync(lockFile(alignStateDir()!, name), JSON.stringify({ pid: Number(dead), started_at: new Date().toISOString(), at: Date.now(), nonce: 'dead' }));
    expect(await runLocalRefresh(repo)).toBe('refreshed');
    expect((await importedHead(repo))!.behind).toBe(0);
  });

  it('treats a linked worktree as the same repository', async () => {
    await recordImportedHead(repo);
    const wt = path.join(root, `wt-${seq}`);
    git(repo, 'worktree', 'add', '-q', wt, '-b', `side-${seq}`);
    decide(wt);
    const main = (await importedHead(repo))!;
    const side = (await importedHead(wt))!;
    expect(side.key).toBe(main.key);
    expect(side.behind).toBe(1);
    const held = acquireLock(refreshName(main.key));
    expect(await runLocalRefresh(wt)).toBe('busy');
    if (held.ok) held.release();
    expect(await runLocalRefresh(wt)).toBe('refreshed');
  });

  it.skipIf(process.platform === 'win32')('keeps every record when eight repositories record at once', async () => {
    const repos = Array.from({ length: 8 }, (_, i) => newRepo(`many-${seq}-${i}`));
    const store = path.join(root, `heads-${seq}.json`);
    const barrier = Date.now() + 2500;
    const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers', 'head-recorder.ts');
    await Promise.all(repos.map((r) => new Promise<void>((resolve) => {
      spawn(process.execPath, ['--import', 'tsx', script, store, r, String(barrier)], { stdio: 'ignore' }).on('close', () => resolve());
    })));
    for (const r of repos) expect(await importedHead(r, { store })).toMatchObject({ behind: 0 });
  }, 20_000);

  it('reads changed docs from the pinned commit rather than uncommitted working-tree edits', async () => {
    adr('0001-sessions-in-postgres', 'Sessions live in Postgres');
    const { fetchDocsItems } = await import('../lib/fetchers/docs.js');
    const { createGatewayClient } = await import('../lib/gateway-client.js');
    const startCwd = process.cwd();
    process.chdir(repo);
    try {
      const client = createGatewayClient({ mode: 'local-embedded', localDbPath: graph.dbPath } as never);
      await client.ingestBatch((await fetchDocsItems({ limit: 50, cwd: repo })).items, { classify: false, keyed: true });
      (client as unknown as { close(): void }).close();
      await recordImportedHead(repo);
      adr('0002-queue-in-redis', 'Committed queue in Redis');
      // Uncommitted edit in the working tree must not be stored as if it belonged to range.tip.
      fs.writeFileSync(path.join(repo, 'docs', 'adr', '0002-queue-in-redis.md'), '# Uncommitted draft in Kafka\n\n## Decision\n\nUncommitted draft text.\n');
      expect(await runLocalRefresh(repo)).toBe('refreshed');
      const docs = gitRows().filter((r) => r.platform === 'docs');
      expect(docs.some((r) => /Committed queue in Redis/.test(r.title))).toBe(true);
      expect(docs.some((r) => /Uncommitted draft in Kafka/.test(r.title))).toBe(false);
    } finally {
      process.chdir(startCwd);
    }
  });

  it('refreshes changed and newly added docs inside a previously imported --docs-path folder', async () => {
    const policies = path.join(repo, 'policies');
    fs.mkdirSync(policies, { recursive: true });
    fs.writeFileSync(path.join(policies, 'storage.md'), '# Storage Policy v1\n\n## Decision\n\nStore files in S3.\n');
    git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'add policies/storage.md');
    const { fetchDocsItems } = await import('../lib/fetchers/docs.js');
    const { createGatewayClient } = await import('../lib/gateway-client.js');
    const startCwd = process.cwd();
    process.chdir(repo);
    try {
      const client = createGatewayClient({ mode: 'local-embedded', localDbPath: graph.dbPath } as never);
      await client.ingestBatch((await fetchDocsItems({ limit: 50, cwd: repo, extraDocsPaths: ['policies'] })).items, { classify: false, keyed: true });
      (client as unknown as { close(): void }).close();
      await recordImportedHead(repo);
      fs.writeFileSync(path.join(policies, 'storage.md'), '# Storage Policy v2\n\n## Decision\n\nStore files in R2.\n');
      fs.writeFileSync(path.join(policies, 'retention.md'), '# Retention Policy\n\n## Decision\n\nExpire logs after 30 days.\n');
      git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'update policies docs');
      expect(await runLocalRefresh(repo)).toBe('refreshed');
      const docs = gitRows().filter((r) => r.platform === 'docs');
      expect(docs.some((r) => /Storage Policy v2/.test(r.title))).toBe(true);
      expect(docs.some((r) => /Retention Policy/.test(r.title))).toBe(true);
    } finally {
      process.chdir(startCwd);
    }
  });

  it('preserves # characters in previously imported --docs-path directories and filenames', async () => {
    const policies = path.join(repo, 'policies#team');
    fs.mkdirSync(policies, { recursive: true });
    fs.writeFileSync(path.join(policies, 'storage.md'), '# Team Storage v1\n\n## Decision\n\nStore artifacts in S3.\n');
    fs.writeFileSync(path.join(policies, 'note#1.md'), '# Team Note v1\n\n## Decision\n\nRotate keys quarterly.\n');
    git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'add policies#team docs');
    const { fetchDocsItems } = await import('../lib/fetchers/docs.js');
    const { createGatewayClient } = await import('../lib/gateway-client.js');
    const startCwd = process.cwd();
    process.chdir(repo);
    try {
      const client = createGatewayClient({ mode: 'local-embedded', localDbPath: graph.dbPath } as never);
      await client.ingestBatch((await fetchDocsItems({ limit: 50, cwd: repo, extraDocsPaths: ['policies#team'] })).items, { classify: false, keyed: true });
      (client as unknown as { close(): void }).close();
      await recordImportedHead(repo);
      fs.writeFileSync(path.join(policies, 'storage.md'), '# Team Storage v2\n\n## Decision\n\nStore artifacts in R2.\n');
      fs.writeFileSync(path.join(policies, 'note#1.md'), '# Team Note v2\n\n## Decision\n\nRotate keys monthly.\n');
      fs.writeFileSync(path.join(policies, 'retention.md'), '# Team Retention Policy\n\n## Decision\n\nRetain audit logs for 90 days.\n');
      git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'update policies#team docs');
      expect(await runLocalRefresh(repo)).toBe('refreshed');
      const docs = gitRows().filter((r) => r.platform === 'docs');
      expect(docs.some((r) => /Team Storage v2/.test(r.title))).toBe(true);
      expect(docs.some((r) => /Team Note v2/.test(r.title))).toBe(true);
      expect(docs.some((r) => /Team Retention Policy/.test(r.title))).toBe(true);
    } finally {
      process.chdir(startCwd);
    }
  });

  it('refreshes a newly added ADR even past the 500-file working-tree cap, and reports incomplete on read failure or cap overflow', async () => {
    const { fetchDocsItemsAtCommit } = await import('../lib/fetchers/docs.js');
    // Seed 501 ADRs in a single commit, then add 0502 in a second commit; commit-scoped fetch reads only the changed file.
    const dir = path.join(repo, 'docs', 'adr');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 1; i <= 501; i++) {
      const id = String(i).padStart(4, '0');
      fs.writeFileSync(path.join(dir, `${id}-rule.md`), `# ADR ${id}\n\n## Decision\n\nRule number ${id} stays active.\n`);
    }
    git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'seed 501 adrs');
    const seededTip = git(repo, 'rev-parse', 'HEAD');
    // Insert one stored docs row so the repo is treated as having imported docs.
    const db = createLocalDb(graph.dbPath);
    try {
      const { currentRepoIdentity } = await import('../lib/repo-identity.js');
      const repoId = (await currentRepoIdentity({ cwd: repo }))!;
      db.insertDecision({ id: 'seed-doc', title: 'ADR 0001', summary: 'Rule 1', platform: 'docs', sourceUrl: 'git://blob/main/docs/adr/0001-rule.md', repo: repoId });
    } finally { db.close(); }
    await recordImportedHead(repo, { sha: seededTip });

    adr('0502-beyond-cap', 'Decision 0502 beyond 500 cap');
    const tip = git(repo, 'rev-parse', 'HEAD');
    expect(await runLocalRefresh(repo)).toBe('refreshed');
    expect(gitRows().some((r) => r.platform === 'docs' && /Decision 0502 beyond 500 cap/.test(r.title))).toBe(true);
    expect(await importedHead(repo)).toMatchObject({ sha: tip, behind: 0 });

    // An unreadable commit ref or cap overflow marks the fetch incomplete so callers never advance past omitted docs.
    expect(await fetchDocsItemsAtCommit({ cwd: repo, ref: 'f'.repeat(40), paths: ['docs/adr/0502-beyond-cap.md'], limit: 10 })).toEqual({ items: [], incomplete: true });
    const capped = await fetchDocsItemsAtCommit({ cwd: repo, ref: tip, paths: ['docs/adr/0001-rule.md', 'docs/adr/0502-beyond-cap.md'], limit: 1 });
    expect(capped.incomplete).toBe(true);
    expect(capped.items).toHaveLength(1);
  });

  it('re-checks ownership inside the import-heads store lock before writing', async () => {
    const store = path.join(root, `guarded-heads-${seq}.json`);
    const first = git(repo, 'rev-parse', 'HEAD');
    decide(repo);
    const second = git(repo, 'rev-parse', 'HEAD');
    await recordImportedHead(repo, { store, sha: second });
    let owned = true;
    const lock = acquireLock('import-heads', { dir: path.dirname(store) });
    expect(lock.ok).toBe(true);
    const saved: { written?: boolean } = {};
    const writePromise = recordImportedHead(repo, { store, sha: first, shouldWrite: () => owned, result: saved });
    // Lose ownership while waiting on the store lock, then release it.
    await new Promise((r) => setTimeout(r, 40));
    owned = false;
    if (lock.ok) lock.release();
    await writePromise;
    expect(saved.written).toBeUndefined();
    expect(await importedHead(repo, { store })).toMatchObject({ sha: second, behind: 0 });
  });
});
