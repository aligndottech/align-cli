/**
 * Which lines of a markdown document a reader does not see as prose: fenced code and HTML comments.
 *
 * A fence closes only with the same character at least as long as the one that opened it, and nothing after it, so a
 * four-backtick fence can hold a three-backtick example. A comment that opens on one line and closes on a later one
 * hides everything between, fence lines included, and a comment opener inside code is code. Shared by the ADR rule reader (context-from-graph.ts) and the status reader (doc-status.ts),
 * so the two never disagree about what is an example.
 */
export function hiddenMarkdownLines(lines: readonly string[]): boolean[] {
  const hidden: boolean[] = [];
  let open: { ch: string; len: number } | null = null;
  let inComment = false;
  for (const l of lines) {
    const f = /^\s*(`{3,}|~{3,})(.*)$/.exec(l);
    if (open) {
      hidden.push(true);
      if (f && f[1]![0] === open.ch && f[1]!.length >= open.len && f[2]!.trim() === '') open = null;
    } else if (inComment) {
      // Checked before a fence opens: a fence line inside a comment is comment text, not code.
      hidden.push(true);
      if (l.includes('-->')) inComment = false;
    } else if (f) {
      hidden.push(true);
      open = { ch: f[1]![0]!, len: f[1]!.length };
    } else {
      hidden.push(/^\s*<!--/.test(l));
      if (/^\s*<!--/.test(l) && !l.includes('-->')) inComment = true;
    }
  }
  return hidden;
}
