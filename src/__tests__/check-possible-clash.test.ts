/**
 * A gateway reply can read `status: 'aligned'` and still not be a clean pass:
 *
 *   - `possible_clash`: a confirmed rule may be broken (a model's view, or a rule that needs its owner's yes). It is an Ask.
 *   - `deterministic: true`: a set value matched and no other rule was judged. It is Not checked.
 *
 * Neither may be shown, reported or recorded as "no conflict".
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { registerCheckCommand } from '../commands/check.js';
import type * as AdvisoryVerdictModule from '../lib/advisory-verdict.js';
import { contentHashOf, type StoredVerdict } from '../lib/advisory-verdict.js';

const mockCheckAlignment = vi.fn();

vi.mock('../lib/config.js', () => ({
  createConfigStore: vi.fn(() => ({
    getEnvironment: vi.fn(() => ({ gatewayUrl: 'http://test', authToken: 'tok', tenantId: 'tid', mode: 'auth' })),
  })),
}));

vi.mock('../lib/resolve-env.js', () => ({ resolveEnv: vi.fn(() => 'prod'), resolveImportEnv: vi.fn(() => 'prod') }));

vi.mock('../lib/git.js', () => ({
  isGitRepo: vi.fn(() => Promise.resolve(true)),
  getStagedDiff: vi.fn(() => Promise.resolve('diff --git a/price.ts b/price.ts\n+const discount = 25;')),
  getHeadDiff: vi.fn(() => Promise.resolve('')),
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
const mockBlockable = vi.fn((): unknown => null);
const mockUnseen = vi.fn((): unknown[] => []);
vi.mock('../lib/advisory-verdict.js', async (importOriginal) => ({
  ...(await importOriginal<typeof AdvisoryVerdictModule>()),
  blockableVerdictFor: () => mockBlockable(),
  unseenVerdictsFor: () => mockUnseen(),
  markVerdictsPickedUp: vi.fn(),
  adjudicationExistsFor: () => false,
  reserveAdjudication: () => 'slot-1',
  recordVerdict: (...a: unknown[]) => mockRecordVerdict(...a),
  inFlightAdjudications: () => 0,
  adjudicationPayloadPath: () => '/tmp/align-test/adjudicate-abc.json',
}));

const mockSpawn = vi.fn(() => ({ pid: 4242, unref: vi.fn(), on: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: (...a: unknown[]) => mockSpawn(...a) }));

const mockReadFileSync = vi.fn();
vi.mock('node:fs', () => ({
  existsSync: vi.fn(() => true),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  readFileSync: (...a: unknown[]) => mockReadFileSync(...a),
  unlinkSync: vi.fn(),
  renameSync: vi.fn(),
}));

const RULE = { id: 'r-1', title: 'Discounts are approved by the Head of Product', summary: 'Ask before offering one.', url: 'https://acme.atlassian.net/browse/R-1' };
const OTHER = { id: 'd-2', title: 'Prices are shown in pounds', summary: 's' };
const ASK_MESSAGE = 'Possible clash with "Discounts are approved by the Head of Product". Its owner\'s yes is needed first. Nothing is stopped. Ask Priya before relying on this.';
const ASK_REPLY = {
  status: 'aligned',
  confidence: 0.85,
  adjudicated: true,
  rules_checked: 1,
  relevant_decisions: [OTHER, RULE],
  open_questions: [{ decision_id: 'r-1', advisory_because: 'needs_owner_approval' }],
  possible_clash: [{ decision_id: 'r-1', title: RULE.title, owner: 'Priya', approval: true }],
  message: ASK_MESSAGE,
};
const refusedReply = { ...ASK_REPLY, ownerVerdict: { verdict: 'still_holds' }, message: ASK_MESSAGE.replace('Ask Priya before relying on this.', 'Its owner said no.') };
const REFUSED_LINE = 'The owner\'s answer does not allow this. Do not do this.';

const SET_VALUE_REPLY = {
  status: 'aligned',
  confidence: 1,
  adjudicated: true,
  deterministic: true,
  relevant_decisions: [OTHER],
  message: 'This action matches 1 existing decision(s) exactly on a typed parameter. Caught deterministically; semantic analysis was skipped, so other conflicts may exist. Review before proceeding.',
};
const NOT_CHECKED_LINE = 'Not checked: a set value matched. No other rule was judged, so another rule may apply.';

const RETRIEVED = { status: 'retrieved', confidence: 0, relevant_decisions: [RULE], conflicts: [] };
const PRE_PAYLOAD = { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: 'src/price.ts', content: 'const discount = 25;' } };
const PRE_HASH = contentHashOf(['Write', 'src/price.ts', '', 'const discount = 25;'].join('\0'));

async function runCheck(args: string[]): Promise<{ exitCode: number | undefined; stdout: string; stderr: string; console: string }> {
  const program = new Command();
  registerCheckCommand(program);
  const exitCodes: number[] = [];
  let stdout = '';
  let stderr = '';
  let consoleOut = '';
  const spies = [
    vi.spyOn(process, 'exit').mockImplementation((code?: number) => {
      exitCodes.push(code ?? 0);
      throw new Error(`exit(${code})`);
    }),
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { stdout += String(chunk); return true; }),
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { stderr += String(chunk); return true; }),
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { consoleOut += `${a.join(' ')}\n`; }),
  ];
  try {
    await program.parseAsync(['node', 'align', 'check', ...args]);
  } catch {
    // process.exit throws
  } finally {
    for (const s of spies) s.mockRestore();
  }
  return { exitCode: exitCodes[0], stdout, stderr, console: consoleOut };
}

/** First call (depth 'related') answers retrieval; the depth 'full' call gets `verdict`. */
function gateway(verdict: unknown): void {
  mockCheckAlignment.mockImplementation((_t: string, _c: string, opts: { depth?: string }) =>
    Promise.resolve(opts?.depth === 'full' ? verdict : RETRIEVED));
}

const storedVerdict = (): StoredVerdict => mockRecordVerdict.mock.calls[0]![2] as StoredVerdict;

beforeEach(() => {
  vi.clearAllMocks();
  mockBlockable.mockReturnValue(null);
  mockUnseen.mockReturnValue([]);
  mockReadHookPayload.mockResolvedValue(PRE_PAYLOAD);
});

describe('align check on an aligned reply that asks', () => {
  beforeEach(() => mockCheckAlignment.mockResolvedValue(ASK_REPLY));

  it('shows the ask, never the green header, and still exits 0', async () => {
    const { console: out, exitCode } = await runCheck([]);
    expect(out).toContain(`Ask: ${ASK_MESSAGE}`);
    expect(out).not.toContain('Aligned with decision graph');
    expect(out).not.toContain(REFUSED_LINE);
    expect(exitCode).toBeUndefined();
  });

  it('lists the rule that asks before the other related decisions', async () => {
    const { console: out } = await runCheck([]);
    const after = out.slice(out.indexOf(ASK_MESSAGE) + ASK_MESSAGE.length);
    expect(after.indexOf(RULE.title)).toBeGreaterThan(-1);
    expect(after.indexOf(RULE.title)).toBeLessThan(after.indexOf(OTHER.title));
  });

  it('--ci: prints the ask to stderr, the JSON alone to stdout, exit 0', async () => {
    const { stdout, stderr, exitCode } = await runCheck(['--ci']);
    expect(stderr).toContain(`Ask: ${ASK_MESSAGE}`);
    expect(JSON.parse(stdout.split('\n')[0]!)).toMatchObject({ status: 'aligned', possible_clash: ASK_REPLY.possible_clash });
    expect(exitCode).toBe(0);
  });

  it('a refused ask says not to do it', async () => {
    mockCheckAlignment.mockResolvedValue(refusedReply);
    expect((await runCheck([])).console).toContain(REFUSED_LINE);
    expect((await runCheck(['--ci'])).stderr).toContain(REFUSED_LINE);
  });

  it.each(['allow_once', 'not_a_conflict'])('an owner answer of %s clears the ask', async (verdict) => {
    mockCheckAlignment.mockResolvedValue({ ...ASK_REPLY, ownerVerdict: { verdict } });
    const { console: out } = await runCheck([]);
    expect(out).not.toContain('Ask:');
    expect(out).not.toContain(REFUSED_LINE);
  });

  it('a non-verdict that carries a rule to ask about shows the ask too, and keeps exit 2', async () => {
    mockCheckAlignment.mockResolvedValue({ status: 'unknown', reason: 'brain_timeout', confidence: 0, relevant_decisions: [RULE], possible_clash: ASK_REPLY.possible_clash, message: 'The check timed out. This is NOT a pass.' });
    const { console: out, exitCode } = await runCheck([]);
    expect(out).toContain('Ask: Possible clash with "Discounts are approved by the Head of Product". Ask Priya before relying on this.');
    expect(out).toContain('Could not check this change');
    expect(exitCode).toBe(2);
  });

  it('a refusing conflict stays a conflict, whatever the owner said (today\'s gateway)', async () => {
    mockCheckAlignment.mockResolvedValue({ status: 'conflicting', confidence: 1, relevant_decisions: [RULE], conflicts: [{ decision_id: 'r-1', title: RULE.title, reason: 'needs its owner\'s yes', severity: 'critical' }], ownerVerdict: { verdict: 'still_holds' }, message: 'm' });
    const { console: out, exitCode } = await runCheck([]);
    expect(out).toContain('1 conflict with your decision graph');
    expect(exitCode).toBe(1);
  });
});

describe('align check on a set-value match (deterministic aligned)', () => {
  beforeEach(() => mockCheckAlignment.mockResolvedValue(SET_VALUE_REPLY));

  it('says Not checked, never the green header', async () => {
    const { console: out } = await runCheck([]);
    expect(out).toContain(NOT_CHECKED_LINE);
    expect(out).not.toContain('Aligned with decision graph');
  });

  it('--ci: says Not checked on stderr and keeps exit 0', async () => {
    const { stderr, exitCode } = await runCheck(['--ci']);
    expect(stderr).toContain(NOT_CHECKED_LINE);
    expect(exitCode).toBe(0);
  });

  it('an ordinary aligned reply is unchanged: green header, nothing on stderr', async () => {
    mockCheckAlignment.mockResolvedValue({ status: 'aligned', confidence: 0.85, relevant_decisions: [OTHER], message: 'Action is aligned with existing decisions.' });
    expect((await runCheck([])).console).toContain('Aligned with decision graph');
    expect((await runCheck(['--ci'])).stderr).toBe('');
  });
});

describe('the edit hook', () => {
  it('tells the agent to ask, and never that no conflict was found', async () => {
    gateway(ASK_REPLY);
    const { stdout, exitCode } = await runCheck(['--advisory']);
    const said = JSON.parse(stdout).hookSpecificOutput;
    expect(said.additionalContext).toContain('ask the user before this change');
    expect(said.additionalContext).toContain(ASK_MESSAGE);
    expect(said.additionalContext).toContain('Ask the user before writing this change.');
    expect(said.additionalContext).not.toContain('found no conflict');
    expect(said.permissionDecision).toBeUndefined();
    expect(exitCode).toBe(0);
  });

  it('a refused ask says not to do it, and not to ask and go on', async () => {
    gateway(refusedReply);
    const { stdout } = await runCheck(['--advisory']);
    expect(stdout).toContain(REFUSED_LINE.replace(/'/g, '\''));
    expect(stdout).not.toContain('Ask the user before writing this change.');
  });

  it('a set-value match is UNVERIFIED, not "found no conflict"', async () => {
    gateway(SET_VALUE_REPLY);
    const { stdout } = await runCheck(['--advisory']);
    expect(stdout).toContain('UNVERIFIED');
    expect(stdout).not.toContain('found no conflict');
  });

  it('says the rest is UNVERIFIED when the ask comes with a non-verdict', async () => {
    gateway({ status: 'unknown', reason: 'brain_timeout', confidence: 0, relevant_decisions: [RULE], possible_clash: ASK_REPLY.possible_clash, message: 'The check timed out. This is NOT a pass.' });
    const { stdout } = await runCheck(['--advisory']);
    expect(stdout).toContain('Ask the user before writing this change.');
    expect(stdout).toContain('UNVERIFIED');
  });

  it('--block-on-critical stores an ask as a question that can never deny, not as a clean verdict', async () => {
    gateway(ASK_REPLY);
    const { stdout } = await runCheck(['--advisory', '--block-on-critical']);
    expect(storedVerdict()).toMatchObject({
      contentHash: PRE_HASH,
      adjudicated: true,
      conflicts: [{ decision_id: 'r-1', title: RULE.title, basis: 'model', severity: 'warning', reason: ASK_MESSAGE, url: RULE.url }],
    });
    expect(stdout).not.toContain('"deny"');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('--block-on-critical does not store a set-value match as a verdict', async () => {
    gateway(SET_VALUE_REPLY);
    await runCheck(['--advisory', '--block-on-critical']);
    expect(mockRecordVerdict).not.toHaveBeenCalled();
  });
});

describe('the background check (--adjudicate-deferred)', () => {
  beforeEach(() => {
    mockReadFileSync.mockReturnValue(JSON.stringify({
      identity: { toolName: 'Write', filePath: 'src/price.ts', oldString: '', text: 'const discount = 25;' },
      context: 'src/price.ts', cwd: '/repo', contentHash: PRE_HASH,
    }));
  });

  it('records an ask as a question, not as a clean verdict', async () => {
    mockCheckAlignment.mockResolvedValue(ASK_REPLY);
    await runCheck(['--adjudicate-deferred', '/tmp/x.json']);
    expect(storedVerdict()).toMatchObject({ adjudicated: true, conflicts: [{ decision_id: 'r-1', basis: 'model', reason: ASK_MESSAGE }] });
  });

  it('records a set-value match as not judged', async () => {
    mockCheckAlignment.mockResolvedValue(SET_VALUE_REPLY);
    await runCheck(['--adjudicate-deferred', '/tmp/x.json']);
    expect(storedVerdict()).toMatchObject({ adjudicated: false, conflicts: [] });
  });
});

const GUIDANCE_MESSAGE = '2 related guidance decision(s) returned as context. Guidance is never judged, so nothing was checked against it.';
const GUIDANCE_REPLY = { status: 'aligned', adjudicated: false, confidence: 0, relevant_decisions: [OTHER], message: GUIDANCE_MESSAGE };

describe('an aligned reply where nothing was judged (adjudicated: false)', () => {
  beforeEach(() => mockCheckAlignment.mockResolvedValue(GUIDANCE_REPLY));

  it('says Not checked, never the green header', async () => {
    const { console: out, exitCode } = await runCheck([]);
    expect(out).toContain(`Not checked: ${GUIDANCE_MESSAGE}`);
    expect(out).not.toContain('Aligned with decision graph');
    expect(exitCode).toBeUndefined();
  });

  it('--ci says it on stderr and keeps exit 0', async () => {
    const { stderr, exitCode } = await runCheck(['--ci']);
    expect(stderr).toContain(`Not checked: ${GUIDANCE_MESSAGE}`);
    expect(exitCode).toBe(0);
  });

  it('the hook calls it UNVERIFIED, not "found no conflict"', async () => {
    gateway(GUIDANCE_REPLY);
    const { stdout } = await runCheck(['--advisory']);
    expect(stdout).toContain('UNVERIFIED');
    expect(stdout).not.toContain('found no conflict');
  });

  it('the background check records it as not judged', async () => {
    mockReadFileSync.mockReturnValue(JSON.stringify({
      identity: { toolName: 'Write', filePath: 'src/price.ts', oldString: '', text: 'const discount = 25;' },
      context: 'src/price.ts', cwd: '/repo', contentHash: PRE_HASH,
    }));
    await runCheck(['--adjudicate-deferred', '/tmp/x.json']);
    expect(storedVerdict()).toMatchObject({ adjudicated: false, conflicts: [] });
  });
});

/** What the background check really stores for a reply, so a replay is tested against that and not a hand-built row. */
async function storedBy(reply: unknown): Promise<StoredVerdict> {
  mockReadFileSync.mockReturnValue(JSON.stringify({
    identity: { toolName: 'Write', filePath: 'src/price.ts', oldString: '', text: 'const discount = 25;' },
    context: 'src/price.ts', cwd: '/repo', contentHash: PRE_HASH,
  }));
  mockCheckAlignment.mockResolvedValue(reply);
  await runCheck(['--adjudicate-deferred', '/tmp/x.json']);
  const stored = storedVerdict();
  mockRecordVerdict.mockClear();
  gateway(ASK_REPLY);
  return stored;
}

const GO_ON = /not a refusal|confirm with the user|blocks nothing|Ask the user before/;
const REFUSED_QUESTION = {
  status: 'question', confidence: 0.8, relevant_decisions: [RULE], ownerVerdict: { verdict: 'still_holds' }, message: 'm',
  conflicts: [{ decision_id: 'r-1', title: RULE.title, reason: 'opposes it', severity: 'warning', basis: 'model' }],
};

describe('a refused answer, replayed from the store', () => {
  it.each([['an ask', refusedReply], ['a question', REFUSED_QUESTION]])('%s on a retry says not to do it, and does not deny', async (_n, reply) => {
    mockBlockable.mockReturnValue(await storedBy(reply));
    const { stdout } = await runCheck(['--advisory', '--block-on-critical']);
    const said = JSON.parse(stdout).hookSpecificOutput;
    expect(said.additionalContext).toContain('do not make this change');
    expect(said.additionalContext).toContain('Do not do this.');
    expect(said.additionalContext).not.toMatch(GO_ON);
    expect(said.permissionDecision).toBeUndefined();
  });

  it('a retry of an ask nobody refused is still answered as before', async () => {
    mockBlockable.mockReturnValue(await storedBy(ASK_REPLY));
    const { stdout } = await runCheck(['--advisory', '--block-on-critical']);
    expect(stdout).toContain('confirm with the user before writing this change');
    expect(stdout).not.toContain('do not make this change');
  });

  it('picked up on the next edit, it says not to do it', async () => {
    mockUnseen.mockReturnValue([await storedBy(refusedReply)]);
    // The suite's config turns the pickup off; this case is about the pickup.
    vi.stubEnv('ALIGN_HOOK_DEFERRED', 'on');
    const { stdout } = await runCheck(['--advisory']);
    const context = JSON.parse(stdout).hookSpecificOutput.additionalContext as string;
    expect(context).toContain('Do not do it.');
    expect(context).not.toContain('blocks nothing');
    vi.unstubAllEnvs();
  });
});

describe('a refused question, shown directly', () => {
  beforeEach(() => mockCheckAlignment.mockResolvedValue(REFUSED_QUESTION));

  it('align check says not to do it and does not call it advice', async () => {
    const { console: out } = await runCheck([]);
    expect(out).toContain(REFUSED_LINE);
    expect(out).not.toContain('not a refusal');
  });

  it('--ci says not to do it on stderr', async () => {
    expect((await runCheck(['--ci'])).stderr).toContain(REFUSED_LINE);
  });

  it('the hook says not to make the change', async () => {
    gateway(REFUSED_QUESTION);
    const { stdout } = await runCheck(['--advisory']);
    expect(stdout).toContain('do not make this change');
    expect(stdout).not.toMatch(GO_ON);
  });
});
