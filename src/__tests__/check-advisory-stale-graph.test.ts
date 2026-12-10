import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { registerCheckCommand } from '../commands/check.js';

/**
 * The pre-edit hook says when the graph it answered from is well behind the repo, in one line beside the
 * decisions it shows. It never adds output of its own and never blocks.
 *
 * Test list:
 * 1. behind by the threshold or more, decisions shown: the line is there, beside them
 * 2. behind by less: no line
 * 3. unknown (no record): no line
 * 4. behind, but nothing related to show: still silent (the note rides on an answer, it is not one)
 * 5. behind with nothing related to show: the background refresh is still asked for, with the head it read
 */
const mockCheckAlignment = vi.fn();
const mockPayload = vi.fn();
const mockBehind = vi.fn();
vi.mock('../lib/hook-payload.js', () => ({ readHookPayload: () => Promise.resolve(mockPayload()) }));
vi.mock('../lib/setup-state.js', () => ({ isAlignSetUp: () => true }));
vi.mock('../lib/config.js', () => ({
  createConfigStore: vi.fn(() => ({ getEnvironment: vi.fn(() => ({ mode: 'local-embedded' })) })),
}));
vi.mock('../lib/resolve-env.js', () => ({ resolveEnv: vi.fn(() => 'local') }));
vi.mock('../lib/gateway-client.js', () => ({ createGatewayClient: vi.fn(() => ({ checkAlignment: mockCheckAlignment })) }));
vi.mock('../lib/agent-use-telemetry.js', () => ({ recordAgentUse: vi.fn(() => Promise.resolve()) }));
vi.mock('../lib/advisory-dedup.js', () => ({ dedupScope: (cwd: string) => cwd, recentlySurfaced: () => new Set<string>(), markSurfaced: vi.fn() }));
vi.mock('../lib/import-head.js', async (orig) => ({ ...((await orig()) as Record<string, unknown>), importedHead: () => Promise.resolve(mockBehind() === null ? null : { key: '/repo/.git', sha: 'a'.repeat(40), behind: mockBehind() }) }));

const mockStartRefresh = vi.hoisted(() => vi.fn((_head: unknown, _cwd: string) => true));
vi.mock('../lib/local-refresh.js', () => ({ startLocalRefresh: mockStartRefresh, runLocalRefresh: vi.fn() }));

let repo: string;
const startCwd = process.cwd();

beforeAll(() => {
  repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'align-stale-')));
  mkdirSync(path.join(repo, 'src'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
});
afterAll(() => {
  process.chdir(startCwd);
  rmSync(repo, { recursive: true, force: true });
});

async function preEdit(): Promise<string> {
  mockPayload.mockReturnValue({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(repo, 'src', 'sessions.ts'), content: 'Store sessions in Postgres.' }, cwd: repo });
  const program = new Command();
  registerCheckCommand(program);
  let stdout = '';
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: number) => { throw new Error(`exit(${code})`); });
  const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { stdout += String(chunk); return true; });
  try {
    await program.parseAsync(['node', 'align', 'check', '--advisory', '--format', 'text']);
  } catch {
    // process.exit throws
  } finally {
    exitSpy.mockRestore();
    writeSpy.mockRestore();
  }
  return stdout;
}

const LINE = /Align's graph is \d+ commits behind this repo\. Run align up to bring it up to date\./;

describe('the pre-edit hook names a stale graph', () => {
  beforeEach(() => {
    mockCheckAlignment.mockReset();
    mockCheckAlignment.mockResolvedValue({ status: 'retrieved', relevant_decisions: [{ id: 'd1', title: 'Chose Postgres for sessions' }] });
  });

  it('says how far behind, beside the decisions it shows', async () => {
    mockBehind.mockReturnValue(42);
    const out = await preEdit();
    expect(out).toContain('Chose Postgres for sessions');
    expect(out).toContain("Align's graph is 42 commits behind this repo. Run align up to bring it up to date.");
  });

  it('says nothing about it below the threshold', async () => {
    mockBehind.mockReturnValue(3);
    const out = await preEdit();
    expect(out).toContain('Chose Postgres for sessions');
    expect(out).not.toMatch(LINE);
  });

  it('says nothing about it when it cannot know', async () => {
    mockBehind.mockReturnValue(null);
    const out = await preEdit();
    expect(out).toContain('Chose Postgres for sessions');
    expect(out).not.toMatch(LINE);
  });

  it('adds no output of its own when there is nothing related to show', async () => {
    mockBehind.mockReturnValue(42);
    mockCheckAlignment.mockResolvedValue({ status: 'retrieved', relevant_decisions: [] });
    expect(await preEdit()).toBe('');
  });

  it('asks for the background refresh even when nothing related was found', async () => {
    mockBehind.mockReturnValue(3);
    mockStartRefresh.mockClear();
    mockCheckAlignment.mockResolvedValue({ status: 'retrieved', relevant_decisions: [] });
    expect(await preEdit()).toBe('');
    expect(mockStartRefresh).toHaveBeenCalledWith(expect.objectContaining({ behind: 3 }), repo);
  });
});
