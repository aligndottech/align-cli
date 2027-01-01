/**
 * A terminal that reports a width of 0 (`script`, some task runners) made the spinner loop forever.
 * Test List:
 * 1. a terminal 0 columns wide is treated as 80
 * 2. a real width, and a pipe with no width, are left alone
 * 3. loading the startup module fixes the process's own output streams
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { giveZeroWidthAWidth } from '../lib/startup-terminal.js';

describe('a terminal that says it is 0 columns wide', () => {
  afterEach(() => vi.resetModules());

  it('is treated as 80 columns', () => {
    const stream = { isTTY: true, columns: 0 };
    giveZeroWidthAWidth(stream);
    expect(stream.columns).toBe(80);
  });

  it('leaves a real width and a pipe alone', () => {
    const narrow = { isTTY: true, columns: 40 };
    const pipe: { isTTY?: boolean; columns?: number } = {};
    giveZeroWidthAWidth(narrow);
    giveZeroWidthAWidth(pipe);
    expect(narrow.columns).toBe(40);
    expect(pipe).toEqual({});
  });

  it('is applied to stdout and stderr when the module loads', async () => {
    const before = [process.stdout, process.stderr].map((s) => [s, Object.getOwnPropertyDescriptor(s, 'isTTY'), Object.getOwnPropertyDescriptor(s, 'columns')] as const);
    try {
      for (const [s] of before) {
        Object.defineProperty(s, 'isTTY', { value: true, configurable: true, writable: true });
        Object.defineProperty(s, 'columns', { value: 0, configurable: true, writable: true });
      }
      vi.resetModules();
      await import('../lib/startup-terminal.js');
      expect([process.stdout.columns, process.stderr.columns]).toEqual([80, 80]);
    } finally {
      for (const [s, tty, cols] of before) {
        for (const [key, d] of [['isTTY', tty], ['columns', cols]] as const) {
          if (d) Object.defineProperty(s, key, d);
          else delete (s as unknown as Record<string, unknown>)[key];
        }
      }
    }
  });
});
