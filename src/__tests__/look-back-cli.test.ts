/** The `align look-back` command: what it asks for and what it refuses without. */
import { afterEach, describe, expect, it, vi } from 'vitest';

const { runLookBack, writeCase } = vi.hoisted(() => ({
  writeCase: vi.fn((_report: string, _fields: unknown): { file: string } | { none: string } => ({ file: '/made/up/case.html' })),
  runLookBack: vi.fn(async (_options: unknown) => ({ file: '/made/up/report.md', result: { outcomes: [], spentUsd: 0 } })),
}));
vi.mock('../lib/look-back/command.js', () => ({ runLookBack, writeCase }));
const { callChatDetailed } = vi.hoisted(() => ({ callChatDetailed: vi.fn(async (_s: string, _u: string, _o?: unknown) => ({ ok: true, text: '' })) }));
vi.mock('../lib/local-llm.js', async (original) => ({ ...(await original<object>()), callChatDetailed }));
vi.mock('../commands/default-action.js', () => ({ runDefaultAction: vi.fn() }));

import { buildProgram } from '../cli.js';

async function align(argv: string[]) {
  const said: string[] = [];
  const err = vi.spyOn(console, 'error').mockImplementation((m: unknown) => { said.push(String(m)); });
  const log = vi.spyOn(console, 'log').mockImplementation((m: unknown) => { said.push(String(m)); });
  const program = buildProgram({ exitOverride: true, output: { writeOut: () => {}, writeErr: () => {} } });
  try {
    await program.parseAsync(argv, { from: 'user' });
  } finally {
    err.mockRestore();
    log.mockRestore();
  }
  return said.join('\n');
}

afterEach(() => {
  vi.unstubAllEnvs();
  process.exitCode = 0;
  runLookBack.mockClear();
});

describe('align look-back', () => {
  it('defaults to 50 pull requests and a 10 dollar limit, with the token from the environment', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'made-up-token');
    const said = await align(['look-back', '--repo', 'acme/shop']);
    expect(runLookBack.mock.calls[0]![0]).toMatchObject({ repo: 'acme/shop', token: 'made-up-token', prs: 50, maxSpendUsd: 10 });
    expect(said).toContain('/made/up/report.md');
  });

  it('takes the number of pull requests and the spend limit', async () => {
    await align(['look-back', '--repo', 'acme/shop', '--token', 't', '--prs', '100', '--max-spend', '2.5']);
    expect(runLookBack.mock.calls[0]![0]).toMatchObject({ prs: 100, maxSpendUsd: 2.5 });
  });

  it('asks for a read-only token and runs nothing without one', async () => {
    vi.stubEnv('GITHUB_TOKEN', undefined);
    vi.stubEnv('GH_TOKEN', undefined);
    const said = await align(['look-back', '--repo', 'acme/shop']);
    expect(said).toMatch(/read-only/);
    expect(process.exitCode).toBe(1);
    expect(runLookBack).not.toHaveBeenCalled();
  });

  it('asks only the local model, and counts it as free, with --local-model', async () => {
    await align(['look-back', '--repo', 'acme/shop', '--token', 't', '--local-model']);
    const [options, deps] = runLookBack.mock.calls[0]! as unknown as [{ price?: unknown }, { call: (s: string, u: string, o: object) => Promise<unknown> }];
    expect(options.price).toEqual({ in: 0, out: 0 });
    await deps.call('s', 'u', { maxTokens: 9 });
    expect(callChatDetailed.mock.calls[0]![2]).toEqual({ maxTokens: 9, only: 'ollama' });
  });

  it('takes the model price the spend limit counts at', async () => {
    await align(['look-back', '--repo', 'acme/shop', '--token', 't', '--model-price-in', '15', '--model-price-out', '75']);
    expect(runLookBack.mock.calls[0]![0]).toMatchObject({ price: { in: 15, out: 75 } });
  });

  it('makes the one-page case from a marked list, with no token', async () => {
    vi.stubEnv('GITHUB_TOKEN', undefined);
    vi.stubEnv('GH_TOKEN', undefined);
    const said = await align(['look-back', '--case', 'list.md', '--cost', 'two days', '--price', '300', '--example', 'F2', '--next', 'more']);
    expect(writeCase).toHaveBeenCalledWith('list.md', { cost: 'two days', price: '300', example: 'F2', next: 'more' });
    expect(said).toContain('/made/up/case.html');
    expect(runLookBack).not.toHaveBeenCalled();
  });

  it('says plainly when no page is made', async () => {
    writeCase.mockReturnValueOnce({ none: 'No finding is marked real' });
    expect(await align(['look-back', '--case', 'list.md'])).toContain('No finding is marked real');
  });

  it('prints the estimate with the price it counts at, and warns when the limit will stop the run', async () => {
    runLookBack.mockImplementationOnce(async (...args: unknown[]) => {
      (args[1] as { onEstimate: (e: object) => void }).onEstimate({ calls: 443, likelyUsd: 4.4, upToUsd: 6.9 });
      return { file: '/made/up/report.md', result: { outcomes: [], spentUsd: 0 } };
    });
    const said = await align(['look-back', '--repo', 'acme/shop', '--token', 't', '--max-spend', '3', '--model-price-in', '1', '--model-price-out', '5']);
    expect(said).toContain('443 model calls, about $4.40, up to about $6.90');
    expect(said).toContain('$1 in and $5 out per million tokens');
    expect(said).toMatch(/will stop part way/);
  });

  it('asks a local model smaller questions, to fit a small window', async () => {
    await align(['look-back', '--repo', 'acme/shop', '--token', 't', '--local-model']);
    expect(runLookBack.mock.calls[0]![0]).toMatchObject({ pieceChars: 6000 });
  });
});
