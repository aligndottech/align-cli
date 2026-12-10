import { readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

/**
 * ADR directories found by NAME anywhere in the tree, for repos that keep them outside the
 * ADR_DIR_CANDIDATES list (adda/DECISIONS, .specs/project/ADRs, knowledge/decisions ...).
 *
 * A directory counts when its name is one of ADR_DIR_NAMES (case-insensitive) AND it holds at
 * least MIN_RECORDS record-shaped markdown files: a leading number or date in the name, never
 * README, template or index, AND record-like content (a Decision heading or label plus one of
 * Status, Context, Consequences or Date in the first 40 lines). The last two tests keep a
 * `decisions/` folder of meeting notes or dated standups out.
 *
 * Principle: a wrongly skipped dir is a visible, explainable gap; a wrongly imported junk dir is
 * noise in a team's decision graph. So the filters lean conservative, and every limit that cut
 * the scan (cap, visited, depth, unreadable files) is returned so the caller can say so.
 *
 * The walk is bounded (depth, directories visited, discovered dirs) and skips vendored, build,
 * test-fixture and dot directories plus the simple patterns of the ROOT .gitignore. Nested
 * .gitignore files are NOT read. It is a plain fs walk, not `git ls-files`, because the docs
 * fetcher is credential- and git-free by design.
 */
export const ADR_DIR_NAMES = new Set([
  'adr', 'adrs', 'decisions', 'decision', 'decision-records', 'decision-log', 'architecture-decisions',
]);
export const MAX_DISCOVERED_DIRS = 5;
export const ADR_MIN_RECORDS = 2;
const MIN_RECORDS = ADR_MIN_RECORDS;
const MAX_DEPTH = 6;
const MAX_VISITED = 4000;
/** Compared lower-cased. Any dot-directory is also skipped unless listed in DOT_DIRS_ALLOWED. */
const SKIP_DIRS = new Set([
  'node_modules', 'vendor', 'dist', 'build', 'out', 'target', 'coverage', 'venv', '__pycache__',
  'bower_components', 'third_party', 'pods', 'site', 'public', 'tmp',
  'test', 'tests', '__tests__', 'fixtures', 'fixture', 'examples', 'testdata',
]);
/** The only dot-directories that legitimately hold ADRs. Every other one (.claude worktree copies,
 *  .svelte-kit, .turbo, .output, .angular, .terraform, .cache ...) is generated or foreign.
 *  `.architecture` is the architecture-docs layout (`.architecture/decisions/adrs`). */
const DOT_DIRS_ALLOWED = new Set(['.specs', '.agents', '.architecture']);
const HEAD_LINES = 40;
const LABEL_WORDS = '(decision|status|context|consequences|date)';
/** A record label is explicit: a heading (`## Decision`, `== Status`), a `Label:` / `**Label:**` line, or the word alone on its line.
 *  A bare prose sentence that merely starts with the word ("Decision fatigue affected the talk.") is not one. */
const LABEL_HEADING = new RegExp(`^\\s*(?:#{1,6}|={2,6})\\s*[*_]{0,2}${LABEL_WORDS}\\b`, 'i');
const LABEL_DELIMITED = new RegExp(`^\\s*(?:[-*+]\\s+)?[*_]{0,2}${LABEL_WORDS}[*_]{0,2}\\s*(?::|$)`, 'i');
const DOC_FILE = /\.(mdx?|adoc|asciidoc)$/i;
const RECORD_NAME = /^(?:adr[-_ ]?)?\d{1,5}[-_.]|^\d{4}-\d{2}-\d{2}/i;
const NOT_RECORD = /^(?:readme|template|index)\b|[-_]template\b/i;

/** The simple patterns of a `.gitignore` file as one predicate over (repo-relative path, base name). */
export function gitignoreMatcherFromContent(content: string): (rel: string, name: string) => boolean {
  const ms = gitignoreMatchers(content);
  return (rel, name) => ms.some((m) => m(rel, name));
}

/** The simple patterns of the ROOT .gitignore as one predicate over (repo-relative path, base name). */
export async function loadRootIgnore(repoRoot: string): Promise<(rel: string, name: string) => boolean> {
  return gitignoreMatcherFromContent(await readFile(path.join(repoRoot, '.gitignore'), 'utf8').catch(() => ''));
}

/** Whether a repo-relative directory path is eligible for ADR directory discovery. */
export function isDiscoverableAdrDir(relDir: string, isIgnored: (rel: string, name: string) => boolean): boolean {
  if (!relDir || relDir === '.') return false;
  const segments = relDir.split('/');
  if (segments.length > MAX_DEPTH) return false;
  if (!ADR_DIR_NAMES.has(segments[segments.length - 1]!.toLowerCase())) return false;
  let cur = '';
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (SKIP_DIRS.has(lower) || (lower.startsWith('.') && !DOT_DIRS_ALLOWED.has(lower))) return false;
    cur = cur ? `${cur}/${seg}` : seg;
    if (isIgnored(cur, seg)) return false;
  }
  return true;
}

/** `x/y` is anchored to the root, `x` matches a directory of that name anywhere; `*` matches within one segment. */
function gitignoreMatchers(content: string): Array<(rel: string, name: string) => boolean> {
  const out: Array<(rel: string, name: string) => boolean> = [];
  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const anchored = line.replace(/\/+$/, '').includes('/');
    let body = line.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!body) continue;
    // A leading `**/` means "in any directory, including the root", so it may match zero segments.
    let prefix = '';
    if (body.startsWith('**/')) {
      prefix = '(?:.*/)?';
      body = body.slice(3);
      if (!body) continue;
    }
    const re = new RegExp(`^${prefix}${body.replace(/\/\*\*\//g, '\uE001').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\uE000').replace(/\*/g, '[^/]*').replace(/\uE000/g, '.*').replace(/\?/g, '[^/]').replace(/\uE001/g, '/(?:.*/)?')}$`);
    out.push(anchored ? (rel) => re.test(rel) : (_rel, name) => re.test(name));
  }
  return out;
}

/** A name that starts with a year and a month or day is dated, not ADR number 2026: `2026-09-x`, `2026.09.24-x`,
 *  `2026_09_24-x`, `2026-9-4-x`, each also with the ADR prefix NUMBERED_NAME takes. */
const DATED_NAME = /^(?:adr[-_ ]?)?(?:19|20)\d{2}[-._]\d{1,2}(?:[-._]|$)/i;
/** `1.0-launch.md`, `1.1-api.md`: a version, not ADR number 1. */
const VERSION_NAME = /^(?:adr[-_ ]?)?\d+\.\d/i;
/** `0000-template.md`, `0-template.adoc`: the blank form, not a record. An ADR about templates (`0007-templates-for-emails.md`) is still one. */
const TEMPLATE_NAME = /^(?:adr[-_ ]?)?\d+[-_.]template\.(?:mdx?|adoc|asciidoc)$/i;
const NUMBERED_NAME = /^(?:adr[-_ ]?)?0*(\d{1,5})[-_.]/i;
/** What is left of a name once its number, extension and language suffix go: one record's translations
 *  (`0005-use-x.ja.md`) and formats (`0005-use-x.adoc`) all give `use-x`. */
const recordStem = (name: string, numbered: RegExpExecArray): string =>
  name.slice(numbered[0].length).replace(/\.(?:mdx?|adoc|asciidoc)$/i, '').replace(/\.[a-z]{2}(?:[-_][a-z]{2})?$/i, '').toLowerCase();

/**
 * One line per ADR number used by more than one RECORD in the same folder (two ADR-009s after a
 * branch merge), naming one file per record. A number is per folder: `docs/adr/0001` and `payments/adr/0001`
 * are two numbering schemes, not a clash. A dated or version-style name is not a number, a template is
 * not a record, and one record's translations and formats are one record.
 */
export function reusedAdrNumbers(relPaths: readonly string[]): string[] {
  /** folder + number -> record stem -> the file names carrying it */
  const byKey = new Map<string, Map<string, string[]>>();
  for (const rel of relPaths) {
    const name = path.posix.basename(rel);
    if (DATED_NAME.test(name) || VERSION_NAME.test(name) || TEMPLATE_NAME.test(name)) continue;
    const m = NUMBERED_NAME.exec(name);
    if (!m) continue;
    const key = `${path.posix.dirname(rel)}\u0000${Number(m[1])}`;
    const stems = byKey.get(key) ?? new Map<string, string[]>();
    const stem = recordStem(name, m);
    stems.set(stem, [...(stems.get(stem) ?? []), name]);
    byKey.set(key, stems);
  }
  const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const out: string[] = [];
  for (const [key, stems] of byKey) {
    if (stems.size < 2) continue;
    const [dir, n] = key.split('\u0000');
    // One file per record: its plainest name (no language suffix), so the warning names the original, not a translation.
    const names = [...stems.values()].map((files) => [...files].sort((a, b) => a.length - b.length || byName(a, b))[0]).sort(byName);
    const times = names.length === 2 ? 'twice' : `${names.length} times`;
    out.push(`ADR number ${n} is used ${times} in ${dir}: ${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);
  }
  return out.sort(byName);
}

export function isRecordName(name: string): boolean {
  return DOC_FILE.test(name) && RECORD_NAME.test(name) && !NOT_RECORD.test(name);
}

/** Record-like content: a Decision heading or label plus one of Status, Context, Consequences or Date, in the first lines. */
export function hasRecordContent(content: string): boolean {
  const found = new Set<string>();
  for (const line of content.split('\n').slice(0, HEAD_LINES)) {
    const m = LABEL_HEADING.exec(line) ?? LABEL_DELIMITED.exec(line);
    if (m) found.add(m[1].toLowerCase());
  }
  return found.has('decision') && found.size >= 2;
}

export interface DiscoveredAdrDirs {
  /** Repo-relative, forward slashes, ranked by depth then path; at most MAX_DISCOVERED_DIRS. */
  dirs: string[];
  /** Qualifying directories beyond the cap, left unread. */
  omitted: string[];
  /** Set when MAX_VISITED stopped the walk: how many directories had been visited. */
  stoppedAtVisited?: number;
  /** Set when directories below MAX_DEPTH were left unscanned. */
  depthLimited: boolean;
}

const depthOf = (rel: string): number => rel.split('/').length;

/**
 * `seenReal` holds real paths of directories already read (the candidate list); they are not returned again.
 * `unreadable` collects repo-relative paths of record-named files that could not be read; they are skipped.
 */
export async function discoverAdrDirs(
  repoRoot: string,
  seenReal: ReadonlySet<string>,
  unreadable: Set<string> = new Set(),
): Promise<DiscoveredAdrDirs> {
  const isIgnored = await loadRootIgnore(repoRoot);
  const found: string[] = [];
  const foundReal = new Set<string>();
  let visited = 0;
  let depthLimited = false;
  const queue: Array<{ rel: string; depth: number }> = [{ rel: '', depth: 0 }];
  while (queue.length > 0 && visited < MAX_VISITED) {
    const { rel, depth } = queue.shift()!;
    visited++;
    let entries;
    try {
      entries = await readdir(path.join(repoRoot, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    if (rel && ADR_DIR_NAMES.has(path.posix.basename(rel).toLowerCase())) {
      const names = entries.filter((e) => e.isFile() && isRecordName(e.name) && !isIgnored(`${rel}/${e.name}`, e.name)).map((e) => e.name);
      let records = 0;
      for (const name of names) {
        if (records >= MIN_RECORDS) break;
        try {
          const content = await readFile(path.join(repoRoot, rel, name), 'utf8');
          if (hasRecordContent(content)) records++;
        } catch {
          unreadable.add(`${rel}/${name}`);
        }
      }
      if (records >= MIN_RECORDS) {
        const real = await realpath(path.join(repoRoot, rel)).catch(() => null);
        if (real !== null && !seenReal.has(real) && !foundReal.has(real)) {
          foundReal.add(real);
          found.push(rel);
        }
        // Traversal continues below a qualifying directory: `docs/adr/payments/adr` is a separate ADR directory.
        // Real-path de-duplication (seenReal, foundReal) keeps a directory from being read twice.
      }
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue; // symlinked dirs are not followed
      const lower = e.name.toLowerCase();
      if (SKIP_DIRS.has(lower) || (lower.startsWith('.') && !DOT_DIRS_ALLOWED.has(lower))) continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (isIgnored(childRel, e.name)) continue;
      if (depth >= MAX_DEPTH) {
        depthLimited = true;
        continue;
      }
      queue.push({ rel: childRel, depth: depth + 1 });
    }
  }
  found.sort((a, b) => depthOf(a) - depthOf(b) || (a < b ? -1 : a > b ? 1 : 0));
  return {
    dirs: found.slice(0, MAX_DISCOVERED_DIRS),
    omitted: found.slice(MAX_DISCOVERED_DIRS),
    ...(queue.length > 0 ? { stoppedAtVisited: visited } : {}),
    depthLimited,
  };
}
