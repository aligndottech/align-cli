/**
 * Oh My Pi (omp) runs Pi's extension events, but its `edit` tool takes one of several shapes that the
 * user picks with omp's `edit.mode`, and most of them put the file name and the new text inside a
 * single `input` string. This turns each one into the canonical edits[], so the checks read an omp edit
 * exactly as they read anybody else's. Captured from omp 19.8.15 (fixtures/hook-payloads/omp-*.json).
 */
import type { HookToolEdit } from './hook-payload.js';

const SCRIPT_OPEN = /^@@:open[ \t]+(.+?)[ \t]*$/;
const SCRIPT_ROW = /^@@:(find|rep|repn|before|after)[ \t]*$/;
const SCRIPT_ESCAPED = /^\\+@@:(?:open[ \t]|(?:find|rep|repn|before|after)[ \t]*$)/;
const HASHLINE_FILE = /^\[(.+?)(?:#[0-9A-Fa-f]+)?\][ \t]*$/;
const HASHLINE_OP = /^(?:PUT|CUT|REM|MV)\b/;
const HEADING_FILE = /^#[ \t]+(\S.*?)[ \t]*$/m;

/**
 * omp's default mode:
 *   @@:open <path>
 *   @@:find            literal old rows
 *   @@:rep | @@:repn   literal new rows, or @@:before | @@:after for rows added beside the found ones
 */
function fromScript(rows: string[]): HookToolEdit[] {
  const out: HookToolEdit[] = [];
  let file: string | undefined;
  let action: string | undefined;
  let found: string[] = [];
  let body: string[] = [];
  const close = (): void => {
    if (file !== undefined && action !== undefined && action !== 'find') {
      const old = found.join('\n');
      const text = body.join('\n');
      const next = action === 'before' ? `${text}\n${old}` : action === 'after' ? `${old}\n${text}` : text;
      out.push({ file_path: file, old_string: old, new_string: next });
    }
    if (action === 'find') found = body;
    body = [];
  };
  for (const row of rows) {
    const open = SCRIPT_OPEN.exec(row);
    const header = open ? null : SCRIPT_ROW.exec(row);
    if (open || header) {
      close();
      action = header?.[1];
      if (open) file = open[1];
      continue;
    }
    if (action !== undefined) body.push(SCRIPT_ESCAPED.test(row) ? row.slice(1) : row);
  }
  close();
  return out;
}

/** The hashline mode names lines by number, so only the new rows (`+...`) are in the payload. */
function fromHashline(rows: string[]): HookToolEdit[] {
  const added = new Map<string, string[]>();
  let file = '';
  for (const row of rows) {
    const header = HASHLINE_FILE.exec(row);
    if (header) file = header[1]!;
    else if (file && row.startsWith('+')) added.set(file, [...(added.get(file) ?? []), row.slice(1)]);
  }
  return [...added].map(([file_path, lines]) => ({ file_path, new_string: lines.join('\n') }));
}

/** The edits in an omp `input` string. A form not known here is returned as raw text: checked, never passed over in silence. */
export function editsFromOmpScript(input: string): HookToolEdit[] {
  const rows = input.replace(/\r?\n$/, '').split(/\r?\n/);
  const script = fromScript(rows);
  if (script.length) return script;
  if (HASHLINE_FILE.test(rows.find((r) => r.trim()) ?? '') && rows.some((r) => HASHLINE_OP.test(r))) return fromHashline(rows);
  const heading = HEADING_FILE.exec(input)?.[1];
  return [{ ...(heading !== undefined ? { file_path: heading } : {}), new_string: input }];
}

/** One entry of omp's patch mode: `{op, diff}`, where a create's diff is the whole file and an update's is @@ hunks. */
export function editsFromOmpDiff(op: unknown, diff: string, file_path?: string): HookToolEdit[] {
  const at = file_path !== undefined ? { file_path } : {};
  if (op === 'create') return [{ ...at, content: diff }];
  const out: HookToolEdit[] = [];
  let old: string[] = [];
  let next: string[] = [];
  const close = (): void => {
    if (old.length || next.length) out.push({ ...at, old_string: old.join('\n'), new_string: next.join('\n') });
    old = [];
    next = [];
  };
  for (const row of diff.replace(/\r?\n$/, '').split(/\r?\n/)) {
    if (row.startsWith('@@')) close();
    else if (row.startsWith('-')) old.push(row.slice(1));
    else if (row.startsWith('+')) next.push(row.slice(1));
    else {
      const context = row.startsWith(' ') ? row.slice(1) : row;
      old.push(context);
      next.push(context);
    }
  }
  close();
  return out;
}
