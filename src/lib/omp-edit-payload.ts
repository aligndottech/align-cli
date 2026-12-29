/**
 * Oh My Pi (omp) runs Pi's extension events, but its `edit` tool takes one of several shapes that the
 * user picks with omp's `edit.mode`, and most of them put the file name and the new text inside a
 * single `input` string. This turns each one into the canonical edits[], so the checks read an omp edit
 * as they read anybody else's. Captured from omp 19.8.15 (fixtures/hook-payloads/omp-*.json).
 */
import type { HookToolEdit } from './hook-payload.js';
import { isApplyPatch } from './patch-targets.js';

const SCRIPT_OPEN = /^@@:open[ \t]+(\S.*)$/;
const SCRIPT_ROW = /^@@:(find|rep|repn|before|after)[ \t]*$/;
const SCRIPT_ESCAPED = /^\\+@@:(?:open[ \t]|(?:find|rep|repn|before|after)[ \t]*$)/;
const TAG = /#[0-9A-Fa-f]{4}$/;
const HASHLINE_OP = /^\s*(?:PUT|CUT|REM|MV)(?=\s|$)/;
const HASHLINE_REM = /^\s*REM(?=\s|$)/;
const HASHLINE_MOVE = /^\s*MV\s+(\S.*)$/;
const WRAPPER_LINE = /^\*\*\* (?:Begin Patch|End Patch|Abort)\s*$/;
const BRACKETED = /^\[(?:([^]+)#[0-9A-Fa-f]{4}|([^#]+))\]$/;
const MAGIC_FILE = /^# +(\S.*)$/;
const FENCE = /^\s*```/;

/** A path may be written in matching quotes. */
function unquoted(name: string): string {
  const p = name.trim();
  const q = p[0];
  return p.length > 2 && (q === '"' || q === "'") && p.endsWith(q) ? p.slice(1, -1) : p;
}

/** The file omp writes to for a spelled path: it unwraps brackets and a read's tag, and drops `file://`. */
export function pathName(name: string): string {
  const p = unquoted(name);
  const wrapped = BRACKETED.exec(p);
  return (wrapped ? wrapped[1] ?? wrapped[2]! : p).replace(/^file:\/\//, '');
}

/** The default mode also reads JSON escapes in a double-quoted path. */
function scriptPath(name: string): string {
  const p = name.trim();
  if (p.startsWith('"') && p.endsWith('"')) {
    try {
      return pathName(String(JSON.parse(p)));
    } catch {
      // Not a JSON string: the quotes come off below.
    }
  }
  return pathName(p);
}

/** The file a hashline header names: `[path#TAG]`, or the older `¶path#TAG`. The 4-hex tag may be left out. */
function hashlineFile(row: string): string | undefined {
  const line = row.trimEnd();
  const body = line.startsWith('[') && line.endsWith(']') ? line.slice(1, -1) : line.startsWith('¶') ? line.replace(/^¶+/, '') : '';
  return unquoted(body.trim().replace(TAG, '')) || undefined;
}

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
      if (open) file = scriptPath(open[1]!);
      continue;
    }
    if (action !== undefined) body.push(SCRIPT_ESCAPED.test(row) ? row.slice(1) : row);
  }
  close();
  return out;
}

/**
 * The hashline mode names lines by number, so only the new rows (`+...`) are in the payload: there is no
 * old text to find who wrote. A moved file counts under both names.
 */
function fromHashline(rows: string[]): HookToolEdit[] {
  const files = new Map<string, { added: string[]; ops: string[] }>();
  const at = (file: string): { added: string[]; ops: string[] } => {
    const seen = files.get(file) ?? { added: [], ops: [] };
    files.set(file, seen);
    return seen;
  };
  let current: { added: string[]; ops: string[] } | undefined;
  for (const row of rows) {
    if (row.startsWith('+')) {
      current?.added.push(row.slice(1));
      continue;
    }
    // omp reads `¶` as a header only at the top; further down it is text.
    const file = current && row.startsWith('¶') ? undefined : hashlineFile(row);
    if (file !== undefined) {
      current = at(pathName(file));
      continue;
    }
    const move = current ? HASHLINE_MOVE.exec(row) : null;
    if (move) at(pathName(move[1]!));
    // Kept as the text of a section with no new rows, so a move or a delete alone is still checked.
    if (move || HASHLINE_REM.test(row)) current?.ops.push(row.trimEnd());
    // Any other row with no `+` may be written as it stands (`- item`, `*** x`), so it is new text.
    // Checking a row omp goes on to refuse costs nothing; skipping one it writes lets a secret through.
    else if (row.trim() && !WRAPPER_LINE.test(row) && !HASHLINE_OP.test(row)) current?.added.push(row);
  }
  return [...files].map(([file_path, { added, ops }]) => ({ file_path, new_string: (added.length ? added : ops).join('\n') }));
}

/** The magic mode: `# path` rows, each followed by its changes in words. A `# ` row in a code fence is code. */
function fromMagic(rows: string[]): HookToolEdit[] {
  const runs: Array<{ file: string; text: string[] }> = [];
  let fenced = false;
  for (const row of rows) {
    const file = fenced ? null : MAGIC_FILE.exec(row);
    if (file) {
      runs.push({ file: pathName(file[1]!), text: [] });
      continue;
    }
    if (FENCE.test(row)) fenced = !fenced;
    runs.at(-1)?.text.push(row);
  }
  return runs.map(({ file, text }) => ({ file_path: file, new_string: text.join('\n') }));
}

/**
 * An omp `input` string. The first row that is not blank says which form it is, so new text that quotes
 * another form is never read as one. A hashline edit may sit inside the apply_patch wrapper. A form not
 * known here is returned as raw text under the files omp listed: checked, never passed over in silence.
 */
export function readOmpInput(raw: string, paths?: unknown): { content: string } | { edits: HookToolEdit[] } {
  const input = raw.replace(/^\uFEFF/, '');
  const rows = input.replace(/\r?\n$/, '').split(/\r?\n/);
  const filled = rows.filter((r) => r.trim());
  const wrapped = isApplyPatch(filled[0] ?? '');
  const first = filled[wrapped ? 1 : 0] ?? '';
  if (hashlineFile(first) !== undefined && rows.some((r) => HASHLINE_OP.test(r))) return { edits: fromHashline(rows) };
  if (wrapped) return { content: input };
  if (MAGIC_FILE.test(first)) return { edits: fromMagic(rows) };
  if (!SCRIPT_OPEN.test(first) && isApplyPatch(input)) return { content: input };
  // A script quoted further down is part of the words around it, so only a leading one is parsed.
  const script = SCRIPT_OPEN.test(first) ? fromScript(rows) : [];
  if (script.length) return { edits: script };
  const listed = Array.isArray(paths) ? paths.filter((p): p is string => typeof p === 'string' && p !== '') : [];
  const [file, ...others] = listed;
  return { edits: [{ ...(file !== undefined ? { file_path: file } : {}), new_string: input }, ...others.map((p) => ({ file_path: p, new_string: '' }))] };
}

/** One entry of omp's patch mode: `{op, diff}`, where a create's diff is the whole file and an update's is @@ hunks. A `rename` counts under both names. */
export function editsFromOmpDiff(op: unknown, diff: string, file_path?: string, rename?: unknown): HookToolEdit[] {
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
  if (typeof rename === 'string' && rename) out.push({ file_path: pathName(rename), new_string: '' });
  return out;
}
