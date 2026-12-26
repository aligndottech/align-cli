/**
 * The advisory hook counts a real answer toward the one-time star ask. Mocks copied from check-advisory-agent-use.test.ts.
 * Test list: aligned, conflicting and related count one each; unknown, no_context and an edit with no text count none;
 * a store that throws never changes the hook's exit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { registerCheckCommand } from '../commands/check.js';
import type * as AdvisoryVerdictModule from '../lib/advisory-verdict.js';
import { recentlySurfaced } from '../lib/advisory-dedup.js';

const mockCheckAlignment = vi.fn();
const mockRecordAgentUse = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock('../lib/agent-use-telemetry.js', () => ({ recordAgentUse: mockRecordAgentUse }));
const mockRecordFunnelStage = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock('../lib/usage-telemetry.js', () => ({ recordFunnelStage: mockRecordFunnelStage }));
let mockEnvName = 'prod';

const star = vi.hoisted(() => ({ state: {} as { uses?: number }, writes: [] as number[], throws: false }));
vi.mock('../lib/config.js', () => ({
  createConfigStore: vi.fn(() => ({
    getEnvironment: vi.fn(() => ({ gatewayUrl: 'http://test', authToken: 'tok', tenantId: 'tid', mode: 'auth' })),
    getStarState: () => { if (star.throws) throw new Error('locked'); return { ...star.state }; },
    setStarUses: (n: number) => { star.writes.push(n); star.state = { uses: n }; },
  })),
}));

vi.mock('../lib/resolve-env.js', () => ({
  resolveEnv: vi.fn(() => mockEnvName),
  resolveImportEnv: vi.fn(() => mockEnvName),
}));

vi.mock('../lib/git.js', () => ({
  isGitRepo: vi.fn(() => Promise.resolve(true)),
  getStagedDiff: vi.fn(() => Promise.resolve('')),
  getHeadDiff: vi.fn(() => Promise.resolve('diff --git a/db.ts b/db.ts\n+// use mongodb')),
  getCurrentBranch: vi.fn(() => Promise.resolve('feat/test')),
}));

const mockReadHookPayload = vi.fn(() => Promise.resolve<unknown>(null));
vi.mock('../lib/hook-payload.js', () => ({ readHookPayload: () => mockReadHookPayload() }));

vi.mock('../lib/gateway-client.js', () => ({
  createGatewayClient: vi.fn(() => ({ checkAlignment: mockCheckAlignment })),
}));

vi.mock('../lib/advisory-dedup.js', () => ({
  dedupScope: (cwd: string) => cwd, recentlySurfaced: vi.fn(() => new Set<string>()),
  markSurfaced: vi.fn(),
}));

const mockRecordVerdict = vi.fn();
vi.mock('../lib/advisory-verdict.js', async (importOriginal) => ({
  ...(await importOriginal<typeof AdvisoryVerdictModule>()),
  blockableVerdictFor: () => null,
  adjudicationExistsFor: () => false,
  reserveAdjudication: () => 'slot-1',
  recordVerdict: (...a: unknown[]) => mockRecordVerdict(...a),
  inFlightAdjudications: () => 0,
  adjudicationPayloadPath: () => '/tmp/align-test/adjudicate-abc.json',
}));

const mockSpawn = vi.fn(() => ({ pid: 4242, unref: vi.fn(), on: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: (...a: unknown[]) => mockSpawn(...a) }));

vi.mock('node:fs', () => ({
  existsSync: vi.fn(() => true),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  readFileSync: vi.fn(),
  unlinkSync: vi.fn(),
  renameSync: vi.fn(),
}));

const PROPOSED = 'switch the main store to mysql';
const FILE = 'src/db.ts';
const PRE_PAYLOAD = {
  hook_event_name: 'PreToolUse',
  tool_name: 'Write',
  tool_input: { file_path: FILE, content: PROPOSED },
};

/**
 * The advisory hook counts its own use: one content-free event per real check, carrying the class of
 * the answer (aligned, conflicting, related, unknown, no_context) and nothing else.
 *
 * Test list: a conflicting verdict, an aligned one, a verdict that cannot be had, a verdict that does
 * not fit the window, a retrieval that fails, nothing related, a local-mode run, and an edit with no
 * text (not a check, so no event). Each asserts the exact arguments, so a field added later fails here.
 */
const RELATED = {
  status: 'retrieved',
  confidence: 0,
  relevant_decisions: [{ id: 'd-1', title: 'Use Postgres for persistence', summary: 'secret summary text' }],
  conflicts: [],
};

function gateway(verdict: () => Promise<unknown>, related: unknown = RELATED): void {
  mockCheckAlignment.mockImplementation((_text: string, _ctx: string, opts: { depth?: string }) =>
    opts?.depth === 'full' ? verdict() : typeof related === 'function' ? (related as () => Promise<unknown>)() : Promise.resolve(related),
  );
}

async function runCheck(args: string[]): Promise<void> {
  const program = new Command();
  registerCheckCommand(program);
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: number) => {
    throw new Error(`exit(${code})`);
  });
  const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  try {
    await program.parseAsync(['node', 'align', 'check', ...args]);
  } catch {
    // process.exit throws
  } finally {
    exitSpy.mockRestore();
    writeSpy.mockRestore();
  }
}


beforeEach(() => {
  vi.clearAllMocks();
  mockEnvName = 'prod';
  star.state = {}; star.writes = []; star.throws = false;
  vi.mocked(recentlySurfaced).mockReturnValue(new Set<string>());
  mockReadHookPayload.mockResolvedValue(PRE_PAYLOAD);
});
afterEach(() => { vi.useRealTimers(); });

describe('the advisory hook counts toward the star ask', () => {
  it('an aligned verdict counts one, and a second check counts two', async () => {
    gateway(() => Promise.resolve({ status: 'aligned', relevant_decisions: RELATED.relevant_decisions, conflicts: [] }));
    await runCheck(['--advisory']);
    expect(star.state.uses).toBe(1);
    await runCheck(['--advisory']);
    expect(star.state.uses).toBe(2);
  });
  it('a conflicting verdict counts one', async () => {
    gateway(() => Promise.resolve({ status: 'conflicting', relevant_decisions: RELATED.relevant_decisions, conflicts: [{ decision_id: 'd-1', title: 'Use Postgres', reason: 'r', severity: 'warning' }] }));
    await runCheck(['--advisory']);
    expect(star.state.uses).toBe(1);
  });
  it('related decisions but no verdict counts one', async () => {
    mockEnvName = 'local';
    gateway(() => Promise.reject(new Error('must not be asked')));
    await runCheck(['--advisory']);
    expect(star.state.uses).toBe(1);
  });
  it('decisions the sibling hook already showed are not shown again, and are not a second use', async () => {
    vi.mocked(recentlySurfaced).mockReturnValue(new Set(['d-1']));
    gateway(() => Promise.resolve({ status: 'aligned', relevant_decisions: RELATED.relevant_decisions, conflicts: [] }));
    await runCheck(['--advisory']);
    expect(star.writes).toEqual([]);
    vi.mocked(recentlySurfaced).mockReturnValue(new Set<string>());
    await runCheck(['--advisory']);
    expect(star.state.uses).toBe(1); // positive control: the same answer, not yet shown, does count
  });
  it('an unusable verdict counts none', async () => {
    gateway(() => Promise.resolve({ status: 'unknown', relevant_decisions: [], conflicts: [] }));
    await runCheck(['--advisory']);
    expect(star.writes).toEqual([]);
  });
  it('nothing related counts none', async () => {
    gateway(() => Promise.resolve(null), { status: 'no-context', confidence: 0, relevant_decisions: [], conflicts: [] });
    await runCheck(['--advisory']);
    expect(star.writes).toEqual([]);
  });
  it('an edit with no text is not a check and counts none', async () => {
    mockReadHookPayload.mockResolvedValue({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: FILE, content: '' } });
    gateway(() => Promise.resolve(null));
    await runCheck(['--advisory']);
    expect(star.writes).toEqual([]);
  });
  it('a store that throws never changes the hook: it still exits 0 and still counts its telemetry use', async () => {
    star.throws = true;
    gateway(() => Promise.resolve({ status: 'aligned', relevant_decisions: RELATED.relevant_decisions, conflicts: [] }));
    const exits: Array<number | undefined> = [];
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: number) => { exits.push(code); throw new Error('exit'); });
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const program = new Command();
    registerCheckCommand(program);
    await program.parseAsync(['node', 'align', 'check', '--advisory']).catch(() => undefined);
    exitSpy.mockRestore();
    writeSpy.mockRestore();
    expect(exits.at(-1)).toBe(0);
    expect(mockRecordAgentUse).toHaveBeenCalledTimes(1);
  });
});
