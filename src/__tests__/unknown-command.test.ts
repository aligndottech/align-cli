import { describe, expect, it } from 'vitest';
import { Command } from 'commander';
import { suggestableNames, unknownCommandMessage } from '../lib/unknown-command.js';

const NAMES = ['ask', 'search', 'check', 'connect', 'status', 'doctor', 'local', 'login'];

describe('a mistyped command gets the command that was meant', () => {
  it.each([['serch', 'search'], ['chek', 'check'], ['stauts', 'status'], ['docter', 'doctor']])('%s -> %s', (typed, meant) => {
    expect(unknownCommandMessage(typed, NAMES)).toBe(`align ${typed} is not a command. Did you mean align ${meant}?`);
  });

  it('suggests nothing when nothing is close', () => {
    expect(unknownCommandMessage('xyzzy', NAMES)).toBe('align xyzzy is not a command. Run align --help to see the commands.');
  });

  it.each(['setup', 'init'])('sends the removed wizard command %s to bare align', (typed) => {
    expect(unknownCommandMessage(typed, NAMES)).toBe(`align ${typed} is not a command. The setup wizard is the bare command now: run align.`);
  });
});

describe('the suggestions are commands a person can run', () => {
  it.each(['imprt', 'imports', 'improt'])('%s suggests connect, never the removed import', (typed) => {
    expect(unknownCommandMessage(typed, [...NAMES, 'import'])).toBe(`align ${typed} is not a command. Did you mean align connect?`);
  });

  it('a short word needs a near miss: start is not stale', () => {
    expect(unknownCommandMessage('start', ['stale'])).toContain('align --help');
  });

  it('offers aliases of listed commands, and none of unlisted ones', () => {
    const program = new Command();
    program.command('share').alias('push');
    program.command('secret').alias('hidden');
    expect(suggestableNames(program, ['share'])).toEqual(['share', 'push']);
  });
});
