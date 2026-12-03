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
