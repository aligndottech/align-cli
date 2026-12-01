// ALI-2170 (align-stack, Tom 30 Nov 2026): only a ratified rule with a PROGRAM match may refuse. A model's verdict is a
// question for the rule's owner. The gateway already follows this on /alignment/check; this is the same rule in the CLI:
// a conflict the local model judged (`basis: 'model'`) never fails `align check`, never exits 1, and never denies an edit.
// A conflict with no basis, or `basis: 'program'` (secret shapes, co-change rules, a gateway refusal), refuses as before.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { buildAdvisoryOutput, registerCheckCommand } from '../commands/check.js';

const mockCheckAlignment = vi.fn();

vi.mock('../lib/config.js', () => ({
  createConfigStore: vi.fn(() => ({
    getEnvironment: vi.fn(() => ({ gatewayUrl: 'http://test', authToken: 'tok', tenantId: 'tid', mode: 'auth' })),
  })),
}));
vi.mock('../lib/resolve-env.js', () => ({ resolveEnv: vi.fn((e: string) => e ?? 'prod'), resolveImportEnv: vi.fn((e: string) => e ?? 'prod') }));
vi.mock('../lib/git.js', () => ({
  isGitRepo: vi.fn(() => Promise.resolve(true)),
  getStagedDiff: vi.fn(() => Promise.resolve('diff --git a/db.ts b/db.ts\n+// use mongodb')),
  getHeadDiff: vi.fn(() => Promise.resolve('')),
  getCurrentBranch: vi.fn(() => Promise.resolve('feat/test')),
}));
vi.mock('node:fs', () => ({ existsSync: vi.fn(() => false), readFileSync: vi.fn() }));
vi.mock('../lib/gateway-client.js', () => ({
  createGatewayClient: vi.fn(() => ({ checkAlignment: mockCheckAlignment })),
}));

const conflict = (over: Record<string, unknown> = {}) => ({
  decision_id: 'd1', title: 'Use Postgres, not Mongo', reason: 'This change introduces MongoDB', severity: 'critical', url: 'https://example.test/d1', ...over,
});
const result = (conflicts: unknown[]) => ({
  status: 'conflicting', confidence: 0.9, relevant_decisions: [{ id: 'd1', title: 'Use Postgres, not Mongo', similarity: 0.8 }], conflicts, message: 'conflicts',
});

async function runCheck(args: string[]): Promise<{ exitCode: number | undefined; stdout: string; console: string }> {
  const program = new Command();
  registerCheckCommand(program);
  const exitCodes: number[] = [];
  let stdout = '';
  let consoleOut = '';
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: number) => { exitCodes.push(code ?? 0); throw new Error(`exit(${code})`); });
  const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { stdout += String(chunk); return true; });
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { consoleOut += `${a.join(' ')}\n`; });
  try { await program.parseAsync(['node', 'align', 'check', ...args]); } catch { /* process.exit throws */ } finally { exitSpy.mockRestore(); writeSpy.mockRestore(); logSpy.mockRestore(); }
  return { exitCode: exitCodes[0], stdout, console: consoleOut };
}

describe('align check: a model verdict is a question, never a refusal (ALI-2170)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it.each([
    ['--ci', ['--ci']],
    ['interactive', []],
  ])('%s: a critical model-only conflict exits 0 and is shown as a question for the owner', async (_n, args) => {
    mockCheckAlignment.mockResolvedValue({ ...result([conflict({ basis: 'model' })]), status: 'question' });
    const { exitCode, stdout, console: out } = await runCheck(args);
    expect(exitCode).toBe(0);
    if (args.length === 0) expect(out).toMatch(/question for the owner/i);
    // the JSON an agent reads must not say `conflicting` for a result that does not refuse
    if (args.length > 0) expect(JSON.parse(stdout.split('\n')[0]!).status).toBe('question');
    expect(out).not.toMatch(/CRITICAL/);
  });

  it.each([
    ['no basis (a gateway refusal, or an older gateway)', {}],
    ['a program match', { basis: 'program' }],
  ])('%s still exits 1', async (_n, over) => {
    mockCheckAlignment.mockResolvedValue(result([conflict(over)]));
    const r = await runCheck(['--ci']);
    expect(r.exitCode).toBe(1);
    expect(JSON.parse(r.stdout.split('\n')[0]!).status).toBe('conflicting');
    expect((await runCheck([])).exitCode).toBe(1);
  });

  it('a model conflict beside a program conflict still refuses, on the program one', async () => {
    mockCheckAlignment.mockResolvedValue(result([conflict({ basis: 'model', decision_id: 'd2', title: 'Other' }), conflict({ basis: 'program' })]));
    expect((await runCheck(['--ci'])).exitCode).toBe(1);
  });
});

describe('buildAdvisoryOutput: only a program-found critical conflict may deny (ALI-2170)', () => {
  const opts = { pre: true, format: 'claude' as const, blockOnCritical: true };

  it('does not deny a critical model-only conflict, and says it is a question for the owner', () => {
    const out = buildAdvisoryOutput([conflict({ basis: 'model' })] as never, opts) as any;
    expect(out.hookSpecificOutput.permissionDecision).toBeUndefined();
    expect(out.hookSpecificOutput.additionalContext).toMatch(/question for the owner/i);
  });

  it('denies a critical program-found conflict, and one with no basis', () => {
    expect((buildAdvisoryOutput([conflict({ basis: 'program' })] as never, opts) as any).hookSpecificOutput.permissionDecision).toBe('deny');
    expect((buildAdvisoryOutput([conflict()] as never, opts) as any).hookSpecificOutput.permissionDecision).toBe('deny');
  });
});

describe('the producers say `question` only when nothing may refuse (ALI-2170)', () => {
  it('statusForConflicts: all model = question, any program or unmarked = conflicting', async () => {
    const { statusForConflicts } = await import('../lib/conflict-severity.js');
    expect(statusForConflicts([{ basis: 'model' }, { basis: 'model' }])).toBe('question');
    expect(statusForConflicts([{ basis: 'model' }, { basis: 'program' }])).toBe('conflicting');
    expect(statusForConflicts([{ basis: 'model' }, {}])).toBe('conflicting');
  });
});
