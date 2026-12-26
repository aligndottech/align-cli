/**
 * End-to-end advisory hook coverage for multi-file apply_patch and multi-file edits[] payloads:
 *  1. Multi-file apply_patch (README.md + src/auth.ts + src/billing.ts) surfaces BOTH the git blame
 *     line-writer commit on File #2 and the affects: governing ADR on File #3.
 *  2. Mixed Add File (governed by affects:) + Update File (blamed) surfaces both cleanly.
 *  3. Multi-file edits[] with outside-repo + untracked-gitignored + tracked files filters to in-repo
 *     files and surfaces both blame and affects: rules.
 *  4. Multi-file edits[] where zero paths qualify stays silent after secret scanning, while still
 *     blocking secrets written to outside-repo or gitignored targets.
 *  5. User-level hook started outside any repo (no payload.cwd) anchors cleanly for multi-file edits[].
 *  6. Cloud checkAlignment HTTP wire payload never includes the local-only `paths` option.
 *  7. Multi-file edits[] adding a dependency in File #2 triggers dependencyIntentQuery.
 *  8. Distinct multi-file edits[] batches with identical first file_path and concatenated new_string
 *     do not collide on the deferred verdict identity hash.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createGatewayClient } from '../lib/gateway-client.js';
import { createLocalGatewayClient } from '../lib/local-gateway-client.js';
import { dependencyIntentQuery } from '../lib/agent/dependency-intent.js';
import type * as AdvisoryVerdictModule from '../lib/advisory-verdict.js';
import type * as ConfigModule from '../lib/config.js';
import type * as HookPayloadModule from '../lib/hook-payload.js';

vi.mock('../lib/similarity/embedding-matrix.js', async () =>
  (await import('./helpers/mocked-cosine-matrix.js')).mockedCosineMatrixModule());
// Keep embeddings orthogonal to every stored decision so ONLY deterministic git blame and
// deterministic affects: globs can surface decisions in these tests.
vi.mock('../lib/local-embeddings.js', () => ({
  getEmbedding: vi.fn(async (text: string) => {
    const v = new Float32Array(384);
    v[text.includes('DECISION_STORE_MARKER') ? 0 : 1] = 1;
    return v;
  }),
  cosineSimilarity: vi.fn((a: Float32Array, b: Float32Array) => {
    let dot = 0;
    for (let i = 0; i < 4; i++) dot += (a[i] ?? 0) * (b[i] ?? 0);
    return dot;
  }),
  EMBEDDING_MODEL_ID: 'Xenova/all-MiniLM-L6-v2',
}));
vi.mock('../lib/setup-state.js', () => ({ isAlignSetUp: () => true }));
vi.mock('../lib/resolve-env.js', () => ({ resolveEnv: vi.fn(() => 'local'), resolveImportEnv: vi.fn(() => 'local') }));
vi.mock('../lib/agent-use-telemetry.js', () => ({ recordAgentUse: vi.fn(() => Promise.resolve()) }));
vi.mock('../lib/funnel-telemetry.js', () => ({ recordFunnelStage: vi.fn(() => Promise.resolve()) }));
vi.mock('../lib/advisory-dedup.js', () => ({
  dedupScope: (cwd: string) => cwd,
  recentlySurfaced: () => new Set<string>(),
  markSurfaced: vi.fn(),
}));
vi.mock('../lib/local-refresh.js', () => ({ startLocalRefresh: vi.fn(), runLocalRefresh: vi.fn() }));
vi.mock('../lib/import-head.js', () => ({
  importedHead: vi.fn(() => Promise.resolve(null)),
  hasImportedHead: vi.fn(() => Promise.resolve(false)),
  staleGraphLine: vi.fn(() => null),
}));

let rawPayloadToPipe: unknown = null;
vi.mock('../lib/hook-payload.js', async (orig) => {
  const actual = await orig<typeof HookPayloadModule>();
  return {
    ...actual,
    readHookPayload: async () => {
      const s = new PassThrough();
      s.end(JSON.stringify(rawPayloadToPipe));
      return actual.readHookPayload(s);
    },
  };
});

let dbPath = '';
const mockBlockableVerdictFor = vi.fn(() => null);
vi.mock('../lib/advisory-verdict.js', async (orig) => ({
  ...(await orig<typeof AdvisoryVerdictModule>()),
  blockableVerdictFor: (...a: unknown[]) => mockBlockableVerdictFor(...a),
  adjudicationExistsFor: () => true,
}));
vi.mock('../lib/config.js', async (orig) => ({
  ...(await orig<typeof ConfigModule>()),
  createConfigStore: vi.fn(() => ({
    getEnvironment: vi.fn(() => ({ mode: 'local-embedded', gatewayUrl: 'http://localhost:3100', localDbPath: dbPath })),
    getConnectorScope: vi.fn(() => undefined),
    hasRepoConnectorScope: vi.fn(() => false),
  })),
}));

import { registerCheckCommand } from '../commands/check.js';

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'tester',
  GIT_AUTHOR_EMAIL: 'tester@example.com',
  GIT_COMMITTER_NAME: 'tester',
  GIT_COMMITTER_EMAIL: 'tester@example.com',
};
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv }).trim();

let root: string;
let repo: string;
let scratch: string;
let authSha: string;
const startCwd = process.cwd();

async function runAdvisory(payload: unknown, extraArgs: string[] = []): Promise<string> {
  rawPayloadToPipe = payload;
  const program = new Command();
  registerCheckCommand(program);
  let stdout = '';
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: number) => {
    throw new Error(`exit(${code})`);
  });
  const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    await program.parseAsync(['node', 'align', 'check', '--advisory', '--format', 'text', ...extraArgs]);
  } catch {
    // process.exit throws
  } finally {
    exitSpy.mockRestore();
    writeSpy.mockRestore();
    errSpy.mockRestore();
  }
  return stdout;
}

beforeAll(async () => {
  // .native expands Windows 8.3 short names (RUNNER~1); see check-advisory-outside-repo.test.ts.
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'align-advisory-multi-')));
  repo = path.join(root, 'repo');
  scratch = path.join(root, 'scratch');
  dbPath = path.join(root, 'local.db');
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  mkdirSync(path.join(repo, 'build'), { recursive: true });
  mkdirSync(scratch, { recursive: true });

  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git');
  writeFileSync(path.join(repo, '.gitignore'), 'build/*\n');
  writeFileSync(path.join(repo, 'README.md'), '# Widgets\noverview line\n');
  writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'widgets', dependencies: { express: '^4.0.0' } }, null, 2));
  writeFileSync(path.join(repo, 'src', 'auth.ts'), 'export const MAX_TTL_SEC = 300;\n');
  writeFileSync(path.join(repo, 'src', 'billing.ts'), 'export const CURRENCY = "USD";\n');
  git(repo, 'add', '.gitignore', 'README.md', 'package.json', 'src/billing.ts');
  git(repo, 'commit', '-q', '-m', 'chore: scaffold repository');

  git(repo, 'add', 'src/auth.ts');
  git(repo, 'commit', '-q', '-m', 'feat: cap session token TTL at 300s (#77)');
  authSha = git(repo, 'rev-parse', 'HEAD');

  writeFileSync(path.join(repo, 'build', 'ignored.ts'), 'export const tmp = 1;\n');
  writeFileSync(path.join(scratch, 'notes.ts'), 'export const note = 1;\n');

  const c = createLocalGatewayClient(dbPath, { cwd: repo });
  try {
    await c.ingestBatch([
      {
        title: 'feat: cap session token TTL at 300s (#77)',
        raw_text: 'DECISION_STORE_MARKER\nfeat: cap session token TTL at 300s (#77)\n\nShort TTL limits stolen token blast radius.',
        source_url: `https://github.com/acme/widgets/commit/${authSha}`,
        platform: 'git',
        created_at: '2026-10-01T00:00:00Z',
      },
      {
        title: 'ADR 0004: Billing ledger invariants',
        raw_text: '---\nstatus: accepted\naffects:\n  - src/billing.ts\n  - src/new-billing/**\n---\nDECISION_STORE_MARKER\n# ADR 0004\n\nAll monetary amounts stay integer cents in USD.',
        source_url: 'https://github.com/acme/widgets/blob/main/docs/adr/0004-billing.md',
        platform: 'docs',
        created_at: '2026-10-02T00:00:00Z',
      },
    ]);
  } finally {
    c.close();
  }
});

afterAll(() => {
  process.chdir(startCwd);
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  process.chdir(repo);
  mockBlockableVerdictFor.mockClear();
});

describe('align check --advisory on multi-file edits', () => {
  it('surfaces both line-writer blame (File #2) and affects: ADR (File #3) on a 3-file apply_patch starting with README.md', async () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: README.md',
      '@@',
      '-overview line',
      '+updated overview',
      '*** Update File: src/auth.ts',
      '@@',
      '-export const MAX_TTL_SEC = 300;',
      '+export const MAX_TTL_SEC = 86400;',
      '*** Update File: src/billing.ts',
      '@@',
      '-export const CURRENCY = "USD";',
      '+export const CURRENCY = "EUR";',
      '*** End Patch',
    ].join('\n');

    const out = await runAdvisory({
      hook_event_name: 'PreToolUse',
      tool_name: 'apply_patch',
      cwd: repo,
      tool_input: { command: patch },
    });
    expect(out).toContain('written by a prior decision');
    expect(out).toContain('feat: cap session token TTL at 300s (#77)');
    expect(out).toContain('ADR 0004: Billing ledger invariants (its affects: covers this file)');
  });

  it('surfaces both affects: ADR on Add File and line-writer blame on Update File in one patch', async () => {
    const patch = [
      '*** Begin Patch',
      '*** Add File: src/new-billing/invoice.ts',
      '+export const amount = 12.34;',
      '*** Update File: src/auth.ts',
      '@@',
      '-export const MAX_TTL_SEC = 300;',
      '+export const MAX_TTL_SEC = 900;',
      '*** End Patch',
    ].join('\n');

    const out = await runAdvisory({
      type: 'tool.execute.before',
      tool: 'apply_patch',
      cwd: repo,
      args: { patchText: patch },
    });
    expect(out).toContain('feat: cap session token TTL at 300s (#77)');
    expect(out).toContain('ADR 0004: Billing ledger invariants (its affects: covers this file)');
  });

  it('filters outside-repo and untracked-gitignored files out of a multi-file edits[] batch and checks tracked targets', async () => {
    const out = await runAdvisory({
      hook_event_name: 'PreToolUse',
      tool_name: 'MultiEdit',
      cwd: repo,
      tool_input: {
        edits: [
          { file_path: path.join(scratch, 'notes.ts'), old_string: 'note = 1', new_string: 'note = 2' },
          { file_path: 'build/ignored.ts', old_string: 'tmp = 1', new_string: 'tmp = 2' },
          { file_path: 'src/auth.ts', old_string: 'export const MAX_TTL_SEC = 300;', new_string: 'export const MAX_TTL_SEC = 3600;' },
          { file_path: 'src/billing.ts', content: 'export const CURRENCY = "GBP";\n' },
        ],
      },
    });
    expect(out).toContain('written by a prior decision');
    expect(out).toContain('feat: cap session token TTL at 300s (#77)');
    expect(out).toContain('ADR 0004: Billing ledger invariants (its affects: covers this file)');
  });

  it('exits silently when zero paths in a multi-file edits[] batch qualify, while still blocking secrets', async () => {
    const harmless = await runAdvisory({
      hook_event_name: 'PreToolUse',
      tool_name: 'MultiEdit',
      cwd: repo,
      tool_input: {
        edits: [
          { file_path: path.join(scratch, 'notes.ts'), old_string: 'note = 1', new_string: 'note = 2' },
          { file_path: 'build/ignored.ts', old_string: 'tmp = 1', new_string: 'tmp = 2' },
        ],
      },
    });
    expect(harmless).toBe('');

    const ghToken = `ghp_${'q'.repeat(36)}`;
    const withSecret = await runAdvisory({
      hook_event_name: 'PreToolUse',
      tool_name: 'MultiEdit',
      cwd: repo,
      tool_input: {
        edits: [
          { file_path: path.join(scratch, 'notes.ts'), content: `const token = "${ghToken}";\n` },
          { file_path: 'build/ignored.ts', old_string: 'tmp = 1', new_string: 'tmp = 2' },
        ],
      },
    });
    expect(withSecret).toContain('GitHub token');
    expect(withSecret).not.toContain(ghToken);
  });

  it('anchors cwd from outside any git repo for a multi-file edits[] payload targeting repo files', async () => {
    process.chdir(scratch);
    const out = await runAdvisory({
      hook_event_name: 'PreToolUse',
      tool_name: 'MultiEdit',
      tool_input: {
        edits: [
          { file_path: path.relative(scratch, path.join(repo, 'src', 'auth.ts')), old_string: 'export const MAX_TTL_SEC = 300;', new_string: 'export const MAX_TTL_SEC = 999;' },
          { file_path: path.relative(scratch, path.join(repo, 'src', 'billing.ts')), content: 'export const CURRENCY = "JPY";\n' },
        ],
      },
    });
    expect(realpathSync.native(process.cwd())).toBe(repo);
    expect(out).toContain('feat: cap session token TTL at 300s (#77)');
    expect(out).toContain('ADR 0004: Billing ledger invariants (its affects: covers this file)');
  });

  it('does not collide deferred verdict hashes for distinct multi-file edits[] batches with matching text', async () => {
    await runAdvisory(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'MultiEdit',
        cwd: repo,
        tool_input: {
          edits: [
            { file_path: 'src/auth.ts', old_string: 'a', new_string: 'same1' },
            { file_path: 'src/billing.ts', old_string: 'b', new_string: 'same2' },
          ],
        },
      },
      ['--block-on-critical'],
    );
    await runAdvisory(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'MultiEdit',
        cwd: repo,
        tool_input: {
          edits: [
            { file_path: 'src/auth.ts', old_string: 'a', new_string: 'same1' },
            { file_path: 'README.md', old_string: 'b', new_string: 'same2' },
          ],
        },
      },
      ['--block-on-critical'],
    );
    expect(mockBlockableVerdictFor).toHaveBeenCalledTimes(2);
    const hash1 = (mockBlockableVerdictFor.mock.calls[0] as unknown[])[2];
    const hash2 = (mockBlockableVerdictFor.mock.calls[1] as unknown[])[2];
    expect(hash1).not.toBe(hash2);
  });

  it('catches a new dependency added in File #2 of a multi-file edits[] payload', () => {
    const q = dependencyIntentQuery(
      {
        file_path: 'README.md',
        edits: [
          { file_path: 'README.md', old_string: 'overview line', new_string: 'docs' },
          {
            file_path: 'package.json',
            old_string: '"express": "^4.0.0"',
            new_string: '"express": "^4.0.0",\n    "zod": "^3.0.0"',
          },
        ],
      },
      repo,
      ['README.md', 'package.json'],
    );
    expect(q).toBe('Add dependency zod to package.json');
  });

  it('never sends the local-only paths option over HTTP in the cloud gateway client', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'retrieved', confidence: 0, relevant_decisions: [], message: 'ok' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    try {
      const cloud = createGatewayClient({
        gatewayUrl: 'https://gateway.example.test',
        authToken: 'tok',
        tenantId: 'tid',
        mode: 'auth',
      });
      await cloud.checkAlignment('diff text', 'src/auth.ts', {
        depth: 'related',
        paths: ['README.md', 'src/auth.ts', 'src/billing.ts'],
      });
      const init = fetchSpy.mock.calls[0]?.[1] as { body?: string };
      const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
      expect(body).not.toHaveProperty('paths');
      expect(body['context']).toBe('src/auth.ts');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
