/**
 * Two real hook calls over the REAL verdict store (no store mocks), with only the process boundary faked: the
 * background child is not started, the test plays its part by calling recordVerdict. That is the one thing the
 * mocked suite cannot show: the pickup reads what the writer wrote, shows it once, and leaves the retry verdict alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type * as ChildProcess from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { registerCheckCommand } from '../commands/check.js';
import { blockableVerdictFor, contentHashOf, recordVerdict, reserveAdjudication, unseenVerdictsFor, verdictScope } from '../lib/advisory-verdict.js';

const mockCheckAlignment = vi.fn();
const ACCOUNT = { gatewayUrl: 'http://test', authToken: 'tok', tenantId: 'tid', mode: 'auth' };
let account = ACCOUNT;
const SCOPE = verdictScope('prod', ACCOUNT);
vi.mock('../lib/config.js', () => ({
  createConfigStore: vi.fn(() => ({ getEnvironment: vi.fn(() => account) })),
}));
vi.mock('../lib/resolve-env.js', () => ({ resolveEnv: vi.fn(() => 'prod'), resolveImportEnv: vi.fn(() => 'prod') }));
vi.mock('../lib/git.js', () => ({
  isGitRepo: vi.fn(() => Promise.resolve(true)),
  getStagedDiff: vi.fn(() => Promise.resolve('')),
  getHeadDiff: vi.fn(() => Promise.resolve('diff --git a/db.ts b/db.ts\n+// add an index')),
  getCurrentBranch: vi.fn(() => Promise.resolve('main')),
}));
const mockReadHookPayload = vi.fn(() => Promise.resolve<unknown>(null));
vi.mock('../lib/hook-payload.js', () => ({ readHookPayload: () => mockReadHookPayload() }));
vi.mock('../lib/gateway-client.js', () => ({ createGatewayClient: vi.fn(() => ({ checkAlignment: mockCheckAlignment })) }));
vi.mock('../lib/advisory-dedup.js', () => ({ dedupScope: (cwd: string) => cwd, recentlySurfaced: vi.fn(() => new Set<string>()), markSurfaced: vi.fn() }));
const mockSpawn = vi.fn(() => ({ pid: 4242, unref: vi.fn(), on: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({ ...(await importOriginal<typeof ChildProcess>()), spawn: (...a: unknown[]) => mockSpawn(...a) }));

const NOTHING = { status: 'no-context', confidence: 0, relevant_decisions: [], conflicts: [] };
let repo = '';
const startCwd = process.cwd();

const edit = (file: string, content: string, event = 'PreToolUse') => ({
  hook_event_name: event,
  tool_name: 'Write',
  cwd: repo,
  tool_input: { file_path: path.join(repo, file), content },
});

async function runHook(): Promise<string> {
  const program = new Command();
  registerCheckCommand(program);
  let stdout = '';
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { stdout += String(c); return true; });
  try {
    await program.parseAsync(['node', 'align', 'check', '--advisory']).catch(() => undefined);
  } finally {
    exitSpy.mockRestore();
    outSpy.mockRestore();
  }
  return stdout;
}

beforeEach(() => {
  vi.stubEnv('ALIGN_HOOK_DEFERRED', undefined);
  mockCheckAlignment.mockResolvedValue(NOTHING);
  // A folder of its own: the store is keyed on the working folder, so nothing here can meet another test's rows.
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'align-deferred-store-')));
  fs.mkdirSync(path.join(repo, '.align'));
  // The hook answers only inside a git repo.
  execFileSync('git', ['init', '-q'], { cwd: repo });
  account = ACCOUNT;
});
afterEach(() => {
  process.chdir(startCwd);
  fs.rmSync(repo, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

const hashFor = (file: string, content: string): string => contentHashOf(['Write', path.join(repo, file), '', content].join('\0'));
const conflict = { decision_id: 'd-9', title: 'Keep the audit log append-only', reason: 'Deletes rows', severity: 'critical' as const };

describe('the verdict written by the background check reaches the next hook call, once', () => {
  it('keeps which model judged a clean verdict through the store, and says it is not a pass', async () => {
    recordVerdict(repo, SCOPE, { ts: Date.now(), filePath: path.join(repo, 'db.ts'), contentHash: hashFor('db.ts', 'x'), adjudicated: true, conflicts: [], judge: { provider: 'ollama', model: 'qwen2.5:7b', local: true } });

    mockReadHookPayload.mockResolvedValue(edit('db.ts', 'add an index'));
    expect(await runHook()).toContain('qwen2.5:7b judged it: small local models miss many broken decisions, so this is not a pass.');
  });

  it('shows it for the same file, never for another, and not again after it was shown', async () => {
    const judged = hashFor('db.ts', 'drop the audit table');
    recordVerdict(repo, SCOPE, { ts: Date.now(), filePath: path.join(repo, 'db.ts'), contentHash: judged, adjudicated: true, conflicts: [conflict] });

    mockReadHookPayload.mockResolvedValue(edit('other.ts', 'unrelated change'));
    expect(await runHook()).not.toContain('Keep the audit log append-only'); // another file: nothing

    mockReadHookPayload.mockResolvedValue(edit('db.ts', 'add an index'));
    const shown = await runHook();
    expect(shown).toContain('EARLIER change');
    expect(shown).toContain('Keep the audit log append-only');
    expect(shown).not.toContain('permissionDecision');

    expect(await runHook()).not.toContain('Keep the audit log append-only'); // once

    // Shown is not spent: a --block-on-critical retry of the judged change still reads it.
    expect(blockableVerdictFor(repo, SCOPE, judged, path.join(repo, 'db.ts'))?.conflicts).toHaveLength(1);
    expect(unseenVerdictsFor(repo, SCOPE, path.join(repo, 'db.ts'))).toEqual([]);
  });

  it('with ALIGN_HOOK_DEFERRED=off it is not shown, and stays for when it is turned back on', async () => {
    recordVerdict(repo, SCOPE, { ts: Date.now(), filePath: path.join(repo, 'db.ts'), contentHash: hashFor('db.ts', 'x'), adjudicated: true, conflicts: [conflict] });
    mockReadHookPayload.mockResolvedValue(edit('db.ts', 'add an index'));

    vi.stubEnv('ALIGN_HOOK_DEFERRED', 'off');
    expect(await runHook()).not.toContain('Keep the audit log append-only');

    vi.stubEnv('ALIGN_HOOK_DEFERRED', undefined);
    expect(await runHook()).toContain('Keep the audit log append-only');
  });

  it('a verdict that could not judge (a failed check) is never shown', async () => {
    recordVerdict(repo, SCOPE, { ts: Date.now(), filePath: path.join(repo, 'db.ts'), contentHash: hashFor('db.ts', 'x'), adjudicated: false, conflicts: [] });
    mockReadHookPayload.mockResolvedValue(edit('db.ts', 'add an index'));
    expect(await runHook()).toBe('');
  });

  it.each([
    ['another token', { authToken: 'someone-else' }],
    ['another tenant', { tenantId: 'other' }],
    ['another server', { gatewayUrl: 'http://elsewhere' }],
  ])('a verdict asked for under one sign-in is not shown under %s', async (_name, other) => {
    recordVerdict(repo, SCOPE, { ts: Date.now(), filePath: path.join(repo, 'db.ts'), contentHash: hashFor('db.ts', 'x'), adjudicated: true, conflicts: [conflict] });
    mockReadHookPayload.mockResolvedValue(edit('db.ts', 'add an index'));
    account = { ...ACCOUNT, ...other };
    expect(await runHook()).not.toContain('Keep the audit log append-only');
    account = ACCOUNT;
    expect(await runHook()).toContain('Keep the audit log append-only'); // still there for the one it belongs to
  });

  it('PostToolUse picks it up too', async () => {
    recordVerdict(repo, SCOPE, { ts: Date.now(), filePath: path.join(repo, 'db.ts'), contentHash: hashFor('db.ts', 'x'), adjudicated: true, conflicts: [conflict] });
    mockReadHookPayload.mockResolvedValue(edit('db.ts', 'add an index', 'PostToolUse'));
    const out = await runHook();
    expect(out).toContain('"hookEventName":"PostToolUse"');
    expect(out).toContain('Keep the audit log append-only');
  });

  it('a pending mark alone is not a verdict: nothing is shown while the check runs', async () => {
    reserveAdjudication(repo, SCOPE, hashFor('db.ts', 'x'));
    mockReadHookPayload.mockResolvedValue(edit('db.ts', 'add an index'));
    expect(await runHook()).toBe('');
  });
});
