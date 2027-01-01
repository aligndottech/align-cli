/** The wiring: what `align check` sends to be judged has Align's own setup edits taken out. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { registerCheckCommand } from '../commands/check.js';

const checkAlignment = vi.fn();
const coChangeViolations = vi.fn(async (..._: unknown[]) => []);
let mode = 'auth';
vi.mock('../lib/co-change-check.js', () => ({ coChangeViolations: (...a: unknown[]) => coChangeViolations(...a), judgeWithCoChange: vi.fn() }));
vi.mock('../lib/config.js', () => ({
  createConfigStore: vi.fn(() => ({ getEnvironment: vi.fn(() => ({ gatewayUrl: 'http://test', authToken: 'tok', tenantId: 'tid', mode })) })),
}));
vi.mock('../lib/resolve-env.js', () => ({ resolveEnv: vi.fn(() => 'prod'), resolveImportEnv: vi.fn(() => 'prod') }));
vi.mock('../lib/gateway-client.js', () => ({ createGatewayClient: vi.fn(() => ({ checkAlignment })) }));

let repo: string;
let from: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });

beforeEach(() => {
  from = process.cwd();
  repo = mkdtempSync(join(tmpdir(), 'align-own-check-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  writeFileSync(join(repo, 'CLAUDE.md'), '# Rules\n');
  writeFileSync(join(repo, 'app.ts'), 'export const a = 1;\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
  writeFileSync(join(repo, 'CLAUDE.md'), '# Rules\n\n@.align/decisions.md\n');
  writeFileSync(join(repo, 'app.ts'), 'export const a = 2;\n');
  process.chdir(repo);
  checkAlignment.mockReset().mockResolvedValue({ status: 'aligned', confidence: 1, relevant_decisions: [], conflicts: [] });
});
afterEach(() => { process.chdir(from); rmSync(repo, { recursive: true, force: true }); });

async function sentFor(...args: string[]): Promise<string> {
  const program = new Command();
  registerCheckCommand(program);
  const exit = vi.spyOn(process, 'exit').mockImplementation(((): never => { throw new Error('__exit__'); }));
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await program.parseAsync(['node', 'align', 'check', ...args]).catch(() => {});
  exit.mockRestore();
  write.mockRestore();
  log.mockRestore();
  return String(checkAlignment.mock.calls[0]?.[0]);
}

it('judges the code change without the import line setup added', async () => {
  const sent = await sentFor();
  expect(sent).toContain('app.ts');
  expect(sent).not.toContain('CLAUDE.md');
});

it('judges every file under --ci, where the change may be someone else\'s', async () => {
  expect(await sentFor('--ci')).toContain('CLAUDE.md');
});

it('leaves the same files out of the co-change rules', async () => {
  mode = 'local-embedded';
  await sentFor();
  mode = 'auth';

  expect(coChangeViolations.mock.calls[0]?.[2]).toEqual(['CLAUDE.md']);
});
