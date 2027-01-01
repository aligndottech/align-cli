/**
 * The funnel sees the decisions file: `align up --out <file>` that writes at least one decision records
 * `first_useful_decision`, the existing once-per-install stage.
 * Test List:
 * 1. the export writes the file and sends one ping: stage first_useful_decision, command `context sync`, nothing else new
 * 2. a second export on the same install sends nothing
 * 3. DO_NOT_TRACK, ALIGN_TELEMETRY=0 and CI each send nothing, and the file is still written
 * 4. `context sync --out` run by hand sends nothing (only `up --out` was approved)
 * 5. a refused export and an export of no decisions send nothing
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearTelemetryEnv } from './helpers/telemetry-env.js';

const { mockListDecisions, recorded } = vi.hoisted(() => ({ mockListDecisions: vi.fn(), recorded: new Set<string>() }));
vi.mock('../lib/gateway-client.js', () => ({ createGatewayClient: vi.fn(() => ({ listDecisions: mockListDecisions })) }));
vi.mock('../lib/config.js', () => ({
  createConfigStore: () => ({
    getEnvironment: () => ({ mode: 'local-embedded', gatewayUrl: 'http://localhost:0', authToken: null, tenantId: null }),
    getTelemetryConsent: () => 'granted',
    getTelemetryNoticeShownAt: () => undefined,
    getInstallId: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    wasFunnelStageRecorded: (s: string) => recorded.has(s),
    markFunnelStageRecorded: (s: string) => { recorded.add(s); },
  }),
  ALIGN_HOSTED_GATEWAY_URL: 'https://api.align.tech',
}));
vi.mock('../lib/resolve-env.js', () => ({ resolveEnv: vi.fn(() => 'local'), resolveImportEnv: vi.fn(() => 'local') }));

import { registerContextCommand } from '../commands/context.js';

const DECISION = { id: '3', title: 'Retry webhooks with backoff instead of failing the event', summary: '', platform: 'github', status: 'active', source_url: 'https://github.com/acme/api/pull/7' };
const mockFetch = vi.fn();
const run = (...args: string[]) => { const p = new Command(); p.exitOverride(); registerContextCommand(p); return p.parseAsync(['node', 'align', 'context', 'sync', ...args]); };
const bodies = () => mockFetch.mock.calls.map((c) => JSON.parse((c[1] as { body: string }).body));

let repo: string; let prevCwd: string;
beforeEach(() => {
  clearTelemetryEnv();
  recorded.clear();
  vi.stubGlobal('fetch', mockFetch);
  mockFetch.mockReset().mockResolvedValue({ ok: true, status: 202 });
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'up-tel-'));
  prevCwd = process.cwd(); process.chdir(repo);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mockListDecisions.mockReset().mockResolvedValue([DECISION]);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/api.git'], { cwd: repo });
  process.exitCode = undefined;
});
afterEach(() => {
  process.exitCode = undefined; process.chdir(prevCwd); fs.rmSync(repo, { recursive: true, force: true });
  vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

const written = () => fs.existsSync(path.join(repo, 'DECISIONS.md'));

describe('align up --out and the activation funnel', () => {
  it('records first_useful_decision once, with no content', async () => {
    await run('--out', 'DECISIONS.md', '--from-up');
    expect(written()).toBe(true);
    expect(bodies()).toEqual([{
      installId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', command: 'context sync', cliVersion: expect.any(String), stage: 'first_useful_decision',
    }]);
    await run('--out', 'DECISIONS.md', '--from-up');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each([['DO_NOT_TRACK', '1'], ['ALIGN_TELEMETRY', '0'], ['CI', 'true']])('sends nothing under %s=%s, and still writes the file', async (name, value) => {
    vi.stubEnv(name, value);
    await run('--out', 'DECISIONS.md', '--from-up');
    expect(written()).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(recorded.size).toBe(0);
  });

  it('sends nothing for `context sync --out` run by hand', async () => {
    await run('--out', 'DECISIONS.md');
    expect(written()).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('sends nothing when the export is refused', async () => {
    mockListDecisions.mockResolvedValue([DECISION, { ...DECISION, id: '9', platform: 'slack', source_url: 'https://acme.slack.com/archives/C1/p1' }]);
    await run('--out', 'DECISIONS.md', '--from-up');
    expect(written()).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('sends nothing when the export holds no decisions', async () => {
    mockListDecisions.mockResolvedValue([]);
    await run('--out', 'DECISIONS.md', '--from-up');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
