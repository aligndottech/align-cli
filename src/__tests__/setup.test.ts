import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearTelemetryEnv } from './helpers/telemetry-env.js';
import { vendorFetch } from './helpers/vendor-fetch.js';
import { restorePlatform, setPlatform } from './helpers/platform.js';
import { inRepoWithCommittedMcpJson } from './helpers/committed-mcp-json.js';
import type * as McpSetup from '../lib/mcp-setup.js';
import type * as AgentRules from '../lib/agent-rules.js';
import { Command } from 'commander';
import { AuthExpiredError } from '../lib/errors.js';
import type * as RepoIdentity from '../lib/repo-identity.js';
import type * as FetchersGithub from '../lib/fetchers/github.js';
import type * as ScopeConnect from '../lib/scope-connect.js';

// ---- Hoisted mock state (must be hoisted so vi.mock factories can reference them) ----

const mockWhoami = vi.hoisted(() => vi.fn().mockResolvedValue({
  user: { email: 'test@test.com' },
  tenant: { name: 'Test Org', id: 'tid' },
}));
const mockIngestBatch = vi.hoisted(() => vi.fn().mockResolvedValue({ snapshots: [] }));
// The reuse gate. Default ok so the pre-existing reuse tests keep their subject (the
// ask/approve semantics); the refusal tests flip it per-case. Without this mock the
// real verifier makes a REAL network call to GitHub from inside the suite.
const mockVerifyReadOnly = vi.hoisted(() => vi.fn().mockResolvedValue({ ok: true }));
const mockListDecisionLinks = vi.hoisted(() => vi.fn().mockResolvedValue([]));
// The cloud outro reads the first decision back from the graph it just filled, so
// the question it hands the agent is checkable against the repo. Empty by default.
const mockListDecisions = vi.hoisted(() => vi.fn().mockResolvedValue([]));
const mockStartCliOAuth = vi.hoisted(() => vi.fn().mockResolvedValue({ authUrl: 'https://github.com/login/oauth/authorize?state=abc' }));
// mockStartCliOAuth accepts (key, port, nonce) - the mock ignores nonce but tests still pass

const mockMultiselect = vi.hoisted(() => vi.fn().mockResolvedValue(['git']));
// Intent prompt: default to 'cloud' in tests so the existing cloud-flow tests
// (which call `align setup` without --approve) keep exercising the cloud path.
// Solo now means personal cloud tenant; local is the opt-in --local escape hatch.
const mockSelect = vi.hoisted(() => vi.fn().mockResolvedValue('cloud'));
const mockInitLocalMode = vi.hoisted(() => vi.fn().mockResolvedValue({ dbPath: '/tmp/local.db' }));
const mockConfirm = vi.hoisted(() => vi.fn().mockResolvedValue(false));
const spinnerInstances = vi.hoisted(() => [] as Array<{ start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; succeed: ReturnType<typeof vi.fn>; fail: ReturnType<typeof vi.fn> }>);
const mockSpinner = vi.hoisted(() => vi.fn(() => {
  const inst = { start: vi.fn(), stop: vi.fn(), succeed: vi.fn(), fail: vi.fn() };
  spinnerInstances.push(inst);
  return inst;
}));

const mockWaitForCallback = vi.hoisted(() => vi.fn().mockResolvedValue({
  data: { connector: 'github', credentials: { access_token: 'ghu_oauth_token' } },
  port: 7654,
}));

const mockExeca = vi.hoisted(() => vi.fn().mockResolvedValue({ stdout: '/usr/local/bin/align' }));

// ---- Mocks ----------------------------------------------------------------

vi.mock('execa', () => ({ execa: mockExeca }));

vi.mock('../lib/cli-oauth.js', () => ({
  waitForCallback: mockWaitForCallback,
  CLI_CALLBACK_PORTS: [7654, 7655],
}));

vi.mock('open', () => ({ default: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../lib/token-scope-gate.js', () => ({ verifyReadOnlyGithubToken: mockVerifyReadOnly }));

vi.mock('../lib/gateway-client.js', () => ({
  createGatewayClient: vi.fn(() => ({
    whoami: mockWhoami,
    ingestBatch: mockIngestBatch,
    listDecisionLinks: mockListDecisionLinks,
    listDecisions: mockListDecisions,
    startCliOAuth: mockStartCliOAuth,
  })),
}));

const mockGetConnectorToken = vi.hoisted(() => vi.fn().mockReturnValue(null));
const mockSetConnectorToken = vi.hoisted(() => vi.fn());
// Saved local credentials. Default to "nothing saved" so every pre-existing test
// keeps its subject - the connect-from-scratch flow - rather than silently taking the new
// reuse path.
const mockGetConnectorFields = vi.hoisted(() => vi.fn().mockReturnValue(null));
const mockSaveConnectorFields = vi.hoisted(() => vi.fn());
// Setup hands paste-token sources (not GitHub, GitLab or Teams) to one background child. Never spawn a real one here.
const mockStartSync = vi.hoisted(() => vi.fn().mockResolvedValue({ ok: true, pid: 1 }));
vi.mock('../lib/sync/spawn-background.js', async (orig) => ({ ...(await orig<object>()), startSyncChild: mockStartSync }));
const mockForgetConnector = vi.hoisted(() => vi.fn(() => ({ keychainFailed: false })));
// Nothing saved by default, so every pre-existing test keeps its subject - the
// guided-key offer only fires when hasConfiguredProvider() is also false (gated by real env
// vars, cleared per-test in the describe block that exercises this).
const mockGetProviderKey = vi.hoisted(() => vi.fn().mockReturnValue(null));
const mockSetProviderKey = vi.hoisted(() => vi.fn());
const mockClearProviderKey = vi.hoisted(() => vi.fn());
const mockSetAskKeyOfferDismissed = vi.hoisted(() => vi.fn());
const mockGetLlmPreference = vi.hoisted(() => vi.fn().mockReturnValue({}));
const mockClearLlmPreference = vi.hoisted(() => vi.fn());
// The coding agent the user chose (config `agent`). None by default.
const mockGetAgent = vi.hoisted(() => vi.fn().mockReturnValue(undefined));

// The suite's default store: logged in on every env (authToken 'tok'). A function so a
// test that needs a different machine can swap it and put this one back.
const makeDefaultConfig = () => ({
    getEnvironment: vi.fn().mockReturnValue({ gatewayUrl: 'http://localhost', authToken: 'tok' }),
    getDefaultEnv: vi.fn().mockReturnValue('prod'),
    hasTeamDestination: vi.fn().mockReturnValue(false),
    listTeamDestinationNames: vi.fn().mockReturnValue([]),
    setAuthToken: vi.fn(),
    setTenantId: vi.fn(),
    getConnectorToken: mockGetConnectorToken,
    setConnectorToken: mockSetConnectorToken,
    getConnectorFields: mockGetConnectorFields,
    isConnected: (e: string, id: string) => Boolean(mockGetConnectorFields(e, id)?.['token']),
    tokenStoreStatus: () => ({ store: 'file', label: 'the config file', reason: null, forced: true }),
    saveConnectorFields: mockSaveConnectorFields,
    forgetConnector: mockForgetConnector,
    // L4: the scope choice and the one-time team-scope disclosure. Nothing chosen and nothing told by default, like every other store field here.
    getConnectorScope: vi.fn().mockReturnValue(null), setConnectorScope: vi.fn(), clearConnectorScope: vi.fn(),
    isTeamScopeDisclosed: vi.fn().mockReturnValue(false), markTeamScopeDisclosed: vi.fn(), clearTeamScopeDisclosed: vi.fn(),
    getConnectorCloudId: vi.fn().mockReturnValue(null),
    setConnectorCloudId: vi.fn(),
    getConnectorSiteBase: vi.fn().mockReturnValue(null),
    setConnectorSiteBase: vi.fn(),
    // runLocalSetup's one-time consent prompt reads/writes these. Unset by default so
    // the prompt fires under the forced-TTY describe block below and resolves via mockConfirm's
    // default (false) - these tests are not about telemetry consent, so nothing here asserts on it.
    getTelemetryConsent: vi.fn().mockReturnValue(undefined),
    getTelemetryNoticeShownAt: () => undefined,
    setTelemetryConsent: vi.fn(),
    getProviderKey: mockGetProviderKey,
    setProviderKey: mockSetProviderKey,
    clearProviderKey: mockClearProviderKey,
    setAskKeyOfferDismissed: mockSetAskKeyOfferDismissed,
    getLlmPreference: mockGetLlmPreference,
    clearLlmPreference: mockClearLlmPreference,
    getAgent: mockGetAgent,
    // The docs read takes the extra ADR patterns from the store (`align config adr-patterns`); none saved by default.
    getAdrPatterns: () => [],
  });

vi.mock('../lib/config.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createConfigStore: vi.fn(() => makeDefaultConfig()),
}));

vi.mock('../lib/resolve-env.js', () => ({ resolveEnv: vi.fn().mockReturnValue('prod') }));

vi.mock('../lib/env-resolver.js', () => ({ resolveAppUrl: vi.fn().mockReturnValue('http://app') }));

vi.mock('../lib/git.js', () => ({
  isGitRepo: vi.fn().mockResolvedValue(true),
  getCommitHistoryDetailed: vi.fn().mockResolvedValue({
    commits: [{ sha: 'abc123', subject: 'feat: add thing', body: '', author: 'test', date: '2024-01-01' }],
    scanned: 1,
    rejectedByRationale: 0,
  }),
  getRemoteUrl: vi.fn().mockResolvedValue(null),
  buildCommitUrl: vi.fn().mockReturnValue('git://commit/abc123'),
  formatCommitAsText: vi.fn().mockReturnValue('feat: add thing'),
}));

vi.mock('../lib/hot-file.js', () => ({ getHotFile: vi.fn().mockResolvedValue('src/db.ts') }));

vi.mock('../lib/local-mode.js', () => ({
  initLocalMode: mockInitLocalMode,
}));

// The repo the CLI is standing in, as the value phase resolves it. Pinned rather than
// derived through the mocked lib/git.js above, which has no getRepoRoot.
const mockCurrentRepoIdentity = vi.hoisted(() => vi.fn().mockResolvedValue('github.com/o/r'));
vi.mock('../lib/repo-identity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof RepoIdentity>()),
  currentRepoIdentity: mockCurrentRepoIdentity,
}));

// First run reads a GitHub origin's merged PR descriptions. No test here may reach api.github.com or a
// real `gh`, so the read is faked (default: nothing found). Its own behaviour is pinned in first-run-pr-reasons.test.ts.
const mockFetchFirstRunPrs = vi.hoisted(() => vi.fn());
vi.mock('../lib/first-run-pr-import.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  fetchFirstRunPrs: mockFetchFirstRunPrs,
}));

// The found-summary reads the local db directly (createLocalDb), separately
// from the mocked ingest client above. Mocked here too, or every test that imports git
// via --local opens a REAL sqlite file at the fixed dbPath the mocks share - across many
// tests in this file, that is lock contention and stray state on disk, not a unit test.
//
// The setup summary's gap-driven pull reads decision_refs directly (the same
// way status.ts and local.ts do), not through the mocked cloud-shaped `localClient`
// above. Default to no refs so every pre-existing local-mode test stays silent on it.
//
// One `createLocalDb` mock for both - vitest only honours the last `vi.mock` call per
// module path, so this has to be a single merged shape, not two competing ones.
const mockLocalDbClose = vi.hoisted(() => vi.fn());
const mockLocalDb = vi.hoisted(() => ({
  getStats: () => ({ decisions: 0 }),
  // The found-summary's recent page, which is where the outro's question comes from.
  listDecisions: vi.fn(() => [] as Array<{ id: string; title: string; sourceUrl?: string | null }>),
  listLinks: () => [],
  getAllRefs: vi.fn(() => [] as Array<{ decisionId: string; ref: string; platform: string }>),
  // Additive re-run: what the value phase reads BEFORE scanning git and docs. Empty by
  // default so every pre-existing test keeps scanning, exactly as a first run does.
  listRepos: vi.fn(() => [] as string[]),
  gitDecisionCount: vi.fn(() => 0),
  hasDocsForRepo: vi.fn(() => false),
  close: mockLocalDbClose,
}));
const mockCreateLocalDb = vi.hoisted(() => vi.fn(() => mockLocalDb));
vi.mock('../lib/local-db.js', () => ({ createLocalDb: mockCreateLocalDb }));

// C5: the wizard's agent pick has its own suite (pick-agent.test.ts). Here it is a spy, so the
// wizard tests can say WHEN it runs and with what, and no test reads the developer's real PATH.
const mockPickAgent = vi.hoisted(() => vi.fn().mockResolvedValue('claude-code'));
vi.mock('../lib/launch/pick-agent.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  pickAgent: mockPickAgent,
}));

// Whether Claude Code exists on this machine decides if the project .mcp.json counts as a
// connected agent. Default present, so the pre-existing wizard tests keep their subject.
const mockClaudePresent = vi.hoisted(() => vi.fn().mockReturnValue(true));
vi.mock('../lib/claude-presence.js', () => ({ claudeCodeExists: mockClaudePresent }));

// The model step has its own suite (model-step.test.ts). Here it is a stub, so these wizard tests say WHEN it runs.
const mockRunModelStep = vi.hoisted(() => vi.fn().mockResolvedValue('ready'));
// setup makes one call for the model step and the relationship-typing offer that follows it.
vi.mock('../lib/model-step.js', () => ({ runModelAndTypingSteps: mockRunModelStep }));

const mockLoginInteractive = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock('../lib/login-flow.js', () => ({
  loginInteractive: mockLoginInteractive,
}));

// The funnel emitter, so the wizard's setup_started / setup_completed checkpoints
// are observable. Resolves false by default ("could not send"), which is what a fresh
// install looks like at wizard start; the tests that need a send flip it. personal-import's
// import_completed calls land on this spy too - the assertions below filter by stage.
const mockRecordFunnelStage = vi.hoisted(() => vi.fn().mockResolvedValue(false));
vi.mock('../lib/usage-telemetry.js', () => ({ recordFunnelStage: mockRecordFunnelStage }));

// Spread the real module: a factory listing only the exports the SUT used on the
// day it was written breaks the moment it imports one more - here alignServerEntry, which
// renders the hand-over config - with a rejected promise rather than a readable failure.
vi.mock('../lib/mcp-setup.js', async (importOriginal) => ({
  ...(await importOriginal<typeof McpSetup>()),
  detectEditors: vi.fn().mockReturnValue([]),
  writeMcpConfig: vi.fn(),
}));

const mockSetupAgentAlignment = vi.hoisted(() =>
  vi.fn().mockReturnValue(['.claude/settings.json', 'CLAUDE.md', '.cursor/rules/align.mdc']),
);
// Spread the real module for the same reason: setup also reads planAgentAlignment for the pre-write file list.
vi.mock('../lib/agent-rules.js', async (importOriginal) => ({
  ...(await importOriginal<typeof AgentRules>()),
  setupAgentAlignment: mockSetupAgentAlignment,
}));

// Mock all fetchers so setup tests don't make real network calls
// Mock fetchers that have no more-specific mock below to prevent real network calls in tests
vi.mock('../lib/fetchers/jira.js', () => ({ fetchJiraItems: vi.fn().mockResolvedValue({ items: [], report: { scanned: 0, skips: [] } }) }));
vi.mock('../lib/fetchers/confluence.js', () => ({ fetchConfluenceItems: vi.fn().mockResolvedValue({ items: [], report: { scanned: 0, skips: [] } }) }));
vi.mock('../lib/fetchers/slack.js', () => ({ fetchSlackItems: vi.fn().mockResolvedValue({ items: [], report: { scanned: 0, skips: [] } }) }));
vi.mock('../lib/fetchers/teams.js', () => ({ fetchTeamsItems: vi.fn().mockResolvedValue({ items: [], report: { scanned: 0, skips: [] } }) }));
vi.mock('../lib/fetchers/zoom.js', () => ({ fetchZoomItems: vi.fn().mockResolvedValue({ items: [], report: { scanned: 0, skips: [] } }) }));
vi.mock('../lib/fetchers/gitlab.js', () => ({ fetchGitLabItems: vi.fn().mockResolvedValue({ items: [], report: { scanned: 0, skips: [] } }) }));
vi.mock('../lib/fetchers/notion.js', () => ({ fetchNotionItems: vi.fn().mockResolvedValue({ items: [], report: { scanned: 0, skips: [] } }) }));
// The docs wrapper reads the real cwd through lib/git.js, which this suite mocks
// without getCurrentBranch - so unmocked it THROWS and setup reports "Docs import skipped"
// on every test. Mocked empty, it takes the ordinary zero-items path and its zero line in
// the capture report becomes something the report tests can pin.
vi.mock('../lib/fetchers/docs.js', () => ({ fetchDocsItems: vi.fn().mockResolvedValue({ items: [], report: { scanned: 0, skips: [] } }) }));

vi.mock('@clack/prompts', () => ({
  intro: vi.fn(),
  outro: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), step: vi.fn(), success: vi.fn() },
  spinner: mockSpinner,
  confirm: mockConfirm,
  multiselect: mockMultiselect,
  select: mockSelect,
  text: vi.fn().mockResolvedValue('test-value'),
  password: vi.fn().mockResolvedValue('test-token'),
  isCancel: vi.fn().mockReturnValue(false),
  cancel: vi.fn(),
  note: vi.fn(),
}));

vi.mock('ora', () => ({
  default: vi.fn(() => ({
    start: vi.fn().mockReturnThis(),
    succeed: vi.fn().mockReturnThis(),
    fail: vi.fn().mockReturnThis(),
    stop: vi.fn().mockReturnThis(),
  })),
}));

vi.mock('../lib/fetchers/github.js', async (importOriginal) => ({
  // resolveGitHubRepoScope stays REAL: it reads currentRepoIdentity, mocked
  // above to 'github.com/o/r', so the GitHub source's fetch call is exercised exactly as
  // it runs in `align setup` - only the network-touching fetchGitHubItems is stubbed.
  ...(await importOriginal<typeof FetchersGithub>()),
  fetchGitHubItems: vi.fn().mockResolvedValue({
    items: [{ source_url: 'https://github.com/org/repo/pull/1', title: 'PR: add feature', raw_text: 'add feature', type: 'pull_request' }],
    report: { scanned: 1, skips: [] },
  }),
}));

vi.mock('../lib/fetchers/linear.js', () => ({
  fetchLinearItems: vi.fn().mockResolvedValue({
    items: [{ source_url: 'https://linear.app/team/issue/ISS-1', title: 'Issue: fix bug', raw_text: 'fix bug', type: 'issue' }],
    report: { scanned: 1, skips: [] },
  }),
}));

// What the foreground connector loop does with a skipped or capped read: the fetch is forced to return that report, and
// sayIfCapped is the observed seam (it takes the source and the completion the fetcher reported).
const forcedFetch = vi.hoisted(() => ({ fn: null as null | (() => unknown) }));
const mockSayIfCapped = vi.hoisted(() => vi.fn());
vi.mock('../lib/scope-connect.js', async (orig) => {
  const real = await orig<typeof ScopeConnect>();
  return { ...real, fetchUnderScope: (...a: Parameters<typeof real.fetchUnderScope>) => (forcedFetch.fn ? forcedFetch.fn() : real.fetchUnderScope(...a)) };
});
vi.mock('../lib/capped-read.js', async (orig) => ({ ...(await orig<object>()), sayIfCapped: mockSayIfCapped }));

const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

// setTimeout is stubbed per-test to skip delays (e.g. 4-second deferred analysis wait)

// ---- Import under test after all mocks are hoisted -----------------------

import { addSetupOptions, runSetup } from '../commands/setup.js';

// ---- Helpers --------------------------------------------------------------

function makeProgram(): Command {
  const p = new Command();
  p.exitOverride(); // prevent process.exit in commander
  addSetupOptions(p).action(runSetup);
  return p;
}

// ---- Tests ----------------------------------------------------------------

describe('align setup', () => {
  beforeEach(() => {
    // C6: CI vars, ALIGN_WRAPPED and ALIGN_TOKEN/ALIGN_ENV change what this suite does; clear them.
    clearTelemetryEnv();
    // Tests that need a non-empty graph set it; an empty one is the default.
    mockLocalDb.getStats = () => ({ decisions: 0 });
    mockGetAgent.mockReset().mockReturnValue(undefined);
    vi.stubGlobal('setTimeout', (fn: () => void) => { fn(); return 0; });
    // L4: connecting looks at what the token can see; that never reaches a vendor from a test.
    vi.stubGlobal('fetch', vendorFetch);
    vi.clearAllMocks();
    mockWhoami.mockResolvedValue({ user: { email: 'test@test.com' }, tenant: { name: 'Test Org' } });
    mockIngestBatch.mockResolvedValue({ snapshots: [{ id: 'snap1', analysis: { relatedDecisions: [] } }] });
    mockListDecisionLinks.mockResolvedValue([]);
    mockMultiselect.mockResolvedValue([]);
    mockConfirm.mockResolvedValue(false);
    mockExeca.mockResolvedValue({ stdout: '/usr/local/bin/align' });
    // clearAllMocks clears calls, not implementations: a mockReturnValue set by one test
    // would otherwise leak a "repo already known" state into every test after it.
    mockLocalDb.listRepos.mockReturnValue([]);
    mockLocalDb.gitDecisionCount.mockReturnValue(0);
    mockLocalDb.hasDocsForRepo.mockReturnValue(false);
    mockLocalDb.listDecisions.mockReturnValue([]);
    mockListDecisions.mockResolvedValue([]);
    mockCurrentRepoIdentity.mockResolvedValue('github.com/o/r');
    mockFetchFirstRunPrs.mockReset();
    mockFetchFirstRunPrs.mockResolvedValue({ items: [], scanned: 0, imported: 0, numbers: new Set(), shas: new Set() });
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('registers the setup command without throwing', () => {
    expect(() => {
      const p = new Command();
      addSetupOptions(p).action(runSetup);
    }).not.toThrow();
  });

  it('calls whoami to verify authentication on the happy path', async () => {
    await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
    expect(mockWhoami).toHaveBeenCalled();
  });

  it('exits with a warning when whoami fails under --approve (scripted, no inline login)', async () => {
    mockWhoami.mockRejectedValueOnce(new Error('401'));
    const { log } = await import('@clack/prompts');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(
      makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']),
    ).rejects.toThrow();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('align login'));
    expect(mockLoginInteractive).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('logs in inline (interactive) when unauthenticated, then continues setup', async () => {
    // First auth check fails; user confirms "Log in now?"; inline login succeeds;
    // second whoami (after re-creating the client) succeeds and setup proceeds.
    mockWhoami.mockRejectedValueOnce(new Error('401'));
    mockConfirm.mockResolvedValueOnce(true);
    mockLoginInteractive.mockResolvedValueOnce(true);
    await makeProgram().parseAsync(['node', 'align', '--env', 'prod']);
    expect(mockLoginInteractive).toHaveBeenCalled();
    // Proceeded past auth into the cloud flow (git import ran)
    expect(mockIngestBatch).toHaveBeenCalled();
    expect(mockInitLocalMode).not.toHaveBeenCalled();
  });

  it('falls back to local mode when interactive login is declined', async () => {
    mockWhoami.mockRejectedValueOnce(new Error('401'));
    mockConfirm.mockResolvedValueOnce(false); // decline "Log in now?"
    mockConfirm.mockResolvedValueOnce(true);   // accept "Set up local instead?"
    await makeProgram().parseAsync(['node', 'align', '--env', 'prod']);
    expect(mockLoginInteractive).not.toHaveBeenCalled();
    expect(mockInitLocalMode).toHaveBeenCalled();
  });

  it('shows the connector multiselect with a "connect more sources" message', async () => {
    const { multiselect } = await import('@clack/prompts');
    await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
    expect(multiselect).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('Connect more sources') }),
    );
  });

  it('orders connectors personal-frictionless first, then site-scoped, then workspace-admin', async () => {
    await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
    const connectorCall = mockMultiselect.mock.calls.find(
      (c: any[]) => c[0]?.message?.includes('Connect more sources'),
    );
    expect(connectorCall).toBeDefined();
    const ids = connectorCall![0].options.map((o: { value: string }) => o.value);
    // personal-frictionless connectors precede site-scoped Atlassian, which precede workspace-admin
    const lastPersonal = Math.max(ids.indexOf('github'), ids.indexOf('gitlab'), ids.indexOf('linear'), ids.indexOf('notion'), ids.indexOf('zoom'));
    const firstSite = Math.min(ids.indexOf('jira'), ids.indexOf('confluence'));
    const firstWorkspace = Math.min(ids.indexOf('slack'), ids.indexOf('teams'));
    expect(lastPersonal).toBeLessThan(firstSite);
    expect(firstSite).toBeLessThan(firstWorkspace);
  });

  it('ASKS which sources to connect before it starts importing anything', async () => {
    // The flow is "pick your tools, then it runs": every question up front, then the
    // automatic phase. It also keeps the picker off the bottom of a screenful of git
    // output, which is the condition that corrupted clack's redraw for a tester.
    await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
    const askedAt = mockMultiselect.mock.invocationCallOrder[0];
    const importedAt = mockIngestBatch.mock.invocationCallOrder[0];
    expect(askedAt).toBeDefined();
    expect(importedAt).toBeDefined();
    expect(askedAt).toBeLessThan(importedAt!);
  });

  it('bounds the connector multiselect to the viewport so clack cannot duplicate rows', async () => {
    // An outside tester saw the picker paint "Notion" three times and scroll badly.
    // clack redraws in place and miscounts once the option list is taller than the
    // terminal, which is reachable here: 8+ connectors under a screenful of git output.
    await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
    const connectorCall = mockMultiselect.mock.calls.find(
      (c: any[]) => c[0]?.message?.includes('Connect more sources'),
    );
    expect(connectorCall).toBeDefined();
    const opts = connectorCall![0];
    expect(typeof opts.maxItems).toBe('number');
    expect(opts.maxItems).toBeGreaterThan(0);
    expect(opts.maxItems).toBeLessThanOrEqual(opts.options.length);
  });

  it('labels Slack and Teams as needing workspace/org admin', async () => {
    await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
    const connectorCall = mockMultiselect.mock.calls.find(
      (c: any[]) => c[0]?.message?.includes('Connect more sources'),
    );
    const byId = (id: string) => connectorCall![0].options.find((o: { value: string }) => o.value === id);
    expect(byId('slack').hint).toMatch(/workspace|admin/i);
    expect(byId('teams').hint).toMatch(/workspace|admin/i);
  });

  it('auto-imports git commits without showing git in the connector multiselect', async () => {
    await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
    expect(mockIngestBatch).toHaveBeenCalled();
    // git should not appear as an option in the connector multiselect
    const { multiselect } = await import('@clack/prompts');
    const connectorCall = (multiselect as ReturnType<typeof vi.fn>).mock.calls.find(
      (c: any[]) => c[0]?.message?.includes('Connect more sources'),
    );
    const options = connectorCall?.[0]?.options ?? [];
    expect(options.every((o: { value: string }) => o.value !== 'git')).toBe(true);
  });

  it('stops the git spinner before batch import begins (no overlapping spinners)', async () => {
    spinnerInstances.length = 0;
    await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);

    // The git phase uses a clack spinner; runPersonalImport uses its own ora spinner.
    // Find the git-phase spinner by its start/stop message.
    const gitSpinner = spinnerInstances.find(s =>
      s.start.mock.calls.some((c: unknown[]) => /git/i.test(String(c[0]))) ||
      s.stop.mock.calls.some((c: unknown[]) => /git/i.test(String(c[0]))),
    );
    expect(gitSpinner).toBeDefined();
    expect(gitSpinner!.stop).toHaveBeenCalled();
    expect(mockIngestBatch).toHaveBeenCalled();

    // The git spinner must stop BEFORE batch import (ingestBatch) runs - otherwise
    // runPersonalImport's ora spinner overlaps it and the terminal line flickers.
    const spinnerStopOrder = gitSpinner!.stop.mock.invocationCallOrder[0];
    const firstIngestOrder = mockIngestBatch.mock.invocationCallOrder[0];
    expect(spinnerStopOrder).toBeLessThan(firstIngestOrder);
  });

  describe('deterministic auto-alignment', () => {
    it('team path on Windows: the committed .mcp.json is not a connection, and the command carries no --env for prod', async () => {
      const { log } = await import('@clack/prompts');
      setPlatform('win32');
      const leave = inRepoWithCommittedMcpJson();
      try {
        mockSetupAgentAlignment.mockReturnValueOnce(['.mcp.json']);
        await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
      } finally {
        leave();
        restorePlatform();
      }
      const info = (log.info as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
      expect(info).not.toContain('Your agent is connected: Claude Code.');
      expect(info).toContain('claude mcp add --scope local align -- cmd /c align mcp');
      expect(info).not.toContain('cmd /c align mcp --env');
    });

    it('writes the PostToolUse hook + nudge files in the cloud path', async () => {
      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
      expect(mockSetupAgentAlignment).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: expect.any(String), env: 'prod' }),
      );
    });

    it('writes the hook + nudge files in the local path too', async () => {
      await makeProgram().parseAsync(['node', 'align', '--local', '--approve']);
      expect(mockSetupAgentAlignment).toHaveBeenCalled();
    });

    it('does not abort setup if writing agent rules fails', async () => {
      mockSetupAgentAlignment.mockImplementationOnce(() => { throw new Error('EACCES'); });
      await expect(
        makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']),
      ).resolves.not.toThrow();
    });
  });

  it('detects editors and writes MCP config before import', async () => {
    const { detectEditors, writeMcpConfig } = await import('../lib/mcp-setup.js');
    (detectEditors as ReturnType<typeof vi.fn>).mockReturnValueOnce([
      { name: 'Claude Code', configPath: '/tmp/.claude.json', format: 'mcpServers' },
    ]);
    await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
    expect(writeMcpConfig).toHaveBeenCalled();
  });

  it('git import skips silently when no commits found', async () => {
    const { getCommitHistoryDetailed } = await import('../lib/git.js');
    (getCommitHistoryDetailed as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ commits: [], scanned: 0, rejectedByRationale: 0 });
    await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
    expect(mockIngestBatch).not.toHaveBeenCalled();
  });

  it('continues setup when git fetch throws', async () => {
    const { getCommitHistoryDetailed } = await import('../lib/git.js');
    (getCommitHistoryDetailed as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('no git'));
    await expect(
      makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']),
    ).resolves.not.toThrow();
  });

  describe('cloud (default) / local (--local) mode', () => {
    // The connector multiselect is TTY-gated on BOTH streams (a piped stdin hung
    // on it, a closed one crashed clack's raw-mode init, and a redirected stdout
    // renders the prompt invisibly). vitest attaches neither as a TTY, so tests
    // that assert on the prompt must establish the precondition themselves -
    // the environment is an input and belongs in the arrange step (tdd.md).
    const realStdinIsTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    const realStdoutIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    beforeEach(() => {
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    });
    afterEach(async () => {
      if (realStdinIsTTY) Object.defineProperty(process.stdin, 'isTTY', realStdinIsTTY);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
      if (realStdoutIsTTY) Object.defineProperty(process.stdout, 'isTTY', realStdoutIsTTY);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
      // Restore HERE, not at the end of a test body: an assertion that throws
      // before an in-test reset leaks the override into later tests, which is
      // exactly what happened on this suite's first RED run (Copilot, #129).
      const { resolveEnv } = await import('../lib/resolve-env.js');
      vi.mocked(resolveEnv).mockReset().mockReturnValue('prod');
      delete process.env['ALIGN_ENV'];
    });

    it('--local warns a logged-in user that BARE commands still hit the cloud graph', async () => {
      // resolveEnv is the truth about what a bare command does next: 'prod'
      // regardless of options = the logged-in shape (a token wins everywhere).
      const { resolveEnv } = await import('../lib/resolve-env.js');
      vi.mocked(resolveEnv).mockReturnValue('prod');
      const { log } = await import('@clack/prompts');
      await makeProgram().parseAsync(['node', 'align', '--local']);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('align env set local'));
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('prod'));
    });

    it('--local --approve does NOT stop to ask about the gh token', async () => {
      // Copilot on #183. --approve is "Skip confirmation prompts (for scripted use)",
      // and the gh-token reuse added a p.confirm to that path. The unit test covers the
      // DECISION; this covers the WIRING, which is the half that shipped broken earlier
      // in this same PR when a formatter moved the call sites out from under an edit.
      mockMultiselect.mockResolvedValue(['github']);
      const { confirm } = await import('@clack/prompts');
      await makeProgram().parseAsync(['node', 'align', '--local', '--approve']);
      const asked = (confirm as ReturnType<typeof vi.fn>).mock.calls
        .map((c) => String((c[0] as { message?: string })?.message ?? ''))
        .filter((m) => m.includes('Use its token'));
      expect(asked).toEqual([]);
    });

    it('--local WITHOUT --approve still asks about the gh token', async () => {
      // The negative control. Without it the test above passes just as well when the gh
      // path never runs at all, which is the empty-world failure tdd.md warns about.
      mockMultiselect.mockResolvedValue(['github']);
      const { confirm } = await import('@clack/prompts');
      await makeProgram().parseAsync(['node', 'align', '--local']);
      const asked = (confirm as ReturnType<typeof vi.fn>).mock.calls
        .map((c) => String((c[0] as { message?: string })?.message ?? ''))
        .filter((m) => m.includes('Use its token'));
      expect(asked.length).toBeGreaterThan(0);
    });

    it('prints the token URL itself, so a silent browser failure leaves a path', async () => {
      // Field report (0.28.0, Tom): "Opening GitHub in browser..." printed, no browser
      // appeared, and the URL was nowhere - open()'s failure was swallowed by
      // `.catch(() => {})` and the announcement had already claimed success. The two
      // OAuth flows print "If nothing happened, visit: <url>"; the paste path never
      // got that line. The URL is printed UNCONDITIONALLY, because open() resolving
      // does not prove a tab appeared anywhere the user can see it.
      mockVerifyReadOnly.mockResolvedValueOnce({ ok: false, reason: 'token can write' });
      mockMultiselect.mockResolvedValue(['github']);
      const { log } = await import('@clack/prompts');
      await makeProgram().parseAsync(['node', 'align', '--local']);
      const said = (log.info as ReturnType<typeof vi.fn>).mock.calls
        .map((c: unknown[]) => String(c[0]))
        .join('\n');
      expect(said).toContain('https://github.com/settings/personal-access-tokens/new');
      expect(said).toMatch(/if nothing opened|If nothing/i);
    });

    it('warns and points at the printed link when the opener visibly fails', async () => {
      // A child-exit failure carries no message (xdg-open just exits 4), so the warn
      // is generic by design; the URL line above it is the actionable part.
      const open = (await import('open')).default;
      (open as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('xdg-open not found'));
      mockVerifyReadOnly.mockResolvedValueOnce({ ok: false, reason: 'token can write' });
      mockMultiselect.mockResolvedValue(['github']);
      const { log } = await import('@clack/prompts');
      await makeProgram().parseAsync(['node', 'align', '--local']);
      const warned = (log.warn as ReturnType<typeof vi.fn>).mock.calls
        .map((c: unknown[]) => String(c[0]))
        .join('\n');
      expect(warned).toMatch(/could not open a browser/i);
      expect(warned).toMatch(/link above/i);
    });

    it('opens the GitHub PAT page with every permission pre-selected read-only', async () => {
      // The scope-choosing IS the manual work (Tom, 2026-08-31): a user handed a bare
      // token page has to know which four permissions to pick and which level. GitHub
      // documents query-param pre-fill for the fine-grained form, so the CLI chooses
      // them in the URL and the user only clicks Generate, then copies.
      mockVerifyReadOnly.mockResolvedValueOnce({ ok: false, reason: 'token can write' });
      mockMultiselect.mockResolvedValue(['github']);
      const open = (await import('open')).default;
      await makeProgram().parseAsync(['node', 'align', '--local']);
      const urls = (open as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
      const pat = urls.find((u) => u.includes('personal-access-tokens/new'));
      expect(pat).toBeDefined();
      const q = new URL(pat!).searchParams;
      // Exactly the permissions the fetcher needs, every one read - and pinned as
      // read so a future edit to write goes red here, not in review.
      expect(q.get('contents')).toBe('read');
      expect(q.get('issues')).toBe('read');
      expect(q.get('pull_requests')).toBe('read');
      expect(q.get('name')).toBeTruthy();
      expect(q.get('expires_in')).toBeTruthy();
      expect(pat).not.toMatch(/=write|=admin/);
    });

    it('opens the GitLab PAT page with read_api pre-selected, on the USER host', async () => {
      // GitLab documents ?name=&scopes= pre-fill, and the docs example is
      // gitlab.example.com - so a self-managed host gets the same pre-fill, on
      // its own domain.
      mockMultiselect.mockResolvedValue(['gitlab']);
      const { text } = await import('@clack/prompts');
      (text as ReturnType<typeof vi.fn>).mockResolvedValueOnce('gitlab.mycompany.com');
      const open = (await import('open')).default;
      await makeProgram().parseAsync(['node', 'align', '--local']);
      const urls = (open as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
      const pat = urls.find((u) => u.includes('personal_access_tokens'));
      expect(pat).toBeDefined();
      const u = new URL(pat!);
      expect(u.hostname).toBe('gitlab.mycompany.com');
      expect(u.searchParams.get('scopes')).toBe('read_api');
      expect(u.searchParams.get('name')).toBeTruthy();
    });

    it('refuses a write-capable gh token, says why, and falls through to the paste', async () => {
      // The gate that closes the hole #183 shipped: gh auth login issues
      // repo-scoped (read+write) tokens, and the reuse path took them silently.
      mockVerifyReadOnly.mockResolvedValueOnce({ ok: false, reason: 'token can write (scopes: repo)' });
      mockMultiselect.mockResolvedValue(['github']);
      const { confirm, log, password } = await import('@clack/prompts');
      await makeProgram().parseAsync(['node', 'align', '--local']);
      // Never offered for reuse...
      const asked = (confirm as ReturnType<typeof vi.fn>).mock.calls
        .map((c) => String((c[0] as { message?: string })?.message ?? ''))
        .filter((m) => m.includes('Use its token'));
      expect(asked).toEqual([]);
      // ...the reason is said out loud (a silent skip reads as "gh not installed")...
      const said = (log.info as ReturnType<typeof vi.fn>).mock.calls
        .map((c: unknown[]) => String(c[0]))
        .join('\n');
      expect(said).toContain('token can write');
      // ...and the paste path still runs, so the user is never blocked.
      expect(password).toHaveBeenCalled();
    });

    it('--approve cannot bypass the gate: an unverified token is never auto-used', async () => {
      // The gate lives in DETECTION, so the decision layer (which --approve drives)
      // never sees a token that was not positively confirmed read-only.
      mockVerifyReadOnly.mockResolvedValueOnce({ ok: false, reason: 'could not confirm' });
      mockMultiselect.mockResolvedValue(['github']);
      const { log } = await import('@clack/prompts');
      await makeProgram().parseAsync(['node', 'align', '--local', '--approve']);
      const used = (log.success as ReturnType<typeof vi.fn>).mock.calls
        .map((c: unknown[]) => String(c[0]))
        .filter((m) => m.includes('Using your GitHub CLI'));
      expect(used).toEqual([]);
    });

    it("does not abort the whole run when a third-party prompt library throws", async () => {
      // Real crash, David 2026-08-31: `align: undefined is not an object (evaluating
      // 'this.value.replaceAll')`. That is clack's OWN PasswordPrompt.masked getter,
      // not our code - confirmed by reading node_modules/@clack/core, where render()
      // reads this.value.replaceAll(...) unconditionally and this.value can still be
      // undefined at that point. The exact trigger needs David's terminal to
      // reproduce, but the crash propagating uncaught and killing the ENTIRE setup
      // run - discarding every connector already configured - does not need the
      // trigger to be fixed.
      mockMultiselect.mockResolvedValueOnce(['github']);
      const { password, log } = await import('@clack/prompts');
      (password as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new TypeError("Cannot read properties of undefined (reading 'replaceAll')"),
      );
      await makeProgram().parseAsync(['node', 'align', '--local']);
      // The process must not have died: reaching the outro is proof of that, since
      // handleFatal in index.ts calls process.exit(1) and this test would then never
      // observe anything after the throw.
      const warned = (log.warn as ReturnType<typeof vi.fn>).mock.calls
        .map((c: unknown[]) => String(c[0]))
        .some((m: string) => m.includes('GitHub') || m.includes('token'));
      expect(warned).toBe(true);
    });

    it('--local states the token-paste DESIGN, before asking for anything', async () => {
      // Tom, 2026-08-31, superseding the local direction: local mode is the
      // user's personal graph, so the credential is one they mint and control. The
      // message owns that as the design. Two earlier framings are asserted ABSENT
      // because each shipped and then had to be corrected: blaming the provider
      // ("requires a secret we would have to hold"), and blaming ourselves ("the
      // Align app is not published yet").
      mockMultiselect.mockResolvedValue([]);
      const { log } = await import('@clack/prompts');
      await makeProgram().parseAsync(['node', 'align', '--local']);
      const said = (log.info as ReturnType<typeof vi.fn>).mock.calls
        .map((c: unknown[]) => String(c[0]))
        .join('\n');
      // Substance, not exact phrasing: ownership of the credential, and locality.
      expect(said).toMatch(/you create yourself|yours.*credential|credential is too/i);
      expect(said).toMatch(/read-only/i);
      // The retired framings stay retired.
      expect(said).not.toMatch(/not published yet|on us, not on them/i);
      expect(said).not.toMatch(/requires a secret we would have to hold/i);
      // Positive control for those negatives: the message itself was found at all.
      expect(said).toMatch(/Local mode uses read-only tokens/);
    });

    // Reported by an outside tester who was asked to paste the same GitHub PAT on
    // every run: setup collected credentials, used them for one fetch and dropped them. The
    // storage API already existed and setup never called it.
    describe('saved read-only tokens', () => {
      it('re-imports a connected connector with its saved token when it is selected and the reuse is confirmed', async () => {
        // Selecting a connected connector is the re-import gesture; confirming keeps the
        // saved token, so nothing is pasted.
        mockGetConnectorFields.mockImplementation((_env: string, key: string) =>
          key === 'github' ? { token: 'ghp_saved_last_time' } : null,
        );
        mockMultiselect.mockResolvedValueOnce(['github']);
        mockConfirm.mockImplementation(async (o: { message?: string }) => /re-import|token you connected before/i.test(String(o?.message)));
        const { password } = await import('@clack/prompts');
        const { fetchGitHubItems } = await import('../lib/fetchers/github.js');

        await makeProgram().parseAsync(['node', 'align', '--local']);

        expect(fetchGitHubItems).toHaveBeenCalledWith(
          expect.objectContaining({ token: 'ghp_saved_last_time' }),
        );
        expect(password).not.toHaveBeenCalled();
      });

      // The GitHub source has no --repo/--all of its own, so it must default to
      // the repo `align setup` is running in - the fix for a reporting user's PAT import
      // returning "Found 250 items" spanning several unrelated repos, undifferentiated.
      it('scopes the GitHub fetch to the repo setup is running in', async () => {
        mockGetConnectorFields.mockImplementation((_env: string, key: string) =>
          key === 'github' ? { token: 'ghp_saved_last_time' } : null,
        );
        mockMultiselect.mockResolvedValueOnce(['github']);
        mockConfirm.mockImplementation(async (o: { message?: string }) => /re-import|token you connected before/i.test(String(o?.message)));
        const { fetchGitHubItems } = await import('../lib/fetchers/github.js');

        await makeProgram().parseAsync(['node', 'align', '--local']);

        expect(fetchGitHubItems).toHaveBeenCalledWith(expect.objectContaining({ repo: 'o/r' }));
        // L3 review 5: the local graph reads the whole repo (named in the report); see the cloud case below.
        expect(fetchGitHubItems).toHaveBeenCalledWith(expect.objectContaining({ repo: 'o/r', scope: 'team' }));
      });

      it('re-imports a connected Atlassian connector with its saved email, domain and token', async () => {
        mockGetConnectorFields.mockImplementation((_env: string, key: string) =>
          key === 'jira' ? { token: 'atl_saved', email: 'ada@x.io', domain: 'acme.atlassian.net' } : null,
        );
        mockMultiselect.mockResolvedValueOnce(['jira']);
        mockConfirm.mockImplementation(async (o: { message?: string }) => /re-import|token you connected before/i.test(String(o?.message)));
        const { password, text } = await import('@clack/prompts');
        const { fetchJiraItems } = await import('../lib/fetchers/jira.js');

        await makeProgram().parseAsync(['node', 'align', '--local']);

        // Read by the background child, with exactly these saved fields.
        expect(mockSaveConnectorFields).toHaveBeenCalledWith('local', 'jira', expect.objectContaining({ token: 'atl_saved', email: 'ada@x.io', domain: 'acme.atlassian.net' }));
        expect(mockStartSync).toHaveBeenCalledWith(['jira'], expect.anything());
        expect(fetchJiraItems).not.toHaveBeenCalled();
        expect(password).not.toHaveBeenCalled();
        expect(text).not.toHaveBeenCalled();
      });

      it('replaces the saved token when the reuse is declined, saving the new one only after its fetch succeeds', async () => {
        mockGetConnectorFields.mockImplementation((_env: string, key: string) =>
          key === 'github' ? { token: 'ghp_saved_last_time' } : null,
        );
        mockMultiselect.mockResolvedValueOnce(['github']);
        mockConfirm.mockImplementation(async () => false);
        const { password } = await import('@clack/prompts');
        const { fetchGitHubItems } = await import('../lib/fetchers/github.js');

        await makeProgram().parseAsync(['node', 'align', '--local']);

        expect(password).toHaveBeenCalled();
        expect(fetchGitHubItems).toHaveBeenCalledWith(expect.objectContaining({ token: 'test-token' }));
        expect(mockSaveConnectorFields).toHaveBeenCalledWith('local', 'github', expect.objectContaining({ token: 'test-token' }));
      });

      it('keeps the old token when the replacement fetch fails', async () => {
        mockGetConnectorFields.mockImplementation((_env: string, key: string) =>
          key === 'github' ? { token: 'ghp_saved_last_time' } : null,
        );
        mockMultiselect.mockResolvedValueOnce(['github']);
        mockConfirm.mockImplementation(async () => false);
        const { fetchGitHubItems } = await import('../lib/fetchers/github.js');
        (fetchGitHubItems as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('401 Bad credentials'));

        await makeProgram().parseAsync(['node', 'align', '--local']);

        expect(mockSaveConnectorFields).not.toHaveBeenCalled();
        expect(mockForgetConnector).not.toHaveBeenCalled(); // a failed PASTE says nothing about the saved token
      });

      it('--approve re-imports a selected connected connector without asking', async () => {
        mockGetConnectorFields.mockImplementation((_env: string, key: string) =>
          key === 'github' ? { token: 'ghp_saved_last_time' } : null,
        );
        mockMultiselect.mockResolvedValueOnce(['github']);
        const { fetchGitHubItems } = await import('../lib/fetchers/github.js');

        await makeProgram().parseAsync(['node', 'align', '--local', '--approve']);

        // Other confirms in the flow are not this test's subject; the reuse question must not be asked.
        const asked = mockConfirm.mock.calls.map((c: unknown[]) => String((c[0] as { message?: string })?.message));
        expect(asked.filter((m) => /re-import/i.test(m))).toEqual([]);
        expect(fetchGitHubItems).toHaveBeenCalledWith(expect.objectContaining({ token: 'ghp_saved_last_time' }));
      });

      it('a freshly pasted Atlassian token wins over the saved one on the sibling, and is not asked about', async () => {
        // One id.atlassian.com token is one fact. Replace it via Jira and the Confluence run in
        // the same pass uses the NEW token; asking "re-import Confluence with its saved token"
        // would offer the dead one. A fresh-context review caught the first cut doing that.
        mockGetConnectorFields.mockImplementation((_env: string, key: string) =>
          key === 'jira' || key === 'confluence' ? { token: 'old', email: 'ada@x.io', domain: 'acme.atlassian.net' } : null,
        );
        // L4: then the Jira project picker (nothing selected: only your own) and the Confluence space picker (it needs a space).
        mockMultiselect.mockResolvedValueOnce(['jira', 'confluence']).mockResolvedValueOnce([]).mockResolvedValueOnce(['ENG']);
        // ...which look at the site the pasted domain names, so it has to be a hostname.
        vi.mocked((await import('@clack/prompts')).text).mockResolvedValueOnce('ada@x.io').mockResolvedValueOnce('acme.atlassian.net');
        mockConfirm.mockImplementation(async (o: { message?: string }) => !/Jira/.test(String(o?.message)));
        const { fetchJiraItems } = await import('../lib/fetchers/jira.js');
        const { fetchConfluenceItems } = await import('../lib/fetchers/confluence.js');

        await makeProgram().parseAsync(['node', 'align', '--local']);

        expect(mockSaveConnectorFields).toHaveBeenCalledWith('local', 'jira', expect.objectContaining({ token: 'test-token' }));
        expect(mockSaveConnectorFields).toHaveBeenCalledWith('local', 'confluence', expect.objectContaining({ token: 'test-token' }));
        expect(fetchJiraItems).not.toHaveBeenCalled();
        expect(fetchConfluenceItems).not.toHaveBeenCalled();
        const asked = mockConfirm.mock.calls.map((c: unknown[]) => String((c[0] as { message?: string })?.message));
        // One question for the shared Atlassian token, asked before the pasted one exists, so Confluence is never
        // offered the old token on its own.
        expect(asked.filter((m) => /token you connected before/i.test(m))).toHaveLength(1);
        expect(asked.some((m) => /Jira and Confluence/.test(m))).toBe(true);
      });

      it('without a terminal, a re-run still names what is connected and that it was left alone', async () => {
        // A scripted re-run has no picker, so it does no connector work; silence there would
        // read as a broken tool. The disclosure is a log line, not a prompt, so it needs no TTY.
        Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
        Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
        mockGetConnectorFields.mockImplementation((_env: string, key: string) =>
          key === 'github' ? { token: 'ghp_saved_last_time' } : null,
        );
        const { log } = await import('@clack/prompts');
        const { fetchGitHubItems } = await import('../lib/fetchers/github.js');

        await makeProgram().parseAsync(['node', 'align', '--local', '--approve']);

        expect(fetchGitHubItems).not.toHaveBeenCalled();
        const said = (log.info as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
        expect(said).toMatch(/connected/i);
        expect(said).toMatch(/GitHub/);
        expect(said).toMatch(/align connect --source github --yes/);
      });

      it('defaults the re-import question to No for Teams, whose Graph token lasts about an hour', async () => {
        mockGetConnectorFields.mockImplementation((_env: string, key: string) =>
          key === 'teams' ? { token: 'graph_saved_yesterday' } : null,
        );
        mockMultiselect.mockResolvedValueOnce(['teams']);

        await makeProgram().parseAsync(['node', 'align', '--local']);

        const teamsAsk = mockConfirm.mock.calls.map((c: unknown[]) => c[0] as { message?: string; initialValue?: boolean })
          .find((o) => /Teams/.test(String(o?.message)));
        expect(teamsAsk).toBeDefined();
        expect(teamsAsk!.initialValue).toBe(false);
        expect(String(teamsAsk!.message)).toMatch(/hour/i);
      });

      it('defaults the re-import question to Yes for a long-lived token such as a GitHub PAT', async () => {
        mockGetConnectorFields.mockImplementation((_env: string, key: string) =>
          key === 'github' ? { token: 'ghp_saved_last_time' } : null,
        );
        mockMultiselect.mockResolvedValueOnce(['github']);

        await makeProgram().parseAsync(['node', 'align', '--local']);

        const ask = mockConfirm.mock.calls.map((c: unknown[]) => c[0] as { message?: string; initialValue?: boolean })
          .find((o) => /GitHub/.test(String(o?.message)));
        expect(ask).toBeDefined();
        expect(ask!.initialValue).toBe(true);
      });

      it('forgets a reused token the provider rejects as expired, and says so', async () => {
        // A dead token left saved keeps the connector "connected" forever and hides the gap
        // line the graph would otherwise print. Auth expiry is the one failure that proves
        // the token itself is the problem; a network error is not.
        mockGetConnectorFields.mockImplementation((_env: string, key: string) =>
          key === 'github' ? { token: 'ghp_saved_last_time' } : null,
        );
        mockMultiselect.mockResolvedValueOnce(['github']);
        mockConfirm.mockImplementation(async (o: { message?: string }) => /re-import|token you connected before/i.test(String(o?.message)));
        const { fetchGitHubItems } = await import('../lib/fetchers/github.js');
        (fetchGitHubItems as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('GitHub auth failed (401). Check your token has repo scope.'));

        await makeProgram().parseAsync(['node', 'align', '--local']);

        expect(mockForgetConnector).toHaveBeenCalledWith('local', 'github');
        const stops = spinnerInstances.flatMap((s) => s.stop.mock.calls.map((c) => String(c[0])));
        expect(stops.some((m) => /forgotten/i.test(m))).toBe(true);
      });

      describe('a source read in the foreground loop', () => {
        const reuseGithub = (): void => {
          mockGetConnectorFields.mockImplementation((_env: string, key: string) => (key === 'github' ? { token: 'ghp_saved_last_time' } : null));
          mockMultiselect.mockResolvedValueOnce(['github']);
          mockConfirm.mockImplementation(async (o: { message?: string }) => /re-import|token you connected before/i.test(String(o?.message)));
        };
        afterEach(() => { forcedFetch.fn = null; mockSayIfCapped.mockClear(); });

        it('a source skipped in this repo prints its skip line (the spinner never started), saves the token and goes on', async () => {
          reuseGithub();
          forcedFetch.fn = () => ({ items: [], report: { scanned: 0, skips: [], skippedInRepo: true } });
          const p = await import('@clack/prompts');
          (p.log.info as ReturnType<typeof vi.fn>).mockClear();
          spinnerInstances.length = 0;

          await makeProgram().parseAsync(['node', 'align', '--local']);

          const said = (p.log.info as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
          expect(said).toContain('Skipped GitHub in this repo. To read it: align connect --source github');
          expect(spinnerInstances.flatMap((sp) => sp.stop.mock.calls.map((c) => String(c[0]))).some((m) => /^Skipped GitHub/.test(m))).toBe(false);
          expect(mockSaveConnectorFields).toHaveBeenCalledWith('local', 'github', expect.anything());
          expect(mockSayIfCapped).not.toHaveBeenCalled();
        });

        it('says when a read was capped, naming the source and what the fetcher reported', async () => {
          reuseGithub();
          const item = { source_url: 'https://github.com/o/r/pull/1', title: 'PR', raw_text: 'x', type: 'pull_request' };
          forcedFetch.fn = () => ({ items: [item], report: { scanned: 1, skips: [], complete: false } });
          await makeProgram().parseAsync(['node', 'align', '--local']);
          expect(mockSayIfCapped).toHaveBeenCalledWith({ source: 'github', read: 1, complete: false });
        });

        it('a fetcher that did not say whether it finished leaves the completion out', async () => {
          reuseGithub();
          const item = { source_url: 'https://github.com/o/r/pull/1', title: 'PR', raw_text: 'x', type: 'pull_request' };
          forcedFetch.fn = () => ({ items: [item], report: { scanned: 1, skips: [] } });
          await makeProgram().parseAsync(['node', 'align', '--local']);
          expect(mockSayIfCapped).toHaveBeenCalledWith({ source: 'github', read: 1 });
        });
      });

      it('keeps a reused token when the failure is not about the token', async () => {
        mockGetConnectorFields.mockImplementation((_env: string, key: string) =>
          key === 'github' ? { token: 'ghp_saved_last_time' } : null,
        );
        mockMultiselect.mockResolvedValueOnce(['github']);
        mockConfirm.mockImplementation(async (o: { message?: string }) => /re-import|token you connected before/i.test(String(o?.message)));
        const { fetchGitHubItems } = await import('../lib/fetchers/github.js');
        (fetchGitHubItems as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('fetch failed: ECONNRESET'));

        await makeProgram().parseAsync(['node', 'align', '--local']);

        expect(mockForgetConnector).not.toHaveBeenCalled();
      });

      it('marks connected connectors in the picker and leaves the others with their description', async () => {
        mockGetConnectorFields.mockImplementation((_env: string, key: string) =>
          key === 'github' ? { token: 'ghp_saved_last_time' } : null,
        );
        mockMultiselect.mockResolvedValueOnce([]);

        await makeProgram().parseAsync(['node', 'align', '--local']);

        const picker = mockMultiselect.mock.calls.find(
          (c: any[]) => c[0]?.message?.toLowerCase().includes('read-only token'),
        )!;
        const options = picker[0].options as Array<{ value: string; hint: string }>;
        expect(options.find((o) => o.value === 'github')?.hint).toMatch(/connected/i);
        expect(options.find((o) => o.value === 'linear')?.hint).not.toMatch(/connected/i);
        expect(options.find((o) => o.value === 'linear')?.hint).toMatch(/\S/);
      });

      it('marks nothing as connected on a first run, and every option still carries a hint', async () => {
        // The positive control for the assertion above: hints exist, and none says connected.
        mockGetConnectorFields.mockReturnValue(null);
        mockMultiselect.mockResolvedValueOnce([]);

        await makeProgram().parseAsync(['node', 'align', '--local']);

        const picker = mockMultiselect.mock.calls.find(
          (c: any[]) => c[0]?.message?.toLowerCase().includes('read-only token'),
        )!;
        const options = picker[0].options as Array<{ value: string; hint: string }>;
        expect(options.length).toBeGreaterThan(3);
        for (const o of options) {
          expect(o.hint).toMatch(/\S/);
          expect(o.hint).not.toMatch(/connected/i);
        }
      });

      it('says which connectors it is using saved tokens for', async () => {
        // A silent reuse is indistinguishable from having done nothing, which is the same
        // disclosure rule the gh-token reuse above already follows.
        mockGetConnectorFields.mockImplementation((_env: string, key: string) =>
          key === 'github' ? { token: 'ghp_saved_last_time' } : null,
        );
        mockMultiselect.mockResolvedValueOnce([]);
        const { log } = await import('@clack/prompts');

        await makeProgram().parseAsync(['node', 'align', '--local']);

        const said = (log.info as ReturnType<typeof vi.fn>).mock.calls
          .map((c: unknown[]) => String(c[0]))
          .join('\n');
        expect(said).toMatch(/connected/i);
        expect(said).toMatch(/GitHub/);
      });

      it('saves a newly pasted token once the fetch it unlocked has succeeded', async () => {
        // After the fetch, not before: a token that never worked is not worth remembering,
        // and storing it would make the next run fail silently instead of asking again.
        mockGetConnectorFields.mockReturnValue(null);
        mockMultiselect.mockResolvedValueOnce(['github']);

        await makeProgram().parseAsync(['node', 'align', '--local']);

        expect(mockSaveConnectorFields).toHaveBeenCalledWith(
          'local',
          'github',
          expect.objectContaining({ token: 'test-token' }),
        );
      });

      it('does not save a token whose fetch failed', async () => {
        mockGetConnectorFields.mockReturnValue(null);
        mockMultiselect.mockResolvedValueOnce(['github']);
        const { fetchGitHubItems } = await import('../lib/fetchers/github.js');
        (fetchGitHubItems as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('401 Bad credentials'));

        await makeProgram().parseAsync(['node', 'align', '--local']);

        expect(mockSaveConnectorFields).not.toHaveBeenCalled();
      });

      // Cancelling the picker (Esc) and submitting it empty ("skip to finish") arrive as
      // different values. Since the additive rule (2026-09-03) neither touches a connected
      // connector, so the pair now pins the same outcome from two inputs; kept so a future
      // change that treats one of them as "re-import everything" goes red.
      it('imports nothing when the picker is CANCELLED, even with tokens saved', async () => {
        const cancelled = Symbol('cancel');
        mockGetConnectorFields.mockImplementation((_env: string, key: string) =>
          key === 'github' ? { token: 'ghp_saved_last_time' } : null,
        );
        mockMultiselect.mockResolvedValueOnce(cancelled as unknown as string[]);
        const { isCancel } = await import('@clack/prompts');
        (isCancel as unknown as ReturnType<typeof vi.fn>).mockImplementation((v: unknown) => v === cancelled);
        const { fetchGitHubItems } = await import('../lib/fetchers/github.js');

        await makeProgram().parseAsync(['node', 'align', '--local']);

        expect(fetchGitHubItems).not.toHaveBeenCalled();
      });

      it('leaves connected connectors alone when the picker is SKIPPED (submitted empty)', async () => {
        // The additive rule (Tom, 2026-09-03): a re-run adds what you pick and touches
        // nothing else. Until this, every saved connector was re-fetched on every run.
        mockGetConnectorFields.mockImplementation((_env: string, key: string) =>
          key === 'github' ? { token: 'ghp_saved_last_time' } : null,
        );
        mockMultiselect.mockResolvedValueOnce([]);
        const { password } = await import('@clack/prompts');
        const { fetchGitHubItems } = await import('../lib/fetchers/github.js');

        await makeProgram().parseAsync(['node', 'align', '--local']);

        expect(fetchGitHubItems).not.toHaveBeenCalled();
        expect(password).not.toHaveBeenCalled();
      });

      it('adds only the newly picked connector beside two connected ones', async () => {
        mockGetConnectorFields.mockImplementation((_env: string, key: string) =>
          key === 'github' || key === 'slack' ? { token: `saved_${key}` } : null,
        );
        mockMultiselect.mockResolvedValueOnce(['linear']);
        const { fetchGitHubItems } = await import('../lib/fetchers/github.js');
        const { fetchSlackItems } = await import('../lib/fetchers/slack.js');
        const { fetchLinearItems } = await import('../lib/fetchers/linear.js');

        await makeProgram().parseAsync(['node', 'align', '--local']);

        expect(mockStartSync).toHaveBeenCalledWith(['linear'], expect.anything());
        expect(fetchLinearItems).not.toHaveBeenCalled();
        expect(fetchGitHubItems).not.toHaveBeenCalled();
        expect(fetchSlackItems).not.toHaveBeenCalled();
        expect(mockSaveConnectorFields).toHaveBeenCalledTimes(1);
        expect(mockSaveConnectorFields).toHaveBeenCalledWith('local', 'linear', expect.anything());
      });

      it('tells the user where the tokens are kept and how to remove them', async () => {
        // The trust copy used to promise "stored on this machine" while nothing was stored.
        // It is asserted here so the sentence and the behaviour cannot drift apart again.
        mockGetConnectorFields.mockReturnValue(null);
        mockMultiselect.mockResolvedValueOnce([]);
        const { log } = await import('@clack/prompts');

        await makeProgram().parseAsync(['node', 'align', '--local']);

        const said = (log.info as ReturnType<typeof vi.fn>).mock.calls
          .map((c: unknown[]) => String(c[0]))
          .join('\n');
        expect(said).toMatch(/align local forget/);
      });
    });

    it('asks for the Atlassian email, domain and API token ONCE across Jira and Confluence', async () => {
      // One id.atlassian.com API token serves both products, and the email and site
      // domain are the same account facts - so asking twice is pure friction, typed
      // out loud by a field report. The second connector reuses the first's answers
      // and SAYS so, in the same disclosure style as the gh-token reuse.
      // L4: then the Jira project picker (nothing selected: only your own) and the Confluence space picker (it needs a space).
      mockMultiselect.mockResolvedValueOnce(['jira', 'confluence']).mockResolvedValueOnce([]).mockResolvedValueOnce(['ENG']);
      const { log, password, text } = await import('@clack/prompts');
      // ...which look at the site the pasted domain names, so it has to be a hostname.
      vi.mocked(text).mockResolvedValueOnce('ada@x.io').mockResolvedValueOnce('acme.atlassian.net');
      const { fetchJiraItems } = await import('../lib/fetchers/jira.js');
      const { fetchConfluenceItems } = await import('../lib/fetchers/confluence.js');
      await makeProgram().parseAsync(['node', 'align', '--local']);

      const emailAsks = (text as ReturnType<typeof vi.fn>).mock.calls
        .map((c) => String((c[0] as { message?: string })?.message ?? ''))
        .filter((m) => m.includes('Atlassian account email'));
      expect(emailAsks).toHaveLength(1);
      const domainAsks = (text as ReturnType<typeof vi.fn>).mock.calls
        .map((c) => String((c[0] as { message?: string })?.message ?? ''))
        .filter((m) => m.includes('Atlassian domain'));
      expect(domainAsks).toHaveLength(1);
      // Only these two connectors are selected, so exactly one token paste total.
      expect(password).toHaveBeenCalledTimes(1);

      // Both fetchers ran with the SAME credential set - the reuse is real, not a
      // skipped connector (positive control for the single-ask assertions above).
      // Both saved for the background child, with one token.
      const saved = (id: string) => mockSaveConnectorFields.mock.calls.find((c) => c[1] === id)?.[2] as Record<string, string> | undefined;
      expect(saved('jira')?.['token']).toBeDefined();
      expect(saved('confluence')?.['token']).toBe(saved('jira')?.['token']);
      expect(fetchJiraItems).not.toHaveBeenCalled();
      expect(fetchConfluenceItems).not.toHaveBeenCalled();

      // And it is disclosed, not silent.
      const said = (log.info as ReturnType<typeof vi.fn>).mock.calls
        .map((c: unknown[]) => String(c[0]))
        .join('\n');
      expect(said).toMatch(/using your atlassian .* from/i);
    });

    it('--local scans git and shows the found-summary BEFORE asking which sources to connect', async () => {
      // Inverted deliberately: value before the ask. This is the flow an outside tester
      // was on when the picker corrupted itself under a screenful of git output (2026-08-30)
      // - see the next test for the mitigation that ordering now needs.
      const { note } = await import('@clack/prompts');
      await makeProgram().parseAsync(['node', 'align', '--local']);
      const importedAt = mockIngestBatch.mock.invocationCallOrder[0];
      const summaryAt = vi.mocked(note).mock.invocationCallOrder[0];
      const askedAt = mockMultiselect.mock.invocationCallOrder[0];
      expect(importedAt).toBeDefined();
      expect(summaryAt).toBeDefined();
      expect(askedAt).toBeDefined();
      expect(importedAt).toBeLessThan(summaryAt!);
      expect(summaryAt).toBeLessThan(askedAt!);
    });

    it('--local clears the screen before the connector picker, now that the summary sits above it', async () => {
      // The mitigation the design budgets for the reorder above: p.note() renders through
      // clack rather than raw stdout, and the picker gets a clean canvas.
      const origIsTTY = process.stdout.isTTY;
      const writes: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      process.stdout.write = ((chunk: string) => { writes.push(String(chunk)); return origWrite(chunk); }) as typeof process.stdout.write;
      try {
        await makeProgram().parseAsync(['node', 'align', '--local']);
      } finally {
        process.stdout.write = origWrite;
        Object.defineProperty(process.stdout, 'isTTY', { value: origIsTTY, configurable: true });
      }
      // readline's clear sequence always includes an ESC; asserting that over raw stdout
      // is enough to prove clearScreenForPicker actually ran in the real flow, not just
      // in its own unit test.
      expect(writes.some((w) => w.includes('\x1B'))).toBe(true);
    });

    it('--local names ALIGN_ENV as the cause when the shell exports it, and does not suggest a remedy it overrides', async () => {
      // `align env set local` cannot take effect while ALIGN_ENV is exported,
      // so the message must name the variable instead (Copilot, #129).
      process.env['ALIGN_ENV'] = 'preview';
      const { resolveEnv } = await import('../lib/resolve-env.js');
      vi.mocked(resolveEnv).mockReturnValue('preview');
      const { log } = await import('@clack/prompts');
      await makeProgram().parseAsync(['node', 'align', '--local']);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('ALIGN_ENV=preview'));
      const warns = vi.mocked(log.warn).mock.calls.map((c) => String(c[0]));
      expect(warns.filter((w) => w.includes('align env set local'))).toEqual([]);
    });

    it('--local stays quiet for a no-account user - the redirect already lands them locally', async () => {
      // DISCRIMINATING mock: local only when preferLocalEmbedded is actually
      // passed. An unconditional 'local' would keep this green even if the
      // production call dropped the option (Copilot, #129 - the equal-values
      // fixture trap, mock flavour).
      const { resolveEnv } = await import('../lib/resolve-env.js');
      vi.mocked(resolveEnv).mockImplementation(
        ((_e?: string, opts?: { preferLocalEmbedded?: boolean }) =>
          opts?.preferLocalEmbedded ? 'local' : 'prod') as never,
      );
      const { log } = await import('@clack/prompts');
      await makeProgram().parseAsync(['node', 'align', '--local']);
      const warns = vi.mocked(log.warn).mock.calls.map((c) => String(c[0]));
      expect(warns.filter((w) => w.includes('align env set local'))).toEqual([]);
    });

    it('--local sets up local mode without cloud auth, and imports git', async () => {
      await makeProgram().parseAsync(['node', 'align', '--local']);
      expect(mockInitLocalMode).toHaveBeenCalled();
      // Local escape hatch never calls whoami (no cloud login required) and never OAuths
      expect(mockWhoami).not.toHaveBeenCalled();
      expect(mockWaitForCallback).not.toHaveBeenCalled();
      // Git history still imported (into the local graph)
      expect(mockIngestBatch).toHaveBeenCalled();
    });

    it('--local offers read-only token-paste connectors and hands a selected one to the background read', async () => {
      mockMultiselect.mockResolvedValueOnce(['linear']); // local connector step
      const { password } = await import('@clack/prompts');
      const { fetchLinearItems } = await import('../lib/fetchers/linear.js');
      mockIngestBatch.mockClear();
      await makeProgram().parseAsync(['node', 'align', '--local']);
      // pasted a token (no OAuth) and fetched + imported into the local graph -
      // with the browser pointed at the key-CREATION dialog, not the settings landing
      const open = (await import('open')).default;
      expect(open).toHaveBeenCalledWith('https://linear.app/settings/account/security/api-keys/new');
      expect(password).toHaveBeenCalled();
      expect(mockSaveConnectorFields).toHaveBeenCalledWith('local', 'linear', expect.anything());
      expect(mockStartSync).toHaveBeenCalledWith(['linear'], expect.anything());
      expect(fetchLinearItems).not.toHaveBeenCalled();
      expect(mockWaitForCallback).not.toHaveBeenCalled();
      expect(mockWhoami).not.toHaveBeenCalled();
    });

    it('says how many sources there are when the picker cannot show them all', async () => {
      // A windowed list ends in "..." and reads as cut off. The count turns it into "scroll".
      const rows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
      Object.defineProperty(process.stdout, 'rows', { value: 12, configurable: true });
      try {
        await makeProgram().parseAsync(['node', 'align', '--local']);
      } finally {
        if (rows) Object.defineProperty(process.stdout, 'rows', rows);
        else delete (process.stdout as { rows?: number }).rows;
      }
      const picker = mockMultiselect.mock.calls.find((c: any[]) => c[0]?.message?.toLowerCase().includes('read-only token'))!;
      expect(picker[0].maxItems).toBe(7);
      expect(picker[0].message).toMatch(/8 sources, scroll for more/);
    });

    it('says nothing about scrolling when every source fits', async () => {
      const rows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
      Object.defineProperty(process.stdout, 'rows', { value: 40, configurable: true });
      try {
        await makeProgram().parseAsync(['node', 'align', '--local']);
      } finally {
        if (rows) Object.defineProperty(process.stdout, 'rows', rows);
        else delete (process.stdout as { rows?: number }).rows;
      }
      const picker = mockMultiselect.mock.calls.find((c: any[]) => c[0]?.message?.toLowerCase().includes('read-only token'))!;
      expect(picker[0].maxItems).toBe(8);
      expect(picker[0].message).not.toMatch(/scroll/);
    });

    it('--local offers Teams with a pasted Graph token, and still not Zoom (no personal token)', async () => {
      // Teams used to be excluded from local setup, so "re-run setup and add Teams" was
      // impossible by construction; the only path was align import teams --token, which
      // saved nothing. A Graph access token from Graph Explorer is a token a person can
      // mint themselves, which is the local-mode rule.
      await makeProgram().parseAsync(['node', 'align', '--local']);
      const connectorCall = mockMultiselect.mock.calls.find(
        (c: any[]) => c[0]?.message?.toLowerCase().includes('read-only token'),
      );
      expect(connectorCall).toBeDefined();
      const values = (connectorCall![0].options as Array<{ value: string }>).map((o) => o.value);
      expect(values).toContain('teams');
      expect(values).not.toContain('zoom');
      expect(values).toEqual(expect.arrayContaining(['github', 'jira', 'linear', 'gitlab', 'notion']));
    });

    it('--local connects Teams by pasting a Graph token, pointing the browser at Graph Explorer', async () => {
      mockMultiselect.mockResolvedValueOnce(['teams']);
      const { password } = await import('@clack/prompts');
      const { fetchTeamsItems } = await import('../lib/fetchers/teams.js');
      const open = (await import('open')).default;

      await makeProgram().parseAsync(['node', 'align', '--local']);

      expect(open).toHaveBeenCalledWith(expect.stringContaining('graph-explorer'));
      expect(password).toHaveBeenCalled();
      expect(fetchTeamsItems).toHaveBeenCalledWith(expect.objectContaining({ token: 'test-token' }));
      expect(mockSaveConnectorFields).toHaveBeenCalledWith('local', 'teams', expect.objectContaining({ token: 'test-token' }));
    });

    // The reason behind a change usually lives in its PR description, so first run reads them too.
    describe('first run reads merged PR descriptions of a GitHub origin', () => {
      const prItem = (n: number) => ({
        source_url: `https://github.com/o/r/pull/${n}`, platform: 'github', title: `fix: thing ${n} (#${n})`,
        raw_text: `fix: thing ${n} (#${n})\n\nThe router rebuilt its table because the cache key ignored the prefix.\n\nStatus: merged\nRepo: o/r`,
        created_at: '2026-03-08T10:00:00.000Z',
      });
      const outcome = (over: Record<string, unknown> = {}) => ({ items: [prItem(7)], scanned: 40, housekeeping: 0, imported: 1, numbers: new Set([7]), shas: new Set(['a'.repeat(40)]), ...over });
      const ingested = () => mockIngestBatch.mock.calls.flatMap((c) => c[0] as Array<{ title: string; source_url: string; platform: string }>);

      it('prints the align doctor hint once when the git import and the PR import both lose a batch', async () => {
        mockIngestBatch.mockRejectedValue(new Error('boom'));
        mockFetchFirstRunPrs.mockResolvedValue(outcome());
        const { log } = await import('@clack/prompts');
        await makeProgram().parseAsync(['node', 'align', '--local']);
        const hints = (log.info as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => String(c[0])).filter((l) => l.includes('align doctor'));
        expect(mockIngestBatch.mock.calls.length).toBeGreaterThanOrEqual(2); // positive control: both imports ran and failed
        expect(hints).toHaveLength(1);
      });

      it('imports the PR row and not the squash commit that carries the same change', async () => {
        const { getCommitHistoryDetailed } = await import('../lib/git.js');
        (getCommitHistoryDetailed as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
          commits: [
            { sha: 'a'.repeat(40), subject: 'fix: thing 7 (#7)', body: '', author: 'a', date: '2026-03-08' },
            { sha: 'b'.repeat(40), subject: 'feat: unrelated change (#99)', body: 'because reasons stated here', author: 'a', date: '2026-03-09' },
          ],
          scanned: 2, rejectedByRationale: 0,
        });
        mockFetchFirstRunPrs.mockResolvedValue(outcome());
        await makeProgram().parseAsync(['node', 'align', '--local']);
        const rows = ingested();
        expect(rows.filter((r) => r.title === 'fix: thing 7 (#7)')).toEqual([expect.objectContaining({ source_url: 'https://github.com/o/r/pull/7', platform: 'github' })]);
        expect(rows.some((r) => r.title === 'feat: unrelated change (#99)' && r.platform === 'git')).toBe(true);
        // and the report says where the dropped commit went, so its count still adds up
        const printed = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(printed).toContain('1 commit that is the squash of an imported PR, listed once as the PR');
        expect(mockFetchFirstRunPrs).toHaveBeenCalledWith('github.com/o/r');
      });

      it('reports release and version-bump PRs on their own line, not as "no reason"', async () => {
        mockFetchFirstRunPrs.mockResolvedValue(outcome({ housekeeping: 3 }));
        await makeProgram().parseAsync(['node', 'align', '--local']);
        const printed = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(printed).toMatch(/3 merged PRs that are a release or version bump, not imported/);
        expect(printed).toMatch(/36 merged PRs whose description states no reason, not imported/);
      });

      it('says "1 PR" and "1 PR" in the singular, never "1 merged PRs"', async () => {
        mockFetchFirstRunPrs.mockResolvedValue(outcome({ scanned: 3, housekeeping: 1, imported: 1 }));
        await makeProgram().parseAsync(['node', 'align', '--local']);
        const printed = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(printed).toMatch(/\b1 merged PR that is a release or version bump, not imported/);
        expect(printed).toMatch(/\b1 merged PR whose description states no reason, not imported/);
        expect(printed).not.toMatch(/\b1 merged PRs/);
      });

      it('names the PR descriptions in the capture report and the found box', async () => {
        mockFetchFirstRunPrs.mockResolvedValue(outcome());
        const { note } = await import('@clack/prompts');
        mockLocalDb.getStats = () => ({ decisions: 2 });
        try {
          await makeProgram().parseAsync(['node', 'align', '--local']);
          const printed = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
          expect(printed).toMatch(/GitHub: \d+ PR descriptions? kept of 40 scanned/);
          expect(printed).toMatch(/39 merged PRs whose description states no reason, not imported/);
        } finally {
          mockLocalDb.getStats = () => ({ decisions: 0 });
        }
        const boxes = (note as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
        expect(boxes.some((b) => /including \d+ from PR descriptions/.test(b))).toBe(true);
      });

      it('says the rate-limit line once, and still imports the commits', async () => {
        mockFetchFirstRunPrs.mockResolvedValue({ items: [], scanned: 0, imported: 0, numbers: new Set(), shas: new Set(), note: 'GitHub rate limit reached, imported commits only; run `align connect github` for PR descriptions' });
        const { log } = await import('@clack/prompts');
        await makeProgram().parseAsync(['node', 'align', '--local']);
        const said = (log.info as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => String(c[0])).filter((m) => m.includes('GitHub rate limit reached'));
        expect(said).toHaveLength(1);
        expect(said[0]).toContain('GitHub rate limit reached, imported commits only; run `align connect github` for PR descriptions');
        expect(ingested().some((r) => r.platform === 'git')).toBe(true);
      });

      it('imports PRs even when git history has no commit worth importing', async () => {
        const { getCommitHistoryDetailed } = await import('../lib/git.js');
        (getCommitHistoryDetailed as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ commits: [], scanned: 0, rejectedByRationale: 0 });
        mockFetchFirstRunPrs.mockResolvedValue(outcome());
        await makeProgram().parseAsync(['node', 'align', '--local']);
        expect(ingested().map((r) => r.source_url)).toContain('https://github.com/o/r/pull/7');
        const { note } = await import('@clack/prompts');
        expect((note as ReturnType<typeof vi.fn>).mock.calls.some((c) => String(c[1]) === 'Found in your history')).toBe(true);
      });

      it('a PR read that fails never fails first run', async () => {
        mockFetchFirstRunPrs.mockRejectedValue(new Error('boom'));
        await expect(makeProgram().parseAsync(['node', 'align', '--local'])).resolves.not.toThrow();
      });

      it('does not read PRs again when this repo is already in the graph', async () => {
        mockLocalDb.gitDecisionCount.mockReturnValue(219);
        await makeProgram().parseAsync(['node', 'align', '--local']);
        expect(mockFetchFirstRunPrs).not.toHaveBeenCalled();
      });
    });

    // Additive re-run, the value phase: git and docs are the first-run value moment and
    // are skipped once this repo is already in the graph, with the refresh command named.
    describe('re-run skips what this repo already gave the graph', () => {
      it('does not re-scan git when this repo is already in the graph, and names the refresh command', async () => {
        mockLocalDb.gitDecisionCount.mockReturnValue(219);
        const { getCommitHistoryDetailed } = await import('../lib/git.js');
        const { log } = await import('@clack/prompts');

        await makeProgram().parseAsync(['node', 'align', '--local']);

        expect(getCommitHistoryDetailed).not.toHaveBeenCalled();
        const said = (log.info as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
        expect(said).toMatch(/219 decisions/);
        expect(said).toMatch(/github\.com\/o\/r/);
        expect(said).toMatch(/align connect git --env local/);
      });

      it('still scans git when the graph holds no GIT rows for this repo, whatever else it holds', async () => {
        // A GitHub PR captured by hand stamps the same repo; that is not a scanned history.
        mockLocalDb.listRepos.mockReturnValue(['github.com/o/r']);
        mockLocalDb.gitDecisionCount.mockReturnValue(0);
        const { getCommitHistoryDetailed } = await import('../lib/git.js');

        await makeProgram().parseAsync(['node', 'align', '--local']);

        expect(getCommitHistoryDetailed).toHaveBeenCalled();
        expect(mockLocalDb.gitDecisionCount).toHaveBeenCalledWith('github.com/o/r');
      });

      it('does not re-read repo docs when this repo\'s docs are already in the graph', async () => {
        mockLocalDb.hasDocsForRepo.mockReturnValue(true);
        const { fetchDocsItems } = await import('../lib/fetchers/docs.js');
        const { log } = await import('@clack/prompts');

        await makeProgram().parseAsync(['node', 'align', '--local']);

        expect(fetchDocsItems).not.toHaveBeenCalled();
        const said = (log.info as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
        expect(said).toMatch(/align connect docs --env local/);
      });

      it('still reads repo docs when the graph has the repo\'s git history but no docs from it', async () => {
        mockLocalDb.gitDecisionCount.mockReturnValue(219);
        mockLocalDb.hasDocsForRepo.mockReturnValue(false);
        const { fetchDocsItems } = await import('../lib/fetchers/docs.js');

        await makeProgram().parseAsync(['node', 'align', '--local']);

        expect(fetchDocsItems).toHaveBeenCalled();
      });

      it('outside a git repo, neither the graph lookup nor the git scan runs', async () => {
        // currentRepoIdentity is the one git call now; null is its "not a repo" answer.
        const { getCommitHistoryDetailed } = await import('../lib/git.js');
        mockCurrentRepoIdentity.mockResolvedValueOnce(null);

        await makeProgram().parseAsync(['node', 'align', '--local']);

        expect(getCommitHistoryDetailed).not.toHaveBeenCalled();
        expect(mockLocalDb.gitDecisionCount).not.toHaveBeenCalled();
        expect(mockCurrentRepoIdentity).toHaveBeenCalledTimes(1);
      });
    });

    // ---- C5: local-first wizard. A solo developer gets a true local graph and is never asked
    // to choose a cloud. The cloud path is for someone who named a team env (and logged in).
    describe('local-first wizard (C5)', () => {
      /** Config with no cloud login anywhere and no local graph yet: a fresh machine. */
      async function mockNoLogin(): Promise<void> {
        const { createConfigStore } = await import('../lib/config.js');
        const noLogin = () => ({
          getEnvironment: vi.fn().mockReturnValue({ gatewayUrl: 'http://localhost', authToken: null, mode: 'demo' }),
          getDefaultEnv: vi.fn().mockReturnValue('prod'),
          hasTeamDestination: vi.fn().mockReturnValue(false),
          listTeamDestinationNames: vi.fn().mockReturnValue([]),
          setAuthToken: vi.fn(),
          setTenantId: vi.fn(),
          getConnectorToken: mockGetConnectorToken,
          setConnectorToken: mockSetConnectorToken,
          getConnectorFields: mockGetConnectorFields,
    isConnected: (e: string, id: string) => Boolean(mockGetConnectorFields(e, id)?.['token']),
    tokenStoreStatus: () => ({ store: 'file', label: 'the config file', reason: null, forced: true }),
          saveConnectorFields: mockSaveConnectorFields,
          forgetConnector: mockForgetConnector,
          // L4: the scope choice and the one-time team-scope disclosure. Nothing chosen and nothing told by default, like every other store field here.
          getConnectorScope: vi.fn().mockReturnValue(null), setConnectorScope: vi.fn(), clearConnectorScope: vi.fn(),
          isTeamScopeDisclosed: vi.fn().mockReturnValue(false), markTeamScopeDisclosed: vi.fn(), clearTeamScopeDisclosed: vi.fn(),
          getConnectorCloudId: vi.fn().mockReturnValue(null),
          setConnectorCloudId: vi.fn(),
          getConnectorSiteBase: vi.fn().mockReturnValue(null),
          setConnectorSiteBase: vi.fn(),
          getTelemetryConsent: vi.fn().mockReturnValue(undefined),
          getTelemetryNoticeShownAt: () => undefined,
          setTelemetryConsent: vi.fn(),
          getProviderKey: mockGetProviderKey,
          setProviderKey: mockSetProviderKey,
          clearProviderKey: mockClearProviderKey,
          getAdrPatterns: () => [],
        } as unknown as ReturnType<typeof createConfigStore>);
        vi.mocked(createConfigStore).mockImplementation(noLogin);
      }
      const askedMessages = (): string[] =>
        [...mockSelect.mock.calls, ...mockConfirm.mock.calls].map((c: unknown[]) => (c[0] as { message?: string })?.message ?? '');
      const cloudQuestion = /stay local|sync to the cloud|how are you using|cloud \(recommended\)|personal cloud/i;

      afterEach(async () => {
        // mockNoLogin replaces the factory's implementation for the whole file, so put the
        // suite's logged-in default back.
        const { createConfigStore } = await import('../lib/config.js');
        vi.mocked(createConfigStore).mockImplementation(() => makeDefaultConfig() as never);
      });

      const infoLines = async (): Promise<string[]> => {
        const { log } = await import('@clack/prompts');
        return vi.mocked(log.info).mock.calls.map((c) => String(c[0]));
      };
      const asNonTty = async (fn: () => Promise<void>): Promise<void> => {
        const inTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
        Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
        try { await fn(); } finally { if (inTty) Object.defineProperty(process.stdin, 'isTTY', inTty); }
      };

      describe('solo: no login anywhere', () => {
        it('a fresh machine on a TTY builds the local graph and is never asked a cloud question', async () => {
          await mockNoLogin();
          await makeProgram().parseAsync(['node', 'align']);
          expect(mockInitLocalMode).toHaveBeenCalled();
          expect(mockWhoami).not.toHaveBeenCalled();
          expect(askedMessages().filter((m) => cloudQuestion.test(m))).toEqual([]);
          expect(mockLoginInteractive).not.toHaveBeenCalled();
        });

        it('--approve builds the LOCAL graph, with no prompt and no auth check', async () => {
          await mockNoLogin();
          await makeProgram().parseAsync(['node', 'align', '--approve']);
          expect(mockInitLocalMode).toHaveBeenCalled();
          expect(mockWhoami).not.toHaveBeenCalled();
          expect(mockSelect).not.toHaveBeenCalled();
        });

        it('--local --approve still builds the local graph (the flag is accepted)', async () => {
          await mockNoLogin();
          await makeProgram().parseAsync(['node', 'align', '--local', '--approve']);
          expect(mockInitLocalMode).toHaveBeenCalled();
          expect(mockWhoami).not.toHaveBeenCalled();
        });

        it('prints no "team login is untouched" line when there is no team login', async () => {
          await mockNoLogin();
          await makeProgram().parseAsync(['node', 'align']);
          expect((await infoLines()).filter((l) => /team login/i.test(l))).toEqual([]);
        });
      });

      describe('a team login means TEAM, never silently local', () => {
        // The suite's default config holds a token on every env: a logged-in team user.
        it.each([[['setup']], [['setup', '--approve']]])('`align %j` runs the team setup, not the local wizard', async (args) => {
          await makeProgram().parseAsync(['node', 'align', ...args]);
          expect(mockWhoami).toHaveBeenCalled();
          expect(mockInitLocalMode).not.toHaveBeenCalled();
          expect(mockPickAgent).not.toHaveBeenCalled();
          expect(askedMessages().filter((m) => cloudQuestion.test(m))).toEqual([]);
        });

        it('ALIGN_ENV=prod with no stored token is team too: it offers the login instead of building local', async () => {
          await mockNoLogin();
          mockWhoami.mockRejectedValueOnce(new Error('401'));
          vi.stubEnv('ALIGN_ENV', 'prod');
          try {
            const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
            await expect(makeProgram().parseAsync(['node', 'align'])).rejects.toThrow('exit');
            exitSpy.mockRestore();
            expect(askedMessages().some((m) => /log in to align now/i.test(m))).toBe(true);
            expect(mockInitLocalMode).not.toHaveBeenCalled();
          } finally { vi.unstubAllEnvs(); }
        });

        it.each([['--env', 'local'], ['--local']])('%s on a logged-in machine builds local AND says the team login is untouched', async (...flags) => {
          await makeProgram().parseAsync(['node', 'align', ...flags.flat()]);
          expect(mockInitLocalMode).toHaveBeenCalled();
          expect(mockWhoami).not.toHaveBeenCalled();
          const lines = (await infoLines()).filter((l) => /team login/i.test(l));
          expect(lines).toHaveLength(1);
          expect(lines[0]).toMatch(/untouched/i);
          expect(lines[0]).toContain('prod');
        });

        it.each(['prod', 'preview'])('--env %s with a token reaches the team (cloud) path', async (env) => {
          await makeProgram().parseAsync(['node', 'align', '--env', env]);
          expect(mockWhoami).toHaveBeenCalled();
          expect(mockInitLocalMode).not.toHaveBeenCalled();
          expect(mockPickAgent).not.toHaveBeenCalled();
        });

        it.each(['prod', 'preview'])('--env %s with no token on a TTY offers the inline login', async (env) => {
          await mockNoLogin();
          mockWhoami.mockRejectedValueOnce(new Error('401'));
          const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
          await expect(makeProgram().parseAsync(['node', 'align', '--env', env])).rejects.toThrow('exit');
          exitSpy.mockRestore();
          expect(askedMessages().some((m) => /log in to align now/i.test(m))).toBe(true);
          expect(mockInitLocalMode).not.toHaveBeenCalled();
        });

        it.each(['prod', 'preview'])('--env %s with no token and no TTY says to run align login first and exits 1', async (env) => {
          await mockNoLogin();
          const { log } = await import('@clack/prompts');
          const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
          await asNonTty(async () => {
            await expect(makeProgram().parseAsync(['node', 'align', '--env', env])).rejects.toThrow('exit');
          });
          expect(exitSpy).toHaveBeenCalledWith(1);
          expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('align login'));
          expect(mockWhoami).not.toHaveBeenCalled();
          expect(mockLoginInteractive).not.toHaveBeenCalled();
          exitSpy.mockRestore();
        });

        it.each(['production', 'stage'])('an unrecognised --env %s exits 1 naming the valid ones, and runs nothing', async (bad) => {
          const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
          const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
          await expect(makeProgram().parseAsync(['node', 'align', '--env', bad])).rejects.toThrow('exit');
          expect(exitSpy).toHaveBeenCalledWith(1);
          expect(err.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/local, preview, prod/);
          expect(mockWhoami).not.toHaveBeenCalled();
          expect(mockInitLocalMode).not.toHaveBeenCalled();
          exitSpy.mockRestore();
          err.mockRestore();
        });

        it('the team login prompt (expired token) calls it a team graph, not a personal cloud graph', async () => {
          mockWhoami.mockRejectedValueOnce(new Error('401'));
          const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
          await expect(makeProgram().parseAsync(['node', 'align', '--env', 'prod'])).rejects.toThrow('exit');
          exitSpy.mockRestore();
          expect(askedMessages().filter((m) => /personal/i.test(m))).toEqual([]);
          expect(askedMessages().some((m) => /log in to align now/i.test(m))).toBe(true);
        });
      });

      describe('the agent pick', () => {
        it('happens before the local graph is created or anything is imported', async () => {
          await mockNoLogin();
          await makeProgram().parseAsync(['node', 'align']);
          const pickedAt = mockPickAgent.mock.invocationCallOrder[0];
          const builtAt = mockInitLocalMode.mock.invocationCallOrder[0];
          const importedAt = mockIngestBatch.mock.invocationCallOrder[0];
          expect(pickedAt).toBeDefined();
          expect(pickedAt).toBeLessThan(builtAt!);
          expect(pickedAt).toBeLessThan(importedAt!);
          expect(mockPickAgent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ interactive: true }), expect.objectContaining({ say: expect.any(Function) }));
        });

        it('--approve asks the pick to choose without a prompt', async () => {
          await mockNoLogin();
          await makeProgram().parseAsync(['node', 'align', '--approve']);
          expect(mockPickAgent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ approve: true }), expect.objectContaining({ say: expect.any(Function) }));
        });

        it('a cancelled picker cancels the wizard: exit 0 and no local graph is created', async () => {
          await mockNoLogin();
          const { PICK_CANCELLED } = await import('../lib/launch/pick-agent.js');
          mockPickAgent.mockResolvedValueOnce(PICK_CANCELLED);
          const { cancel } = await import('@clack/prompts');
          const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
          await expect(makeProgram().parseAsync(['node', 'align'])).rejects.toThrow('exit');
          expect(exitSpy).toHaveBeenCalledWith(0);
          expect(cancel).toHaveBeenCalled();
          expect(mockInitLocalMode).not.toHaveBeenCalled();
          exitSpy.mockRestore();
        });
      });

      describe('declining "Continue?" before agent files are written', () => {
        const decline = () => mockConfirm.mockImplementation(async (o: { message?: string }) => !/^Continue\?/.test(String(o?.message)));

        it('local: writes no project file and wires no agent', async () => {
          await mockNoLogin();
          const { detectEditors, writeMcpConfig } = await import('../lib/mcp-setup.js');
          (detectEditors as ReturnType<typeof vi.fn>).mockReturnValueOnce([{ name: 'Claude Code', configPath: '/tmp/.claude.json', format: 'mcpServers' }]);
          decline();
          mockSetupAgentAlignment.mockClear();
          vi.mocked(writeMcpConfig).mockClear();
          await makeProgram().parseAsync(['node', 'align']);
          expect(mockConfirm.mock.calls.some((c) => /^Continue\?/.test(String(c[0]?.message)))).toBe(true);
          expect(mockSetupAgentAlignment).not.toHaveBeenCalled();
          expect(writeMcpConfig).not.toHaveBeenCalled();
        });

        const declinedOutro = async (): Promise<string> => {
          const { outro } = await import('@clack/prompts');
          vi.mocked(outro).mockClear();
          return '';
        };

        it('local: the outro says the agent is not connected and names the real commands, never "Opening"', async () => {
          await mockNoLogin();
          mockPickAgent.mockResolvedValueOnce('claude-code');
          decline();
          await declinedOutro();
          const { runSetup } = await import('../commands/setup.js');
          const result = await runSetup({ launchNext: true });
          const { outro } = await import('@clack/prompts');
          // eslint-disable-next-line no-control-regex
          const text = String(vi.mocked(outro).mock.calls[0]?.[0]).replace(/\x1b\[[0-9;]*m/g, '');
          expect(text).toContain('Your agent is not connected');
          expect(text).toContain('align mcp --setup --env local');
          expect(text).not.toContain('Opening');
          expect(text).not.toContain('Ask it:');
          expect(text).not.toContain('to open Claude Code');
          // bare `align` reads this to skip the launch
          expect(result).toEqual({ writesDeclined: true });
        });

        it('local: answering yes still reports no decline (the launch is not suppressed)', async () => {
          await mockNoLogin();
          mockPickAgent.mockResolvedValueOnce('claude-code');
          mockConfirm.mockImplementation(async () => true);
          const { runSetup } = await import('../commands/setup.js');
          expect(await runSetup({ launchNext: true })).toEqual({ writesDeclined: false });
        });

        it('team (--env prod): the outro says the agent is not connected and names the real commands', async () => {
          decline();
          await declinedOutro();
          await makeProgram().parseAsync(['node', 'align', '--env', 'prod']);
          const { outro } = await import('@clack/prompts');
          // eslint-disable-next-line no-control-regex
          const text = String(vi.mocked(outro).mock.calls[0]?.[0]).replace(/\x1b\[[0-9;]*m/g, '');
          expect(text).toContain('Your agent is not connected');
          expect(text).toContain('align mcp --setup');
          expect(text).not.toMatch(/Open \S+ in this repo/);
        });

        it('team (--env prod): same, nothing written', async () => {
          const { detectEditors, writeMcpConfig } = await import('../lib/mcp-setup.js');
          (detectEditors as ReturnType<typeof vi.fn>).mockReturnValueOnce([{ name: 'Claude Code', configPath: '/tmp/.claude.json', format: 'mcpServers' }]);
          decline();
          mockSetupAgentAlignment.mockClear();
          vi.mocked(writeMcpConfig).mockClear();
          await makeProgram().parseAsync(['node', 'align', '--env', 'prod']);
          // positive control: the run reached the question, so "nothing written" is a decision and not an early exit
          expect(mockConfirm.mock.calls.some((c) => /^Continue\?/.test(String(c[0]?.message)))).toBe(true);
          expect(mockSetupAgentAlignment).not.toHaveBeenCalled();
          expect(writeMcpConfig).not.toHaveBeenCalled();
        });
      });

      describe('a project file left alone', () => {
        it('is reported as ONE p.log.info line inside the wizard frame, naming every file', async () => {
          await mockNoLogin();
          // On a terminal setup now asks "Continue?" before it writes; this test is about what happens after yes.
          mockConfirm.mockImplementation(async (o: { message?: string }) => /^Continue\?/.test(String(o?.message)));
          mockSetupAgentAlignment.mockImplementationOnce((o: { onForeign?: (f: string) => void }) => {
            o.onForeign?.('.mcp.json');
            o.onForeign?.('.claude/settings.json');
            return ['CLAUDE.md'];
          });
          const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
          const { log } = await import('@clack/prompts');
          await makeProgram().parseAsync(['node', 'align']);
          const named = (calls: unknown[][]) => calls.map((c) => String(c[0])).filter((m) => /left .*as is/i.test(m));
          expect(named(vi.mocked(log.warn).mock.calls)).toHaveLength(0);
          const infos = named(vi.mocked(log.info).mock.calls);
          expect(infos).toHaveLength(1);
          expect(infos[0]).toContain('.mcp.json');
          expect(infos[0]).toContain('.claude/settings.json');
          expect(err).not.toHaveBeenCalled();
          err.mockRestore();
        });
      });

      describe('the outro', () => {
        // These are about the outro after a YES; the default confirm mock answers every prompt no, which now declines the writes.
        beforeEach(() => { mockConfirm.mockImplementation(async (o: { message?: string }) => /^Continue\?/.test(String(o?.message))); });
        const outroText = async (): Promise<string> => {
          const { outro } = await import('@clack/prompts');
          // eslint-disable-next-line no-control-regex
          return String(vi.mocked(outro).mock.calls[0]?.[0]).replace(/\x1b\[[0-9;]*m/g, '');
        };

        it('with an agent chosen, `align setup` tells you to run align to open it', async () => {
          await mockNoLogin();
          mockPickAgent.mockResolvedValueOnce('claude-code');
          await makeProgram().parseAsync(['node', 'align']);
          const text = await outroText();
          expect(text).toContain('Run align to open Align with your graph.');
          expect(text).not.toMatch(/pricing|align\.tech|https?:/i);
        });

        // "Run align to open Claude Code with your graph." followed by "Open Claude Code in this
        // repo and try:" said the same thing twice. With prompts to hand over, one line does both.
        it('with prompts to hand over, says once how to open the agent and leads into them', async () => {
          await mockNoLogin();
          mockPickAgent.mockResolvedValueOnce('claude-code');
          mockLocalDb.getStats = () => ({ decisions: 1 });
          await makeProgram().parseAsync(['node', 'align']);
          const text = await outroText();
          expect(text).toMatch(/Open Claude Code in this repo, or run align to use Align's own agent, then try:\n\s+1\. /);
          expect(text).not.toContain('Run align to open Align with your graph, then try:');
        });

        it('when the agent opens right after (bare align), the run-align line is dropped', async () => {
          await mockNoLogin();
          mockPickAgent.mockResolvedValueOnce('claude-code');
          const { runSetup } = await import('../commands/setup.js');
          await runSetup({ launchNext: true });
          expect(await outroText()).not.toContain('to open Claude Code');
        });

        // The founder's 0.48.0 run: the outro said "Open Claude Code in this repo and ask: ..."
        // and align then opened Claude Code itself. When align is about to open the agent,
        // the last line says so.
        it('when bare align is about to open the agent, the outro says it is opening it', async () => {
          await mockNoLogin();
          mockPickAgent.mockResolvedValueOnce('claude-code');
          const { runSetup } = await import('../commands/setup.js');
          mockLocalDb.getStats = () => ({ decisions: 1 });
          await runSetup({ launchNext: true });
          const text = await outroText();
          expect(text).toMatch(/Opening Align\. Try these in it:\n\s+1\. (what decisions exist in this codebase\?|why did we .+\?)/);
          expect(text).not.toContain('Open Claude Code in this repo');
        });

        it('opens Align whichever agent the wizard picked (a second agent)', async () => {
          await mockNoLogin();
          mockPickAgent.mockResolvedValueOnce('codex');
          const { runSetup } = await import('../commands/setup.js');
          mockLocalDb.getStats = () => ({ decisions: 1 });
          await runSetup({ launchNext: true });
          expect(await outroText()).toMatch(/Opening Align\. Try these in it:/);
        });

        it('ALIGN_NO_LAUNCH means nothing opens, so the outro keeps the run-align instruction', async () => {
          vi.stubEnv('ALIGN_NO_LAUNCH', '1');
          await mockNoLogin();
          mockPickAgent.mockResolvedValueOnce('claude-code');
          const { runSetup } = await import('../commands/setup.js');
          await runSetup({ launchNext: true });
          const text = await outroText();
          vi.unstubAllEnvs();
          expect(text).not.toContain('Opening Align');
          expect(text).toContain('Run align to open Align with your graph.');
        });

        it('`align setup` (nothing launches after it) never says "Opening"', async () => {
          await mockNoLogin();
          mockPickAgent.mockResolvedValueOnce('claude-code');
          await makeProgram().parseAsync(['node', 'align']);
          expect(await outroText()).not.toContain('Opening');
        });

        it('with no agent, the outro says what to do next without repeating the install hints', async () => {
          await mockNoLogin();
          mockPickAgent.mockResolvedValueOnce(null);
          await makeProgram().parseAsync(['node', 'align']);
          const text = await outroText();
          expect(text).toContain('No coding agent was found, so none is connected.');
          expect(text).not.toContain('once a coding agent is installed');
          expect(text).not.toMatch(/npm i|install claude|cursor\.com|pi\.dev/i);
          expect(text).not.toMatch(/pricing/i);
        });
      });
    });

    // The wizard used to end on the guided Groq + Gemini key offer, right before bare
    // `align` opened Claude Code - read in that position, the keys looked like something
    // Claude needed, so the wizard was changed to ask for none. That also hid the one real need:
    // Align's conflict checks run in Align's own process and need a model of their own, so a fresh
    // user with no key and no Ollama got "could not check" from every check and no word at setup.
    // The model step (model-step.ts) asks only when that is true and says whose model it is for.
    // These tests pin WHERE it runs: the local wizard only, once, never on the cloud or --approve
    // paths, and the wizard itself still prompts for no key. --reset still clears saved ones.
    describe('the wizard and AI-provider keys', () => {
      const PROVIDER_ENV_KEYS = [
        'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
        'GROQ_API_KEY', 'MISTRAL_API_KEY', 'GROK_API_KEY', 'XAI_API_KEY', 'ALIGN_LLM_BASE_URL',
      ];
      beforeEach(() => {
        // Nothing configured anywhere: exactly the state the old offer fired in.
        for (const k of PROVIDER_ENV_KEYS) vi.stubEnv(k, undefined);
        mockGetProviderKey.mockReturnValue(null);
        mockGetLlmPreference.mockReturnValue({});
        mockConfirm.mockResolvedValue(true); // would have accepted the old offer
      });
      afterEach(() => vi.unstubAllEnvs());

      // A wizard that died before its last step would also "never ask" - so each test also
      // proves the run got to the end.
      const outroReached = async (): Promise<boolean> => {
        const { outro } = await import('@clack/prompts');
        return vi.mocked(outro).mock.calls.length === 1;
      };

      const keyPromptShown = async (): Promise<boolean> => {
        const { password, select, log } = await import('@clack/prompts');
        const asked = [
          ...mockConfirm.mock.calls,
          ...vi.mocked(password).mock.calls,
          ...vi.mocked(select).mock.calls,
          ...vi.mocked(log.info).mock.calls,
        ].map((c) => JSON.stringify(c[0]))
          // --reset's own report of what it cleared names providers and is not a prompt.
          .filter((m) => !m.startsWith('"Cleared '));
        // "Gemini" alone is not enough: the MCP hint legitimately names Gemini CLI, an agent.
        return asked.some((m) => /groq|gemini key|api key|provider key|AI model/i.test(m));
      };

      it('interactive cloud setup never asks for a provider key', async () => {
        await makeProgram().parseAsync(['node', 'align', '--env', 'prod']);
        expect(await keyPromptShown()).toBe(false);
        expect(await outroReached()).toBe(true);
        expect(mockSetProviderKey).not.toHaveBeenCalled();
      });

      it('interactive local setup runs the model step once, and prompts for no key itself', async () => {
        await makeProgram().parseAsync(['node', 'align', '--local']);
        expect(mockRunModelStep).toHaveBeenCalledTimes(1);
        expect(mockRunModelStep).toHaveBeenCalledWith(expect.objectContaining({ interactive: expect.any(Boolean) }));
        expect(await keyPromptShown()).toBe(false);
        expect(await outroReached()).toBe(true);
        expect(mockSetProviderKey).not.toHaveBeenCalled();
      });

      it('the bare-`align` first run (launchNext) runs the model step too, before the outro', async () => {
        const { runSetup } = await import('../commands/setup.js');
        await runSetup({ launchNext: true, local: true });
        expect(mockRunModelStep).toHaveBeenCalledTimes(1);
        expect(await keyPromptShown()).toBe(false);
        expect(await outroReached()).toBe(true);
      });

      it('cloud setup never runs the model step (a team has its own model)', async () => {
        await makeProgram().parseAsync(['node', 'align', '--env', 'prod']);
        expect(mockRunModelStep).not.toHaveBeenCalled();
      });

      it('--approve on the local path runs it non-interactively, and the cloud --approve path does not run it', async () => {
        await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
        expect(mockRunModelStep).not.toHaveBeenCalled();
        expect(await keyPromptShown()).toBe(false);
        expect(await outroReached()).toBe(true);
      });

      describe('--reset still clears saved provider keys', () => {
        it('interactive --reset clears every saved key, without asking', async () => {
          mockGetProviderKey.mockImplementation((p: string) => (p === 'groq' || p === 'anthropic' ? 'already-stored' : null));

          await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--reset']);

          expect(mockClearProviderKey).toHaveBeenCalledWith('groq');
          expect(mockClearProviderKey).toHaveBeenCalledWith('anthropic');
          expect(mockClearProviderKey).not.toHaveBeenCalledWith('gemini'); // nothing saved there
          expect(await keyPromptShown()).toBe(false);
        });

        it('M3: --reset names each key it clears, one line per saved key', async () => {
          mockGetProviderKey.mockImplementation((p: string) => (p === 'groq' || p === 'anthropic' ? 'already-stored' : null));
          const { log } = await import('@clack/prompts');
          await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--reset']);
          const lines = vi.mocked(log.info).mock.calls.map((c) => String(c[0]));
          expect(lines).toContain('Cleared the saved Anthropic key.');
          expect(lines).toContain('Cleared the saved Groq key.');
          expect(lines.filter((l) => l.startsWith('Cleared the saved'))).toHaveLength(2);
        });

        it('M3: --reset with nothing saved prints no "Cleared" line', async () => {
          const { log } = await import('@clack/prompts');
          await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--reset']);
          expect(vi.mocked(log.info).mock.calls.map((c) => String(c[0])).some((l) => l.startsWith('Cleared the saved'))).toBe(false);
        });

        it('M3: --reset also clears the saved provider choice, and says so', async () => {
          mockGetLlmPreference.mockReturnValue({ provider: 'openai' });
          const { log } = await import('@clack/prompts');
          await makeProgram().parseAsync(['node', 'align', '--local', '--reset']);
          expect(mockClearLlmPreference).toHaveBeenCalled();
          expect(vi.mocked(log.info).mock.calls.map((c) => String(c[0]))).toContain('Cleared your saved AI provider choice (openai).');
        });

        it('M3: a plain run leaves the saved provider choice alone', async () => {
          mockGetLlmPreference.mockReturnValue({ provider: 'openai' });
          await makeProgram().parseAsync(['node', 'align', '--local']);
          expect(mockClearLlmPreference).not.toHaveBeenCalled();
        });

        it('--reset re-arms the first-ask offer that "Not now" turned off', async () => {
          await makeProgram().parseAsync(['node', 'align', '--local', '--reset']);
          expect(mockSetAskKeyOfferDismissed).toHaveBeenCalledWith(false);
        });

        it('a plain run (no --reset) clears nothing', async () => {
          mockGetProviderKey.mockImplementation((p: string) => (p === 'groq' ? 'already-stored' : null));
          await makeProgram().parseAsync(['node', 'align', '--env', 'prod']);
          expect(mockClearProviderKey).not.toHaveBeenCalled();
          expect(mockSetAskKeyOfferDismissed).not.toHaveBeenCalled();
        });

        it('--reset --approve clears stored keys even when a DIFFERENT provider is configured via env', async () => {
          vi.stubEnv('ANTHROPIC_API_KEY', 'already-set-and-unrelated');
          mockGetProviderKey.mockImplementation((p: string) => (p === 'groq' ? 'already-stored' : null));

          await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--reset', '--approve']);

          expect(mockClearProviderKey).toHaveBeenCalledWith('groq');
        });

        // Copilot review, PR #323: the local path is non-interactive under --approve (no TTY),
        // so the clear must not depend on reaching any prompt.
        it('--local --reset --approve ALSO clears stored keys, not only the cloud path', async () => {
          Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
          Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
          mockGetProviderKey.mockImplementation((p: string) => (p === 'groq' ? 'already-stored' : null));

          await makeProgram().parseAsync(['node', 'align', '--local', '--reset', '--approve']);

          expect(mockClearProviderKey).toHaveBeenCalledWith('groq');
        });

        // Copilot review, PR #323: clearing touches the STORED value only. A key the user
        // exported in their shell is theirs, whether or not it happens to equal the stored one.
        it('--reset does NOT delete a real exported key that differs from the stale stored one', async () => {
          vi.stubEnv('GROQ_API_KEY', 'gsk_the_real_one_i_just_exported');
          mockGetProviderKey.mockImplementation((p: string) => (p === 'groq' ? 'gsk_stale_stored' : null));

          await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--reset', '--approve']);

          expect(process.env['GROQ_API_KEY']).toBe('gsk_the_real_one_i_just_exported');
        });

        it('--reset does not delete a real exported key even when it happens to equal the stale stored one', async () => {
          vi.stubEnv('GROQ_API_KEY', 'gsk_same_value_coincidentally');
          mockGetProviderKey.mockImplementation((p: string) => (p === 'groq' ? 'gsk_same_value_coincidentally' : null));

          await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--reset']);

          expect(process.env['GROQ_API_KEY']).toBe('gsk_same_value_coincidentally');
          expect(mockClearProviderKey).toHaveBeenCalledWith('groq'); // the STORED value is still cleared
        });
      });
    });
  });

  /**
   * setup_started and setup_completed had no emitter, so the PostHog funnel read
   * setup_completed = 0 for a launch week in which two installs finished the wizard. Both
   * stages are emitted from runSetup's shared body, so bare `align` (which calls
   * runSetup - see bare-align.test.ts) and `align setup` count identically.
   *
   * In local mode consent is asked MID-wizard (value before questions), so each
   * mode branch OFFERS setup_started at its top and again once a send is possible (after
   * consent, after login); the funnel object sends once per identity, at the first offer
   * the emitter reports as sent (setup-funnel.test.ts pins that rule). These tests pin that
   * the checkpoints exist, sit on the right side of consent and login, and carry the env of
   * the mode actually being set up - a `--local` run on a machine holding a cloud token must
   * never report a cloud setup_started (fresh-context review on #279).
   *
   * The suite's default config fake returns one mode-less env for every name, which cannot
   * tell a local offer from a cloud one, so this block installs a mode-aware store: `local`
   * becomes local-embedded once initLocalMode has run (as the real store does), and the
   * cloud token can be flipped mid-run to prove the post-login offer re-reads the env.
   */
  describe('funnel stages', () => {
    const realStdinIsTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    const realStdoutIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    const state = { cloudToken: 'tok' as string | null, localInitialised: false, consent: undefined as 'granted' | 'declined' | undefined };
    const modeAwareStore = () => ({
      getEnvironment: vi.fn((name: string) =>
        name === 'local'
          ? { gatewayUrl: 'http://localhost:8080', authToken: null, tenantId: null, mode: state.localInitialised ? 'local-embedded' : 'demo' }
          : { gatewayUrl: 'http://localhost', authToken: state.cloudToken, tenantId: 't1', mode: 'auth' }),
      getDefaultEnv: vi.fn().mockReturnValue('prod'),
      hasTeamDestination: vi.fn().mockReturnValue(false),
      listTeamDestinationNames: vi.fn().mockReturnValue([]),
      setAuthToken: vi.fn(),
      setTenantId: vi.fn(),
      getConnectorToken: mockGetConnectorToken,
      setConnectorToken: mockSetConnectorToken,
      getConnectorFields: mockGetConnectorFields,
    isConnected: (e: string, id: string) => Boolean(mockGetConnectorFields(e, id)?.['token']),
    tokenStoreStatus: () => ({ store: 'file', label: 'the config file', reason: null, forced: true }),
      saveConnectorFields: mockSaveConnectorFields,
      forgetConnector: mockForgetConnector,
      // L4: the scope choice and the one-time team-scope disclosure. Nothing chosen and nothing told by default, like every other store field here.
      getConnectorScope: vi.fn().mockReturnValue(null), setConnectorScope: vi.fn(), clearConnectorScope: vi.fn(),
      isTeamScopeDisclosed: vi.fn().mockReturnValue(false), markTeamScopeDisclosed: vi.fn(), clearTeamScopeDisclosed: vi.fn(),
      getConnectorCloudId: vi.fn().mockReturnValue(null),
      setConnectorCloudId: vi.fn(),
      getConnectorSiteBase: vi.fn().mockReturnValue(null),
      setConnectorSiteBase: vi.fn(),
      getTelemetryConsent: vi.fn(() => state.consent),
      getTelemetryNoticeShownAt: () => undefined,
      setTelemetryConsent: vi.fn((v: 'granted' | 'declined') => { state.consent = v; }),
      getAdrPatterns: () => [],
    });

    beforeEach(async () => {
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      mockRecordFunnelStage.mockReset().mockResolvedValue(false);
      state.cloudToken = 'tok';
      state.localInitialised = false;
      state.consent = undefined;
      mockInitLocalMode.mockImplementation(async () => { state.localInitialised = true; return { dbPath: '/tmp/local.db' }; });
      const { createConfigStore } = await import('../lib/config.js');
      vi.mocked(createConfigStore).mockImplementation(() => modeAwareStore() as unknown as ReturnType<typeof createConfigStore>);
    });
    afterEach(async () => {
      if (realStdinIsTTY) Object.defineProperty(process.stdin, 'isTTY', realStdinIsTTY);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
      if (realStdoutIsTTY) Object.defineProperty(process.stdout, 'isTTY', realStdoutIsTTY);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
      // mockReset restores the vi.mock factory implementations the rest of the file relies on.
      const { createConfigStore } = await import('../lib/config.js');
      vi.mocked(createConfigStore).mockReset();
      mockInitLocalMode.mockReset().mockResolvedValue({ dbPath: '/tmp/local.db' });
    });

    type Env = { mode?: string; authToken?: string | null };
    const stageCalls = (stage: string) =>
      mockRecordFunnelStage.mock.calls
        .map((c, i) => ({ env: c[0] as Env, command: c[2] as string, order: mockRecordFunnelStage.mock.invocationCallOrder[i]! }))
        .filter((_, i) => mockRecordFunnelStage.mock.calls[i]![1] === stage);
    it('cloud (--approve, already logged in): setup_started once at the start, setup_completed once after the outro', async () => {
      mockRecordFunnelStage.mockResolvedValue(true);
      const { outro } = await import('@clack/prompts');

      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);

      const started = stageCalls('setup_started');
      const completed = stageCalls('setup_completed');
      expect(started).toHaveLength(1);
      expect(completed).toHaveLength(1);
      expect(started[0]!.env.mode).toBe('auth');
      expect(started[0]!.command).toBe('setup');
      expect(completed[0]!.env.mode).toBe('auth');
      expect(completed[0]!.command).toBe('setup');
      expect(started[0]!.order).toBeLessThan(completed[0]!.order);
      // Telemetry never delays what the user is waiting for: the outro is printed first.
      expect(vi.mocked(outro).mock.invocationCallOrder[0]!).toBeLessThan(completed[0]!.order);
    });

    it('--local: every setup_started offer carries the LOCAL env, even with a cloud token stored; offers follow local init', async () => {
      // state.cloudToken is 'tok': the machine is logged in. The emitter stays "unsent"
      // (mock default false), so every offer the wizard makes is visible here.
      await makeProgram().parseAsync(['node', 'align', '--local']);

      const initAt = mockInitLocalMode.mock.invocationCallOrder[0]!;
      const started = stageCalls('setup_started');
      expect(started.length).toBeGreaterThan(0);
      expect(started.every((c) => c.env.mode === 'local-embedded')).toBe(true);
      expect(started.filter((c) => c.order > initAt).length).toBeGreaterThan(0);
      const completed = stageCalls('setup_completed');
      expect(completed).toHaveLength(1);
      expect(completed[0]!.env.mode).toBe('local-embedded');
    });

    // C6: local telemetry is opt-out, disclosed by the one-time notice before the first send
    // (cli.ts's preAction), so the wizard no longer asks. On a TTY - where it used to ask - the
    // question is gone, the stored decision is untouched, and the wizard still completes.
    it('--local on a TTY: no consent question is asked and no decision is stored', async () => {
      await makeProgram().parseAsync(['node', 'align', '--local']);

      const asked = mockConfirm.mock.calls.some((c) => /Help improve Align|telemetry|usage/i.test(String((c[0] as { message?: string })?.message)));
      expect(asked).toBe(false);
      expect(state.consent).toBeUndefined();
      expect(stageCalls('setup_completed')).toHaveLength(1);
    });

    // An existing install whose user said No to the pre-C6 prompt keeps that answer; the
    // wizard still OFFERS setup_completed after the outro, and the emitter decides (beacon
    // tier, usage-telemetry-funnel.test.ts).
    it('--local with an existing decline on disk: setup_completed is still offered after the outro', async () => {
      state.consent = 'declined';
      const { outro } = await import('@clack/prompts');

      await makeProgram().parseAsync(['node', 'align', '--local']);

      expect(state.consent).toBe('declined');
      const completed = stageCalls('setup_completed');
      expect(completed).toHaveLength(1);
      expect(completed[0]!.command).toBe('setup');
      expect(completed[0]!.env.mode).toBe('local-embedded');
      expect(vi.mocked(outro).mock.invocationCallOrder[0]!).toBeLessThan(completed[0]!.order);
    });

    // Copilot on #279 (second pass): a STALE stored token passes the emitter's token check,
    // so an offer made before auth is verified sends a request the gateway 401s, reports it
    // as sent (a send is a send - the once-mark trade), and suppresses the post-login offer
    // that would have landed. So cloud setup offers only once the token is proven: after a
    // successful whoami, or after inline login stores a fresh one.
    it('cloud with inline login: setup_started is never offered with the stale token; once after login, against the env as it is NOW', async () => {
      state.cloudToken = 'stale';
      mockWhoami.mockRejectedValueOnce(new Error('401'));
      mockConfirm.mockResolvedValueOnce(true); // "Log in to Align now?"
      mockLoginInteractive.mockImplementationOnce(async () => { state.cloudToken = 'fresh'; return true; });

      await makeProgram().parseAsync(['node', 'align', '--env', 'prod']);

      const loginAt = mockLoginInteractive.mock.invocationCallOrder[0]!;
      const started = stageCalls('setup_started');
      expect(started.filter((c) => c.env.authToken === 'stale')).toHaveLength(0);
      expect(started.filter((c) => c.order < loginAt)).toHaveLength(0);
      const afterLogin = started.filter((c) => c.order > loginAt);
      expect(afterLogin).toHaveLength(1);
      expect(afterLogin[0]!.env.authToken).toBe('fresh');
      const completed = stageCalls('setup_completed');
      expect(completed).toHaveLength(1);
      expect(completed[0]!.env.authToken).toBe('fresh');
    });

    it('cloud, already logged in: setup_started is offered only after whoami confirms the token', async () => {
      // Asserted from INSIDE the in-flight whoami, after yielding a macrotask: an offer made
      // "before auth" lands in a microtask, so comparing call orders alone would pass on
      // timing rather than on the property.
      let offersDuringWhoami = -1;
      mockWhoami.mockImplementationOnce(async () => {
        await new Promise((r) => setImmediate(r));
        offersDuringWhoami = stageCalls('setup_started').length;
        return { user: { email: 'test@test.com' }, tenant: { name: 'Test Org' } };
      });

      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);

      expect(offersDuringWhoami).toBe(0);
      expect(stageCalls('setup_started')).toHaveLength(1);
    });

    it('a fresh install: setup_started offered after local init, setup_completed against the local env', async () => {
      state.cloudToken = null;

      await makeProgram().parseAsync(['node', 'align']);

      expect(mockInitLocalMode).toHaveBeenCalled();
      const initAt = mockInitLocalMode.mock.invocationCallOrder[0]!;
      const started = stageCalls('setup_started');
      expect(started.filter((c) => c.order > initAt && c.env.mode === 'local-embedded').length).toBeGreaterThan(0);
      const completed = stageCalls('setup_completed');
      expect(completed).toHaveLength(1);
      expect(completed[0]!.env.mode).toBe('local-embedded');
    });

    // C5: there is no upgrade-to-cloud step left in the solo wizard, so a fresh install has
    // exactly one identity (the anonymous one). The split-identity case from #279 now exists
    // only for a team user, who starts with a token.
    it('a fresh install never offers a stage against a cloud identity', async () => {
      state.cloudToken = null;

      await makeProgram().parseAsync(['node', 'align']);

      const offered = mockRecordFunnelStage.mock.calls.map((c) => c[0] as Env);
      expect(offered.length).toBeGreaterThan(0);
      expect(offered.every((e) => e.mode === 'local-embedded')).toBe(true);
    });

    it('cloud, already logged in: setup_started is offered only after whoami confirms the token', async () => {
      // Asserted from INSIDE the in-flight whoami, after yielding a macrotask: an offer made
      // "before auth" lands in a microtask, so comparing call orders alone would pass on
      // timing rather than on the property.
      let offersDuringWhoami = -1;
      mockWhoami.mockImplementationOnce(async () => {
        await new Promise((r) => setImmediate(r));
        offersDuringWhoami = stageCalls('setup_started').length;
        return { user: { email: 'test@test.com' }, tenant: { name: 'Test Org' } };
      });

      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);

      expect(offersDuringWhoami).toBe(0);
      expect(stageCalls('setup_started')).toHaveLength(1);
    });
  });

  describe('--local names its own gaps at the end of setup', () => {
    it('names an unresolved-ref gap and the command that fills it in', async () => {
      mockLocalDb.getAllRefs.mockReturnValueOnce([{ decisionId: 'a', ref: 'APP-1', platform: 'jira' }]);
      await makeProgram().parseAsync(['node', 'align', '--local']);
      const { outro } = await import('@clack/prompts');
      const text = (outro as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
      expect(text).toContain("1 decision references Jira keys I can't read - align connect jira when you want it filled in.");
    });

    it('says nothing when the graph has no gap to name', async () => {
      mockLocalDb.getAllRefs.mockReturnValueOnce([]);
      await makeProgram().parseAsync(['node', 'align', '--local']);
      const { outro } = await import('@clack/prompts');
      const text = (outro as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
      expect(text).not.toMatch(/I can't read/);
    });

    it('says nothing once the connector is already connected', async () => {
      mockLocalDb.getAllRefs.mockReturnValueOnce([{ decisionId: 'a', ref: 'APP-1', platform: 'jira' }]);
      mockGetConnectorFields.mockImplementation((_env: string, id: string) => (id === 'jira' ? { token: 'x' } : null));
      await makeProgram().parseAsync(['node', 'align', '--local']);
      const { outro } = await import('@clack/prompts');
      const text = (outro as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
      expect(text).not.toMatch(/I can't read/);
    });
  });

  /**
   * After the wizard, the next step is in the agent. Every one of Claude Code,
   * Codex, Cursor, Gemini CLI and Copilot CLI makes first value a chat turn in the agent,
   * never a setup verb - so the outro's last line names the agent and the question, and
   * names no CLI verb. The "your agent is connected" line used to print only when a GLOBAL
   * config was written, so a Claude-Code-only user wired through the project .mcp.json
   * never saw it.
   */
  describe('the next step is in the agent', () => {
    // eslint-disable-next-line no-control-regex
    const ANSI = /\x1b\[[0-9;]*m/g;
    const CURSOR = { name: 'Cursor', configPath: '/h/.cursor/mcp.json', format: 'mcpServers' as const };
    const WITH_PROJECT_MCP = ['.claude/settings.json', 'CLAUDE.md', 'AGENTS.md', '.cursor/rules/align.mdc', '.mcp.json'];

    async function outroTail(n: number): Promise<string> {
      const { outro } = await import('@clack/prompts');
      const text = ((outro as ReturnType<typeof vi.fn>).mock.calls[0][0] as string).replace(ANSI, '');
      return text.trimEnd().split('\n').slice(-n).map((l) => l.replace(/^ {2}/, '')).join('\n');
    }
    async function infoLines(): Promise<string> {
      const { log } = await import('@clack/prompts');
      return (log.info as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => String(c[0]).replace(ANSI, '')).join('\n');
    }

    beforeEach(async () => {
      // Merge-conflict resolution note: writeMcpConfig now returns every
      // file it wrote (the module mock at the top of this file has no default), so the two
      // tests below that route through connectDetectedAgents -> writeMcpConfig need a real
      // array back, or the spread throws, the catch swallows it, and "wired" stays empty -
      // which reads as "no agent detected" instead of the agent this block is testing.
      const { writeMcpConfig } = await import('../lib/mcp-setup.js');
      vi.mocked(writeMcpConfig).mockReturnValue([CURSOR.configPath]);
    });

    afterEach(async () => {
      // clearAllMocks keeps implementations, so a detectEditors set here would leak.
      const { detectEditors } = await import('../lib/mcp-setup.js');
      vi.mocked(detectEditors).mockReturnValue([]);
    });

    it('--local, wired only through the project .mcp.json: says the agent is connected and names it', async () => {
      mockSetupAgentAlignment.mockReturnValueOnce(WITH_PROJECT_MCP);
      await makeProgram().parseAsync(['node', 'align', '--local', '--approve']);
      expect(await infoLines()).toContain('Your agent is connected: Claude Code.');
    });

    // Writing .mcp.json is not connecting an agent. With no coding agent on the machine the
    // wizard used to print a 17-line install list, then "Your agent is connected: Claude Code.", then
    // "Run align once a coding agent is installed." in the same run.
    describe('no coding agent on this machine', () => {
      async function fullOutro(): Promise<string> {
        const { outro } = await import('@clack/prompts');
        return ((outro as ReturnType<typeof vi.fn>).mock.calls[0][0] as string).replace(ANSI, '');
      }
      afterEach(() => { mockClaudePresent.mockReturnValue(true); mockPickAgent.mockResolvedValue('claude-code'); });

      it('no agent: never says connected, says once that none was found, and keeps the next step', async () => {
        mockClaudePresent.mockReturnValue(false);
        mockPickAgent.mockResolvedValue(null);
        mockSetupAgentAlignment.mockReturnValueOnce(WITH_PROJECT_MCP);
        mockLocalDb.listDecisions.mockReturnValue([{ id: '1', title: 'switch to postgres' }]);
        mockLocalDb.getStats = () => ({ decisions: 1 });
        await makeProgram().parseAsync(['node', 'align', '--local', '--approve']);
        const out = await fullOutro();
        expect(await infoLines()).not.toContain('Your agent is connected');
        expect(out).not.toMatch(/Open Claude Code/);
        expect(out).not.toContain('once a coding agent is installed');
        expect(out.match(/No coding agent was found/g)).toHaveLength(1);
        expect(out).toContain('Graph: /tmp/local.db');
        expect(out).toContain('open it in this repo and try:\n    1. why did we switch to postgres?');
      });

      it('an agent exists: says connected and names it (the two outputs differ)', async () => {
        mockClaudePresent.mockReturnValue(true);
        mockSetupAgentAlignment.mockReturnValueOnce(WITH_PROJECT_MCP);
        mockLocalDb.listDecisions.mockReturnValue([{ id: '1', title: 'switch to postgres' }]);
        await makeProgram().parseAsync(['node', 'align', '--local', '--approve']);
        expect(await infoLines()).toContain('Your agent is connected: Claude Code.');
        expect(await fullOutro()).not.toContain('No coding agent was found');
      });

      it('config present but the binary is not on PATH still counts as connected', async () => {
        // claudeCodeExists is the one place that decides; true here stands for "~/.claude.json exists".
        mockClaudePresent.mockReturnValue(true);
        mockPickAgent.mockResolvedValue(null);
        mockSetupAgentAlignment.mockReturnValueOnce(WITH_PROJECT_MCP);
        await makeProgram().parseAsync(['node', 'align', '--local', '--approve']);
        expect(await infoLines()).toContain('Your agent is connected: Claude Code.');
        expect(await fullOutro()).not.toContain('once a coding agent is installed');
      });
    });

    // align-cli#764 item 5. The committed .mcp.json starts a bare `align`, which Windows cannot spawn,
    // and Claude Code ranks that file above the user's own entry. "Connected" was false there.
    describe('on Windows, Claude Code wired only through the committed .mcp.json', () => {
      const FIX = 'claude mcp add --scope local align -- cmd /c align mcp --env local';
      let leave: () => void;
      beforeEach(() => { leave = inRepoWithCommittedMcpJson(); });
      afterEach(() => { leave(); restorePlatform(); });

      it("a teammate's committed file this run did not write: Claude Code is not called connected, by either line", async () => {
        setPlatform('win32');
        const { detectEditors, writeMcpConfig } = await import('../lib/mcp-setup.js');
        const { log } = await import('@clack/prompts');
        vi.mocked(log.success).mockClear();
        vi.mocked(detectEditors).mockReturnValue([{ name: 'Claude Code', configPath: '/h/.claude.json', format: 'mcpServers' }]);
        vi.mocked(writeMcpConfig).mockReturnValue(['/h/.claude.json']);
        mockSetupAgentAlignment.mockReturnValueOnce(['CLAUDE.md']);
        await makeProgram().parseAsync(['node', 'align', '--local', '--approve']);
        const info = await infoLines();
        const success = vi.mocked(log.success).mock.calls.map((c) => String(c[0])).join('\n');
        expect(info).not.toMatch(/Your agent is connected:.*Claude Code/);
        expect(success).toContain('Claude Code: align added to your user config');
        expect(success).not.toContain('Claude Code: align MCP connected');
        // Said once: the per-agent step leaves the command to the summary.
        expect(info.split(FIX)).toHaveLength(2);
      });

      it('--repo-only: does not say Claude Code is connected, and gives the command that is', async () => {
        setPlatform('win32');
        mockSetupAgentAlignment.mockReturnValueOnce(WITH_PROJECT_MCP);
        await makeProgram().parseAsync(['node', 'align', '--local', '--repo-only', '--approve']);
        const info = await infoLines();
        expect(info).not.toContain('Your agent is connected: Claude Code.');
        expect(info).toContain(FIX);
      });

      it('still names an agent connected through its own config, and still warns about Claude Code', async () => {
        setPlatform('win32');
        const { detectEditors } = await import('../lib/mcp-setup.js');
        vi.mocked(detectEditors).mockReturnValue([CURSOR]);
        mockSetupAgentAlignment.mockReturnValueOnce(WITH_PROJECT_MCP);
        await makeProgram().parseAsync(['node', 'align', '--local', '--approve']);
        const info = await infoLines();
        expect(info).toContain('Your agent is connected: Cursor.');
        expect(info).toContain(FIX);
      });

      it('the same flags on Linux say connected and print no Windows command', async () => {
        setPlatform('linux');
        mockSetupAgentAlignment.mockReturnValueOnce(WITH_PROJECT_MCP);
        await makeProgram().parseAsync(['node', 'align', '--local', '--repo-only', '--approve']);
        const info = await infoLines();
        expect(info).toContain('Your agent is connected: Claude Code.');
        expect(info).not.toContain('claude mcp add');
      });
    });

    it('--local, nothing wired at all: does not claim a connection', async () => {
      mockSetupAgentAlignment.mockReturnValueOnce(['CLAUDE.md']);
      await makeProgram().parseAsync(['node', 'align', '--local', '--approve']);
      expect(await infoLines()).not.toContain('Your agent is connected');
    });

    it('--local outro ends on three starter prompts built from the decision git import found, with no CLI verb', async () => {
      mockSetupAgentAlignment.mockReturnValueOnce(WITH_PROJECT_MCP);
      mockLocalDb.listDecisions.mockReturnValue([{ id: '1', title: 'switch to postgres' }]);
      mockLocalDb.getStats = () => ({ decisions: 1 });
      await makeProgram().parseAsync(['node', 'align', '--local', '--approve']);
      const tail = await outroTail(4);
      expect(tail).toBe([
        'Open Claude Code in this repo, or run align to use Align\'s own agent, then try:',
        '  1. why did we switch to postgres?',
        '  2. what was decided about src/db.ts?',
        '  3. Plan a change that reverses "switch to postgres". Check it with Align before writing anything.',
      ].join('\n'));
      // Bare `align` (run it to open the agent) is not a verb; "align to" must not count as one.
      expect(tail).not.toMatch(/\balign\s+(?!to\b)[a-z-]+/);
    });

    it('--local outro on an empty graph hands over no prompt about a graph that has nothing in it', async () => {
      mockSetupAgentAlignment.mockReturnValueOnce(WITH_PROJECT_MCP);
      mockLocalDb.getStats = () => ({ decisions: 0 });
      await makeProgram().parseAsync(['node', 'align', '--local', '--approve']);
      const { outro } = await import('@clack/prompts');
      const text = ((outro as ReturnType<typeof vi.fn>).mock.calls[0][0] as string).replace(ANSI, '');
      expect(text).toContain('Your graph is empty');
      expect(text).not.toMatch(/try:|ask:|Ask it:/);
    });

    it('--local outro names the first decision the DOCS found when git history held none', async () => {
      const { getCommitHistoryDetailed } = await import('../lib/git.js');
      (getCommitHistoryDetailed as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ commits: [], scanned: 0, rejectedByRationale: 0 });
      const { fetchDocsItems } = await import('../lib/fetchers/docs.js');
      vi.mocked(fetchDocsItems).mockResolvedValueOnce({
        items: [{ source_url: 'git://o/r/docs/adr/0001.md', title: 'adopt trunk-based development', raw_text: 'ADR', type: 'doc' }],
        report: { scanned: 1, skips: [] },
      } as never);
      mockSetupAgentAlignment.mockReturnValueOnce(WITH_PROJECT_MCP);
      mockLocalDb.listDecisions.mockReturnValue([{ id: '1', title: 'adopt trunk-based development' }]);
      mockLocalDb.getStats = () => ({ decisions: 1 });
      await makeProgram().parseAsync(['node', 'align', '--local', '--approve']);
      expect(await outroTail(3)).toContain('  1. why did we adopt trunk-based development?');
    });

    // An agent chosen but not wired through the project config still gets the graph: align
    // injects the MCP entry when it opens the agent (launch adapters), so "run align" is the step.
    it('--local outro with an agent chosen but not wired: running align opens it with the graph', async () => {
      mockSetupAgentAlignment.mockReturnValueOnce(['CLAUDE.md']);
      mockLocalDb.listDecisions.mockReturnValue([{ id: '1', title: 'switch to postgres' }]);
      mockLocalDb.getStats = () => ({ decisions: 1 });
      await makeProgram().parseAsync(['node', 'align', '--local', '--approve']);
      const tail = await outroTail(4);
      expect(tail.split('\n')[0]).toBe('Open Claude Code in this repo, or run align to use Align\'s own agent, then try:');
      expect(tail).not.toMatch(/align mcp/);
    });

    it('cloud outro ends on the wired agent and the first decision in the graph, with no CLI verb', async () => {
      const { detectEditors } = await import('../lib/mcp-setup.js');
      vi.mocked(detectEditors).mockReturnValue([CURSOR]);
      mockListDecisions.mockResolvedValue([{ id: 'd1', title: 'switch to postgres', summary: '', platform: 'git' }]);
      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
      const tail = await outroTail(4);
      expect(tail).toBe([
        'Open Cursor in this repo and try:',
        '  1. why did we switch to postgres?',
        '  2. what was decided about src/db.ts?',
        '  3. Plan a change that reverses "switch to postgres". Check it with Align before writing anything.',
      ].join('\n'));
      expect(tail).not.toMatch(/\balign\s+[a-z-]+/);
      expect(await infoLines()).toContain('Your agent is connected: Cursor.');
    });

    // The project .mcp.json reads as "Claude Code" whatever the user runs: with several wired,
    // the agent the user chose leads, and with no choice the line names none.
    it('cloud, several agents wired: the agent the user chose leads', async () => {
      const { detectEditors } = await import('../lib/mcp-setup.js');
      vi.mocked(detectEditors).mockReturnValue([CURSOR]);
      mockSetupAgentAlignment.mockReturnValueOnce(WITH_PROJECT_MCP);
      mockGetAgent.mockReturnValue('cursor');
      mockListDecisions.mockResolvedValue([{ id: 'd1', title: 'switch to postgres', summary: '', platform: 'git' }]);
      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
      expect((await outroTail(4)).split('\n')[0]).toBe('Open Cursor in this repo and try:');
      expect(await infoLines()).toContain('Your agent is connected: Claude Code, Cursor.');
    });

    it('cloud, several agents wired and none chosen: names no agent rather than guessing', async () => {
      const { detectEditors } = await import('../lib/mcp-setup.js');
      vi.mocked(detectEditors).mockReturnValue([CURSOR]);
      mockSetupAgentAlignment.mockReturnValueOnce(WITH_PROJECT_MCP);
      mockListDecisions.mockResolvedValue([{ id: 'd1', title: 'switch to postgres', summary: '', platform: 'git' }]);
      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
      expect((await outroTail(4)).split('\n')[0]).toBe('Open your coding agent in this repo and try:');
    });
  });

  it('completes setup without calling startCliOAuth when no connectors are selected', async () => {
    mockMultiselect.mockResolvedValue([]);
    await expect(
      makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']),
    ).resolves.not.toThrow();
    expect(mockStartCliOAuth).not.toHaveBeenCalled();
  });

  // The cloud route is team-only (the gateway no longer creates personal tenants), so a
  // "want your whole team? accept a team invite" upsell is addressed to someone already on one.
  it('cloud outro pitches no team upgrade to a user who is already on a team', async () => {
    mockMultiselect.mockResolvedValue([]);
    await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
    const { outro } = await import('@clack/prompts');
    const text = (outro as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(text).not.toContain('app.align.tech/pricing');
    expect(text).not.toMatch(/Upgrade by accepting a team invite/);
  });

  describe('PATH check', () => {
    it('warns with install command when align is not on PATH', async () => {
      mockExeca.mockRejectedValueOnce(new Error('not found'));
      const { log } = await import('@clack/prompts');
      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('npm install -g @aligndottech/cli'));
    });

    it('does not warn about PATH when align is found', async () => {
      mockExeca.mockResolvedValueOnce({ stdout: '/usr/local/bin/align' });
      const { log } = await import('@clack/prompts');
      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
      const warnCalls = (log.warn as ReturnType<typeof vi.fn>).mock.calls as string[][];
      expect(warnCalls.every(c => !String(c[0]).includes('npm install -g'))).toBe(true);
    });
  });

  describe('OAuth browser flow for connectors', () => {
    it('uses waitForCallback for GitHub instead of prompting for a token', async () => {
      mockMultiselect.mockResolvedValueOnce(['github']);
      mockWaitForCallback.mockResolvedValueOnce({
        data: { connector: 'github', credentials: { access_token: 'ghu_oauth_token' } },
        port: 7654,
      });
      const { password } = await import('@clack/prompts');
      await makeProgram().parseAsync(['node', 'align', '--env', 'prod']);
      expect(mockWaitForCallback).toHaveBeenCalled();
      expect(password).not.toHaveBeenCalled();
    });

    it('passes OAuth access_token to the GitHub fetcher', async () => {
      mockMultiselect.mockResolvedValueOnce(['github']);
      mockWaitForCallback.mockResolvedValueOnce({
        data: { connector: 'github', credentials: { access_token: 'ghu_from_oauth' } },
        port: 7654,
      });
      const { fetchGitHubItems } = await import('../lib/fetchers/github.js');
      await makeProgram().parseAsync(['node', 'align', '--env', 'prod']);
      expect(fetchGitHubItems).toHaveBeenCalledWith(expect.objectContaining({ token: 'ghu_from_oauth' }));
    });

    it('caches the OAuth token and skips browser flow on repeat run', async () => {
      mockMultiselect.mockResolvedValue(['github']);
      mockGetConnectorToken.mockReturnValueOnce('ghu_cached_token');
      await makeProgram().parseAsync(['node', 'align', '--env', 'prod']);
      expect(mockWaitForCallback).not.toHaveBeenCalled();
      const { fetchGitHubItems } = await import('../lib/fetchers/github.js');
      expect(fetchGitHubItems).toHaveBeenCalledWith(expect.objectContaining({ token: 'ghu_cached_token' }));
    });

    it('saves the OAuth token to config after successful OAuth', async () => {
      mockMultiselect.mockResolvedValueOnce(['github']);
      mockWaitForCallback.mockResolvedValueOnce({
        data: { connector: 'github', credentials: { access_token: 'ghu_new_token' } },
        port: 7654,
      });
      await makeProgram().parseAsync(['node', 'align', '--env', 'prod']);
      expect(mockSetConnectorToken).toHaveBeenCalledWith('prod', 'github-personal', 'ghu_new_token');
    });

    it('enables both Jira and Confluence from a single Atlassian consent (sibling payload)', async () => {
      mockMultiselect.mockResolvedValueOnce(['jira', 'confluence']);
      mockWaitForCallback.mockResolvedValueOnce({
        data: {
          // Read-only personal tier: the gateway resolves the jira-personal alias
          // and returns the confluence-personal sibling from the single consent.
          connector: 'jira-personal',
          credentials: { access_token: 'atl_token', site_id: 'cloud-1', base: 'https://x.atlassian.net' },
          siblingConnector: 'confluence-personal',
          siblingCredentials: { access_token: 'atl_token', site_id: 'cloud-1', base: 'https://x.atlassian.net' },
        },
        port: 7654,
      });
      // Once the sibling token is persisted, confluence's own iteration finds it cached
      mockGetConnectorToken.mockImplementation((_env: string, key: string) =>
        key === 'confluence-personal' ? 'atl_token' : null,
      );
      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
      expect(mockSetConnectorToken).toHaveBeenCalledWith('prod', 'jira-personal', 'atl_token');
      expect(mockSetConnectorToken).toHaveBeenCalledWith('prod', 'confluence-personal', 'atl_token');
      // Only ONE browser OAuth flow despite two Atlassian connectors selected
      expect(mockWaitForCallback).toHaveBeenCalledTimes(1);
    });

    it('on reconnect, a shared Atlassian sibling reuses the token (one OAuth, not two)', async () => {
      mockMultiselect.mockResolvedValueOnce(['jira', 'confluence']);
      // Both start with cached tokens, so they are "ready" and get fetched...
      mockGetConnectorToken.mockImplementation((_env: string, key: string) =>
        key === 'jira-personal' || key === 'confluence-personal' ? 'atl_stale' : null,
      );
      // ...but the initial fetch reports the token expired -> the reconnect path.
      const { fetchJiraItems } = await import('../lib/fetchers/jira.js');
      const { fetchConfluenceItems } = await import('../lib/fetchers/confluence.js');
      vi.mocked(fetchJiraItems).mockRejectedValueOnce(new AuthExpiredError('Jira'));
      vi.mocked(fetchConfluenceItems).mockRejectedValueOnce(new AuthExpiredError('Confluence'));
      // A single reconnect consent returns BOTH connectors' creds (shared Atlassian app).
      mockConfirm.mockResolvedValue(true);
      mockWaitForCallback.mockResolvedValue({
        data: {
          connector: 'jira-personal',
          credentials: { access_token: 'atl_fresh', site_id: 'c1', base: 'https://x.atlassian.net' },
          siblingConnector: 'confluence-personal',
          siblingCredentials: { access_token: 'atl_fresh', site_id: 'c1', base: 'https://x.atlassian.net' },
        },
        port: 7654,
      });

      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);

      // The sibling reconnected by the shared app must NOT open a second browser flow.
      expect(mockWaitForCallback).toHaveBeenCalledTimes(1);
      // ...and the reconnect prompt names Atlassian (one consent = Jira + Confluence).
      expect(mockConfirm).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('Atlassian (Jira & Confluence)') }),
      );
    });

    it('still reuses the Atlassian sibling under --reset (one consent, no second sign-in)', async () => {
      // --reset must ignore STALE prior-run tokens but NOT force a second
      // Atlassian sign-in for a sibling connected moments ago this run.
      mockMultiselect.mockResolvedValueOnce(['jira', 'confluence']);
      mockWaitForCallback.mockResolvedValueOnce({
        data: {
          connector: 'jira-personal',
          credentials: { access_token: 'atl_token', site_id: 'cloud-1', base: 'https://x.atlassian.net' },
          siblingConnector: 'confluence-personal',
          siblingCredentials: { access_token: 'atl_token', site_id: 'cloud-1', base: 'https://x.atlassian.net' },
        },
        port: 7654,
      });
      mockGetConnectorToken.mockImplementation((_env: string, key: string) =>
        key === 'confluence-personal' ? 'atl_token' : null,
      );
      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--reset', '--approve']);
      expect(mockWaitForCallback).toHaveBeenCalledTimes(1);
    });
  });

  describe('connector import ordering', () => {
    it('collects all OAuth consents before fetching any connector data (consents back-to-back)', async () => {
      mockMultiselect.mockResolvedValueOnce(['github', 'slack']);
      mockWaitForCallback.mockResolvedValue({ data: { connector: 'x', credentials: { access_token: 'tok' } }, port: 7654 });
      const { fetchGitHubItems } = await import('../lib/fetchers/github.js');
      const { fetchSlackItems } = await import('../lib/fetchers/slack.js');
      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
      expect(mockWaitForCallback).toHaveBeenCalledTimes(2);
      const lastConsent = Math.max(...mockWaitForCallback.mock.invocationCallOrder);
      const fetchOrders = [
        ...(fetchGitHubItems as ReturnType<typeof vi.fn>).mock.invocationCallOrder,
        ...(fetchSlackItems as ReturnType<typeof vi.fn>).mock.invocationCallOrder,
      ];
      expect(fetchOrders.length).toBeGreaterThan(0);
      // Every consent finishes before any data fetch starts
      expect(lastConsent).toBeLessThan(Math.min(...fetchOrders));
    });

    it('fetches selected connectors concurrently, not one after another', async () => {
      mockMultiselect.mockResolvedValueOnce(['github', 'slack']);
      mockWaitForCallback.mockResolvedValue({ data: { connector: 'x', credentials: { access_token: 'tok' } }, port: 7654 });

      const { fetchGitHubItems } = await import('../lib/fetchers/github.js');
      const { fetchSlackItems } = await import('../lib/fetchers/slack.js');
      const order: string[] = [];
      // GitHub fetch is slow; if fetches run concurrently, Slack starts before
      // GitHub finishes. If they run sequentially, Slack only starts after
      // GitHub has fully resolved.
      (fetchGitHubItems as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        order.push('gh-start');
        await new Promise((r) => setTimeout(r, 15));
        order.push('gh-end');
        return { items: [], report: { scanned: 0, skips: [] } };
      });
      (fetchSlackItems as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        order.push('slack-start');
        return { items: [], report: { scanned: 0, skips: [] } };
      });

      try {
        await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
        expect(order).toContain('slack-start');
        expect(order).toContain('gh-end');
        expect(order.indexOf('slack-start')).toBeLessThan(order.indexOf('gh-end'));
      } finally {
        (fetchGitHubItems as ReturnType<typeof vi.fn>).mockResolvedValue({ items: [], report: { scanned: 0, skips: [] } });
        (fetchSlackItems as ReturnType<typeof vi.fn>).mockResolvedValue({ items: [], report: { scanned: 0, skips: [] } });
      }
    });

    it('imports all connected sources via the parallel import path', async () => {
      mockMultiselect.mockResolvedValueOnce(['github', 'linear']);
      mockWaitForCallback.mockResolvedValue({ data: { connector: 'x', credentials: { access_token: 'tok' } }, port: 7654 });
      // Set fetcher returns explicitly - other tests mutate these module mocks.
      const { fetchGitHubItems } = await import('../lib/fetchers/github.js');
      const { fetchLinearItems } = await import('../lib/fetchers/linear.js');
      (fetchGitHubItems as ReturnType<typeof vi.fn>).mockResolvedValue({
        items: [{ source_url: 'https://github.com/org/repo/pull/1', title: 'PR', raw_text: 'x', type: 'pull_request' }],
        report: { scanned: 1, skips: [] },
      });
      (fetchLinearItems as ReturnType<typeof vi.fn>).mockResolvedValue({
        items: [{ source_url: 'https://linear.app/team/issue/ISS-1', title: 'Issue', raw_text: 'x', type: 'issue' }],
        report: { scanned: 1, skips: [] },
      });
      const { log } = await import('@clack/prompts');
      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
      // The parallel import phase announces itself...
      expect((log.step as ReturnType<typeof vi.fn>).mock.calls.some((c) => /parallel/i.test(String(c[0])))).toBe(true);
      // ...and every connected source is ingested (github + linear items both sent).
      const ingestedUrls = mockIngestBatch.mock.calls.flatMap(
        (c) => (c[0] as Array<{ source_url: string }>).map((i) => i.source_url),
      );
      expect(ingestedUrls.some((u) => u.includes('github'))).toBe(true);
      expect(ingestedUrls.some((u) => u.includes('linear'))).toBe(true);
    });
  });

  describe('token-paste connectors auto-open browser', () => {
    it('uses browser OAuth for Linear (read-only), not an API-key paste', async () => {
      // Linear moved from API-key paste to oauthKey:'linear-personal': it should
      // start the CLI OAuth flow, not open the settings/API token page.
      const open = (await import('open')).default;
      mockMultiselect.mockResolvedValueOnce(['linear']);
      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
      // OAuth path runs the browser callback flow; paste path would instead open
      // the settings/API token page.
      expect(mockWaitForCallback).toHaveBeenCalled();
      // Any linear.app settings page, not one literal URL: a negative pinned to the
      // exact old string goes vacuous the moment the paste URL changes.
      const settingsOpens = (open as ReturnType<typeof vi.fn>).mock.calls
        .map((c) => String(c[0]))
        .filter((u) => u.includes('linear.app/settings'));
      expect(settingsOpens).toEqual([]);
    });

    it('uses browser OAuth for Notion (read-only), not an integration-secret paste', async () => {
      // Notion moved from internal-integration-secret paste to
      // oauthKey:'notion-personal': cloud setup should start the CLI
      // OAuth flow, not open the my-integrations page.
      const open = (await import('open')).default;
      mockMultiselect.mockResolvedValueOnce(['notion']);
      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
      expect(mockWaitForCallback).toHaveBeenCalled();
      expect(open).not.toHaveBeenCalledWith('https://www.notion.so/my-integrations');
    });

    it('uses browser OAuth for gitlab.com (blank domain), not a PAT paste', async () => {
      // gitlab.com (blank domain) → host-gated OAuth, not the token page.
      const open = (await import('open')).default;
      mockMultiselect.mockResolvedValueOnce(['gitlab']);
      const { text } = await import('@clack/prompts');
      (text as ReturnType<typeof vi.fn>).mockResolvedValueOnce(undefined); // blank submit returns undefined
      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
      expect(mockWaitForCallback).toHaveBeenCalled();
      expect(open).not.toHaveBeenCalledWith(
        expect.stringContaining('/-/user_settings/personal_access_tokens'),
      );
    });

    it('falls back to a PAT paste for a self-managed GitLab host', async () => {
      const open = (await import('open')).default;
      mockMultiselect.mockResolvedValueOnce(['gitlab']);
      const { text } = await import('@clack/prompts');
      (text as ReturnType<typeof vi.fn>).mockResolvedValueOnce('gitlab.mycompany.com');
      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
      // self-managed → token page on that host, no OAuth callback
      expect(open).toHaveBeenCalledWith(
        'https://gitlab.mycompany.com/-/user_settings/personal_access_tokens?name=Align+CLI&scopes=read_api',
      );
      expect(mockWaitForCallback).not.toHaveBeenCalled();
    });
  });

  it('calls cancel and exits when source selection is cancelled', async () => {
    const { multiselect, isCancel, cancel } = await import('@clack/prompts');
    (isCancel as ReturnType<typeof vi.fn>).mockReturnValueOnce(true);
    (multiselect as ReturnType<typeof vi.fn>).mockResolvedValueOnce(Symbol('cancel'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(
      makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']),
    ).rejects.toThrow();
    expect(cancel).toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  // The reconnect recovery must work for EVERY OAuth connector, not just
  // Atlassian. Only jira/confluence map a 401 to AuthExpiredError; the other
  // connector-core fetchers throw a generic Error carrying the 401 in the message,
  // so before the isAuthExpiry fix they were silently skipped (the live-run bug:
  // Zoom, GitLab, Linear, Teams all skipped without a reconnect prompt).
  describe('expired-token reconnect (all OAuth connectors, not just Atlassian)', () => {
    it('offers reconnect and re-imports when a non-Atlassian token is expired (Linear GraphQL auth error)', async () => {
      mockMultiselect.mockResolvedValueOnce(['linear']);
      mockGetConnectorToken.mockImplementation((_e: string, key: string) =>
        key === 'linear-personal' ? 'lin_stale' : null,
      );
      const { fetchLinearItems } = await import('../lib/fetchers/linear.js');
      // Linear 401s as an HTTP-200 GraphQL errors[] body, so connector-core throws
      // the raw worded message (no status code) - the real-world path, not a 401 string.
      vi.mocked(fetchLinearItems)
        .mockRejectedValueOnce(new Error('Authentication required, not authenticated'))
        .mockResolvedValueOnce([
          { source_url: 'https://linear.app/team/issue/ISS-9', title: 'Issue: ship it', raw_text: 'ship it', type: 'issue' },
        ]);
      mockConfirm.mockResolvedValue(true);
      mockWaitForCallback.mockResolvedValue({
        data: { connector: 'linear-personal', credentials: { access_token: 'lin_fresh' } },
        port: 7654,
      });

      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);

      expect(mockConfirm).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('Linear token expired') }),
      );
      expect(mockWaitForCallback).toHaveBeenCalled(); // re-OAuth happened
      expect(vi.mocked(fetchLinearItems)).toHaveBeenCalledTimes(2); // initial fail + retry
      expect(mockSetConnectorToken).toHaveBeenCalledWith('prod', 'linear-personal', 'lin_fresh');
    });

    it('offers reconnect for Zoom (one of the connectors that 401d in the live run)', async () => {
      mockMultiselect.mockResolvedValueOnce(['zoom']);
      mockGetConnectorToken.mockImplementation((_e: string, key: string) =>
        key === 'zoom' ? 'zoom_stale' : null,
      );
      const { fetchZoomItems } = await import('../lib/fetchers/zoom.js');
      vi.mocked(fetchZoomItems)
        .mockRejectedValueOnce(new Error('Zoom API error 401: Access token is expired.'))
        .mockResolvedValueOnce([
          { source_url: 'https://zoom.us/rec/abc', title: 'Standup', raw_text: 'notes', type: 'transcript' },
        ]);
      mockConfirm.mockResolvedValue(true);
      mockWaitForCallback.mockResolvedValue({
        data: { connector: 'zoom', credentials: { access_token: 'zoom_fresh' } },
        port: 7654,
      });

      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);

      expect(mockConfirm).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('Zoom token expired') }),
      );
      expect(vi.mocked(fetchZoomItems)).toHaveBeenCalledTimes(2);
    });

    it('skips cleanly when the user declines the reconnect prompt', async () => {
      mockMultiselect.mockResolvedValueOnce(['linear']);
      mockGetConnectorToken.mockImplementation((_e: string, key: string) =>
        key === 'linear-personal' ? 'lin_stale' : null,
      );
      const { fetchLinearItems } = await import('../lib/fetchers/linear.js');
      vi.mocked(fetchLinearItems).mockRejectedValueOnce(
        new Error('Linear API failed (401). Check your personal API token.'),
      );
      mockConfirm.mockResolvedValue(false); // decline "Reconnect now?"
      const { log } = await import('@clack/prompts');

      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);

      expect(mockConfirm).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('Linear token expired') }),
      );
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Skipping Linear'));
      expect(mockWaitForCallback).not.toHaveBeenCalled(); // no re-OAuth after decline
      expect(vi.mocked(fetchLinearItems)).toHaveBeenCalledTimes(1); // no retry
    });

    it('reports a failed re-auth when the reconnect OAuth itself fails', async () => {
      mockMultiselect.mockResolvedValueOnce(['linear']);
      mockGetConnectorToken.mockImplementation((_e: string, key: string) =>
        key === 'linear-personal' ? 'lin_stale' : null,
      );
      const { fetchLinearItems } = await import('../lib/fetchers/linear.js');
      vi.mocked(fetchLinearItems).mockRejectedValueOnce(
        new Error('Linear API failed (401). Check your personal API token.'),
      );
      mockConfirm.mockResolvedValue(true); // accept reconnect...
      mockWaitForCallback.mockRejectedValue(new Error('callback timed out')); // ...but OAuth fails
      const { log } = await import('@clack/prompts');

      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);

      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('re-auth cancelled or failed'));
      expect(vi.mocked(fetchLinearItems)).toHaveBeenCalledTimes(1); // no successful retry
    });

    it('reports "still failed" when the retry fetch fails after a successful re-auth', async () => {
      mockMultiselect.mockResolvedValueOnce(['linear']);
      mockGetConnectorToken.mockImplementation((_e: string, key: string) =>
        key === 'linear-personal' ? 'lin_stale' : null,
      );
      const { fetchLinearItems } = await import('../lib/fetchers/linear.js');
      // fails on BOTH the initial fetch and the retry
      vi.mocked(fetchLinearItems).mockRejectedValue(
        new Error('Linear API failed (401). Check your personal API token.'),
      );
      mockConfirm.mockResolvedValue(true);
      mockWaitForCallback.mockResolvedValue({
        data: { connector: 'linear-personal', credentials: { access_token: 'lin_fresh' } },
        port: 7654,
      });

      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);

      expect(vi.mocked(fetchLinearItems)).toHaveBeenCalledTimes(2); // initial + retry, both fail
      expect(
        spinnerInstances.some((s) => s.stop.mock.calls.some((c) => String(c[0] ?? '').includes('Still failed'))),
      ).toBe(true);
    });

    it('does NOT prompt to reconnect on a non-auth failure (500) - skips with retry guidance', async () => {
      mockMultiselect.mockResolvedValueOnce(['linear']);
      mockGetConnectorToken.mockImplementation((_e: string, key: string) =>
        key === 'linear-personal' ? 'lin_stale' : null,
      );
      const { fetchLinearItems } = await import('../lib/fetchers/linear.js');
      vi.mocked(fetchLinearItems).mockRejectedValueOnce(new Error('Linear API failed (500). Server error.'));
      const { log } = await import('@clack/prompts');

      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);

      expect(mockConfirm).not.toHaveBeenCalled(); // no reconnect prompt for a 500
      expect(mockWaitForCallback).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Skipped Linear - Linear API failed (500)'));
    });

    it('handles a mixed batch: one imports, one expired->reconnect, one with no items', async () => {
      mockMultiselect.mockResolvedValueOnce(['github', 'linear', 'notion']);
      mockGetConnectorToken.mockImplementation((_e: string, key: string) =>
        ['github-personal', 'linear-personal', 'notion-personal'].includes(key) ? `${key}_cached` : null,
      );
      const { fetchLinearItems } = await import('../lib/fetchers/linear.js');
      const { fetchNotionItems } = await import('../lib/fetchers/notion.js');
      const { fetchGitHubItems } = await import('../lib/fetchers/github.js');
      vi.mocked(fetchLinearItems)
        .mockRejectedValueOnce(new Error('Linear API failed (401). Check your personal API token.'))
        .mockResolvedValueOnce({
          items: [{ source_url: 'https://linear.app/x/ISS-1', title: 'I', raw_text: 'i', type: 'issue' }],
          report: { scanned: 1, skips: [] },
        });
      vi.mocked(fetchNotionItems).mockResolvedValue({ items: [], report: { scanned: 0, skips: [] } }); // no items
      mockConfirm.mockResolvedValue(true);
      mockWaitForCallback.mockResolvedValue({
        data: { connector: 'linear-personal', credentials: { access_token: 'lin_fresh' } },
        port: 7654,
      });
      const { log } = await import('@clack/prompts');

      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);

      expect(vi.mocked(fetchGitHubItems)).toHaveBeenCalled(); // github imported (default mock returns a PR)
      expect(mockConfirm).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('Linear token expired') }),
      );
      expect(vi.mocked(fetchLinearItems)).toHaveBeenCalledTimes(2); // reconnected + reimported
      // "Reimported" has to mean the retry's items reached ingest. Until the review
      // this fixture returned a bare array, the retry threw inside its own catch, printed
      // "Still failed", and the two assertions above held anyway - a reconnect path
      // certified by a test that never saw it succeed.
      const ingestedUrls = mockIngestBatch.mock.calls.flatMap(
        (c) => (c[0] as Array<{ source_url: string }>).map((i) => i.source_url),
      );
      expect(ingestedUrls).toContain('https://linear.app/x/ISS-1');
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('No items found in Notion'));
    });
  });

  describe('capture report', () => {
    const reportsPrinted = () =>
      logSpy.mock.calls.map((c) => String(c[0])).filter((s) => s.includes('Capture report'));

    it('cloud setup prints ONE report after every source has imported, naming git, docs and each connector', async () => {
      mockMultiselect.mockResolvedValueOnce(['github', 'linear']);
      mockWaitForCallback.mockResolvedValue({ data: { connector: 'x', credentials: { access_token: 'tok' } }, port: 7654 });
      const { fetchGitHubItems } = await import('../lib/fetchers/github.js');
      const { fetchLinearItems } = await import('../lib/fetchers/linear.js');
      (fetchGitHubItems as ReturnType<typeof vi.fn>).mockResolvedValue({
        items: [{ source_url: 'https://github.com/org/repo/pull/1', title: 'PR', raw_text: 'x', type: 'pull_request' }],
        report: { scanned: 1, skips: [] },
      });
      (fetchLinearItems as ReturnType<typeof vi.fn>).mockResolvedValue({
        items: [{ source_url: 'https://linear.app/team/issue/ISS-1', title: 'Issue', raw_text: 'x', type: 'issue' }],
        report: { scanned: 1, requested: 250, skips: [] },
      });
      await makeProgram().parseAsync(['node', 'align', '--env', 'prod', '--approve']);
      // L3 review 5: the hosted path narrows to the repo but never asks for team scope until L4 discloses it.
      const cloudCall = vi.mocked(fetchGitHubItems).mock.calls.at(-1)![0] as unknown as Record<string, unknown>;
      expect(cloudCall['repo']).toBe('o/r');
      expect('scope' in cloudCall).toBe(false);
      const reports = reportsPrinted();
      expect(reports).toHaveLength(1);
      expect(reports[0]).toContain('Git: 1 commit');
      expect(reports[0]).toContain('GitHub: imported 1 PR or issue from the last 180 days');
      // L3: a windowed read states its window; the ceiling is a bound, not a target to fall short of.
      expect(reports[0]).toContain('Linear: imported 1 issue from the last 180 days');
      // A source that fetched nothing still gets its line (R4a): that zero IS the answer.
      expect(reports[0]).toContain('Repo docs: 0 ADRs and sections');
    });

    it('--local prints ONE report at the end of the connector phase', async () => {
      await makeProgram().parseAsync(['node', 'align', '--local']);
      const reports = reportsPrinted();
      expect(reports).toHaveLength(1);
      expect(reports[0]).toContain('Git: 1 commit');
      expect(reports[0]).toContain('Repo docs: 0 ADRs and sections');
      // One commit scanned against setup's cap of 500: the repo ran out, not the cap.
      expect(reports[0]).not.toContain('of up to 500');
    });
  });
});
