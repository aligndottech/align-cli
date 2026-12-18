import { describe, expect, it } from 'vitest';
import { normalizeHookPayload, patchTargetPaths } from '../lib/hook-payload.js';

// Codex's apply_patch (and OpenCode's, which takes the same format) names the file only inside the
// patch text. Without the path the pre-edit check retrieves from the diff alone, and a schema rename
// in schemas/v1/agenda-brief.schema.json missed the ADR on breaking schema changes (agenda-intelligence-md,
// 2 Dec 2026). The path is what ties the change to the file a decision governs.
const PATCH = [
  '*** Begin Patch',
  '*** Update File: schemas/v1/agenda-brief.schema.json',
  '@@',
  '-  "required": ["bottom_line"],',
  '+  "required": ["summary"],',
  '*** Add File: docs/notes.md',
  '+hello',
  '*** End Patch',
].join('\n');

describe('patchTargetPaths', () => {
  it('reads every updated, added or deleted file, in patch order', () => {
    expect(patchTargetPaths(PATCH)).toEqual(['schemas/v1/agenda-brief.schema.json', 'docs/notes.md']);
    expect(patchTargetPaths('*** Delete File: old/x.ts\n')).toEqual(['old/x.ts']);
  });

  it('takes the destination of a move', () => {
    expect(patchTargetPaths('*** Update File: a/old.ts\n*** Move to: b/new.ts\n@@\n-x\n+y')).toEqual(['b/new.ts']);
  });

  it('finds nothing in text that is not a patch', () => {
    expect(patchTargetPaths('echo hello > out.txt')).toEqual([]);
    expect(patchTargetPaths('+*** Update File: not/a/header.ts')).toEqual([]);
  });
});

describe('normalizeHookPayload - the file an apply_patch edits', () => {
  it('Codex: the first file in the patch becomes file_path', () => {
    const p = normalizeHookPayload({ hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: PATCH } });
    expect(p?.tool_input?.file_path).toBe('schemas/v1/agenda-brief.schema.json');
    expect(p?.tool_input?.content).toBe(PATCH);
  });

  it('OpenCode: the same for patchText', () => {
    const p = normalizeHookPayload({ type: 'tool.execute.before', tool: 'apply_patch', args: { patchText: PATCH } });
    expect(p?.tool_input?.file_path).toBe('schemas/v1/agenda-brief.schema.json');
  });

  it('a path the host already sent wins over the one in the patch', () => {
    const p = normalizeHookPayload({ hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: PATCH, file_path: 'given.ts' } });
    expect(p?.tool_input?.file_path).toBe('given.ts');
  });

  it('a Bash command that happens to contain a patch header gets no file_path', () => {
    const p = normalizeHookPayload({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: PATCH } });
    expect(p?.tool_input?.file_path).toBeUndefined();
  });
});

describe('intentLine on an apply_patch', () => {
  // The patch envelope ("*** Begin Patch", "*** Update File: ...", "@@", "*** End Patch") is syntax, not what the
  // edit is about. Left in, its words filled the intent line, and ADR 0003 ranked 26th for Vassiliy's rename; without
  // them it ranked 6th (agenda-intelligence-md, measured 3 Dec).
  it('reads the changed lines and the path, not the envelope', async () => {
    const { intentLine } = await import('../lib/edit-intent-line.js');
    const line = intentLine({ filePath: 'schemas/v1/agenda-brief.schema.json', text: PATCH });
    for (const w of ['begin', 'patch', 'update', 'file', 'end']) expect(line.split(' ')).not.toContain(w);
    expect(line.split(' ')).toEqual(expect.arrayContaining(['agenda', 'brief', 'schema', 'bottom', 'line', 'summary']));
  });
});

describe('normalizeHookPayload - multi-file edits[] batches', () => {
  it('preserves per-edit file_path/filePath/path and optional content on Claude/Cursor/Codex payloads', () => {
    const p = normalizeHookPayload({
      hook_event_name: 'PreToolUse',
      tool_name: 'MultiEdit',
      tool_input: {
        edits: [
          { path: 'README.md', old_string: 'old doc', new_string: 'new doc' },
          { filePath: 'src/a.ts', oldString: 'a = 1', newString: 'a = 2' },
          { file_path: 'src/b.ts', content: 'export const b = 3;\n' },
        ],
      },
    });
    expect(p?.tool_input?.file_path).toBe('README.md');
    expect(p?.tool_input?.edits).toEqual([
      { file_path: 'README.md', old_string: 'old doc', new_string: 'new doc' },
      { file_path: 'src/a.ts', old_string: 'a = 1', new_string: 'a = 2' },
      { file_path: 'src/b.ts', content: 'export const b = 3;\n' },
    ]);
  });

  it('preserves per-edit paths and content on pi, OpenCode, and Copilot batch payloads', () => {
    const pi = normalizeHookPayload({
      type: 'tool_call',
      toolName: 'batch_edit',
      input: {
        edits: [
          { path: 'src/a.ts', oldText: 'x', newText: 'y' },
          { filePath: 'src/b.ts', content: 'export const b = 1;\n' },
        ],
      },
    });
    expect(pi?.tool_input).toEqual({
      file_path: 'src/a.ts',
      edits: [
        { file_path: 'src/a.ts', old_string: 'x', new_string: 'y' },
        { file_path: 'src/b.ts', content: 'export const b = 1;\n' },
      ],
    });

    const oc = normalizeHookPayload({
      type: 'tool.execute.before',
      tool: 'batch_edit',
      args: { edits: [{ filePath: 'src/c.ts', oldString: 'o', newString: 'n' }] },
    });
    expect(oc?.tool_input).toEqual({
      file_path: 'src/c.ts',
      edits: [{ file_path: 'src/c.ts', old_string: 'o', new_string: 'n' }],
    });

    const copilot = normalizeHookPayload({
      toolName: 'batch_edit',
      toolArgs: { edits: [{ path: 'src/d.ts', content: 'hello' }] },
    });
    expect(copilot?.tool_input?.file_path).toBe('src/d.ts');
    expect(copilot?.tool_input?.edits).toEqual([{ file_path: 'src/d.ts', content: 'hello' }]);
  });

  it('stamps top-level file_path onto items lacking their own path only in mixed multi-file batches', () => {
    const mixed = normalizeHookPayload({
      hook_event_name: 'PreToolUse',
      tool_name: 'MultiEdit',
      tool_input: {
        file_path: 'README.md',
        edits: [
          { old_string: 'doc1', new_string: 'doc2' },
          { file_path: 'src/a.ts', old_string: 'x', new_string: 'y' },
        ],
      },
    });
    expect(mixed?.tool_input?.edits).toEqual([
      { file_path: 'README.md', old_string: 'doc1', new_string: 'doc2' },
      { file_path: 'src/a.ts', old_string: 'x', new_string: 'y' },
    ]);

    const single = normalizeHookPayload({
      hook_event_name: 'PreToolUse',
      tool_name: 'MultiEdit',
      tool_input: {
        file_path: 'src/a.ts',
        edits: [{ old_string: 'x', new_string: 'y' }],
      },
    });
    expect(single?.tool_input?.edits).toEqual([{ old_string: 'x', new_string: 'y' }]);
  });

  it('proposedChangeText includes full-file content entries inside edits[]', async () => {
    const { proposedChangeText } = await import('../lib/agent/edit-text.js');
    expect(
      proposedChangeText({
        edits: [
          { file_path: 'src/a.ts', old_string: 'a', new_string: 'alpha' },
          { file_path: 'src/b.ts', content: 'beta' },
        ],
      }),
    ).toBe('alpha\nbeta');
  });
});
