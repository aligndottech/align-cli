/**
 * The no-answer list of `align ask` is scannable, deterministic and honest.
 * Display only: --json and the synthesis path must not move.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearTelemetryEnv } from './helpers/telemetry-env.js';
import { Command } from 'commander';
import { readFileSync } from 'node:fs';
import type * as LocalLlm from '../lib/local-llm.js';
import type * as NodeFs from 'node:fs';

vi.mock('ora', () => ({ default: () => ({ start() { return this; }, stop: vi.fn(), fail: vi.fn() }) }));
vi.mock('node:fs', async (importActual) => ({ ...(await importActual<typeof NodeFs>()), existsSync: vi.fn().mockReturnValue(false) }));

const envMode = vi.hoisted(() => ({ mode: 'local-embedded' as string }));
vi.mock('../lib/config.js', () => ({
  createConfigStore: vi.fn(() => ({
    getEnvironment: vi.fn(() => ({ mode: envMode.mode })),
    getConnectorFields: vi.fn(() => null),
    isConnected: vi.fn(() => false),
    isAskKeyOfferDismissed: () => true,
  })),
}));
vi.mock('../lib/resolve-env.js', () => ({ resolveEnv: vi.fn().mockReturnValue('local') }));
vi.mock('../lib/usage-telemetry.js', () => ({ recordFunnelStage: vi.fn() }));
vi.mock('../lib/git.js', () => ({
  getGitIdentities: async () => ({ email: null, name: null }),
  hasOtherCommitters: async () => false,
}));

const synthesiseDetailed = vi.hoisted(() => vi.fn());
vi.mock('../lib/local-llm.js', async (importActual) => ({
  ...(await importActual<typeof LocalLlm>()),
  synthesiseDetailed,
}));

const searchDecisions = vi.hoisted(() => vi.fn());
vi.mock('../lib/gateway-client.js', () => ({
  createGatewayClient: vi.fn(() => ({ searchDecisions, listDecisions: vi.fn().mockResolvedValue([]) })),
}));

import { registerAskCommand } from '../commands/why.js';

const output: string[] = [];
async function ask(...extra: string[]) {
  output.length = 0;
  const program = new Command();
  registerAskCommand(program);
  await program.parseAsync(['node', 'align', 'ask', 'why postgres', ...extra]);
  return output.join('\n');
}
const setTTY = (v: boolean) => {
  Object.defineProperty(process.stdin, 'isTTY', { value: v, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: v, configurable: true });
};
const NO_PROVIDER = { ok: false, failure: { kind: 'no_provider' } };

const WORDS = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima';
const longBody = Array.from({ length: 40 }, (_, i) => `row${i} ${WORDS}`).join('\n');
const hit = (n: number, sim: number, summary: string) => ({
  id: `id-${n}`, title: `Decision ${n}`, summary, platform: 'git', similarity: sim,
  source_url: null, decided_at: '2026-01-02T00:00:00Z',
});
const respond = (results: ReturnType<typeof hit>[]) =>
  searchDecisions.mockResolvedValue({ results, count: results.length, strategy: 'semantic', scope: null });

beforeEach(() => {
  clearTelemetryEnv();
  envMode.mode = 'local-embedded';
  synthesiseDetailed.mockReset();
  synthesiseDetailed.mockResolvedValue(NO_PROVIDER);
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { output.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { output.push(String(s)); return true; }) as never);
});
afterEach(() => { vi.restoreAllMocks(); setTTY(false); });

describe('excerpt per match', () => {
  it('shows a short word-boundary excerpt with an ellipsis, not the 40-line body', async () => {
    respond([hit(1, 0.6, longBody)]);
    const out = await ask();
    expect(out).toContain('row0 alpha bravo');
    expect(out).not.toContain('row39');
    expect(out).toMatch(/\.\.\."/);
    expect(out.split('\n').length).toBeLessThan(30);
  });
  it('does not repeat the title inside the excerpt', async () => {
    respond([hit(1, 0.6, 'Decision 1 the actual body')]);
    const out = await ask();
    expect(out).toContain('"the actual body"');
  });
  it('leaves a short body whole, no ellipsis', async () => {
    respond([hit(1, 0.6, 'kept whole, two words more')]);
    const out = await ask();
    expect(out).toContain('"kept whole, two words more"');
    expect(out).not.toContain('...');
  });
});

describe('display cap', () => {
  it('prints 3 matches with no cap line', async () => {
    respond([1, 2, 3].map((n) => hit(n, 0.6, `s${n}`)));
    const out = await ask();
    expect(out).toContain('Decision 3');
    expect(out).not.toMatch(/and \d+ more/);
  });
  it('prints 5 of 30 and says how to see the rest', async () => {
    respond(Array.from({ length: 30 }, (_, n) => hit(n + 1, 0.6, `s${n}`)));
    const out = await ask();
    expect(out).toContain('Decision 5');
    expect(out).not.toContain('Decision 6 (');
    expect(out).toContain('... and 25 more (use --limit 30)');
  });
  it('an explicit --limit shows every match returned', async () => {
    respond(Array.from({ length: 7 }, (_, n) => hit(n + 1, 0.6, `s${n}`)));
    const out = await ask('--limit', '7');
    expect(out).toContain('Decision 7');
    expect(out).not.toMatch(/and \d+ more/);
  });
});

describe('weak matches', () => {
  it('says weak when every score is below the floor, and still lists them', async () => {
    respond([hit(1, 0.42, 'a'), hit(2, 0.26, 'b')]);
    const out = await ask();
    expect(out).toContain('weak matches');
    expect(out).toContain('Decision 1');
    expect(out).toContain('(26% weak match)');
  });
  it('does not call a set weak when one match clears the floor, and marks only the low one', async () => {
    respond([hit(1, 0.62, 'a'), hit(2, 0.27, 'b')]);
    const out = await ask();
    expect(out).not.toContain('weak matches');
    expect(out).toContain('(62% match)');
    expect(out).toContain('(27% weak match)');
  });
  it('judges weakness over the rows shown: a strong match hidden past the cap does not change the header', async () => {
    respond([...Array.from({ length: 5 }, (_, n) => hit(n + 1, 0.3, 's')), hit(6, 0.62, 's')]);
    const out = await ask();
    expect(out).toContain('all weak matches');
    expect(out).not.toContain('Decision 6 (');
  });
  it('does not add the weak marker to a file-path lookup', async () => {
    respond([hit(1, 0.3, 'a')]);
    const { existsSync } = await import('node:fs');
    vi.mocked(existsSync).mockReturnValue(true);
    const out = await ask('--json').then(() => { output.length = 0; const p = new Command(); registerAskCommand(p); return p.parseAsync(['node', 'align', 'ask', './src/x.ts']).then(() => output.join('\n')); });
    vi.mocked(existsSync).mockReturnValue(false);
    expect(out).toContain('Decision 1');
    expect(out).toContain('(30% match)');
    expect(out).not.toContain('related decision');
  });
  it('marks nothing weak outside local mode, where scores are on another scale', async () => {
    envMode.mode = 'auth';
    respond([hit(1, 0.3, 'a')]);
    const out = await ask();
    expect(out).not.toContain('weak');
    expect(out).toContain('(30% match)');
  });
});

describe('summary line and guidance order', () => {
  const NOAI = 'no AI model is set up, so no answer was written';
  beforeEach(() => respond([hit(1, 0.6, 'a'), hit(2, 0.7, 'b')]));
  it('non-TTY: one-line summary first, guidance after the list', async () => {
    setTTY(false);
    const out = await ask();
    const lines = out.split('\n').filter((l) => l.trim());
    expect(lines[0]).toContain(`2 related decisions`);
    expect(lines[0]).toContain(NOAI);
    expect(out.indexOf('Decision 2')).toBeLessThan(out.indexOf('Any one of these works'));
  });
  it('TTY: guidance above the list', async () => {
    setTTY(true);
    const out = await ask();
    expect(out.indexOf('Any one of these works')).toBeLessThan(out.indexOf('Decision 1'));
    expect(out).toContain(NOAI);
  });
  it('singular noun for one match', async () => {
    respond([hit(1, 0.6, 'a')]);
    expect(await ask()).toContain('1 related decision, ');
  });
});

describe('synthesis path unchanged', () => {
  it('prints the answer and Sources, no list header or excerpt, when a provider answers', async () => {
    respond([hit(1, 0.3, longBody)]);
    synthesiseDetailed.mockResolvedValue({ ok: true, text: 'We chose Postgres.' });
    const out = await ask();
    expect(out).toContain('We chose Postgres.');
    expect(out).toContain('Sources:');
    expect(out).not.toContain('related decision');
    expect(out).not.toContain('weak');
  });
});

describe('--json keeps every existing field (reason is additive)', () => {
  it('matches the pre-change golden on all existing fields; each result gains reason only', async () => {
    respond([hit(1, 0.42, longBody), hit(2, 0.9, 'b')]);
    const out = await ask('--json');
    // Golden captured from origin/main (28c97cd) before the renderer change.
    const golden = JSON.parse(readFileSync(new URL('./fixtures/ask-json-golden-main.json', import.meta.url), 'utf8'));
    const now = JSON.parse(out);
    expect(now.results.map((r: Record<string, unknown>) => Object.keys(r).filter((k) => k !== 'reason'))).toEqual(
      golden.results.map((r: Record<string, unknown>) => Object.keys(r)));
    expect({ ...now, results: now.results.map(({ reason: _r, ...rest }: Record<string, unknown>) => rest) }).toEqual(golden);
    expect(now.results.map((r: Record<string, unknown>) => r['reason'])).toEqual([null, null]);
  });
  it('carries the extracted reason in --json', async () => {
    respond([hit(1, 0.6, 'We dropped it because it was slow on big bodies.')]);
    expect(JSON.parse(await ask('--json')).results[0].reason).toBe('We dropped it because it was slow on big bodies.');
  });
});

describe('stated reason in the no-answer list', () => {
  const BODY = 'Decision 1\n\nWe dropped it because it buffered whole bodies.\n\nSigned-off-by: A <a@b.c>';
  it('shows Why: <reason> under the title instead of the excerpt', async () => {
    respond([hit(1, 0.6, BODY)]);
    const out = await ask();
    expect(out).toContain('Why: We dropped it because it buffered whole bodies.');
    expect(out).not.toContain('Signed-off-by');
  });
  it('the fallback excerpt never shows the importer Author/Date/Files/URL block', async () => {
    respond([hit(1, 0.6, 'Decision 1\n\n* Updated find-my-way\n* Updated test\n\nAuthor: Tomas\n\nDate: 2019-02-17T19:44:49+01:00\n\nFiles changed:\ndocs/Server.md\n\nURL: https://github.com/o/r/commit/abc1234')]);
    const out = await ask();
    expect(out).toContain('"* Updated find-my-way * Updated test"');
    expect(out).not.toMatch(/Author:|Date:|Files changed/);
  });
  it('falls back to the excerpt when no reason is stated', async () => {
    respond([hit(1, 0.6, 'kept whole, two words more')]);
    const out = await ask();
    expect(out).toContain('"kept whole, two words more"');
    expect(out).not.toContain('Why:');
  });
  it('puts the top strong match in a Best match line in the header block', async () => {
    respond([hit(1, 0.6, BODY), hit(2, 0.7, 'x')]);
    const out = await ask();
    expect(out).toContain('Best match: Decision 1 (60%)');
    expect(out.indexOf('Best match:')).toBeLessThan(out.indexOf('Decision 2'));
    expect(out.indexOf('Best match:')).toBeLessThan(out.indexOf('Any one of these works'));
  });
  it('never puts a weak top match in Best match, though its Why: row still shows', async () => {
    respond([hit(1, 0.3, BODY)]);
    const out = await ask();
    expect(out).not.toContain('Best match');
    expect(out).toContain('Why: We dropped it');
  });
  it('no Best match line when the top match has no reason, or outside local mode', async () => {
    respond([hit(1, 0.6, 'plain words only here')]);
    expect(await ask()).not.toContain('Best match');
    envMode.mode = 'auth';
    respond([hit(1, 0.6, BODY)]);
    expect(await ask()).not.toContain('Best match');
  });
  it('the synthesis path is untouched: no Best match, no Why:', async () => {
    respond([hit(1, 0.6, BODY)]);
    synthesiseDetailed.mockResolvedValue({ ok: true, text: 'We chose Postgres.' });
    const out = await ask();
    expect(out).not.toContain('Best match');
    expect(out).not.toContain('Why:');
  });
});

describe('trailers and the gap hint in the printed list', () => {
  const TRAILERS = '\n\n---------\n\nSigned-off-by: Ann Dev <ann@example.test>\nCo-authored-by: Bob Dev <bob@example.test>';
  const withRef = (h: ReturnType<typeof hit>) => ({ ...h, external_references: [{ platform: 'code' }] });

  it('quotes the body, not the trailers, when a body is followed by trailers', async () => {
    respond([hit(1, 0.6, `Decision 1\n\nClamp the status code into the valid range.${TRAILERS}`)]);
    const out = await ask();
    expect(out).toContain('"Clamp the status code into the valid range."');
    expect(out).not.toContain('Signed-off-by');
    expect(out).not.toContain('Co-authored-by');
    expect(out).not.toContain('---------');
  });
  it('prints no quote line when the body is only trailers', async () => {
    respond([hit(1, 0.6, `Decision 1${TRAILERS}`)]);
    const out = await ask();
    expect(out).not.toContain('"Decision 1"');
    expect(out).not.toContain('Signed-off-by');
    expect(out).toContain('Decision 1');
  });
  it('prints the unreadable-ref hint once after 3 affected rows, with the count', async () => {
    respond([1, 2, 3, 4].map((n) => (n === 4 ? hit(n, 0.6, 's') : withRef(hit(n, 0.6, `s${n}`)))));
    const out = await ask();
    expect(out.match(/I can't read/g)).toHaveLength(1);
    expect(out).toContain("3 of these cite an issue-tracker ref I can't read - align connect github or align connect gitlab");
    expect(out.indexOf("I can't read")).toBeGreaterThan(out.indexOf('Decision 4'));
  });
  it('prints no hint when no row has a gap', async () => {
    respond([hit(1, 0.6, 's1'), hit(2, 0.6, 's2')]);
    expect(await ask()).not.toContain("I can't read");
  });
  it('under a written answer: hint once, one blank line after it, never two', async () => {
    synthesiseDetailed.mockResolvedValue({ ok: true, text: 'We chose Postgres.' });
    respond([1, 2].map((n) => withRef(hit(n, 0.6, `s${n}`))));
    const out = await ask();
    expect(out.match(/I can't read/g)).toHaveLength(1);
    expect(out).toContain("2 of these cite an issue-tracker ref I can't read");
    // join('\n') of [hint, ''] ends in one newline; [hint, '', ''] would end in two.
    expect(out).toMatch(/gitlab\n$/);
  });
});

describe('a commit trailer whose key is on no list, in the printed list', () => {
  const META = '\n\nAuthor: Ann Dev\n\nDate: 2026-01-02T00:00:00Z\n\nURL: https://github.com/o/r/commit/abc1234';
  const SESSION = 'Claude-Session: https://claude.ai/code/session_01ABC';
  const BLOCK = `\n\nCo-Authored-By: Bob Dev <bob@example.test>\n${SESSION}\nSigned-off-by: Ann Dev <ann@example.test>`;

  it('quotes the body of a stored commit without the trailer block', async () => {
    respond([hit(1, 0.6, `Decision 1\n\nClamp the status code into the valid range.${BLOCK}${META}`)]);
    const out = await ask();
    expect(out).toContain('"Clamp the status code into the valid range."');
    expect(out).not.toMatch(/Co-Authored-By|Claude-Session|Signed-off-by/);
  });
  it('prints no quote line when the body of a stored commit is only such a trailer', async () => {
    respond([hit(1, 0.6, `Decision 1\n\n${SESSION}${META}`)]);
    const out = await ask();
    expect(out).toContain('Decision 1');
    expect(out).not.toContain('Claude-Session');
    expect(out).not.toContain('"');
  });
  it('states the reason of a stored commit without the trailer under it', async () => {
    respond([hit(1, 0.6, `Decision 1\n\nWe clamp the code because clients crash on a status of 700 or more and nothing upstream checks it\n${SESSION}${META}`)]);
    const out = await ask();
    expect(out).toContain('Why: We clamp the code because');
    expect(out).not.toContain('Claude-Session');
  });
});

describe('two repos with no remote', () => {
  const pair = (scope: string | null) => searchDecisions.mockResolvedValue({
    results: ['0a1b2c', '3d4e5f'].map((repo, i) => ({ ...hit(i + 1, 0.6, `s${i}`), source_url: `git://blob/local-${repo}/main/docs/adr/0001-db.md` })),
    count: 2, strategy: 'semantic', scope,
  });

  // No --all: a search that widened, or ran outside a repository, still holds several repos.
  it.each([['listed', NO_PROVIDER], ['answered', { ok: true, text: 'Because of jsonb.' }]])(
    'says which repo each source is in when the whole graph was searched (%s)', async (_n, synthesis) => {
      synthesiseDetailed.mockResolvedValue(synthesis);
      pair(null);
      const out = await ask();
      expect(out).toContain('local repo 0a1b2c');
      expect(out).toContain('local repo 3d4e5f');
    });

  it.each([['listed', NO_PROVIDER], ['answered', { ok: true, text: 'Because of jsonb.' }]])(
    'shows the path alone when one repo was searched (%s)', async (_n, synthesis) => {
      synthesiseDetailed.mockResolvedValue(synthesis);
      pair('api');
      const out = await ask();
      expect(out).toContain('docs/adr/0001-db.md');
      expect(out).not.toContain('local repo');
    });
});
