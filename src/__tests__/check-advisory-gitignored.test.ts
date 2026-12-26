import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { registerCheckCommand } from '../commands/check.js';
import { rmDir } from './helpers/rm-dir.js';

/**
 * The pre-edit advisory hook skips untracked gitignored files inside the repository so
 * build artifacts, scratch scripts and generated output do not trigger decision advisories,
 * while still enforcing the offline secret precheck (e.g. `.env`) and still checking
 * tracked files even if a `.gitignore` pattern matches them.
 */
const mockCheckAlignment = vi.fn();
const mockGetStarterRules = vi.fn();
const mockPayload = vi.fn();
let envName = 'local';
vi.mock('../lib/hook-payload.js', () => ({ readHookPayload: () => Promise.resolve(mockPayload()) }));
vi.mock('../lib/setup-state.js', () => ({ isAlignSetUp: () => true }));
vi.mock('../lib/config.js', () => ({
  createConfigStore: vi.fn(() => ({
    getEnvironment: vi.fn(() => (envName === 'local' ? { mode: 'local-embedded' } : { gatewayUrl: 'http://test', authToken: 'tok', tenantId: 'tid', mode: 'auth' })),
  })),
}));
vi.mock('../lib/resolve-env.js', () => ({ resolveEnv: vi.fn(() => envName) }));
vi.mock('../lib/gateway-client.js', () => ({
  createGatewayClient: vi.fn(() => ({ checkAlignment: mockCheckAlignment, getStarterRules: mockGetStarterRules })),
}));
vi.mock('../lib/agent-use-telemetry.js', () => ({ recordAgentUse: vi.fn(() => Promise.resolve()) }));
vi.mock('../lib/advisory-dedup.js', () => ({ dedupScope: (cwd: string) => cwd, recentlySurfaced: () => new Set<string>(), markSurfaced: vi.fn() }));

const cleanGitEnv = (): Record<string, string | undefined> => {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.toUpperCase().startsWith('GIT_')) env[k] = v;
  }
  return env;
};

const git = (cwd: string, ...args: string[]): void => {
  execFileSync('git', args, { cwd, env: cleanGitEnv(), stdio: 'ignore' });
};

let root: string;
let repo: string;
let repoLink: string;
let worktree: string;
let plainDir: string;
let fileLinks = true;
const startCwd = process.cwd();

beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'align-gitignored-')));
  repo = path.join(root, 'repo');
  repoLink = path.join(root, 'repo-link');
  worktree = path.join(root, 'worktree');
  plainDir = path.join(root, 'plain');

  for (const d of [
    path.join(repo, 'src'),
    path.join(repo, 'build'),
    path.join(repo, 'sub'),
    plainDir,
  ]) {
    mkdirSync(d, { recursive: true });
  }

  git(repo, 'init', '-q');
  writeFileSync(path.join(repo, 'tracked-ignored.ts'), 'export const old = 1;\n');
  writeFileSync(path.join(repo, 'build', 'force-tracked.ts'), 'export const kept = 1;\n');
  writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const app = 1;\n');
  git(repo, 'add', '-f', 'tracked-ignored.ts', 'build/force-tracked.ts', 'src/app.ts');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@e.co', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init');

  writeFileSync(
    path.join(repo, '.gitignore'),
    `${['build/*', '!build/keep.ts', '*.log', '.env', 'tracked-ignored.ts', '-dash.tmp'].join('\n')}\n`,
  );
  writeFileSync(path.join(repo, 'sub', '.gitignore'), '*.gen.ts\n');
  writeFileSync(path.join(repo, 'build', 'existing.log'), 'old log\n');
  git(repo, 'add', '.gitignore', 'sub/.gitignore');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@e.co', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'add gitignore');
  git(repo, 'worktree', 'add', '-q', worktree, '-b', 'linked');

  symlinkSync(repo, repoLink, 'junction');
  try {
    symlinkSync(path.join(repo, 'build', 'existing.log'), path.join(repo, 'src', 'link-to-ignored.log'), 'file');
    symlinkSync(path.join(repo, 'src', 'app.ts'), path.join(repo, 'build', 'link-to-tracked.ts'), 'file');
  } catch {
    fileLinks = false;
  }
});

afterAll(() => {
  process.chdir(startCwd);
  rmDir(root);
});

async function preEdit(cwd: string, filePath: string, content = 'Store sessions in Postgres.'): Promise<string> {
  mockPayload.mockReturnValue({
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: { file_path: filePath, content },
    cwd,
  });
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
  try {
    await program.parseAsync(['node', 'align', 'check', '--advisory', '--format', 'pi']);
  } catch {
    // process.exit throws
  } finally {
    exitSpy.mockRestore();
    writeSpy.mockRestore();
  }
  return stdout;
}

describe('the pre-edit hook skips untracked gitignored files while preserving secret and tracked checks', () => {
  beforeEach(() => {
    delete process.env.ALIGN_RULES_ACK;
    envName = 'local';
    mockGetStarterRules.mockReset();
    mockCheckAlignment.mockReset();
    mockCheckAlignment.mockResolvedValue({
      status: 'retrieved',
      relevant_decisions: [{ id: 'd1', title: 'Chose Postgres for sessions' }],
    });
  });

  it('skips a brand-new untracked gitignored file that does not exist yet', async () => {
    const out = await preEdit(repo, 'build/scratch/new-script.sh');
    expect(mockCheckAlignment).not.toHaveBeenCalled();
    expect(out).toBe('');
  });

  it('skips an existing untracked gitignored file', async () => {
    const out = await preEdit(repo, 'build/existing.log');
    expect(mockCheckAlignment).not.toHaveBeenCalled();
    expect(out).toBe('');
  });

  it('skips an untracked file matching a subdirectory .gitignore even before its parent directory exists', async () => {
    const out = await preEdit(repo, 'sub/new-nested/output.gen.ts');
    expect(mockCheckAlignment).not.toHaveBeenCalled();
    expect(out).toBe('');
  });

  it('handles a leading-dash gitignored filename safely', async () => {
    const out = await preEdit(repo, '-dash.tmp');
    expect(mockCheckAlignment).not.toHaveBeenCalled();
    expect(out).toBe('');
  });

  it('skips an untracked gitignored file when accessed via a symlinked repository path', async () => {
    const out = await preEdit(repoLink, 'build/scratch/via-symlink.sh');
    expect(mockCheckAlignment).not.toHaveBeenCalled();
    expect(out).toBe('');
  });

  it('follows file symlinks: skips link to ignored target, checks link to tracked target', async ({ skip }) => {
    if (!fileLinks) skip();
    expect(await preEdit(repo, 'src/link-to-ignored.log')).toBe('');
    expect(mockCheckAlignment).not.toHaveBeenCalled();

    const trackedOut = await preEdit(repo, 'build/link-to-tracked.ts');
    expect(mockCheckAlignment).toHaveBeenCalled();
    expect(trackedOut).toContain('Chose Postgres for sessions');
  });

  it('skips an untracked gitignored file inside a linked worktree from both the main checkout and the worktree', async () => {
    expect(await preEdit(repo, path.join(worktree, 'build', 'scratch', 'wt.sh'))).toBe('');
    expect(mockCheckAlignment).not.toHaveBeenCalled();

    expect(await preEdit(worktree, 'build/scratch/wt-local.sh')).toBe('');
    expect(mockCheckAlignment).not.toHaveBeenCalled();
  });

  it('still checks a tracked file even when a .gitignore pattern matches it', async () => {
    const out = await preEdit(repo, 'tracked-ignored.ts');
    expect(mockCheckAlignment).toHaveBeenCalled();
    expect(out).toContain('Chose Postgres for sessions');

    mockCheckAlignment.mockClear();
    const forceTrackedOut = await preEdit(repo, 'build/force-tracked.ts');
    expect(mockCheckAlignment).toHaveBeenCalled();
    expect(forceTrackedOut).toContain('Chose Postgres for sessions');
  });

  it('still checks a file un-ignored by a negation rule in .gitignore', async () => {
    const out = await preEdit(repo, 'build/keep.ts');
    expect(mockCheckAlignment).toHaveBeenCalled();
    expect(out).toContain('Chose Postgres for sessions');
  });

  it('still blocks secrets written to a gitignored .env file, and skips harmless .env writes', async () => {
    const ghToken = `ghp_${'x'.repeat(36)}`;
    const secretOut = await preEdit(repo, '.env', `GITHUB_TOKEN=${ghToken}\n`);
    expect(secretOut).toContain('"block":true');
    expect(secretOut).toContain('GitHub token');
    expect(secretOut).not.toContain(ghToken);
    expect(mockCheckAlignment).not.toHaveBeenCalled();

    const harmlessOut = await preEdit(repo, '.env', 'PORT=3000\n');
    expect(harmlessOut).toBe('');
    expect(mockCheckAlignment).not.toHaveBeenCalled();
  });

  it('still denies a ratified deterministic rule hit written to an untracked gitignored file', async () => {
    envName = 'prod';
    mockGetStarterRules.mockResolvedValue([
      { id: 'customer-data-in-tickets', version: 1, statement: 'No customer data in files', rationale: 'r', matchers: ['deterministic'], status: 'accepted', decisionId: 'd9' },
    ]);
    const out = await preEdit(repo, 'build/scratch/export.csv', 'name,email\nJane,jane.doe@acme-corp.io\n');
    expect(out).toContain('"block":true');
    expect(out).toContain('No customer data in files');
    expect(out).not.toContain('jane.doe@acme-corp.io');
    expect(mockCheckAlignment).not.toHaveBeenCalled();
  });

  it('stays silent outside a git repository (while still blocking secrets) and keeps checking normal files inside one', async () => {
    const plainOut = await preEdit(plainDir, 'build/scratch/notes.sh');
    expect(mockCheckAlignment).not.toHaveBeenCalled();
    expect(plainOut).toBe('');

    const ghToken = `ghp_${'y'.repeat(36)}`;
    const secretPlainOut = await preEdit(plainDir, 'build/scratch/leak.env', `GITHUB_TOKEN=${ghToken}\n`);
    expect(secretPlainOut).toContain('"block":true');
    expect(secretPlainOut).toContain('GitHub token');
    expect(secretPlainOut).not.toContain(ghToken);
    expect(mockCheckAlignment).not.toHaveBeenCalled();

    const normalOut = await preEdit(repo, 'src/new-feature.ts');
    expect(mockCheckAlignment).toHaveBeenCalled();
    expect(normalOut).toContain('Chose Postgres for sessions');
  });
});
