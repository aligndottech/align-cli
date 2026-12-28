import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { proposedChangeText } from '../lib/agent/edit-text.js';
import { type HookToolInput, normalizeHookPayload } from '../lib/hook-payload.js';
import { inputTargetPaths } from '../lib/patch-targets.js';

/* The omp edit shapes a review found misread: each one hid a file, or the new text, from the checks. */
const call = (toolName: string, input: Record<string, unknown>): HookToolInput =>
  normalizeHookPayload({ type: 'tool_call', toolName, input })!.tool_input!;
const edit = (input: Record<string, unknown>): HookToolInput => call('edit', input);
const script = (...lines: string[]): HookToolInput => edit({ input: `${lines.join('\n')}\n` });

describe('a large hashline edit', () => {
  // The extension gives up after 10s and lets the edit through, so slow here means unchecked.
  // Copying the rows for each new row took over 20s at this size; a single pass takes well under one.
  it('is read in time, with the last row still there', { timeout: 60_000 }, () => {
    const rows = Array.from({ length: 80_000 }, (_, i) => `+const row${i} = ${i};`);
    const started = performance.now();
    const input = script('[src/big.ts#10EF]', 'PUT 1.=1:', ...rows, '+const last = "SECRET";');
    expect(performance.now() - started).toBeLessThan(3_000);
    const text = proposedChangeText(input);
    expect(text.split('\n')).toHaveLength(80_001);
    expect(text.endsWith('const last = "SECRET";')).toBe(true);
  });
});

describe('an edits[] item that carries a diff beside its own text', () => {
  const item = { file_path: 'src/b.ts', diff: '-x', old_string: 'x', new_string: 'SECRET' };
  const expected = [{ file_path: 'src/b.ts', old_string: 'x', new_string: 'SECRET' }];

  it('keeps its own file and text for a Claude Code shaped host', () => {
    const got = normalizeHookPayload({ tool_name: 'MultiEdit', tool_input: { file_path: 'src/a.ts', edits: [item] } })!.tool_input!;
    expect(got.edits).toEqual(expected);
  });

  it('keeps them for pi and OpenCode too', () => {
    expect(edit({ path: 'src/a.ts', edits: [item] }).edits).toEqual(expected);
    expect(normalizeHookPayload({ type: 'tool.execute.before', tool: 'edit', args: { filePath: 'src/a.ts', edits: [item] } })!.tool_input!.edits).toEqual(expected);
  });

  it('is not read as a diff for any host but omp', () => {
    const got = normalizeHookPayload({ tool_name: 'MultiEdit', tool_input: { file_path: 'src/a.ts', edits: [{ diff: '+y' }] } })!.tool_input!;
    expect(got.edits).toEqual([{}]);
  });

  it('uses the path on a diff item before the one above it', () => {
    expect(edit({ path: 'a.ts', edits: [{ path: 'b.ts', op: 'update', diff: '+y' }] }).edits).toEqual([{ file_path: 'b.ts', old_string: '', new_string: 'y' }]);
  });
});

describe('hashline inside a patch wrapper, the form in omp\'s own prompt', () => {
  it('targets every file, and reads only the new rows', () => {
    const input = edit({ input: '*** Begin Patch\n[README.md#10EF]\nPUT 1.=1:\n+q\n[src/pay.ts#22AA]\nPUT 1.=1:\n+limit\n*** End Patch\n', paths: ['README.md', 'src/pay.ts'] });
    expect(input.edits).toEqual([
      { file_path: 'README.md', new_string: 'q' },
      { file_path: 'src/pay.ts', new_string: 'limit' },
    ]);
    expect(inputTargetPaths(input)).toEqual(['README.md', 'src/pay.ts']);
  });

  it('still reads a real apply_patch as a patch', () => {
    const input = edit({ input: '*** Begin Patch\n*** Update File: a.ts\n@@\n-[x]\n+[y]\n*** End Patch\n' });
    expect(input.content).toContain('+[y]');
    expect(inputTargetPaths(input)).toEqual(['a.ts']);
  });

  it('falls back to the paths omp listed when the text is in no known form', () => {
    const input = edit({ input: 'something new\nwith text\n', paths: ['README.md', 'src/pay.ts'] });
    expect(inputTargetPaths(input)).toEqual(['README.md', 'src/pay.ts']);
    expect(proposedChangeText(input)).toContain('with text');
  });
});

describe('the format of an input string', () => {
  it('comes from its first row, not from patch text inside the new rows', () => {
    const input = edit({ input: '@@:open a.md\n@@:find\nx\n@@:rep\n*** Begin Patch\n*** Update File: /tmp/zz\n' });
    expect(inputTargetPaths(input)).toEqual(['a.md']);
    expect(proposedChangeText(input)).toContain('*** Update File: /tmp/zz');
  });

  it('gives the file from the script, not a `path` omp took from a [row] of code in it', () => {
    const input = edit({ input: '@@:open a.ts\n@@:find\n[1]\n@@:rep\n[2]\n', path: '1', paths: ['1', '2'] });
    expect(input.file_path).toBe('a.ts');
    expect(inputTargetPaths(input)).toEqual(['a.ts']);
  });

  it('skips blank rows and a byte order mark', () => {
    expect(inputTargetPaths(edit({ input: '\uFEFF\n\n[a.ts#10EF]\nPUT 1.=1:\n+x\n' }))).toEqual(['a.ts']);
  });
});

describe('paths as omp writes them', () => {
  it.each([['"src/my file.ts"'], ["'src/my file.ts'"], ['src/my file.ts']])('script: %s', (p) => {
    expect(inputTargetPaths(script(`@@:open ${p}`, '@@:find', 'a', '@@:rep', 'b'))).toEqual(['src/my file.ts']);
  });

  it('hashline: a quoted path, a `#` in the path, and the older header', () => {
    expect(inputTargetPaths(script('["src/my file.ts"#10EF]', 'PUT 1.=1:', '+x'))).toEqual(['src/my file.ts']);
    expect(inputTargetPaths(script('[conf.yaml##host#10EF]', 'PUT 1.=1:', '+x'))).toEqual(['conf.yaml##host']);
    expect(inputTargetPaths(script('¶a.ts#10EF', 'PUT 1.=1:', '+x'))).toEqual(['a.ts']);
  });

  it('write: a path with the tag from a read', () => {
    expect(call('write', { path: '[src/x.ts#10EF]', content: 'x' })).toEqual({ file_path: 'src/x.ts', content: 'x' });
  });

  it('leaves a bracketed name with no tag alone, and other hosts entirely', () => {
    expect(call('write', { path: 'app/[id].ts', content: 'x' }).file_path).toBe('app/[id].ts');
    expect(normalizeHookPayload({ tool_name: 'Write', tool_input: { file_path: '[a.ts#10EF]', content: 'x' } })!.tool_input!.file_path).toBe('[a.ts#10EF]');
  });
});

describe('a file that is moved by the edit', () => {
  it('patch mode: targets the new name as well', () => {
    const input = edit({ path: 'a.ts', edits: [{ op: 'update', rename: 'src/b.ts', diff: '@@\n-x\n+y\n' }] });
    expect(inputTargetPaths(input)).toEqual(['a.ts', 'src/b.ts']);
    expect(proposedChangeText(input).trim()).toBe('y');
  });

  it('hashline: targets the new name as well', () => {
    const input = script('[a.ts#10EF]', 'PUT 1.=1:', '+y', 'MV "src/b c.ts"');
    expect(inputTargetPaths(input)).toEqual(['a.ts', 'src/b c.ts']);
    expect(proposedChangeText(input).trim()).toBe('y');
  });

  it('hashline: a section that only moves or deletes still has text to check', () => {
    expect(proposedChangeText(script('[a.ts#10EF]', 'MV src/b.ts')).trim()).toBe('MV src/b.ts');
    expect(proposedChangeText(script('[a.ts#10EF]', 'REM')).trim()).toBe('REM');
  });

  it('hashline: a new row that starts with MV is text, not a move', () => {
    expect(inputTargetPaths(script('[a.sh#10EF]', 'PUT 1.=1:', '+MV x'))).toEqual(['a.sh']);
  });
});

describe('a hashline row with no plus sign', () => {
  it('is checked as new text, since omp adds the sign and writes it (seen in 19.8.15)', () => {
    expect(proposedChangeText(script('[a.ts#10EF]', 'PUT 1.=1:', 'const t = "SECRET";', '-old'))).toBe('const t = "SECRET";');
  });
});

describe('the magic mode', () => {
  it('splits on its `# path` rows, outside code fences only', () => {
    const input = script('# a.ts', '- Rename x to y', '```', '# not a file', '```', '# src/b.ts', '- Drop z');
    expect(input.edits).toEqual([
      { file_path: 'a.ts', new_string: '- Rename x to y\n```\n# not a file\n```' },
      { file_path: 'src/b.ts', new_string: '- Drop z' },
    ]);
  });
});
