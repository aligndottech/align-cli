import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { registerCheckCommand } from '../commands/check.js';
import type * as HookPayload from '../lib/hook-payload.js';

/**
 * The pre-edit hook checks the file an edit writes against a real git repository boundary.
 * Coding agents also edit files outside any git repo (scratch notes, personal files, plans in /tmp)
 * or in a sibling checkout, and those must not pull in unrelated repository decisions - while
 * pre-edit secret blocking still runs everywhere.
 *
 * Test list:
 * 1. a file in no repository (from inside a repo): nothing is retrieved and nothing is printed
 * 2. a file in another repository (from inside a repo): the same
 * 3. control: a new file in this repository is checked and its decisions are printed
 * 4. control: from a subfolder, a file elsewhere in the same repository (../) is still checked
 * 5. control: a relative path under the working folder is checked
 * 6. a file outside the repository that links into it: it is checked (needs file symlinks, which Windows may refuse)
 * 7. a folder inside the repository that links out of it: a file written through it is not
 * 8. the same, for a file that does not exist yet
 * 9. a linked worktree is the same repository: a new file in it is checked from the main checkout
 * 10. the same from the worktree, for a file in the main checkout; a file in another repository still is not
 * 11. cwd outside any git repo with an outside-repo file (relative or absolute) or omitted file_path: silent
 * 12. cwd outside any git repo with a file_path inside a git repo (user-level hook without payload.cwd): anchors to that repo
 * 13. a nested unrelated git repo inside the current repo: skipped
 * 14. secret precheck still blocks secrets in files outside cwd's repo, outside any repo, in a sibling repo, and in an outside-repo apply_patch
 * 15. leaked GIT_DIR pointing at a repo does not fool an outside-repo edit into running retrieval
 */
const mockCheckAlignment = vi.fn();
const mockPayload = vi.fn();
vi.mock('../lib/hook-payload.js', async (orig) => ({
  ...(await orig<typeof HookPayload>()),
  readHookPayload: () => Promise.resolve(mockPayload()),
}));
vi.mock('../lib/setup-state.js', () => ({ isAlignSetUp: () => true }));
vi.mock('../lib/config.js', () => ({
  createConfigStore: vi.fn(() => ({ getEnvironment: vi.fn(() => ({ mode: 'local-embedded' })) })),
}));
vi.mock('../lib/resolve-env.js', () => ({ resolveEnv: vi.fn(() => 'local') }));
vi.mock('../lib/gateway-client.js', () => ({ createGatewayClient: vi.fn(() => ({ checkAlignment: mockCheckAlignment })) }));
vi.mock('../lib/agent-use-telemetry.js', () => ({ recordAgentUse: vi.fn(() => Promise.resolve()) }));
vi.mock('../lib/advisory-dedup.js', () => ({ dedupScope: (cwd: string) => cwd, recentlySurfaced: () => new Set<string>(), markSurfaced: vi.fn() }));

const git = (cwd: string, ...args: string[]): void => {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
};

let root: string;
let repo: string;
let nested: string;
let other: string;
let scratch: string;
let worktree: string;
let fileLinks = true;
const startCwd = process.cwd();

beforeAll(() => {
  // .native expands Windows 8.3 short names (tmpdir() can return C:\Users\RUNNER~1\...);
  // the JS realpathSync keeps them, so it would never equal the long-form cwd the hook sets.
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'align-outside-')));
  repo = path.join(root, 'repo');
  nested = path.join(repo, 'nested-repo');
  other = path.join(root, 'other');
  scratch = path.join(root, 'scratch');
  worktree = path.join(root, 'worktree');
  for (const d of [repo, nested, other, scratch, path.join(repo, 'src')]) mkdirSync(d, { recursive: true });
  symlinkSync(path.join(repo, 'src'), path.join(scratch, 'into-repo'), 'junction');
  symlinkSync(scratch, path.join(repo, 'out-of-repo'), 'junction');
  git(repo, 'init', '-q');
  git(nested, 'init', '-q');
  git(other, 'init', '-q');
  writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  writeFileSync(path.join(repo, 'src', 'existing.ts'), 'export {};\n');
  writeFileSync(path.join(scratch, 'notes.md'), 'notes\n');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@e.co', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'init');
  git(repo, 'worktree', 'add', '-q', worktree, '-b', 'linked');
  try {
    symlinkSync(path.join(repo, 'src', 'existing.ts'), path.join(scratch, 'existing-link.ts'), 'file');
  } catch {
    fileLinks = false;
  }
});

afterAll(() => {
  process.chdir(startCwd);
  rmSync(root, { recursive: true, force: true });
});

async function preEdit(cwd: string, filePath?: string, content = 'Store sessions in Postgres.'): Promise<string> {
  const toolInput: Record<string, string> = { content };
  if (filePath !== undefined) toolInput['file_path'] = filePath;
  mockPayload.mockReturnValue({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: toolInput, cwd });
  const program = new Command();
  registerCheckCommand(program);
  let stdout = '';
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: number) => { throw new Error(`exit(${code})`); });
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

describe('the pre-edit hook only checks files in the repository it runs in', () => {
  beforeEach(() => {
    mockCheckAlignment.mockReset();
    mockCheckAlignment.mockResolvedValue({ status: 'retrieved', relevant_decisions: [{ id: 'd1', title: 'Chose Postgres for sessions' }] });
  });

  it('does not check a file in no repository', async () => {
    const out = await preEdit(repo, path.join(scratch, 'notes.md'));
    expect(mockCheckAlignment).not.toHaveBeenCalled();
    expect(out).toBe('');
  });

  it('does not check a file in another repository', async () => {
    const out = await preEdit(repo, path.join(other, 'plan.md'));
    expect(mockCheckAlignment).not.toHaveBeenCalled();
    expect(out).toBe('');
  });

  it('checks a new file in this repository', async () => {
    const out = await preEdit(repo, path.join(repo, 'src', 'sessions.ts'));
    expect(mockCheckAlignment).toHaveBeenCalled();
    expect(out).toContain('Chose Postgres for sessions');
  });

  it('checks a file elsewhere in the same repository from a subfolder', async () => {
    const out = await preEdit(path.join(repo, 'src'), '../README.md');
    expect(mockCheckAlignment).toHaveBeenCalled();
    expect(out).toContain('Chose Postgres for sessions');
  });

  it('checks a relative path under the working folder', async () => {
    const out = await preEdit(repo, 'src/new-dir/sessions.ts');
    expect(mockCheckAlignment).toHaveBeenCalled();
    expect(out).toContain('Chose Postgres for sessions');
  });

  it('checks a file in this repository written through a link that sits outside it', async ({ skip }) => {
    if (!fileLinks) skip();
    const out = await preEdit(repo, path.join(scratch, 'existing-link.ts'));
    expect(mockCheckAlignment).toHaveBeenCalled();
    expect(out).toContain('Chose Postgres for sessions');
  });

  it('does not check a file outside this repository written through a link that sits inside it', async () => {
    const out = await preEdit(repo, 'out-of-repo/notes.md');
    expect(mockCheckAlignment).not.toHaveBeenCalled();
    expect(out).toBe('');
  });

  it('follows links for a file that does not exist yet', async () => {
    expect(await preEdit(repo, 'out-of-repo/new/plan.md')).toBe('');
    expect(mockCheckAlignment).not.toHaveBeenCalled();
    expect(await preEdit(repo, path.join(scratch, 'into-repo', 'new', 'sessions.ts'))).toContain('Chose Postgres for sessions');
    expect(mockCheckAlignment).toHaveBeenCalled();
  });

  it('checks a new file in a linked worktree of this repository', async () => {
    const out = await preEdit(repo, path.join(worktree, 'src', 'sessions.ts'));
    expect(mockCheckAlignment).toHaveBeenCalled();
    expect(out).toContain('Chose Postgres for sessions');
  });

  it('checks a file in the main checkout from a linked worktree, and not one in another repository', async () => {
    expect(await preEdit(worktree, path.join(other, 'plan.md'))).toBe('');
    expect(mockCheckAlignment).not.toHaveBeenCalled();
    expect(await preEdit(worktree, path.join(repo, 'README.md'))).toContain('Chose Postgres for sessions');
    expect(mockCheckAlignment).toHaveBeenCalled();
  });

  it('stays silent when cwd is outside any git repo and file_path is outside any git repo or omitted', async () => {
    expect(await preEdit(scratch, 'resume.tex')).toBe('');
    expect(await preEdit(scratch, path.join(scratch, 'notes.md'))).toBe('');
    expect(await preEdit(scratch, undefined)).toBe('');
    expect(mockCheckAlignment).not.toHaveBeenCalled();
  });

  it('anchors to the target repository when cwd is outside any git repo but file_path is inside a repo', async () => {
    const absTarget = path.join(repo, 'src', 'sessions.ts');
    const absOut = await preEdit(scratch, absTarget);
    expect(mockCheckAlignment).toHaveBeenCalledWith('Store sessions in Postgres.', absTarget, expect.objectContaining({ depth: 'related' }));
    expect(realpathSync.native(process.cwd())).toBe(repo);
    expect(absOut).toContain('Chose Postgres for sessions');

    mockCheckAlignment.mockClear();
    const relOut = await preEdit(scratch, path.relative(scratch, absTarget));
    expect(mockCheckAlignment).toHaveBeenCalledWith('Store sessions in Postgres.', path.join('src', 'sessions.ts'), expect.objectContaining({ depth: 'related' }));
    expect(realpathSync.native(process.cwd())).toBe(repo);
    expect(relOut).toContain('Chose Postgres for sessions');
  });

  it('does not check a file inside a nested unrelated git repository', async () => {
    const out = await preEdit(repo, path.join(nested, 'app.ts'));
    expect(mockCheckAlignment).not.toHaveBeenCalled();
    expect(out).toBe('');
  });

  it('still blocks secrets written outside cwd repo, outside any git repo, in a sibling repo, or in an outside-repo apply_patch', async () => {
    const ghToken = `ghp_${'z'.repeat(36)}`;
    for (const [dir, target] of [
      [repo, path.join(scratch, 'leak.py')],
      [scratch, 'resume.tex'],
      [repo, path.join(other, 'leak.env')],
    ] as const) {
      const out = await preEdit(dir, target, `TOKEN=${ghToken}\n`);
      expect(out).toContain('"block":true');
      expect(out).toContain('GitHub token');
      expect(out).not.toContain(ghToken);
      expect(mockCheckAlignment).not.toHaveBeenCalled();
    }

    const outsideTarget = path.join(scratch, 'patch-leak.py');
    const patch = `*** Begin Patch\n*** Add File: ${outsideTarget}\n+TOKEN=${ghToken}\n*** End Patch\n`;
    const patchOut = await preEdit(repo, outsideTarget, patch);
    expect(patchOut).toContain('"block":true');
    expect(patchOut).toContain('GitHub token');
    expect(patchOut).not.toContain(ghToken);
    expect(mockCheckAlignment).not.toHaveBeenCalled();
  });

  it('ignores leaked GIT_DIR pointing at a repo when checking an edit outside any git repo', async () => {
    const prevGitDir = process.env['GIT_DIR'];
    process.env['GIT_DIR'] = path.join(repo, '.git');
    try {
      const out = await preEdit(scratch, 'resume.tex');
      expect(mockCheckAlignment).not.toHaveBeenCalled();
      expect(out).toBe('');
    } finally {
      if (prevGitDir === undefined) delete process.env['GIT_DIR'];
      else process.env['GIT_DIR'] = prevGitDir;
    }
  });
});
