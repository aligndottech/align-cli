import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { proposedChangeText } from '../lib/agent/edit-text.js';
import { type HookToolInput, normalizeHookPayload } from '../lib/hook-payload.js';
import { inputTargetPaths } from '../lib/patch-targets.js';

/*
 * Oh My Pi (omp) runs Pi's extension events, but its `edit` tool is its own: the default mode sends one
 * string with the file name inside it, and four other modes send four other shapes. Read as Pi's, every
 * one of those is an edit with no text, and a check with no text is silent in the same way as a clean one.
 */
const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'hook-payloads');
const captured = (mode: string): HookToolInput => {
  const got = normalizeHookPayload(JSON.parse(readFileSync(join(fixtures, `omp-${mode}-pre.json`), 'utf8')));
  expect(got?.hook_event_name).toBe('PreToolUse');
  return got!.tool_input!;
};
const edit = (input: Record<string, unknown>): HookToolInput =>
  normalizeHookPayload({ type: 'tool_call', toolName: 'edit', input })!.tool_input!;
const script = (...lines: string[]): HookToolInput => edit({ input: `${lines.join('\n')}\n` });

const OLD = 'export const RETRY_LIMIT = 3;';
const NEW = 'export const RETRY_LIMIT = 1;';

describe('the edit shapes a real omp session sent (19.8.15)', () => {
  it.each(['default', 'hashline', 'patch', 'replace', 'write'])('%s: names the file and the proposed text', (mode) => {
    const input = captured(mode);
    expect(inputTargetPaths(input)).toEqual(['src/retry.ts']);
    expect(input.file_path).toBe('src/retry.ts');
    expect(proposedChangeText(input).trim()).toBe(NEW);
  });

  it.each(['default', 'patch'])('%s: carries the replaced text too, which finds who wrote it', (mode) => {
    expect(captured(mode).edits).toEqual([{ file_path: 'src/retry.ts', old_string: OLD, new_string: NEW }]);
  });

  it('apply_patch: is read as the patch it is', () => {
    const input = captured('apply-patch');
    expect(input.file_path).toBe('src/retry.ts');
    expect(input.content).toContain(`+${NEW}`);
  });
});

describe('the default mode script', () => {
  it('reads every operation of every file', () => {
    const input = script('@@:open a.ts', '@@:find', 'one', '@@:rep', 'two', '@@:find', 'x', '@@:repn', 'y', '@@:open b.ts', '@@:find', 'p', '@@:rep', 'q');
    expect(input.edits).toEqual([
      { file_path: 'a.ts', old_string: 'one', new_string: 'two' },
      { file_path: 'a.ts', old_string: 'x', new_string: 'y' },
      { file_path: 'b.ts', old_string: 'p', new_string: 'q' },
    ]);
    expect(inputTargetPaths(input)).toEqual(['a.ts', 'b.ts']);
  });

  it('reads an insertion as the anchor with the new lines beside it', () => {
    expect(script('@@:open a.ts', '@@:find', 'anchor', '@@:before', 'new').edits).toEqual([{ file_path: 'a.ts', old_string: 'anchor', new_string: 'new\nanchor' }]);
    expect(script('@@:open a.ts', '@@:find', 'anchor', '@@:after', 'new').edits).toEqual([{ file_path: 'a.ts', old_string: 'anchor', new_string: 'anchor\nnew' }]);
  });

  it('reads a replacement with no rows as a deletion', () => {
    expect(script('@@:open a.ts', '@@:find', 'gone', '@@:rep').edits).toEqual([{ file_path: 'a.ts', old_string: 'gone', new_string: '' }]);
  });

  it('takes one backslash off an escaped header row, and leaves other rows alone', () => {
    const [e] = script('@@:open a.md', '@@:find', '\\@@:open x', '\\n', '@@:rep', '\\\\@@:rep').edits!;
    expect(e).toEqual({ file_path: 'a.md', old_string: '@@:open x\n\\n', new_string: '\\@@:rep' });
  });

  it('reads CRLF rows', () => {
    expect(edit({ input: '@@:open a.ts\r\n@@:find\r\na\r\n@@:rep\r\nb\r\n' }).edits).toEqual([{ file_path: 'a.ts', old_string: 'a', new_string: 'b' }]);
  });
});

describe('the hashline mode', () => {
  it('reads the new rows under each file, and nothing for a cut', () => {
    const input = script('[a.ts#10EF]', 'PUT 1.=1:', '+one', '+two', 'CUT 4.=5', '[b.ts#22AA]', 'PUT 3.=3:', '++plus');
    expect(input.edits).toEqual([
      { file_path: 'a.ts', new_string: 'one\ntwo' },
      { file_path: 'b.ts', new_string: '+plus' },
    ]);
  });
});

describe('the patch mode', () => {
  it('reads each hunk with its context lines, on both sides', () => {
    const diff = '@@ fn a\n keep\n-old\n+new\n@@\n-x\n+y\n';
    expect(edit({ path: 'a.ts', edits: [{ op: 'update', diff }] }).edits).toEqual([
      { file_path: 'a.ts', old_string: 'keep\nold', new_string: 'keep\nnew' },
      { file_path: 'a.ts', old_string: 'x', new_string: 'y' },
    ]);
  });

  it('reads a created file as its whole content', () => {
    expect(edit({ path: 'a.ts', edits: [{ op: 'create', diff: 'const a = 1;\n' }] }).edits).toEqual([{ file_path: 'a.ts', content: 'const a = 1;\n' }]);
  });
});

describe('a script in a form this version of align does not know', () => {
  it('is checked as raw text rather than passed over in silence', () => {
    expect(proposedChangeText(script('# src/retry.ts', '- set RETRY_LIMIT to 1'))).toContain('set RETRY_LIMIT to 1');
    expect(script('# src/retry.ts', '- set RETRY_LIMIT to 1').file_path).toBe('src/retry.ts');
  });

  it('reads both when the host named some text and sent an input string too', () => {
    const text = proposedChangeText(edit({ path: 'a.ts', content: 'body', input: 'other' }));
    expect(text).toContain('body');
    expect(text).toContain('other');
  });
});
