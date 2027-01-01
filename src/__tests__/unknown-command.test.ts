import { describe, expect, it } from 'vitest';
import { unknownCommandMessage } from '../lib/unknown-command.js';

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
