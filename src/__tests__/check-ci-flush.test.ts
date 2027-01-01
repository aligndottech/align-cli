/**
 * `--ci` wrote its JSON and called process.exit at once, so through a pipe anything past the buffer was lost:
 * 75KB of JSON arrived as 65536 bytes, which no runner can parse.
 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeStdoutFully } from '../lib/write-stdout.js';

afterEach(() => vi.restoreAllMocks());

describe('writeStdoutFully', () => {
  type Done = () => void;
  // A write can return true while the bytes are still queued, so only its callback says they are out.
  it.each([false, true])('waits for the write to complete when write returns %s', async (returns) => {
    let flushed: Done = () => {};
    const stream = Object.assign(new EventEmitter(), {
      writableLength: 1,
      write: (_: string, cb: Done) => { flushed = cb; return returns; },
    });
    vi.spyOn(process, 'stdout', 'get').mockReturnValue(stream as never);
    let done = false;
    const pending = writeStdoutFully('x').then(() => { done = true; });
    await new Promise((r) => setImmediate(r));
    expect(done).toBe(false);

    flushed();
    await pending;
    expect(done).toBe(true);
  });

  // A reader that stops early (`| head`) must not turn the check's exit code into the crash handler's.
  it('resolves when the pipe closes instead of draining', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => false);
    const pending = writeStdoutFully('x');
    process.stdout.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' }));
    await expect(pending).resolves.toBeUndefined();
  });
});
