/**
 * Test list:
 *  1. `align search`: a graph well behind the repo is named in one line on stderr, beside the results.
 *  2. `align search`: below the threshold, or unknown, no line.
 *  3. `align ask <path>` in local mode: answers from the decisions about that file (decisionsForFile), and never sends
 *     the path string to search.
 *  4. `align ask <question>`: still a search, and decisionsForFile is never asked.
 *  5. `align ask` names a stale graph too.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';

vi.mock('node:fs', async (orig) => ({ ...((await orig()) as Record<string, unknown>), existsSync: vi.fn((p: string) => String(p).endsWith('retry.ts')) }));
vi.mock('../lib/config.js', () => ({
  createConfigStore: vi.fn(() => ({
    getEnvironment: vi.fn(() => ({ mode: 'local-embedded', localDbPath: '/tmp/never-opened.db' })),
    getConnectorFields: vi.fn(() => null),
    isConnected: vi.fn(() => false),
  })),
}));
vi.mock('../lib/resolve-env.js', () => ({ resolveEnv: vi.fn().mockReturnValue('local') }));
vi.mock('../lib/usage-telemetry.js', () => ({ recordFunnelStage: vi.fn() }));
vi.mock('../lib/local-llm.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, synthesiseDetailed: vi.fn(() => Promise.resolve({ text: 'an answer', failure: null })), noProviderHintLines: () => [] };
});
const searchDecisions = vi.hoisted(() => vi.fn());
const checkAlignment = vi.hoisted(() => vi.fn());
vi.mock('../lib/gateway-client.js', () => ({ createGatewayClient: vi.fn(() => ({ searchDecisions, checkAlignment, listDecisions: vi.fn(() => Promise.resolve({ decisions: [] })) })) }));
const decisionsForFile = vi.hoisted(() => vi.fn());
vi.mock('../lib/file-decisions.js', () => ({ decisionsForFile }));
vi.mock('../lib/local-db.js', () => ({ createLocalDb: vi.fn(() => ({ close: vi.fn() })) }));
const behind = vi.hoisted(() => vi.fn());
vi.mock('../lib/import-head.js', async (orig) => ({ ...((await orig()) as Record<string, unknown>), commitsBehind: () => Promise.resolve(behind()) }));
vi.mock('ora', () => ({ default: vi.fn(() => ({ start() { return this; }, stop() { return this; }, fail() { return this; } })) }));

const out: string[] = [];
const err: string[] = [];
vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(a.join(' ')); });

import { registerSearchCommand } from '../commands/search.js';
import { registerAskCommand } from '../commands/why.js';

const HIT = { id: 'd1', title: 'Cap retries at 3', summary: 'thundering herds', platform: 'git', similarity: 0.8 };
const STALE = /Align's graph is \d+ commits behind this repo\. Run align up to bring it up to date\./;

async function run(register: (p: Command) => void, ...argv: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  register(program);
  await program.parseAsync(['node', 'align', ...argv]);
}

beforeEach(() => {
  out.length = 0;
  err.length = 0;
  searchDecisions.mockReset().mockResolvedValue({ results: [HIT], count: 1, strategy: 'semantic', scope: null });
  decisionsForFile.mockReset().mockResolvedValue({ results: [HIT], count: 1, strategy: 'semantic' });
  behind.mockReset();
});

describe('align search', () => {
  it('names a graph well behind the repo', async () => {
    behind.mockReturnValue(25);
    await run(registerSearchCommand, 'search', 'retries');
    expect(err.join('\n')).toContain("Align's graph is 25 commits behind this repo. Run align up to bring it up to date.");
  });

  it('says nothing about it below the threshold or when it cannot know', async () => {
    for (const n of [2, null]) {
      err.length = 0;
      behind.mockReturnValue(n);
      await run(registerSearchCommand, 'search', 'retries');
      expect(err.join('\n')).not.toMatch(STALE);
    }
  });
});

describe('align ask', () => {
  it('a file path is answered from the decisions about that file, not a search for its name', async () => {
    behind.mockReturnValue(null);
    await run(registerAskCommand, 'ask', 'src/retry.ts');
    expect(decisionsForFile).toHaveBeenCalledTimes(1);
    expect(decisionsForFile.mock.calls[0]![0]).toMatch(/src[\\/]retry\.ts$/);
    expect(searchDecisions).not.toHaveBeenCalled();
  });

  it('a question is still a search', async () => {
    behind.mockReturnValue(null);
    await run(registerAskCommand, 'ask', 'why do we cap retries');
    expect(searchDecisions).toHaveBeenCalled();
    expect(decisionsForFile).not.toHaveBeenCalled();
  });

  it('names a stale graph too', async () => {
    behind.mockReturnValue(40);
    await run(registerAskCommand, 'ask', 'why do we cap retries');
    expect(err.join('\n')).toContain("Align's graph is 40 commits behind this repo.");
  });
});
