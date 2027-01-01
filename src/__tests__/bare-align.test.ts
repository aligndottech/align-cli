import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as LaunchModule from '../lib/launch/launch.js';

const runSetup = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('../commands/setup.js', () => ({ runSetup, addSetupOptions: (c: unknown) => c }));

const printBanner = vi.hoisted(() => vi.fn().mockReturnValue(true));
vi.mock('../lib/brand.js', () => ({ printBanner }));

const getEnvironment = vi.hoisted(() => vi.fn());
const getDefaultEnv = vi.hoisted(() => vi.fn().mockReturnValue('prod'));
const getAgent = vi.hoisted(() => vi.fn().mockReturnValue(undefined));
vi.mock('../lib/config.js', () => ({
  createConfigStore: vi.fn(() => ({ getEnvironment, getDefaultEnv, getAgent, isLaunchOff: () => false })),
}));

const listDecisions = vi.hoisted(() => vi.fn().mockResolvedValue([]));
vi.mock('../lib/gateway-client.js', () => ({
  createGatewayClient: vi.fn(() => ({ listDecisions })),
}));

// The card names the agents wired NOW (global configs carrying an align entry, and
// this repo's .mcp.json), and reuses the readout `align status` prints.
const detectWiredEditors = vi.hoisted(() => vi.fn().mockReturnValue([]));
const projectMcpAgents = vi.hoisted(() => vi.fn().mockReturnValue([]));
vi.mock('../lib/mcp-setup.js', () => ({ detectWiredEditors, projectMcpAgents }));
const readValueRollup = vi.hoisted(() => vi.fn().mockRejectedValue(new Error('no readout')));
vi.mock('../lib/read-value-rollup.js', () => ({ readValueRollup }));

// C1: the launcher would open a real agent on any machine that has one. Mocked at its module
// boundary so these card tests stay about the card; launch behaviour has its own suites.
const launchIfChosen = vi.hoisted(() => vi.fn().mockResolvedValue({ handled: false }));
vi.mock('../lib/launch/launch.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  launchIfChosen,
}));

// Bare `align` opens Align's own agent; the session is mocked at its boundary too.
// The question has its own tests (first-run-choice.test.ts, agent-default-action.test.ts); here it answers "Align's own agent".
const runFirstRunChoice = vi.hoisted(() => vi.fn().mockResolvedValue({ action: 'own' }));
vi.mock('../commands/first-run-choice.js', () => ({ runFirstRunChoice }));
const runAgentSession = vi.hoisted(() => vi.fn().mockResolvedValue(0));
vi.mock('../lib/agent/run-agent-session.js', () => ({ runAgentSession }));

const output: string[] = [];
vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { output.push(a.join(' ')); });

import { runDefaultAction } from '../commands/default-action.js';
import { inRepoWithCommittedMcpJson } from './helpers/committed-mcp-json.js';
import { restorePlatform, setPlatform } from './helpers/platform.js';

async function bare(): Promise<string> {
  output.length = 0;
  await runDefaultAction();
  return output.join('\n');
}

/**
 * A new user's first instinct is to type the tool's name, and `align` printed a
 * twenty-command help wall and did nothing - leaving them to pick correctly out of setup,
 * login, local, import, capture, context and env before anything happened.
 *
 * The tool knows whether it is set up. It should act on that rather than asking the reader
 * to work it out.
 */
describe('bare `align`', () => {
  beforeEach(() => {
    runSetup.mockClear();
    printBanner.mockClear();
    getAgent.mockReset().mockReturnValue(undefined);
    runFirstRunChoice.mockReset().mockResolvedValue({ action: 'own' });
    listDecisions.mockReset().mockResolvedValue([]);
    getEnvironment.mockReset();
    getDefaultEnv.mockReturnValue('prod');
    detectWiredEditors.mockReset().mockReturnValue([]);
    projectMcpAgents.mockReset().mockReturnValue([]);
    readValueRollup.mockReset().mockRejectedValue(new Error('no readout'));
  });

  /**
   * Onboarding asks questions. Without a TTY those prompts cannot be answered, and starting
   * anyway leaves a half-drawn cancelled prompt and no explanation - measured on the built
   * binary with stdin closed, which is what a pipe, a CI step or a Dockerfile gives it.
   */
  it('explains what to run instead when there is no TTY', async () => {
    const inTty = process.stdin.isTTY, outTty = process.stdout.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
    try {
      getEnvironment.mockImplementation(() => ({ mode: 'cloud' }));
      const out = await bare();
      expect(runSetup).not.toHaveBeenCalled();
      expect(out).not.toContain('align setup');
      // The non-interactive escape hatch, so a scripted first run has an answer too. Local
      // is the only graph a solo run builds now (C5), so the hint names no cloud and needs
      // no --local.
      expect(out).toContain('align --approve');
      expect(out).not.toMatch(/--local|cloud|account/i);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: inTty, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: outTty, configurable: true });
    }
  });

  it('runs onboarding when nothing is set up', async () => {
    // no local graph, no cloud token
    getEnvironment.mockImplementation((n: string) => (n === 'local' ? { mode: 'cloud' } : { mode: 'cloud' }));
    // Restored in `finally` like its siblings (Copilot on #237): a forced isTTY that
    // outlives the test leaks into whatever runs next, and an order-dependent green
    // is the kind that turns red only on the runner.
    const inTty = process.stdin.isTTY, outTty = process.stdout.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    try {
      await bare();
      expect(runSetup).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: inTty, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: outTty, configurable: true });
    }
  });

  it('does NOT re-run onboarding for a local user who is already set up', async () => {
    getEnvironment.mockImplementation((n: string) =>
      n === 'local' ? { mode: 'local-embedded', localDbPath: '/home/d/.config/align-cli/local.db' } : { mode: 'cloud' });
    listDecisions.mockResolvedValue([{ id: 'a' }]);
    const out = await bare();
    expect(runSetup).not.toHaveBeenCalled();
    expect(out).toMatch(/local/i);
  });

  it('does NOT re-run onboarding for a signed-in cloud user', async () => {
    getEnvironment.mockImplementation((n: string) =>
      n === 'local' ? { mode: 'cloud' } : { mode: 'cloud', authToken: 'tok' });
    listDecisions.mockResolvedValue([{ id: 'a' }]);
    await bare();
    expect(runSetup).not.toHaveBeenCalled();
  });

  /**
   * No CLI verb on the card. It used to suggest `align ask "why postgres"`,
   * `align decisions list`, `align import git` and `align --help` - every next step a verb
   * to type, when the product's whole value is a question asked in the agent. The regex is
   * proven against that old text in next-step.test.ts, so a clean pass here is not vacuous.
   * And still no --env flag anywhere: every path resolves to the local graph on
   * its own, so printing the flag would teach one nobody needs.
   */
  it('names no CLI verb on the card, and no --env flag', async () => {
    getEnvironment.mockImplementation((n: string) =>
      n === 'local' ? { mode: 'local-embedded', localDbPath: '/tmp/local.db' } : { mode: 'cloud' });
    listDecisions.mockResolvedValue([{ id: 'a', title: 'switch to postgres' }]);
    projectMcpAgents.mockReturnValue(['Claude Code']);
    const out = await bare();
    expect(out).not.toMatch(/\balign\s+[a-z-]+/);
    expect(out).not.toContain('--env');
    expect(out).not.toContain('--help');
  });

  it('points an empty graph at importing, and a full one at asking - in the agent', async () => {
    getEnvironment.mockImplementation((n: string) =>
      n === 'local' ? { mode: 'local-embedded', localDbPath: '/tmp/local.db' } : { mode: 'cloud' });
    projectMcpAgents.mockReturnValue(['Claude Code']);

    // The one verb the card may ever name.
    listDecisions.mockResolvedValue([]);
    const empty = await bare();
    expect(empty).toMatch(/align connect/);
    expect(empty.match(/\balign\s+[a-z-]+/g)).toHaveLength(1);
    expect(empty).not.toMatch(/and ask:/);

    listDecisions.mockResolvedValue([{ id: 'a', title: 'switch to postgres' }]);
    const full = await bare();
    expect(full).toContain('Open Claude Code and ask: why did we switch to postgres?');
    expect(full.match(/and ask:/g)).toHaveLength(1);
  });

  // #764: the card is the screen a returning user sees, so it must not call a server Windows cannot start "wired".
  describe('on a folder whose .mcp.json Windows cannot start', () => {
    const FIX = 'claude mcp add --scope local align -- cmd /c align mcp --env local';
    let leave: () => void;
    beforeEach(() => {
      leave = inRepoWithCommittedMcpJson();
      getEnvironment.mockImplementation((n: string) =>
        n === 'local' ? { mode: 'local-embedded', localDbPath: '/tmp/local.db' } : { mode: 'cloud' });
      listDecisions.mockResolvedValue([{ id: 'a', title: 'switch to postgres' }]);
      projectMcpAgents.mockReturnValue(['Claude Code']);
    });
    afterEach(() => { leave(); restorePlatform(); });

    it('on Windows marks Claude Code as not connected yet, and makes the command the next step', async () => {
      setPlatform('win32');
      const out = await bare();
      expect(out).toContain('Claude Code (not connected yet)');
      expect(out).toContain(FIX);
      expect(out).not.toMatch(/and ask:/);
    });

    it('keeps the ask line for another agent that does work, and still gives the command', async () => {
      setPlatform('win32');
      detectWiredEditors.mockReturnValue([{ name: 'Cursor' }]);
      getAgent.mockReturnValue('cursor');
      const out = await bare();
      expect(out).toContain('Open Cursor and ask:');
      expect(out).toContain(FIX);
    });

    it('on Linux lists Claude Code as it is', async () => {
      setPlatform('linux');
      const out = await bare();
      expect(out).not.toContain('not connected yet');
      expect(out).not.toContain('claude mcp add');
      expect(out).toContain('Open Claude Code and ask:');
    });
  });

  /**
   * The card shows the graph, the agents wired by name, the "what your graph
   * did for you" readout, and exactly one next action, which happens in the agent.
   */
  describe('the second-run card', () => {
    const localEnv = (n: string) =>
      n === 'local' ? { mode: 'local-embedded', localDbPath: '/home/d/.config/align-cli/local.db' } : { mode: 'cloud' };
    const cloudEnv = (n: string) => (n === 'local' ? { mode: 'cloud' } : { mode: 'cloud', authToken: 'tok' });

    it('names the agents wired by name, and sends the user to the agent they chose', async () => {
      getEnvironment.mockImplementation(localEnv);
      listDecisions.mockResolvedValue([{ id: 'a', title: 'switch to postgres' }]);
      projectMcpAgents.mockReturnValue(['Claude Code']);
      detectWiredEditors.mockReturnValue([{ name: 'Cursor' }, { name: 'Claude Code' }]);
      getAgent.mockReturnValue('cursor');
      const out = await bare();
      expect(out).toContain('Agents       Claude Code, Cursor');
      expect(out).toContain('Open Cursor and ask: why did we switch to postgres?');
      expect(projectMcpAgents).toHaveBeenCalledWith(process.cwd());
    });

    // The project .mcp.json reads as "Claude Code" whatever the user runs, so with several
    // wired and no choice, the first one is a guess. Name none.
    it('several wired and none chosen: names no agent rather than guessing', async () => {
      getEnvironment.mockImplementation(localEnv);
      listDecisions.mockResolvedValue([{ id: 'a', title: 'switch to postgres' }]);
      detectWiredEditors.mockReturnValue([{ name: 'Cursor' }, { name: 'Zed' }]);
      expect(await bare()).toContain('Open your coding agent and ask: why did we switch to postgres?');
    });

    it('cloud: shows this week\'s conflicts and reuse rate from the readout, read for a 7-day window', async () => {
      getEnvironment.mockImplementation(cloudEnv);
      listDecisions.mockResolvedValue([{ id: 'a', title: 'switch to postgres' }]);
      projectMcpAgents.mockReturnValue(['Claude Code']);
      readValueRollup.mockResolvedValue({
        mode: 'cloud',
        rollup: { decisions: 142, conflictsCaught: 6, similarDecisions: 0, duplicates: 0, supersessions: 0, reuseRate: 0.72, healthGrade: null, gaps: [] },
      });
      const out = await bare();
      expect(out).toContain('Signed in    prod');
      expect(out).toContain('This week    6 conflicts caught, reuse rate 72%');
      expect(readValueRollup).toHaveBeenCalledWith(expect.anything(), 'prod', { days: 7 });
    });

    it('local: says what it knows so far, with no conflict counter at zero', async () => {
      getEnvironment.mockImplementation(localEnv);
      listDecisions.mockResolvedValue([{ id: 'a', title: 'switch to postgres' }]);
      projectMcpAgents.mockReturnValue(['Claude Code']);
      readValueRollup.mockResolvedValue({
        mode: 'local',
        rollup: { decisions: 12, conflictsCaught: 0, similarDecisions: 0, duplicates: 0, supersessions: 0, reuseRate: null, healthGrade: null, gaps: [] },
      });
      const out = await bare();
      expect(out).toContain('Local graph  /home/d/.config/align-cli/local.db');
      expect(out).toContain('So far       12 decisions in your graph');
      expect(out).not.toMatch(/conflicts caught/);
      expect(readValueRollup).toHaveBeenCalledWith(expect.anything(), 'local', { days: 7 });
    });

    it('a readout that cannot be read leaves the line out and still prints the card', async () => {
      getEnvironment.mockImplementation(localEnv);
      listDecisions.mockResolvedValue([{ id: 'a', title: 'switch to postgres' }]);
      projectMcpAgents.mockReturnValue(['Claude Code']);
      readValueRollup.mockRejectedValue(new Error('gateway down'));
      const out = await bare();
      expect(out).not.toMatch(/So far|This week/);
      expect(out).toContain('Open Claude Code and ask:');
    });

    it('no agent detected: says so and names align mcp once', async () => {
      getEnvironment.mockImplementation(localEnv);
      listDecisions.mockResolvedValue([{ id: 'a', title: 'switch to postgres' }]);
      const out = await bare();
      expect(out).toContain('Agents       none detected');
      expect(out).toContain('No agent detected. Run align mcp --setup --env local, then ask it: why did we switch to postgres?');
      expect(out.match(/align mcp/g)).toHaveLength(1);
    });

    it('cloud no-agent line leaves the env off, so the command runs as printed', async () => {
      getEnvironment.mockImplementation(cloudEnv);
      listDecisions.mockResolvedValue([{ id: 'a', title: 'switch to postgres' }]);
      const out = await bare();
      expect(out).toContain('Run align mcp --setup, then ask it:');
      expect(out).not.toContain('--env');
    });
  });

  /**
   * Found live 2026-09-02 (v0.31.1, still present on v0.32.1): a fresh `align` printed
   * the full ASCII lockup TWICE - once here, then again from runSetup's own opening.
   * The banner belongs to whichever flow OWNS the screen: setup prints its own, so the
   * delegating path must not print one first.
   */
  it('leaves the banner to setup when delegating - one lockup, not two', async () => {
    getEnvironment.mockImplementation(() => ({ mode: 'cloud' }));
    const inTty = process.stdin.isTTY, outTty = process.stdout.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });

    try {
      await bare();

      expect(runSetup).toHaveBeenCalledTimes(1);
      expect(printBanner).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: inTty, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: outTty, configurable: true });
    }
  });

  it('prints the banner exactly once for an already-set-up user', async () => {
    getEnvironment.mockImplementation((n: string) =>
      n === 'local' ? { mode: 'local-embedded', localDbPath: '/tmp/local.db' } : { mode: 'cloud' });
    listDecisions.mockResolvedValue([{ id: 'a' }]);

    await bare();

    expect(runSetup).not.toHaveBeenCalled();
    expect(printBanner).toHaveBeenCalledTimes(1);
  });

  describe('C5: the first run is the local wizard, then the agent', () => {
    const withTty = async (fn: () => Promise<void>): Promise<void> => {
      const inTty = process.stdin.isTTY, outTty = process.stdout.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      try { await fn(); } finally {
        Object.defineProperty(process.stdin, 'isTTY', { value: inTty, configurable: true });
        Object.defineProperty(process.stdout, 'isTTY', { value: outTty, configurable: true });
      }
    };
    /** Nothing set up; a successful wizard run leaves a local graph behind, as the real one does. */
    const wizardBuildsLocal = (agent: string | null = 'claude-code') => {
      getAgent.mockReturnValue(agent ?? undefined);
      let localReady = false;
      getEnvironment.mockImplementation((n: string) =>
        n === 'local' ? (localReady ? { mode: 'local-embedded' } : { mode: 'demo' }) : { mode: 'auth' });
      runSetup.mockImplementationOnce(async () => { localReady = true; });
    };
    const exitSpy = () => vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);

    it('hands off to Align\'s own agent when the wizard finishes: exits with the session\'s code', async () => {
      wizardBuildsLocal();
      runAgentSession.mockClear().mockResolvedValueOnce(4);
      launchIfChosen.mockClear();
      const exit = exitSpy();
      try {
        await withTty(async () => { await expect(bare()).rejects.toThrow('exit'); });
        expect(runSetup).toHaveBeenCalledTimes(1);
        expect(runAgentSession).toHaveBeenCalledTimes(1);
        expect(launchIfChosen).not.toHaveBeenCalled();
        expect(exit).toHaveBeenCalledWith(4);
      } finally { exit.mockRestore(); }
    });

    it('exits with the session\'s code when nothing can run behind Align (no model, no Claude Code)', async () => {
      wizardBuildsLocal();
      runAgentSession.mockClear().mockResolvedValueOnce(1);
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      try {
        await withTty(async () => { await bare(); });
        expect(exit).toHaveBeenCalledWith(1);
      } finally { exit.mockRestore(); }
    });

    // L2: the gate is launchesAfterWizard, the same predicate the wizard's outro reads to
    // decide whether to say "Opening <Agent>" - so the two cannot disagree.
    it('does not call the launcher under ALIGN_NO_LAUNCH, the case the outro does not say "Opening" for', async () => {
      wizardBuildsLocal();
      launchIfChosen.mockClear();
      runAgentSession.mockClear();
      vi.stubEnv('ALIGN_NO_LAUNCH', '1');
      try {
        await withTty(async () => { await bare(); });
      } finally { vi.unstubAllEnvs(); }
      expect(launchIfChosen).not.toHaveBeenCalled();
      expect(runAgentSession).not.toHaveBeenCalled();
    });

    it('does not launch when the wizard ended without a local graph (cancelled)', async () => {
      getEnvironment.mockImplementation(() => ({ mode: 'demo' }));
      launchIfChosen.mockClear();
      runAgentSession.mockClear();
      await withTty(async () => { await bare(); });
      expect(runSetup).toHaveBeenCalledTimes(1);
      expect(launchIfChosen).not.toHaveBeenCalled();
      expect(runAgentSession).not.toHaveBeenCalled();
    });

    it('does not launch the agent when the person declined the config writes (it has no align MCP or hook)', async () => {
      wizardBuildsLocal();
      runSetup.mockReset();
      let localReady = false;
      getEnvironment.mockImplementation((n: string) =>
        n === 'local' ? (localReady ? { mode: 'local-embedded' } : { mode: 'demo' }) : { mode: 'auth' });
      runSetup.mockImplementationOnce(async () => { localReady = true; return { writesDeclined: true }; });
      launchIfChosen.mockClear();
      runAgentSession.mockClear();
      const exit = exitSpy();
      try {
        await withTty(async () => { await bare(); });
        expect(runSetup).toHaveBeenCalledTimes(1); // positive control: the wizard ran, so skipping the launch was a decision
        expect(launchIfChosen).not.toHaveBeenCalled();
      expect(runAgentSession).not.toHaveBeenCalled();
        expect(exit).not.toHaveBeenCalled();
      } finally { exit.mockRestore(); runSetup.mockReset().mockResolvedValue(undefined); }
    });

    it('tells the wizard nothing opens yet, so its outro does not say "Opening" before the question', async () => {
      wizardBuildsLocal();
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      try {
        await withTty(async () => { await bare(); });
        expect(runSetup).toHaveBeenCalledWith({ launchNext: false });
      } finally { exit.mockRestore(); }
    });

    it('with no agent chosen the wizard is the whole command: no launcher call, and no exit', async () => {
      wizardBuildsLocal(null);
      launchIfChosen.mockClear();
      runAgentSession.mockClear();
      const exit = exitSpy();
      try {
        await withTty(async () => { await bare(); });
        expect(launchIfChosen).not.toHaveBeenCalled();
      expect(runAgentSession).not.toHaveBeenCalled();
        expect(exit).not.toHaveBeenCalled();
      } finally { exit.mockRestore(); }
    });

    // Why the guard above exists. The mock above returns what we choose; THIS is what the real
    // launcher returns when no supported agent is on PATH: handled, exit 1. Calling it after a
    // wizard that installed nothing would make a finished setup exit 1.
    it('the REAL launcher with no agent on PATH reports exit 1 (so it must not be called)', async () => {
      const { launchIfChosen: real } = await vi.importActual<typeof LaunchModule>('../lib/launch/launch.js');
      const lines: string[] = [];
      // On a terminal it opens the every-agent picker (phase P); leaving it without picking is exit 1.
      const r = await real({
        env: {}, argv: ['node', 'align'], isTTY: true, platform: 'linux',
        config: { getAgent: () => undefined, setAgent: () => undefined },
        findOnPath: () => null,
        pick: async () => null,
        err: (l) => lines.push(l),
      });
      expect(r).toEqual({ handled: true, code: 1 });
      // Without a terminal (a script's explicit `align -- ...`) it says why, and is still exit 1.
      const scripted = await real({
        env: {}, argv: ['node', 'align', '--', 'x'], isTTY: false, platform: 'linux',
        config: { getAgent: () => undefined, setAgent: () => undefined },
        findOnPath: () => null,
        err: (l) => lines.push(l),
      });
      expect(scripted).toEqual({ handled: true, code: 1 });
      expect(lines.join('\n')).toMatch(/No coding agent/);
    });

    it('a team login with no local graph keeps the "Signed in" card, on a terminal too: no wizard', async () => {
      getEnvironment.mockImplementation((n: string) =>
        n === 'local' ? { mode: 'demo' } : { mode: 'auth', authToken: 'tok' });
      listDecisions.mockClear();
      let out = '';
      await withTty(async () => { out = await bare(); });
      expect(runSetup).not.toHaveBeenCalled();
      expect(out).toContain('Signed in');
    });

    it('a team login with no local graph and no terminal gets the same card', async () => {
      getEnvironment.mockImplementation((n: string) =>
        n === 'local' ? { mode: 'demo' } : { mode: 'auth', authToken: 'tok' });
      const out = await bare();
      expect(runSetup).not.toHaveBeenCalled();
      expect(out).toContain('Signed in');
    });
  });

  describe('C1: launching the agent', () => {
    const localOnly = () => getEnvironment.mockImplementation((n: string) =>
      n === 'local' ? { mode: 'local-embedded', localDbPath: '/tmp/local.db' } : { mode: 'cloud' });
    const cloudOnly = () => getEnvironment.mockImplementation((n: string) =>
      n === 'local' ? { mode: 'demo' } : { mode: 'auth', authToken: 'tok' });

    // Bare `align` in a terminal is Align's own agent now (agent-default-action.test.ts);
    // the launcher is reached through the explicit pass-through, and keeps this contract there.
    it('`align -- <args>`: exits with the launcher\'s code and never draws the card when it handled the run', async () => {
      localOnly();
      launchIfChosen.mockResolvedValueOnce({ handled: true, code: 3 });
      const argv = process.argv;
      process.argv = ['node', 'align', '--', '--resume'];
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
      try {
        await expect(bare()).rejects.toThrow('exit');
        expect(exit).toHaveBeenCalledWith(3);
        expect(printBanner).not.toHaveBeenCalled();
      } finally { exit.mockRestore(); process.argv = argv; }
    });

    it('shows the card as before when the launcher hands back', async () => {
      localOnly();
      launchIfChosen.mockResolvedValueOnce({ handled: false });
      expect(await bare()).toContain('Local graph');
    });

    it('does not consult the launcher for a cloud-only user', async () => {
      cloudOnly();
      launchIfChosen.mockClear();
      await bare();
      expect(launchIfChosen).not.toHaveBeenCalled();
    });
  });
});
