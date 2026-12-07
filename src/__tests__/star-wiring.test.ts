/**
 * Where the star ask is wired (ALI-2322):
 * - Boundary: only cli.ts imports the prompt. The hook (check.ts), the MCP wrapper (mcp.ts), every file under lib/mcp/ and
 *   the counter itself must never, so an agent cannot put the question in front of a person.
 * - MCP: a tool call that returned a real answer counts one use; an empty or unusable one counts none; the count stops at five.
 * - CLI: `align status` ends with the ask; a command that is not on the list does not, and neither does a hook run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type * as ConfigModule from '../lib/config.js';
import type { EnvironmentConfig, StarState } from '../lib/config.js';
import { clearTelemetryEnv } from './helpers/telemetry-env.js';

const store = vi.hoisted(() => ({ state: {} as { uses?: number; shownAt?: string; outcome?: string }, writes: [] as number[], throws: false, opened: 0, reads: 0 }));
const localEnv = { gatewayUrl: 'http://x', authToken: null, tenantId: null, mode: 'local-embedded' as const };
vi.mock('../lib/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ConfigModule>()),
  createConfigStore: () => { store.opened++; return {
    getStarState: (): StarState => { store.reads++; if (store.throws) throw new Error('locked'); return { ...store.state } as StarState; },
    setStarUses: (n: number) => { store.writes.push(n); store.state = { ...store.state, uses: n }; },
    getInstallId: () => '11111111-1111-4111-8111-111111111111',
    getTelemetryConsent: () => undefined,
    getTelemetryNoticeShownAt: () => '2026-10-10T00:00:00.000Z',
    wasFunnelStageRecorded: () => true,
    markFunnelStageRecorded: () => {},
    claimFunnelStage: () => false,
    getEnvironment: () => localEnv,
    recordWrittenConfig: () => {},
    getWrittenConfigs: () => ({}),
    getConnectorFields: () => undefined,
    isConnected: () => false,
    listTeamDestinationNames: () => [],
    getShareDestination: () => null,
    getDetector: () => undefined,
  }; },
}));
vi.mock('../lib/usage-telemetry.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  recordFunnelStage: vi.fn().mockResolvedValue(true),
  recordInvocationUsage: vi.fn().mockResolvedValue(undefined),
  beginInvocationTelemetry: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../lib/agent-use-telemetry.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  recordAgentUse: vi.fn().mockResolvedValue(true),
}));
const askForStar = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('../lib/star-prompt.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  askForStarFromTerminal: askForStar,
}));
vi.mock('../lib/resolve-env.js', () => ({ resolveEnv: () => 'local' }));
vi.mock('../lib/read-value-rollup.js', () => ({ readValueRollup: vi.fn().mockResolvedValue({ mode: 'local-embedded', rollup: {} }) }));
vi.mock('../lib/value-rollup.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), renderValueReadout: () => 'readout' }));
vi.mock('../lib/sync/real-env.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), localGraphPath: () => undefined }));

import { buildProgram } from '../cli.js';
import { createCallToolHandler, type dispatchTool } from '../commands/mcp.js';
import { resetHookContextForTests } from '../lib/hook-context.js';

const ROOT = path.resolve(__dirname, '..');
const sourceFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' ? [] : sourceFiles(p);
    return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [p] : [];
  });
const importsStarPrompt = (file: string): boolean => /from\s+['"][^'"]*star-prompt(\.js)?['"]|import\(\s*['"][^'"]*star-prompt(\.js)?['"]\s*\)/.test(fs.readFileSync(file, 'utf8'));

describe('the boundary: an agent path never imports the prompt', () => {
  const importers = sourceFiles(ROOT).filter(importsStarPrompt).map((f) => path.relative(ROOT, f).split(path.sep).join('/'));
  it('exactly one source file imports it, and it is cli.ts', () => {
    expect(importers).toEqual(['cli.ts']);
  });
  it('the scan can see an import: cli.ts really contains one', () => {
    expect(importsStarPrompt(path.join(ROOT, 'cli.ts'))).toBe(true);
  });
  it('the hook, the MCP wrapper, lib/mcp/ and the counter are not among the importers', () => {
    for (const f of ['commands/check.ts', 'commands/mcp.ts', 'lib/star-use.ts', 'lib/agent-use-telemetry.ts', 'lib/hook-context.ts', ...sourceFiles(path.join(ROOT, 'lib/mcp')).map((x) => path.relative(ROOT, x))]) {
      expect(importers).not.toContain(f.split(path.sep).join('/'));
    }
  });
});

type Client = Parameters<typeof dispatchTool>[2];
const env: EnvironmentConfig = { gatewayUrl: 'http://localhost:8080', authToken: null, tenantId: null, mode: 'local-embedded' };
const client = (over: Record<string, unknown> = {}): Client => ({ getConflicts: vi.fn().mockResolvedValue({ links: [], conflict_count: 0 }), ...over }) as unknown as Client;
const HIT = { id: 'd1', title: 'Chose Postgres', summary: 'JSONB', status: 'active', similarity: 0.9 };
const answers = (results: unknown[]): Client => client({ searchDecisions: vi.fn().mockResolvedValue({ results, count: results.length, strategy: 'semantic' }) });
async function call(c: Client, name: string, args: Record<string, unknown> = { question: 'why postgres' }): Promise<void> {
  await createCallToolHandler(c, env)({ params: { name, arguments: args } });
  await new Promise((r) => setImmediate(r));
}

describe('an MCP tool call counts toward the ask', () => {
  beforeEach(() => { store.state = {}; store.writes = []; store.throws = false; store.opened = 0; store.reads = 0; });

  it('a search that found something counts one, and a second counts two', async () => {
    await call(answers([HIT]), 'align_ask');
    expect(store.state.uses).toBe(1);
    await call(answers([HIT]), 'align_search', { query: 'postgres' });
    expect(store.state.uses).toBe(2);
  });
  it('a search that found nothing counts none', async () => {
    await call(answers([]), 'align_ask');
    expect(store.writes).toEqual([]);
  });
  it('a tool with no verdict to report counts none', async () => {
    await call(client(), 'align_get_conflicts');
    expect(store.writes).toEqual([]);
  });
  it('a conflicting check counts one', async () => {
    await call(client({ checkAlignment: vi.fn().mockResolvedValue({ status: 'conflicting', confidence: 0.9, relevant_decisions: [HIT], conflicts: [], message: '' }) }), 'align_check_alignment', { diff: 'x' });
    expect(store.state.uses).toBe(1);
  });
  it('stops writing at five', async () => {
    store.state = { uses: 4 };
    await call(answers([HIT]), 'align_ask');
    await call(answers([HIT]), 'align_ask');
    expect(store.writes).toEqual([5]);
  });
  it('a store that throws changes nothing the agent sees, and was really reached', async () => {
    store.throws = true;
    await expect(call(answers([HIT]), 'align_ask')).resolves.toBeUndefined();
    expect(store.reads).toBe(1);
  });
  it('once the count is settled, this server never opens the config again for it', async () => {
    store.state = { uses: 4 };
    const handler = createCallToolHandler(answers([HIT]), env);
    for (let i = 0; i < 4; i++) { await handler({ params: { name: 'align_ask', arguments: { question: 'q' } } }); await new Promise((r) => setImmediate(r)); }
    expect(store.writes).toEqual([5]);
    expect(store.opened).toBe(1); // the call that reached five; the three after it did not open the store
  });
  it('align doctor drives this server too, and that is not use', async () => {
    vi.stubEnv('ALIGN_DOCTOR', '1');
    try { await call(answers([HIT]), 'align_ask'); } finally { vi.unstubAllEnvs(); }
    expect(store.writes).toEqual([]);
    expect(store.opened).toBe(0);
  });
});

describe('the ask after a command, through the real program', () => {
  beforeEach(() => {
    clearTelemetryEnv();
    resetHookContextForTests();
    askForStar.mockClear();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); resetHookContextForTests(); });

  it('align status ends with the ask, once', async () => {
    await buildProgram({ exitOverride: true }).parseAsync(['node', 'align', 'status']);
    expect(askForStar).toHaveBeenCalledTimes(1);
  });
  it('align sync does not', async () => {
    await buildProgram({ exitOverride: true }).parseAsync(['node', 'align', 'sync']);
    expect(askForStar).not.toHaveBeenCalled();
  });
});
