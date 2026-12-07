import { describe, expect, it } from 'vitest';
import { unifiedDiff } from '../agent-connect/line-diff.js';

const FILE = '/home/d/.cursor/mcp.json';

describe('unifiedDiff', () => {
  it('is null when the text did not change, so "nothing to do" cannot be a blank diff', () => {
    expect(unifiedDiff(FILE, 'a\nb\n', 'a\nb\n')).toBeNull();
    expect(unifiedDiff(FILE, null, '')).toBeNull();
  });

  it('shows one added line with its neighbours and a correct hunk header', () => {
    const before = ['{', '  "a": 1', '}'].join('\n');
    const after = ['{', '  "a": 1,', '  "b": 2', '}'].join('\n');
    expect(unifiedDiff(FILE, before, after)).toBe(
      [`--- ${FILE}`, `+++ ${FILE}`, '@@ -1,3 +1,4 @@', ' {', '-  "a": 1', '+  "a": 1,', '+  "b": 2', ' }'].join('\n'),
    );
  });

  it('shows a changed line as one removal and one addition, and keeps only 3 lines of context', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    const after = lines.map((l) => (l === 'line 10' ? 'line ten' : l));
    const out = unifiedDiff(FILE, lines.join('\n'), after.join('\n'))!;
    expect(out).toContain('@@ -7,7 +7,7 @@');
    expect(out).toContain('-line 10\n+line ten');
    expect(out).not.toContain('line 6\n');
    expect(out).not.toContain('line 14');
  });

  it('shows a file that did not exist as all additions against /dev/null', () => {
    expect(unifiedDiff(FILE, null, 'x\ny')).toBe(['--- /dev/null', `+++ ${FILE}`, '@@ -0,0 +1,2 @@', '+x', '+y'].join('\n'));
  });

  it('shows two separate edits in one hunk without dropping the lines between them', () => {
    const before = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].join('\n');
    const after = ['a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'I', 'j'].join('\n');
    const out = unifiedDiff(FILE, before, after)!;
    expect(out).toContain('-b\n+B');
    expect(out).toContain('-i\n+I');
    for (const kept of ['c', 'd', 'e', 'f', 'g', 'h']) expect(out).toContain(` ${kept}\n`);
  });

  it('still produces a correct, if blunt, diff when the changed middle is too large to align line by line', () => {
    const before = Array.from({ length: 4000 }, (_, i) => `old ${i}`).join('\n');
    const after = Array.from({ length: 4000 }, (_, i) => `new ${i}`).join('\n');
    const out = unifiedDiff(FILE, before, after)!;
    const removed = out.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---'));
    const added = out.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'));
    expect([removed.length, added.length]).toEqual([4000, 4000]);
  });
});
