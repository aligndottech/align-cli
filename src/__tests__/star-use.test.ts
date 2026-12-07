import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConfigStore, type StarState } from '../lib/config.js';
import { countsAsStarUse, recordStarUse, recordStarUseVia, STAR_THRESHOLD, type StarUseStore } from '../lib/star-use.js';
import { DOCTOR_ENV } from '../lib/telemetry-env.js';

/**
 * Test List, counting the uses that earn a star ask (ALI-2322):
 * - Which verdicts count: aligned, conflicting and related do (the graph had something to say); unknown,
 *   not_applicable and no_context do not (a check that could not run, or found nothing, is not value).
 * - Counting: each counted verdict adds one; an uncounted one writes nothing.
 * - Bounded writes: a hook is a new process per edit, so once the threshold is reached, or the ask has happened,
 *   nothing more is written.
 * - Not a person's agent: `align doctor` drives the MCP server with a real question and marks its child with ALIGN_DOCTOR; that is not use.
 * - Result: 'settled' once nothing more will ever be written (the fifth use, or already at five, or already asked), so a long-lived
 *   caller can stop opening the store; 'counted' for a write that is not the last; 'ignored' for everything else.
 * - Never throws: a store that cannot be read or written costs the count, never the hook or the tool call.
 * - Disk: the counter, the asked time and the outcome survive a fresh config store, and the asked time is the FIRST one.
 */
const confDir = vi.hoisted(() => ({ value: '' }));
vi.mock('conf', async (importOriginal) => {
  const Real = (await importOriginal<{ default: new (o: Record<string, unknown>) => object }>()).default;
  function ScratchConf(opts: Record<string, unknown>): object {
    if (!confDir.value) throw new Error('star-use.test: no scratch config directory set; refusing the real home');
    return new Real({ ...opts, cwd: confDir.value });
  }
  return { default: ScratchConf };
});

function fakeStore(initial: StarState = {}): StarUseStore & { state: StarState; writes: number[] } {
  const f = { state: { ...initial }, writes: [] as number[] };
  return Object.assign(f, {
    getStarState: () => ({ ...f.state }),
    setStarUses: (n: number) => { f.writes.push(n); f.state = { ...f.state, uses: n }; },
  });
}

describe('which verdicts count', () => {
  it.each(['aligned', 'conflicting', 'related'])('%s counts', (v) => {
    expect(countsAsStarUse(v)).toBe(true);
  });
  it.each(['unknown', 'not_applicable', 'no_context', '', 'something-new'])('%s does not count', (v) => {
    expect(countsAsStarUse(v)).toBe(false);
  });
});

describe('counting', () => {
  it('the threshold is five', () => {
    expect(STAR_THRESHOLD).toBe(5);
  });
  it('a counted verdict adds one to whatever is there', () => {
    const s = fakeStore();
    recordStarUse(s, 'related');
    expect(s.state.uses).toBe(1);
    recordStarUse(s, 'conflicting');
    expect(s.state.uses).toBe(2);
  });
  it('an uncounted verdict writes nothing', () => {
    const s = fakeStore({ uses: 2 });
    recordStarUse(s, 'unknown');
    recordStarUse(s, 'no_context');
    expect(s.writes).toEqual([]);
  });
  it('the fifth use is written; the sixth is not, and neither is any later one', () => {
    const s = fakeStore({ uses: STAR_THRESHOLD - 1 });
    recordStarUse(s, 'aligned');
    expect(s.writes).toEqual([STAR_THRESHOLD]);
    recordStarUse(s, 'aligned');
    recordStarUse(s, 'related');
    expect(s.writes).toEqual([STAR_THRESHOLD]);
  });
  it('writes nothing once the ask has happened, even with a low count', () => {
    const s = fakeStore({ uses: 1, shownAt: '2026-12-07T10:00:00.000Z', outcome: 'declined' });
    recordStarUse(s, 'aligned');
    expect(s.writes).toEqual([]);
  });
});

describe('the result says whether anything more will ever be written', () => {
  it('a write below the threshold is counted, and the write that reaches it is settled', () => {
    const s = fakeStore({ uses: STAR_THRESHOLD - 2 });
    expect(recordStarUse(s, 'aligned')).toBe('counted');
    expect(recordStarUse(s, 'aligned')).toBe('settled');
  });
  it('already at the threshold, or already asked, is settled without a write', () => {
    expect(recordStarUse(fakeStore({ uses: STAR_THRESHOLD }), 'aligned')).toBe('settled');
    const asked = fakeStore({ uses: 1, shownAt: '2026-12-07T10:00:00.000Z', outcome: 'declined' });
    expect(recordStarUse(asked, 'aligned')).toBe('settled');
    expect(asked.writes).toEqual([]);
  });
  it('an uncounted verdict is ignored, and settles nothing', () => {
    expect(recordStarUse(fakeStore({ uses: STAR_THRESHOLD }), 'unknown')).toBe('ignored');
  });
  it('a store that cannot be read is ignored', () => {
    expect(recordStarUse({ getStarState: () => { throw new Error('locked'); }, setStarUses: () => undefined }, 'aligned')).toBe('ignored');
  });
  it('the lazy form gives the same answers, and ignores a store that cannot be opened', () => {
    expect(recordStarUseVia(() => fakeStore({ uses: STAR_THRESHOLD - 1 }), 'related')).toBe('settled');
    expect(recordStarUseVia(() => { throw new Error('EACCES'); }, 'related')).toBe('ignored');
  });
});

describe('align doctor is not a person using their agent', () => {
  it('writes nothing and opens nothing while ALIGN_DOCTOR=1', () => {
    const s = fakeStore();
    const open = vi.fn(() => s);
    expect(recordStarUse(s, 'related', { [DOCTOR_ENV]: '1' })).toBe('ignored');
    expect(recordStarUseVia(open, 'related', { [DOCTOR_ENV]: '1' })).toBe('ignored');
    expect(s.writes).toEqual([]);
    expect(open).not.toHaveBeenCalled();
  });
  it('counts as normal with the variable absent or not 1', () => {
    const s = fakeStore();
    recordStarUse(s, 'related', {});
    recordStarUse(s, 'related', { [DOCTOR_ENV]: '0' });
    expect(s.state.uses).toBe(2);
  });
});

describe('never throws', () => {
  it('a store that cannot be read', () => {
    const s: StarUseStore = { getStarState: () => { throw new Error('locked'); }, setStarUses: () => undefined };
    expect(() => recordStarUse(s, 'aligned')).not.toThrow();
  });
  it('a store that cannot be written', () => {
    const s: StarUseStore = { getStarState: () => ({}), setStarUses: () => { throw new Error('read-only'); } };
    expect(() => recordStarUse(s, 'aligned')).not.toThrow();
  });
});

describe('opening the store lazily (the MCP wrapper has no store in hand)', () => {
  it('opens the store and counts a counted verdict', () => {
    const s = fakeStore();
    recordStarUseVia(() => s, 'related');
    expect(s.state.uses).toBe(1);
  });
  it('an uncounted verdict never opens the store at all', () => {
    const open = vi.fn(() => fakeStore());
    recordStarUseVia(open, 'unknown');
    recordStarUseVia(open, 'not_applicable');
    expect(open).not.toHaveBeenCalled();
  });
  it('a store that cannot be opened costs the count, never the tool call', () => {
    expect(() => recordStarUseVia(() => { throw new Error('EACCES'); }, 'aligned')).not.toThrow();
  });
});

describe('on disk', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'align-star-use-')); confDir.value = dir; });
  afterEach(() => { confDir.value = ''; fs.rmSync(dir, { recursive: true, force: true }); });

  it('a fresh install has no state at all', () => {
    expect(createConfigStore().getStarState()).toEqual({});
  });
  it('the count survives a fresh config store', () => {
    createConfigStore().setStarUses(3);
    expect(createConfigStore().getStarState().uses).toBe(3);
    createConfigStore().setStarUses(4);
    expect(createConfigStore().getStarState().uses).toBe(4);
  });
  it('the asked time and outcome are stored, and the first asked time is kept when the outcome is updated', () => {
    const c = createConfigStore();
    c.markStarAsked('link-shown');
    const first = createConfigStore().getStarState();
    expect(first.outcome).toBe('link-shown');
    expect(Number.isNaN(Date.parse(first.shownAt ?? ''))).toBe(false);
    createConfigStore().markStarAsked('starred');
    const second = createConfigStore().getStarState();
    expect(second.outcome).toBe('starred');
    expect(second.shownAt).toBe(first.shownAt);
  });
  it('the config file holds a number, a time and a word, and nothing else about the ask', () => {
    const c = createConfigStore();
    c.setStarUses(5);
    c.markStarAsked('declined');
    const files = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
    const all = JSON.parse(files.find((t) => t.includes('starUses')) ?? '{}') as Record<string, unknown>;
    expect(Object.keys(all).filter((k) => k.startsWith('star')).sort()).toEqual(['starPromptOutcome', 'starPromptShownAt', 'starUses']);
  });
});
