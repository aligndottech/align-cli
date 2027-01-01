/**
 * `--ci` wrote its JSON and called process.exit at once, so through a pipe anything past the buffer was lost:
 * 75KB of JSON arrived as 65536 bytes, which no runner can parse.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeStdoutFully } from '../lib/write-stdout.js';

afterEach(() => vi.restoreAllMocks());

describe('writeStdoutFully', () => {
  it('waits for the pipe to drain when the write was buffered', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => false);
    let done = false;
    const pending = writeStdoutFully('x').then(() => { done = true; });
    await new Promise((r) => setImmediate(r));
    expect(done).toBe(false);

    process.stdout.emit('drain');
    await pending;
    expect(done).toBe(true);
  });

  it('returns at once when the write went straight through', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await expect(writeStdoutFully('x')).resolves.toBeUndefined();
  });

  // A reader that stops early (`| head`) must not turn the check's exit code into the crash handler's.
  it('resolves when the pipe closes instead of draining', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => false);
    const pending = writeStdoutFully('x');
    process.stdout.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' }));
    await expect(pending).resolves.toBeUndefined();
  });
});
