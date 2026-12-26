/** What is left when the machine cannot start the process that asks. The rest is proved through the whole command (command.test.ts). */
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';

// Out of file handles, Node gives a child with no stdin and no stdout, and says why in an 'error' event.
vi.mock('node:child_process', () => ({
  spawn: () => {
    const child = Object.assign(new EventEmitter(), { stdin: undefined, stdout: undefined, kill: () => false, unref: () => {} });
    setImmediate(() => child.emit('error', new Error('spawn EMFILE')));
    return child;
  },
}));
const { fetchApart } = await import('../../lib/tool-calls/ask-apart.js');

it('is no answer, and nothing else goes wrong, when the process that asks cannot start', async () => {
  await expect(fetchApart(1_000)('https://gw.test/tool-call-check')).rejects.toThrow('no answer');
});
