/**
 * `affects:` in an ADR's front matter names the files the decision governs, as globs. A file match is a fact, not a
 * similarity guess, so an edit to a governed file is shown that ADR first (Minerva's field notes: globs found 5 of 5
 * governed files and stayed silent on the ungoverned one, where similarity alone did not).
 */

const FRONT_MATTER = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const unquote = (s: string): string => s.trim().replace(/^(["'])(.*)\1$/, '$2').trim();

// A `#` after whitespace starts a YAML comment.
const uncomment = (s: string): string => s.replace(/(^|\s)#.*$/, '').trim();

/** Split on commas that are not inside a `{...}` brace expansion. */
function splitTopLevel(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const c of s) {
    if (c === '{') depth++;
    else if (c === '}') depth = Math.max(0, depth - 1);
    if (c === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}

/** The globs under `affects:` in the front matter, in order. A document with no front matter, or none there, has none. */
export function affectsGlobs(text: string): string[] {
  const fm = FRONT_MATTER.exec(text);
  if (!fm) return [];
  const lines = fm[1]!.split(/\r?\n/);
  const at = lines.findIndex((l) => /^affects\s*:/.test(l));
  if (at === -1) return [];
  const inline = uncomment(lines[at]!.replace(/^affects\s*:/, ''));
  if (inline) return splitTopLevel(inline.replace(/^\[|\]$/g, '')).map(unquote).filter(Boolean);
  const out: string[] = [];
  for (const l of lines.slice(at + 1)) {
    const item = /^\s*-\s+(.+)$/.exec(l);
    if (!item) break;
    out.push(unquote(uncomment(item[1]!)));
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
    else if (c === '{' && g.indexOf('}', i) > i) {
      const end = g.indexOf('}', i);
      re += `(?:${g.slice(i + 1, end).split(',').map((a) => a.replace(/[.+^${}()|[\]\\*?]/g, '\\$&')).join('|')})`;
      i = end;
    }
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`).test(norm(path));
}

/**
 * True when a glob matches every file (`**`, `** /*`, `./**`, `/**`). Such an ADR would be pinned first on every edit and
 * push real matches out (#768 review), so it pins nothing. Probed against a top-level and a nested file.
 */
export function isCatchAll(glob: string): boolean {
  const g = glob.replace(/^\/+/, '');
  return globMatches(g, 'zz-probe.zz') && globMatches(g, 'zz-probe/zz-probe/zz-probe.zz');
}
