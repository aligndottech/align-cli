/**
 * `align up`: one command that brings the repo's decisions up to date and writes the file the agent reads.
 * Asked for by a user who keeps his agent off MCP and wants a file he controls.
 *
 * Test List:
 * 1. runs, in order: connect git, connect docs, sync, context sync - each as align itself
 * 2. stops at the first step that fails, names it, and returns its exit code
 * 3. --env reaches every step that takes it (sync has no --env: it always reads the local graph)
 * 4. a machine with no local graph gets one before the first step, and is told where (README: "It needs no setup
 *    first"; it stopped at `connect git` with "run align local start" on agenda-intelligence-md, 2 Dec 2026)
 * 5. a machine that has one is left alone; a named cloud env never gets one; a setup that fails stops before any step
 * 6. ALIGN_ENV names the destination when --env is not given (so ALIGN_ENV=prod never gets a local graph); --env wins
 */
import { describe, expect, it } from 'vitest';
import { ensureLocalGraph, resolveUpEnv, runUp, UP_STEPS, upChildCommand } from '../commands/up.js';

const recorder = (codes: Record<string, number> = {}) => {
  const ran: string[][] = [];
  const out: string[] = [];
  return {
    ran, out,
    deps: {
      run: async (argv: string[]) => { ran.push(argv); return codes[argv.join(' ')] ?? 0; },
      out: (l: string) => { out.push(l); },
    },
  };
};

describe('align up', () => {
  it('reads the repo, refreshes connected sources, then writes the decisions file, in that order', async () => {
    const r = recorder();
    expect(await runUp({}, r.deps)).toBe(0);
    // No --env: the steps are pinned to the local graph, so a cloud login never has the repo's text sent to it unasked.
    expect(r.ran).toEqual([
      ['connect', 'git', '--approve', '--env', 'local'],
      ['connect', 'docs', '--approve', '--env', 'local'],
      ['sync'],
      ['context', 'sync', '--env', 'local'],
    ]);
    expect(UP_STEPS).toHaveLength(4);
  });

  it('stops at the first step that fails, says which, and returns its code', async () => {
    const r = recorder({ 'connect docs --approve --env local': 3 });
    expect(await runUp({}, r.deps)).toBe(3);
    expect(r.ran.map((a) => a.join(' '))).toEqual(['connect git --approve --env local', 'connect docs --approve --env local']);
    expect(r.out.join('\n')).toMatch(/align up: reading the repo's docs failed \(exit 3\)\. Nothing after it ran\./);
  });

  it('names the file --out asked for when writing it fails, not the default file', async () => {
    const r = recorder({ 'context sync --env local --out DECISIONS.md --from-up': 1 });
    expect(await runUp({ out: 'DECISIONS.md' }, r.deps)).toBe(1);
    expect(r.out.join('\n')).toMatch(/align up: writing DECISIONS\.md failed \(exit 1\)/);
    const plain = recorder({ 'context sync --env local': 1 });
    await runUp({}, plain.deps);
    expect(plain.out.join('\n')).toMatch(/align up: writing \.align\/decisions\.md failed \(exit 1\)/);
  });

  it('passes --env to every step that takes it', async () => {
    const r = recorder();
    await runUp({ env: 'local' }, r.deps);
    expect(r.ran.map((a) => a.join(' '))).toEqual([
      'connect git --approve --env local',
      'connect docs --approve --env local',
      'sync',
      'context sync --env local',
    ]);
  });

  it('passes each --docs-path to the docs step, and only to it', async () => {
    const r = recorder();
    await runUp({ docsPath: ['spec/gotchas', 'spec/rules'] }, r.deps);
    expect(r.ran.map((a) => a.join(' '))).toEqual([
      'connect git --approve --env local',
      'connect docs --approve --env local --docs-path spec/gotchas --docs-path spec/rules',
      'sync',
      'context sync --env local',
    ]);
  });

  it('passes --approve to the step that writes the file, and only to it', async () => {
    const r = recorder();
    await runUp({ approve: true }, r.deps);
    expect(r.ran.map((a) => a.join(' '))).toEqual([
      'connect git --approve --env local',
      'connect docs --approve --env local',
      'sync',
      'context sync --env local --approve',
    ]);
  });

  it('passes both together to their own steps', async () => {
    const r = recorder();
    await runUp({ approve: true, docsPath: ['spec/gotchas'] }, r.deps);
    expect(r.ran.map((a) => a.join(' '))).toEqual([
      'connect git --approve --env local',
      'connect docs --approve --env local --docs-path spec/gotchas',
      'sync',
      'context sync --env local --approve',
    ]);
  });

  it('passes --limit and --out to the step that writes the file, and only to it', async () => {
    const r = recorder();
    await runUp({ limit: '40', out: 'DECISIONS.md' }, r.deps);
    expect(r.ran.map((a) => a.join(' '))).toEqual([
      'connect git --approve --env local',
      'connect docs --approve --env local',
      'sync',
      'context sync --env local --limit 40 --out DECISIONS.md --from-up',
    ]);
  });

  it('a failed refresh of connected sources is reported, and the file is still written from the repo', async () => {
    const r = recorder({ sync: 1 });
    expect(await runUp({}, r.deps)).toBe(0);
    expect(r.ran.map((a) => a.join(' '))).toContain('context sync --env local');
    expect(r.out.join('\n')).toMatch(/refreshing connected sources failed \(exit 1\).*carried on/s);
  });

  it('a named cloud environment is passed through as given, since naming it is the person choosing to send there', async () => {
    const r = recorder();
    await runUp({ env: 'prod' }, r.deps);
    expect(r.ran.map((a) => a.join(' '))).toEqual(['connect git --approve --env prod', 'connect docs --approve --env prod', 'context sync --env prod']);
  });

  it('an empty environment name is not a named environment: it stays local, and the refresh still runs', async () => {
    // ALIGN_ENV= (an unset variable expanded into it) must not fall through to a cloud default in the children.
    const r = recorder();
    await runUp({ env: '' }, r.deps);
    expect(r.ran.map((a) => a.join(' '))).toEqual(['connect git --approve --env local', 'connect docs --approve --env local', 'sync', 'context sync --env local']);
  });

  it('skips the local refresh when --env names another graph, and says so', async () => {
    const r = recorder();
    await runUp({ env: 'prod' }, r.deps);
    expect(r.ran.map((a) => a.join(' '))).not.toContain('sync');
    expect(r.out.join('\n')).toMatch(/skipped.*local/i);
  });

  it('a child keeps the loader flags the parent ran under (tsx in a source checkout)', () => {
    const c = upChildCommand(['connect', 'git'], { execArgv: ['--import', 'tsx'], execPath: '/node', argv1: '/src/index.ts', dist: 'npm' });
    expect(c).toEqual({ command: '/node', args: ['--import', 'tsx', '/src/index.ts', 'connect', 'git'] });
    // An installed build runs with no loader flags: the argument shape is unchanged.
    expect(upChildCommand(['sync'], { execArgv: [], execPath: '/node', argv1: '/bin/align', dist: 'npm' })).toEqual({ command: '/node', args: ['/bin/align', 'sync'] });
    // A compiled binary takes no loader flags even if the runtime reports some.
    expect(upChildCommand(['sync'], { execArgv: ['--smol'], execPath: '/usr/local/bin/align', dist: 'binary' })).toEqual({ command: '/usr/local/bin/align', args: ['sync'] });
  });
});

describe('align up on a machine with no local graph', () => {
  const withSetup = (made: string | null | Error) => {
    const r = recorder();
    const calls: string[] = [];
    const deps = { ...r.deps, ensureLocalGraph: async () => { calls.push('setup'); r.ran.push(['(setup)']); if (made instanceof Error) throw made; return made; } };
    return { r, calls, deps };
  };

  it('sets one up before the first step and says where, with no --env', async () => {
    const { r, deps } = withSetup('/home/u/.align/local.db');
    expect(await runUp({}, deps)).toBe(0);
    expect(r.ran[0]).toEqual(['(setup)']);
    expect(r.ran[1]).toEqual(['connect', 'git', '--approve', '--env', 'local']);
    expect(r.out.join('\n')).toContain('/home/u/.align/local.db');
  });

  it('does the same when --env local is named', async () => {
    const { r, deps } = withSetup('/x/local.db');
    expect(await runUp({ env: 'local' }, deps)).toBe(0);
    expect(r.ran[0]).toEqual(['(setup)']);
    expect(r.out.join('\n')).toContain('/x/local.db');
  });

  it('says nothing when the machine already has one', async () => {
    const { r, calls, deps } = withSetup(null);
    expect(await runUp({}, deps)).toBe(0);
    expect(calls).toEqual(['setup']);
    expect(r.out).toEqual([]);
  });

  it('never sets one up when a cloud env is named', async () => {
    const { calls, deps } = withSetup('/x/local.db');
    await runUp({ env: 'prod' }, deps);
    expect(calls).toEqual([]);
  });

  it('stops before any step when the setup fails, and says why', async () => {
    const { r, deps } = withSetup(new Error('disk full'));
    expect(await runUp({}, deps)).toBe(1);
    expect(r.ran).toEqual([['(setup)']]);
    expect(r.out.join('\n')).toMatch(/align up: could not set up a local graph: disk full\. Nothing ran\./);
  });
});

describe('ensureLocalGraph', () => {
  it('sets up a local graph when the local env is not one, and returns its path', async () => {
    const inits: string[] = [];
    const got = await ensureLocalGraph({ getEnvironment: () => ({ mode: 'auth' }) }, async () => { inits.push('x'); return { dbPath: '/a/local.db' }; });
    expect(got).toBe('/a/local.db');
    expect(inits).toEqual(['x']);
  });
  it('also when the local env was cleared to demo', async () => {
    const got = await ensureLocalGraph({ getEnvironment: () => ({ mode: 'demo' }) }, async () => ({ dbPath: '/b/local.db' }));
    expect(got).toBe('/b/local.db');
  });
  it('leaves an existing local graph alone and returns null', async () => {
    let called = false;
    const got = await ensureLocalGraph({ getEnvironment: () => ({ mode: 'local-embedded', localDbPath: '/c/local.db' }) }, async () => { called = true; return { dbPath: '/z' }; });
    expect(got).toBeNull();
    expect(called).toBe(false);
  });
});

describe('resolveUpEnv: ALIGN_ENV names the destination when --env does not', () => {
  it('ALIGN_ENV=prod with no --env is prod, so no local graph is set up', async () => {
    const env = resolveUpEnv(undefined, { ALIGN_ENV: 'prod' });
    expect(env).toBe('prod');
    let setup = false;
    await runUp({ env }, { ...recorder().deps, ensureLocalGraph: async () => { setup = true; return '/x'; } });
    expect(setup).toBe(false);
  });
  it('--env wins over ALIGN_ENV', () => expect(resolveUpEnv('local', { ALIGN_ENV: 'prod' })).toBe('local'));
  it('neither: undefined, which runUp reads as local', () => expect(resolveUpEnv(undefined, {})).toBeUndefined());
});
