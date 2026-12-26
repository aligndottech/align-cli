/**
 * The edit hook's deferred verdict, on by default.
 *
 * Without --block-on-critical the hook used to list related decisions and say UNVERIFIED, and nothing ever computed
 * the verdict afterwards. Now, when the inline verdict did not fit the window, it starts the background check, and
 * the NEXT hook call for the same file shows what it found, as advice about the earlier change.
 *
 * Test list (each a pair, so a flip in either direction goes red):
 *   1. Spawn: timeout -> spawned (sentinel: spawn argv, payload file, pending mark); verdict arrived / failed /
 *      nothing related / over the in-flight cap / same change already pending / payload path unavailable / PostToolUse
 *      -> not spawned. The output only claims a background check when one really started.
 *   2. Opt-out: ALIGN_HOOK_DEFERRED=off -> no spawn and no store read; a typo is off too.
 *   3. --block-on-critical is unchanged: spawns whether or not the variable is off, once, tagged as the flag's.
 *   4. Local graph: a model on this machine -> spawned; a hosted provider configured -> never spawned, so nothing
 *      leaves the machine by default. The flag stays the explicit opt-in to a hosted provider.
 *   5. Pickup: a stored verdict for the same file is shown on the next call, labelled as about an EARLIER change,
 *      never a deny; consumed only when actually delivered (a host with no pre-edit channel keeps it); not for
 *      another file; not when off; a retry's deny path does not consume it.
 *   6. The adjudicator (child): in local mode a default-origin check re-checks the egress rule before it asks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { registerCheckCommand } from '../commands/check.js';
import type * as AdvisoryVerdictModule from '../lib/advisory-verdict.js';
import type * as LocalLlmModule from '../lib/local-llm.js';
import { contentHashOf, type StoredVerdict } from '../lib/advisory-verdict.js';

const mockCheckAlignment = vi.fn();
let mockEnvName = 'prod';
let mockMode = 'auth';

vi.mock('../lib/config.js', () => ({
  createConfigStore: vi.fn(() => ({
    getEnvironment: vi.fn(() => ({ gatewayUrl: 'http://test', authToken: 'tok', tenantId: 'tid', mode: mockMode })),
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

const mockHosted = vi.fn(() => false);
const mockReachable = vi.fn(() => Promise.resolve(true));
const mockOnlyHere = vi.fn();
vi.mock('../lib/local-llm.js', async (importOriginal) => ({
  ...(await importOriginal<typeof LocalLlmModule>()),
  hostedProviderConfigured: () => mockHosted(),
  localModelReachable: () => mockReachable(),
  onlyModelsOnThisMachine: () => mockOnlyHere(),
}));

const mockBlockableVerdictFor = vi.fn<(...args: unknown[]) => StoredVerdict | null>(() => null);
const mockAdjudicationExistsFor = vi.fn(() => false);
const mockReserve = vi.fn<(...a: unknown[]) => string | null>(() => 'slot-1');
const mockRelease = vi.fn();
/** The scope every store call is made under: the environment and a hash of the sign-in. */
const PROD = expect.stringMatching(/^prod:[0-9a-f]{16}$/) as string;
const mockRecordVerdict = vi.fn();
const mockInFlight = vi.fn(() => 0);
const mockUnseen = vi.fn<(...args: unknown[]) => StoredVerdict[]>(() => []);
const mockMarkPickedUp = vi.fn();
let mockPayloadPath: string | null = '/tmp/align-test/adjudicate-abc.json';
vi.mock('../lib/advisory-verdict.js', async (importOriginal) => ({
  ...(await importOriginal<typeof AdvisoryVerdictModule>()),
  blockableVerdictFor: (...a: unknown[]) => mockBlockableVerdictFor(...a),
  adjudicationExistsFor: () => mockAdjudicationExistsFor(),
  reserveAdjudication: (...a: unknown[]) => mockReserve(...a),
  releaseAdjudication: (...a: unknown[]) => mockRelease(...a),
  recordVerdict: (...a: unknown[]) => mockRecordVerdict(...a),
  inFlightAdjudications: () => mockInFlight(),
  adjudicationPayloadPath: () => mockPayloadPath,
  unseenVerdictsFor: (...a: unknown[]) => mockUnseen(...a),
  markVerdictsPickedUp: (...a: unknown[]) => mockMarkPickedUp(...a),
}));

// A real spawn that started has a pid. One that failed has none and reports the failure later, on 'error'.
const mockSpawn = vi.fn<(...a: unknown[]) => { pid?: number; unref: () => void; on: () => void }>(() => ({ pid: 4242, unref: vi.fn(), on: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: (...a: unknown[]) => mockSpawn(...a) }));

const mockWriteFileSync = vi.fn();
const mockUnlinkSync = vi.fn();
const mockReadFileSync = vi.fn();
vi.mock('node:fs', () => ({
  existsSync: vi.fn(() => true),
  mkdirSync: vi.fn(),
  writeFileSync: (...a: unknown[]) => mockWriteFileSync(...a),
  readFileSync: (...a: unknown[]) => mockReadFileSync(...a),
  unlinkSync: (...a: unknown[]) => mockUnlinkSync(...a),
  renameSync: vi.fn(),
}));

const PROPOSED = 'switch the main store to mysql';
const FILE = 'src/db.ts';
const PRE_PAYLOAD = { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: FILE, content: PROPOSED } };
const POST_PAYLOAD = { hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: FILE, content: PROPOSED } };
const PRE_HASH = contentHashOf(['Write', FILE, '', PROPOSED].join('\0'));

const RELATED = {
  status: 'retrieved',
  confidence: 0,
  relevant_decisions: [{ id: 'd-1', title: 'Use Postgres for persistence', summary: 's' }],
  conflicts: [],
};
const NOTHING = { status: 'no-context', confidence: 0, relevant_decisions: [], conflicts: [] };

const EARLIER: StoredVerdict = {
  ts: Date.now(),
  filePath: FILE,
  contentHash: contentHashOf('an earlier change'),
  adjudicated: true,
  conflicts: [{ decision_id: 'd-9', title: 'Keep the audit log append-only', reason: 'Deletes rows', severity: 'critical' }],
};

/** Retrieval answers `related`; the `full` request gets `verdict`. */
function gateway(verdict: () => Promise<unknown>, retrieval: unknown = RELATED): void {
  mockCheckAlignment.mockImplementation((_t: string, _c: string, opts: { depth?: string }) =>
    opts?.depth === 'full' ? verdict() : Promise.resolve(retrieval));
}
const never = (): Promise<unknown> => new Promise(() => {});

async function runCheck(args: string[], pastDeadline = false): Promise<{ exitCode: number | undefined; stdout: string; stderr: string }> {
  const program = new Command();
  registerCheckCommand(program);
  let exitCode: number | undefined;
  let stdout = '';
  let stderr = '';
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: number) => {
    exitCode = code ?? 0;
    throw new Error(`exit(${code})`);
  });
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { stdout += String(c); return true; });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => { stderr += String(c); return true; });
  try {
    const run = program.parseAsync(['node', 'align', 'check', ...args]).catch(() => undefined);
    if (pastDeadline) for (let i = 0; i < 12; i += 1) await vi.advanceTimersByTimeAsync(1000);
    await run;
  } finally {
    exitSpy.mockRestore();
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
  return { exitCode, stdout, stderr };
}
/** The hook past its verdict deadline, under fake timers. */
const runTimedOut = (args: string[]) => runCheck(args, true);

const payloadWritten = (): Record<string, unknown> =>
  JSON.parse(String(mockWriteFileSync.mock.calls.at(-1)?.[1])) as Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.stubEnv('ALIGN_HOOK_DEFERRED', undefined); // the default under test; the suite-wide setting is "off"
  vi.stubEnv('ALIGN_HOOK_VERDICT_DEADLINE_MS', undefined);
  mockEnvName = 'prod';
  mockMode = 'auth';
  mockPayloadPath = '/tmp/align-test/adjudicate-abc.json';
  mockHosted.mockReturnValue(false);
  mockReachable.mockResolvedValue(true);
  mockBlockableVerdictFor.mockReturnValue(null);
  mockAdjudicationExistsFor.mockReturnValue(false);
  mockInFlight.mockReturnValue(0);
  mockUnseen.mockReturnValue([]);
  mockReadHookPayload.mockResolvedValue(PRE_PAYLOAD);
  gateway(never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('starting the background check by default', () => {
  it('a verdict that did not fit the window starts it: spawn, payload file, pending mark, and the output says so', async () => {
    const { exitCode, stdout } = await runTimedOut(['--advisory']);

    expect(exitCode).toBe(0);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = mockSpawn.mock.calls[0] as unknown as [string, string[], Record<string, unknown>];
    expect(cmd).toBe(process.execPath);
    expect(args).toEqual([process.argv[1], 'check', '--adjudicate-deferred', '/tmp/align-test/adjudicate-abc.json', '--env', 'prod']);
    expect(opts).toEqual({ detached: true, stdio: 'ignore' });
    expect(mockReserve).toHaveBeenCalledWith(process.cwd(), PROD, PRE_HASH);
    expect(payloadWritten()).toMatchObject({ contentHash: PRE_HASH, origin: 'default', scope: PROD, reservation: 'slot-1', identity: { filePath: FILE, text: PROPOSED } });
    // Positive control: this is the titles-and-UNVERIFIED output, so the claim below is about THIS output.
    expect(stdout).toContain('UNVERIFIED');
    expect(stdout).toContain('Use Postgres for persistence');
    expect(stdout).toContain('keeps running');
    expect(stdout).toContain('next edit to this file');
    expect(stdout).not.toContain('deny');
  });

  it.each([
    ['aligned', 'found no conflict', () => Promise.resolve({ status: 'aligned', confidence: 0.9, relevant_decisions: RELATED.relevant_decisions, conflicts: [] })],
    ['conflicting', 'may conflict with 1 prior decision', () => Promise.resolve({ status: 'conflicting', confidence: 0.9, relevant_decisions: [], conflicts: [{ decision_id: 'd-1', title: 'Use Postgres for persistence', reason: 'r', severity: 'critical' }] })],
  ])('an inline verdict that arrived (%s) leaves nothing to compute: no spawn', async (_name, answer, verdict) => {
    gateway(verdict);
    const { stdout } = await runCheck(['--advisory']);
    expect(stdout).toContain(answer); // control: it ran and the verdict was rendered
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('a verdict request that failed would fail again in the background: no spawn', async () => {
    gateway(() => Promise.reject(new Error('gateway down')));
    const { stdout } = await runCheck(['--advisory']);
    expect(stdout).toContain('could not reach a verdict');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('nothing related: nothing to judge, no spawn', async () => {
    gateway(never, NOTHING);
    await runCheck(['--advisory']);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('PostToolUse never starts one: the landed diff matches nothing a later edit re-presents', async () => {
    mockReadHookPayload.mockResolvedValue(POST_PAYLOAD);
    await runTimedOut(['--advisory']);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('the in-flight cap holds: at the cap nothing starts and the output does not claim a background check', async () => {
    const { stdout } = await runTimedOut(['--advisory']);
    expect(mockSpawn).toHaveBeenCalledTimes(1); // control: under the cap it starts

    vi.clearAllMocks();
    mockInFlight.mockReturnValue(3);
    gateway(never);
    const capped = await runTimedOut(['--advisory']);

    expect(capped.stdout).toContain('UNVERIFIED');
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(mockReserve).not.toHaveBeenCalled();
    expect(capped.stdout).not.toContain('keeps running');
    expect(stdout).toContain('keeps running');
  });

  it('a slot another hook took between the look and the start: nothing starts, and nothing is claimed', async () => {
    mockReserve.mockReturnValueOnce(null);
    const { stdout } = await runTimedOut(['--advisory']);
    expect(mockReserve).toHaveBeenCalledTimes(1); // control: the look said there was room
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(mockWriteFileSync).not.toHaveBeenCalled();
    expect(stdout).not.toContain('keeps running');
  });

  it('a change already pending or decided is not started twice', async () => {
    mockAdjudicationExistsFor.mockReturnValue(true);
    const { stdout } = await runTimedOut(['--advisory']);
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(stdout).not.toContain('keeps running');
  });

  it('when the payload cannot be written no check started, and the output does not say one did', async () => {
    mockPayloadPath = null;
    const { stdout } = await runTimedOut(['--advisory']);
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(mockRelease).toHaveBeenCalledWith(process.cwd(), PROD, 'slot-1');
    expect(stdout).toContain('UNVERIFIED');
    expect(stdout).not.toContain('keeps running');
  });

  it('a spawn that did not start (no pid: EMFILE, EAGAIN, ENOENT arrive later as an event) is not a started check', async () => {
    const { stdout } = await runTimedOut(['--advisory']);
    expect(stdout).toContain('keeps running'); // control: with a pid the same edit says it started
    vi.clearAllMocks();
    gateway(never);
    mockSpawn.mockReturnValueOnce({ pid: undefined, unref: vi.fn(), on: vi.fn() });
    const failed = await runTimedOut(['--advisory']);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(failed.stdout).toContain('UNVERIFIED');
    expect(failed.stdout).not.toContain('keeps running');
    // Nothing is running, so nothing may say it is: the pending mark would block a retry and take an in-flight slot,
    // and the payload holds the proposed source. The 'error' listener that would remove it never runs before exit.
    expect(mockRelease).toHaveBeenCalledWith(process.cwd(), PROD, 'slot-1');
    expect(mockUnlinkSync).toHaveBeenCalledWith('/tmp/align-test/adjudicate-abc.json');
  });
});

describe('the opt-out', () => {
  it.each([['off'], ['0'], ['false'], ['no']])('ALIGN_HOOK_DEFERRED=%s starts nothing and reads no store', async (value) => {
    vi.stubEnv('ALIGN_HOOK_DEFERRED', value);
    mockUnseen.mockReturnValue([EARLIER]);

    const { stdout } = await runTimedOut(['--advisory']);

    expect(stdout).toContain('UNVERIFIED'); // control: the hook ran the old way
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(mockReserve).not.toHaveBeenCalled();
    expect(mockUnseen).not.toHaveBeenCalled();
    expect(stdout).not.toContain('EARLIER');
  });

  it('a value that is not on or off is off, and says so on stderr', async () => {
    vi.stubEnv('ALIGN_HOOK_DEFERRED', 'of');
    const { stderr } = await runTimedOut(['--advisory']);
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(stderr).toContain('ALIGN_HOOK_DEFERRED');
  });

  it('"on" is the default spelled out', async () => {
    vi.stubEnv('ALIGN_HOOK_DEFERRED', 'on');
    await runTimedOut(['--advisory']);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });
});

describe('--block-on-critical is unchanged', () => {
  it('still spawns, once, tagged as the flag\'s, whatever the variable says', async () => {
    for (const value of [undefined, 'off']) {
      vi.clearAllMocks();
      vi.stubEnv('ALIGN_HOOK_DEFERRED', value);
      gateway(never);
      const { stdout } = await runTimedOut(['--advisory', '--block-on-critical']);
      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(payloadWritten()).toMatchObject({ origin: 'flag' });
      // With the pickup off nothing will come back on the next edit, so the output must not promise it.
      expect(stdout.includes('keeps running')).toBe(value === undefined);
    }
  });

  it('still spawns when the inline verdict failed (the flag never gated on "did not fit")', async () => {
    gateway(() => Promise.reject(new Error('down')));
    await runCheck(['--advisory', '--block-on-critical']);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  const INLINE_CONFLICT = () => Promise.resolve({ status: 'conflicting', confidence: 0.9, relevant_decisions: [], conflicts: [{ decision_id: 'd-1', title: 'Use Postgres for persistence', reason: 'r', severity: 'critical' }] });

  it('an inline verdict that was printed is marked shown, so the next call does not repeat it as an earlier one', async () => {
    gateway(INLINE_CONFLICT);
    const { stdout } = await runCheck(['--advisory', '--block-on-critical']);
    expect(stdout).toContain('Use Postgres for persistence'); // control: it reached the agent
    expect(mockRecordVerdict).toHaveBeenCalledTimes(1);
    expect((mockRecordVerdict.mock.calls[0] as unknown[])[2]).toMatchObject({ contentHash: PRE_HASH });
    expect(mockMarkPickedUp).toHaveBeenCalledWith(process.cwd(), PROD, [expect.objectContaining({ contentHash: PRE_HASH })]);
  });

  it.each([['gemini'], ['cursor'], ['copilot']])('an inline verdict a %s pre-edit hook cannot print stays unseen, for the PostToolUse to show', async (format) => {
    gateway(INLINE_CONFLICT);
    const { stdout } = await runCheck(['--advisory', '--block-on-critical', '--format', format]);
    expect(stdout).toBe(''); // this host has no pre-edit channel for advice
    expect(mockRecordVerdict).toHaveBeenCalledTimes(1); // control: the verdict was stored for the retry
    expect((mockRecordVerdict.mock.calls[0] as unknown[])[2]).not.toHaveProperty('pickedUp');
    expect(mockMarkPickedUp).not.toHaveBeenCalled();
  });
});

describe('a local graph', () => {
  beforeEach(() => { mockEnvName = 'local'; });

  it('with no hosted provider configured, starts the check (a local model is the only way it can answer)', async () => {
    const { stdout } = await runCheck(['--advisory']);

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect((mockSpawn.mock.calls[0] as unknown as [string, string[]])[1]).toEqual([process.argv[1], 'check', '--adjudicate-deferred', '/tmp/align-test/adjudicate-abc.json', '--env', 'local']);
    expect(payloadWritten()).toMatchObject({ origin: 'default' });
    expect(stdout).toContain('Use Postgres for persistence');
    expect(stdout).toContain('background check');
    // The inline request is still never made in local mode: nothing was adjudicated in the hook's own process.
    expect(mockCheckAlignment.mock.calls.filter((c) => (c[2] as { depth?: string }).depth === 'full')).toHaveLength(0);
  });

  it('with a hosted provider configured, never starts it: the edit would go to that provider', async () => {
    mockHosted.mockReturnValue(true);
    const { stdout } = await runCheck(['--advisory']);

    expect(stdout).toContain('Use Postgres for persistence'); // it ran
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(mockReserve).not.toHaveBeenCalled();
    expect(stdout).not.toContain('background check');
    // No hosted provider is a precondition for even looking for a local model.
    expect(mockReachable).not.toHaveBeenCalled();
  });

  it('with no model on this machine to ask, starts nothing and does not promise a result that cannot come', async () => {
    mockReachable.mockResolvedValue(false);
    const { stdout } = await runCheck(['--advisory']);

    expect(stdout).toContain('Use Postgres for persistence'); // it ran
    expect(mockReachable).toHaveBeenCalledTimes(1); // control: it did look
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(mockReserve).not.toHaveBeenCalled();
    expect(stdout).not.toContain('background check');
  });

  it('a probe that throws counts as no model: nothing starts, and the hook still answers', async () => {
    mockReachable.mockRejectedValue(new Error('probe blew up'));
    const { exitCode, stdout } = await runCheck(['--advisory']);

    expect(exitCode).toBe(0);
    expect(stdout).toContain('Use Postgres for persistence');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('the hosted gateway never asks the local-model question', async () => {
    mockEnvName = 'prod';
    await runTimedOut(['--advisory']);
    expect(mockReachable).not.toHaveBeenCalled();
  });

  it('the opt-out holds in local mode too', async () => {
    vi.stubEnv('ALIGN_HOOK_DEFERRED', 'off');
    await runCheck(['--advisory']);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('--block-on-critical stays the explicit opt-in to a hosted provider', async () => {
    mockHosted.mockReturnValue(true);
    await runCheck(['--advisory', '--block-on-critical']);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(payloadWritten()).toMatchObject({ origin: 'flag' });
  });
});

describe('the pickup on the next call for the same file', () => {
  it('shows a stored verdict as advice about the EARLIER change, with the decision, and never denies', async () => {
    mockUnseen.mockReturnValue([EARLIER]);
    gateway(() => Promise.resolve({ status: 'aligned', confidence: 0.9, relevant_decisions: RELATED.relevant_decisions, conflicts: [] }));

    const { exitCode, stdout } = await runCheck(['--advisory']);

    expect(exitCode).toBe(0);
    expect(mockUnseen).toHaveBeenCalledWith(process.cwd(), PROD, FILE);
    expect(stdout).toContain('EARLIER change to src/db.ts');
    expect(stdout).toContain('not the change you are making now');
    expect(stdout).toContain('Keep the audit log append-only');
    expect(stdout).not.toContain('permissionDecision');
    expect(stdout).not.toContain('"deny"');
    // It rides in the SAME hook output as the current edit's own answer (one JSON object on one line).
    expect(stdout.trim().split('\n')).toHaveLength(1);
    expect(stdout).toContain('no conflict'); // the current edit's own verdict is still there
    expect(mockMarkPickedUp).toHaveBeenCalledWith(process.cwd(), PROD, [{ contentHash: EARLIER.contentHash, ts: EARLIER.ts }]);
  });

  it('is advice even with --block-on-critical: only a retry of the judged change can deny', async () => {
    mockUnseen.mockReturnValue([EARLIER]);
    const { stdout } = await runTimedOut(['--advisory', '--block-on-critical']);
    expect(stdout).toContain('EARLIER change');
    expect(stdout).not.toContain('permissionDecision');
  });

  it('a retry the flag denies counts as shown: the next edit does not repeat those conflicts as "earlier"', async () => {
    mockBlockableVerdictFor.mockReturnValue({ ...EARLIER, contentHash: PRE_HASH });
    mockUnseen.mockReturnValue([EARLIER]);

    const { stdout } = await runCheck(['--advisory', '--block-on-critical']);

    expect(stdout).toContain('"permissionDecision":"deny"');
    expect(mockUnseen).not.toHaveBeenCalled(); // the retry path answered; the pickup was not consulted
    expect(mockMarkPickedUp).toHaveBeenCalledWith(process.cwd(), PROD, [expect.objectContaining({ contentHash: PRE_HASH })]);
  });

  it('a retry whose context the host cannot carry (Gemini warning verdict) is not marked: nothing was shown', async () => {
    mockBlockableVerdictFor.mockReturnValue({ ...EARLIER, contentHash: PRE_HASH, conflicts: [{ ...EARLIER.conflicts[0]!, severity: 'warning' }] });
    gateway(never);
    await runTimedOut(['--advisory', '--block-on-critical', '--format', 'gemini']);
    expect(mockMarkPickedUp).not.toHaveBeenCalledWith(process.cwd(), PROD, [expect.objectContaining({ contentHash: PRE_HASH })]);
  });

  it('the same change proposed again, without the flag, is answered as "this same change", not as an earlier one', async () => {
    mockUnseen.mockReturnValue([{ ...EARLIER, contentHash: PRE_HASH }]);

    const { stdout } = await runTimedOut(['--advisory']);

    expect(stdout).toContain('this same change');
    expect(stdout).not.toContain('EARLIER');
    expect(stdout).toContain('Keep the audit log append-only');
    expect(mockMarkPickedUp).toHaveBeenCalledWith(process.cwd(), PROD, [expect.objectContaining({ contentHash: PRE_HASH })]);
  });

  it('is delivered even when nothing related was found for the current edit', async () => {
    mockUnseen.mockReturnValue([EARLIER]);
    gateway(never, NOTHING);

    const { stdout } = await runCheck(['--advisory']);

    expect(stdout).toContain('Keep the audit log append-only');
    expect(stdout).not.toContain('Tell the user in one line which of these you checked'); // nothing was checked against anything
    expect(mockMarkPickedUp).toHaveBeenCalledTimes(1);
  });

  it('asks for the one-line report again when an earlier verdict rides with weak matches only', async () => {
    const WEAK = { ...RELATED, relevant_decisions: [{ id: 'd-1', title: 'Use Postgres for persistence', summary: 's', similarity: 0.1 }] };
    const LINE = 'Tell the user in one line which of these you checked';
    mockMode = 'local-embedded';
    mockEnvName = 'local';
    mockReachable.mockResolvedValue(false);
    gateway(never, WEAK);
    const quiet = await runCheck(['--advisory']);
    expect(quiet.stdout).toContain('Use Postgres for persistence'); // control: weak matches alone stay quiet
    expect(quiet.stdout).not.toContain(LINE);

    mockUnseen.mockReturnValue([EARLIER]);
    const withVerdict = await runCheck(['--advisory']);
    expect(withVerdict.stdout).toContain('Keep the audit log append-only');
    expect(withVerdict.stdout).toContain(LINE);
  });

  it('is delivered when the current edit\'s related decisions were all shown already', async () => {
    const dedup = await import('../lib/advisory-dedup.js');
    vi.mocked(dedup.recentlySurfaced).mockReturnValueOnce(new Set(['d-1']));
    mockUnseen.mockReturnValue([EARLIER]);

    const { stdout } = await runCheck(['--advisory']);

    expect(stdout).toContain('Keep the audit log append-only');
    expect(mockMarkPickedUp).toHaveBeenCalledTimes(1);
  });

  it('is delivered when the gateway could not be reached', async () => {
    mockUnseen.mockReturnValue([EARLIER]);
    mockCheckAlignment.mockRejectedValue(new Error('down'));
    const { stdout } = await runCheck(['--advisory']);
    expect(stdout).toContain('EARLIER change');
    expect(mockMarkPickedUp).toHaveBeenCalledTimes(1);
  });

  it('PostToolUse picks up too (the only channel on hosts with no pre-edit context)', async () => {
    mockReadHookPayload.mockResolvedValue(POST_PAYLOAD);
    mockUnseen.mockReturnValue([EARLIER]);
    gateway(never, NOTHING);

    const { stdout } = await runCheck(['--advisory']);

    expect(mockUnseen).toHaveBeenCalledWith(process.cwd(), PROD, FILE);
    expect(stdout).toContain('"hookEventName":"PostToolUse"');
    expect(stdout).toContain('EARLIER change');
  });

  it('is not consumed when the host has no channel for it (Gemini BeforeTool prints nothing): the next call still has it', async () => {
    mockUnseen.mockReturnValue([EARLIER]);
    const { stdout } = await runTimedOut(['--advisory', '--format', 'gemini']);
    expect(stdout).toBe('');
    expect(mockMarkPickedUp).not.toHaveBeenCalled();
  });

  it('nothing stored: nothing shown, nothing marked', async () => {
    const { stdout } = await runTimedOut(['--advisory']);
    expect(stdout).not.toContain('EARLIER');
    expect(mockMarkPickedUp).not.toHaveBeenCalled();
  });

  it('a text edit that does not name a file has no file to pick up for', async () => {
    mockReadHookPayload.mockResolvedValue(null); // the manual, payload-less path
    await runTimedOut(['--advisory']);
    expect(mockUnseen).not.toHaveBeenCalled();
  });

  it('a ratified-secret deny runs first and consumes nothing', async () => {
    mockUnseen.mockReturnValue([EARLIER]);
    mockReadHookPayload.mockResolvedValue({ ...PRE_PAYLOAD, tool_input: { file_path: FILE, content: `const token = "${`ghp_${  'x'.repeat(36)}`}";` } });

    const { stdout } = await runCheck(['--advisory']);

    expect(stdout).toContain('permissionDecision');
    expect(mockMarkPickedUp).not.toHaveBeenCalled();
    expect(mockUnseen).not.toHaveBeenCalled();
  });
});

describe('the adjudicator (child) in local mode', () => {
  const FILE_ARG = '/tmp/align-adjudicate-test.json';
  const IDENTITY = { toolName: 'Write', filePath: FILE, oldString: '', text: PROPOSED };
  const payload = (over: Record<string, unknown> = {}) => JSON.stringify({ identity: IDENTITY, context: FILE, cwd: '/repo', contentHash: PRE_HASH, ...over });
  const full = { status: 'aligned', confidence: 0.8, relevant_decisions: [], conflicts: [] };

  beforeEach(() => {
    vi.useRealTimers();
    mockEnvName = 'local';
    mockCheckAlignment.mockResolvedValue(full);
  });

  it('a default-origin check with a model on this machine runs the full check and records the verdict', async () => {
    mockReadFileSync.mockReturnValue(payload({ origin: 'default' }));
    await runCheck(['--adjudicate-deferred', FILE_ARG, '--env', 'local']);
    expect(mockCheckAlignment).toHaveBeenCalledWith(PROPOSED, FILE, {});
    expect(mockRecordVerdict).toHaveBeenCalledTimes(1);
    // Before it asks whether anything is hosted, so a key saved right after that question changes nothing.
    expect(mockOnlyHere).toHaveBeenCalledTimes(1);
    expect(mockOnlyHere.mock.invocationCallOrder[0]!).toBeLessThan(mockHosted.mock.invocationCallOrder[0]!);
  });

  it('gives back the slot it was handed, under the sign-in it ran as', async () => {
    mockReadFileSync.mockReturnValue(payload({ origin: 'default', reservation: 'slot-7' }));
    await runCheck(['--adjudicate-deferred', FILE_ARG, '--env', 'local']);
    expect(mockRecordVerdict).toHaveBeenCalledWith('/repo', expect.stringMatching(/^local:/), expect.anything(), undefined, 'slot-7');
  });

  it('asks nothing when the sign-in is not the one the hook ran under', async () => {
    mockReadFileSync.mockReturnValue(payload({ origin: 'flag', scope: 'local:someone-else' }));
    await runCheck(['--adjudicate-deferred', FILE_ARG, '--env', 'local']);
    expect(mockCheckAlignment).not.toHaveBeenCalled();
    expect(mockRecordVerdict).not.toHaveBeenCalled();
  });

  it('...but not when a hosted provider has been configured since it was started', async () => {
    mockReadFileSync.mockReturnValue(payload({ origin: 'default' }));
    mockHosted.mockReturnValue(true);
    const { exitCode } = await runCheck(['--adjudicate-deferred', FILE_ARG, '--env', 'local']);
    expect(exitCode).toBe(0);
    expect(mockCheckAlignment).not.toHaveBeenCalled();
    expect(mockRecordVerdict).not.toHaveBeenCalled();
  });

  it('...and not when there is no local model to ask (no wasted embedding load, no call)', async () => {
    mockReadFileSync.mockReturnValue(payload({ origin: 'default' }));
    mockReachable.mockResolvedValue(false);
    await runCheck(['--adjudicate-deferred', FILE_ARG, '--env', 'local']);
    expect(mockCheckAlignment).not.toHaveBeenCalled();
  });

  it('a flag-origin check is the explicit opt-in and runs against whatever provider is configured', async () => {
    mockReadFileSync.mockReturnValue(payload({ origin: 'flag' }));
    mockHosted.mockReturnValue(true);
    await runCheck(['--adjudicate-deferred', FILE_ARG, '--env', 'local']);
    expect(mockCheckAlignment).toHaveBeenCalledTimes(1);
    expect(mockOnlyHere).not.toHaveBeenCalled();
  });

  it('a payload with no origin (written by an older CLI) is a flag-origin check', async () => {
    mockReadFileSync.mockReturnValue(payload());
    mockHosted.mockReturnValue(true);
    await runCheck(['--adjudicate-deferred', FILE_ARG, '--env', 'local']);
    expect(mockCheckAlignment).toHaveBeenCalledTimes(1);
  });

  it.each([['no-context'], ['retrieved']])('a "%s" answer judged nothing, so it is not a verdict and is never shown as "no conflict"', async (status) => {
    mockReadFileSync.mockReturnValue(payload({ origin: 'default' }));
    mockCheckAlignment.mockResolvedValue({ status, confidence: 0, relevant_decisions: [], conflicts: [] });
    await runCheck(['--adjudicate-deferred', FILE_ARG, '--env', 'local']);
    const [, , stored] = mockRecordVerdict.mock.calls[0] as [string, string, StoredVerdict];
    expect(stored.adjudicated).toBe(false);
    expect(stored.conflicts).toEqual([]);
  });

  it.each([['aligned', false], ['conflicting', true], ['question', true]])('a "%s" answer is a verdict', async (status, withConflicts) => {
    mockReadFileSync.mockReturnValue(payload({ origin: 'default' }));
    mockCheckAlignment.mockResolvedValue({ status, confidence: 0.9, relevant_decisions: [], conflicts: [{ decision_id: 'd-1', title: 'T', reason: 'r', severity: 'warning', basis: 'model' }] });
    await runCheck(['--adjudicate-deferred', FILE_ARG, '--env', 'local']);
    const [, , stored] = mockRecordVerdict.mock.calls[0] as [string, string, StoredVerdict];
    expect(stored.adjudicated).toBe(true);
    expect(stored.conflicts.length > 0).toBe(withConflicts);
  });

  it('against the hosted gateway a default-origin check runs, and never asks the local provider rules', async () => {
    mockEnvName = 'prod';
    mockReadFileSync.mockReturnValue(payload({ origin: 'default' }));
    mockHosted.mockReturnValue(true); // irrelevant outside local mode
    await runCheck(['--adjudicate-deferred', FILE_ARG, '--env', 'prod']);
    expect(mockCheckAlignment).toHaveBeenCalledTimes(1);
    expect(mockReachable).not.toHaveBeenCalled();
  });
});
