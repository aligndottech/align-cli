/**
 * `affects:` in an ADR's front matter names the files the decision governs, as globs. A file match is a fact, not a
 * similarity guess, so an edit to a governed file is shown that ADR first (Minerva's field notes: globs found 5 of 5
 * governed files and stayed silent on the ungoverned one, where similarity alone did not).
 */

const FRONT_MATTER = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const unquote = (s: string): string => s.trim().replace(/^(["'])(.*)\1$/, '$2').trim();

/** The globs under `affects:` in the front matter, in order. A document with no front matter, or none there, has none. */
export function affectsGlobs(text: string): string[] {
  const fm = FRONT_MATTER.exec(text);
  if (!fm) return [];
  const lines = fm[1]!.split(/\r?\n/);
  const at = lines.findIndex((l) => /^affects\s*:/.test(l));
  if (at === -1) return [];
  const inline = lines[at]!.replace(/^affects\s*:/, '').trim();
  if (inline) return inline.replace(/^\[|\]$/g, '').split(',').map(unquote).filter(Boolean);
  const out: string[] = [];
  for (const l of lines.slice(at + 1)) {
    const item = /^\s+-\s+(.+)$/.exec(l);
    if (!item) break;
    out.push(unquote(item[1]!));
  }
  return out.filter(Boolean);
}

/** True when a repo-relative path matches a glob: `**` spans folders, `*` stays in one, `?` is one character. */
export function globMatches(glob: string, path: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');
  const g = norm(glob);
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === '*' && g[i + 1] === '*') {
      i++;
      if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`).test(norm(path));
}
