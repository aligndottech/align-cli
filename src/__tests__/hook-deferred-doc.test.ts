/**
 * The docs say what the default edit hook does. Two facts in them are checked against the code, so they cannot
 * drift: the variable that turns the background check off, and the host timeout the default deadline has to stay under.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFERRED_ENV } from '../lib/hook-deferred.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

describe('the deferred verdict is documented where people look', () => {
  it.each([['README.md'], ['docs/agent-hooks.md'], ['docs/check.md']])('%s names the opt-out variable', (file) => {
    expect(read(file)).toContain(DEFERRED_ENV);
  });

  it('the shipped Codex hook timeout is the number the docs build their advice on', () => {
    const hooks = JSON.parse(read('plugins/align/hooks/codex-hooks.json')) as { hooks: { PreToolUse: Array<{ hooks: Array<{ timeout: number }> }> } };
    const timeout = hooks.hooks.PreToolUse[0]?.hooks[0]?.timeout;
    // Positive control: the file parsed and carried a number, so the doc assertions below are about a real value.
    expect(timeout).toBeTypeOf('number');
    expect(read('docs/agent-hooks.md')).toContain(`\`timeout: ${timeout}\``);
    expect(read('README.md')).toContain(`${timeout} seconds`);
  });

  it('says a verdict computed after the window arrives on the next edit, and that the default blocks nothing', () => {
    const doc = read('docs/agent-hooks.md');
    expect(doc).toContain('On your next edit to the same file, it shows the result.');
    expect(doc).toContain('It is advice and blocks nothing');
  });
});
