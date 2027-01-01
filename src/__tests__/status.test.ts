import type * as ConfigModule from '../lib/config.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { registerStatusCommand } from '../commands/status.js';
import { createGatewayClient } from '../lib/gateway-client.js';
import { resolveEnv } from '../lib/resolve-env.js';
import { isAlignSetUp } from '../lib/setup-state.js';

const teamConfig = vi.hoisted(() => ({
  listTeamDestinationNames: () => [] as string[],
  getShareDestination: () => null,
}));

const client = {
  getStats: vi.fn().mockResolvedValue({ snapshots: 142 }),
  getConflictImpact: vi.fn().mockResolvedValue({ total: 6 }),
  getLinkCounts: vi.fn().mockResolvedValue({ duplicates_count: 9, supersessions_count: 4 }),
  getReuseRate: vi.fn().mockResolvedValue({ referenced: 92, rediscovered: 35, rate: 0.72 }),
  getHealth: vi.fn().mockResolvedValue({ compositeScore: { grade: 'B' } }),
};

const { getEnvironmentMock, localDb, createLocalDbMock, getConnectorFieldsMock } = vi.hoisted(() => {
  const localDb = {
    getStats: vi.fn(() => ({ decisions: 3 })),
    listLinks: vi.fn(() => []),
    getAllRefs: vi.fn(() => []),
    close: vi.fn(),
  };
  return {
    getEnvironmentMock: vi.fn(),
    localDb,
    createLocalDbMock: vi.fn(() => localDb),
    // Null means "not connected", matching config.getConnectorFields' real
    // contract - see the align local forget command, which reads it the same way.
    getConnectorFieldsMock: vi.fn(() => null),
  };
});

vi.mock('../lib/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ConfigModule>()),
  createConfigStore: vi.fn(() => ({ getEnvironment: getEnvironmentMock, getConnectorFields: getConnectorFieldsMock, isConnected: (e: string, id: string) => getConnectorFieldsMock(e, id) !== null, listTeamDestinationNames: () => [], getShareDestination: () => null, getDetector: () => undefined, ...teamConfig })),
}));
vi.mock('../lib/resolve-env.js', () => ({ resolveEnv: vi.fn((e: string) => e ?? 'prod') }));
// The real one reads this machine's ~/.align, which a test must not depend on.
vi.mock('../lib/setup-state.js', () => ({ isAlignSetUp: vi.fn(() => false) }));
vi.mock('../lib/gateway-client.js', () => ({ createGatewayClient: vi.fn(() => client) }));
vi.mock('../lib/local-db.js', () => ({ createLocalDb: createLocalDbMock }));
vi.mock('../lib/local-mode.js', () => ({ getLocalDbPath: vi.fn(() => '/tmp/fallback.db') }));

const output: string[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  output.length = 0;
  vi.spyOn(console, 'log').mockImplementation((...a) => { output.push(a.join(' ')); });
  vi.mocked(resolveEnv).mockImplementation((e?: string) => (e as never) ?? ('prod' as never));
  getEnvironmentMock.mockReturnValue({ gatewayUrl: 'http://test', authToken: 'tok', tenantId: 'tid', mode: 'auth' });
});

const plain = () => output.join('\n').replace(/\[[0-9;]*m/g, '');

describe('align status (cloud value readout)', () => {
  it('prints the value readout from the gateway rollup', async () => {
    const program = new Command();
    registerStatusCommand(program);
    await program.parseAsync(['node', 'align', 'status']);

    const out = plain();
    expect(out).toMatch(/142 decisions/);
    expect(out).toMatch(/6 conflicts caught/i);
    expect(out).toMatch(/9 duplicates/i);
    expect(out).toMatch(/72%/);
  });

  it('resolves the env with preferLocalEmbedded, so a no-account local user is not silently sent to the cloud', async () => {
    // Without this, an unauthenticated local user's five cloud requests all 401, every one is
    // swallowed by settle(), and status prints an all-zero readout - a silent wrong answer.
    const program = new Command();
    registerStatusCommand(program);
    await program.parseAsync(['node', 'align', 'status']);

    expect(vi.mocked(resolveEnv)).toHaveBeenCalledWith(undefined, { preferLocalEmbedded: true });
  });
});

describe('align status before any setup', () => {
  it('says Align is not set up, and prints no zero readout', async () => {
    getEnvironmentMock.mockReturnValue({ gatewayUrl: 'https://api.align.tech', mode: 'auth' });
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a.join(' ')); });
    const program = new Command();
    registerStatusCommand(program);
    await program.parseAsync(['node', 'align', 'status']);

    expect(errors.join('\n')).toContain('Align is not set up on this machine. Run `align`');
    expect(plain()).toBe('');
    expect(client.getStats).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });
});

describe('align status and the detector line', () => {
  it('says nothing about the detector when it is the default', async () => {
    vi.stubEnv('ALIGN_DETECTOR', undefined);
    const program = new Command();
    registerStatusCommand(program);
    await program.parseAsync(['node', 'align', 'status']);

    expect(plain()).toMatch(/142 decisions/);
    expect(plain()).not.toContain('Detector');
    vi.unstubAllEnvs();
  });
});

describe('align status (local-embedded mode)', () => {
  beforeEach(() => {
    vi.mocked(resolveEnv).mockReturnValue('local' as never);
    getEnvironmentMock.mockReturnValue({ mode: 'local-embedded', localDbPath: '/tmp/graph.db' });
  });

  it('reads the local graph instead of calling the gateway', async () => {
    const program = new Command();
    registerStatusCommand(program);
    await program.parseAsync(['node', 'align', 'status']);

    const out = plain();
    expect(out).toMatch(/3 decisions in your graph/);
    // The local footer: reuse rate and health genuinely need the cloud graph.
    expect(out).toMatch(/need the cloud graph/);
    expect(createLocalDbMock).toHaveBeenCalledWith('/tmp/graph.db');
    expect(localDb.close).toHaveBeenCalled();
    expect(vi.mocked(createGatewayClient)).not.toHaveBeenCalled();
  });

  it('falls back to the default local db path when the env has none recorded', async () => {
    getEnvironmentMock.mockReturnValue({ mode: 'local-embedded' });
    const program = new Command();
    registerStatusCommand(program);
    await program.parseAsync(['node', 'align', 'status']);

    expect(createLocalDbMock).toHaveBeenCalledWith('/tmp/fallback.db');
  });
});

describe('align status names its own gaps', () => {
  beforeEach(() => {
    vi.mocked(resolveEnv).mockReturnValue('local' as never);
    getEnvironmentMock.mockReturnValue({ mode: 'local-embedded', localDbPath: '/tmp/graph.db' });
  });

  it('names an unresolved-ref gap and the command that fills it in', async () => {
    localDb.getAllRefs = vi.fn(() => [{ decisionId: 'a', ref: 'APP-1', platform: 'tracker' }]);
    const program = new Command();
    registerStatusCommand(program);
    await program.parseAsync(['node', 'align', 'status']);

    const out = plain();
    expect(out).toMatch(/1 decision cites a ticket-tracker ref I can't read/i);
    expect(out).toContain('align connect jira or align connect linear');
  });

  it('says nothing once the connector is connected', async () => {
    localDb.getAllRefs = vi.fn(() => [{ decisionId: 'a', ref: 'APP-1', platform: 'tracker' }]);
    getConnectorFieldsMock.mockImplementation((_env: string, id: string) => (id === 'jira' ? { token: 'x' } : null));
    const program = new Command();
    registerStatusCommand(program);
    await program.parseAsync(['node', 'align', 'status']);

    expect(plain()).not.toMatch(/I can't read/);
  });
});

describe('align status with no login for the env it resolved, on a machine that is set up', () => {
  const run = async (args: string[] = []) => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a.join(' ')); });
    process.exitCode = 0;
    const program = new Command();
    registerStatusCommand(program);
    await program.parseAsync(['node', 'align', 'status', ...args]);
    const code = process.exitCode;
    process.exitCode = 0;
    return { errors: errors.join('\n'), out: plain(), code };
  };
  beforeEach(() => {
    getEnvironmentMock.mockReturnValue({ gatewayUrl: 'https://api.align.tech', mode: 'auth' });
    vi.mocked(isAlignSetUp).mockReturnValue(false);
    teamConfig.listTeamDestinationNames = () => [];
  });

  it('a machine that only joined a team keeps its destination list and is told how to read it', async () => {
    teamConfig.listTeamDestinationNames = () => ['acme'];
    getEnvironmentMock.mockImplementation((name: string) => (name === 'acme'
      ? { gatewayUrl: 'https://gw.acme.test', appUrl: 'https://app.acme.test', mode: 'auth', authToken: 't' }
      : { gatewayUrl: 'https://api.align.tech', mode: 'auth' }));
    const r = await run();
    expect(r.out).toContain('align status --env acme');
    expect(r.out).toContain('Team destinations:');
    expect(r.out + r.errors).not.toContain('not set up');
    expect(r.code).toBe(0);
    expect(client.getStats).not.toHaveBeenCalled();
  });

  it.each([
    ['--env was typed', ['--env', 'prod'], false],
    ['the machine has another env set up', [], true],
  ] as const)('says not logged in, not "not set up", when %s', async (_name, args, setUp) => {
    vi.mocked(isAlignSetUp).mockReturnValue(setUp);
    const r = await run([...args]);
    expect(r.errors).toContain('Not logged in to prod. Run `align login --env prod`.');
    expect(r.errors).not.toContain('not set up');
    expect(r.code).toBe(1);
    expect(client.getStats).not.toHaveBeenCalled();
  });
});
