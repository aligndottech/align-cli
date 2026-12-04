import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { execa } from 'execa';
import { blameCommits, type BlamedCommit, type BlameOpts, isProseOrGeneratedFile, isWriterTitle, makeGitRunner, prUrlsFor, type Range } from './blame-attribution.js';
import type { DecisionRow, LocalDb } from './local-db.js';

/**
 * Candidates for the planning-time check (`align_check_alignment`): the decisions that wrote the code
 * the change is about to touch, found with `git blame` and a keyed lookup, no model.
 *
 *  - the input is a unified diff: blame each hunk's OLD-side lines (`blame-lines`);
 *  - otherwise, if the text names repo files that exist: the most recent decision writers of each file,
 *    capped at 3 per file (`blame-file`);
 *  - otherwise nothing.
 *
 * They are CANDIDATES. The existing judge still decides whether any of them is a conflict; being the
 * writer of a line is never a conflict by itself. Same writer filters as the edit hook (isWriterTitle, and
 * no blame for prose or lockfiles). The whole thing shares one time budget and fails open to [].
 */
export type BlameVia = 'blame-lines' | 'blame-file';
export interface BlameCandidate { row: DecisionRow; via: BlameVia }

export const CANDIDATE_BUDGET_MS = 2000;
const MAX_FILES = 3;
const MAX_WRITERS_PER_FILE = 3;
const MAX_FILE_LINES = 5000;
const MAX_HUNK_LINES = 400;

interface Target { file: string; ranges: Range[] | null; via: BlameVia }

/** Old-side line ranges per file of a unified diff. Pure insertions (old count 0) have no old lines to blame. */
export function parseDiffOldRanges(text: string): Map<string, Range[]> {
  const out = new Map<string, Range[]>();
  let file: string | null = null;
  for (const line of text.split('\n')) {
    const from = /^--- (?:a\/)?(\S.*?)(?:\t.*)?$/.exec(line);
    if (from) { file = from[1] === '/dev/null' ? null : from[1]!; continue; }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
    if (hunk && file) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      if (count > 0) out.set(file, [...(out.get(file) ?? []), [start, start + Math.min(count, MAX_HUNK_LINES) - 1]]);
    }
  }
  return out;
}

const FILE_LIKE = /(?<![\w./@-])((?:[\w@.-]+\/)*[\w@-][\w@.-]*\.[A-Za-z][A-Za-z0-9]*)(?![\w-])/g;

/**
 * An absolute path standing on its own (after a space, a quote or a bracket), so a URL's path never counts. POSIX or a
 * Windows drive path. A folder may hold a `~`: Windows 8.3 short names (C:\\Users\\RUNNER~1\\...) are what os.tmpdir()
 * returns on a CI runner, and without it the path fell apart into its last file name. A Windows folder may hold a
 * space (Program Files), but not straight after a file extension: "retry.js and then foo/bar.js" is two paths and prose.
 */
const ABSOLUTE_FILE_LIKE = /(?<=^|[\s("'`])(\/(?:[\w@.~-]+\/)*[\w@-][\w@.-]*\.[A-Za-z][A-Za-z0-9]*|[A-Za-z]:[\\/](?:(?:[\w@.~-]| (?<!\.[A-Za-z][A-Za-z0-9]* ))+[\\/])*[\w@-][\w@.-]*\.[A-Za-z][A-Za-z0-9]*)(?![\w-])/g;

/** File-looking tokens in prose, in order, unique. A token only counts later if it is a real file inside a repo. */
export function pathsNamedIn(text: string): string[] {
  const found = [...text.matchAll(ABSOLUTE_FILE_LIKE), ...text.matchAll(FILE_LIKE)]
    .sort((a, b) => a.index! - b.index!)
    .map((m) => m[1]!);
  return [...new Set(found)];
}

/** Git variables that pin a command to one repository whatever folder it runs in (a hook may inherit them). */
const PINNING_GIT_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX'];

/** The work tree that holds `dir`, asked of git from that folder, or null when it is in none. */
async function repoRootOf(dir: string): Promise<string | null> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of PINNING_GIT_ENV) delete env[k];
  try {
    const { stdout } = await execa('git', ['rev-parse', '--show-toplevel'], { cwd: dir, timeout: 1000, reject: true, stdin: 'ignore', env, extendEnv: false });
    return stdout.trim() ? await realpath(stdout.trim()) : null;
  } catch {
    return null;
  }
}

/**
 * The file `name` refers to, when it is a real file inside SOME git work tree; null otherwise.
 * A diff names paths from the repo root, so a relative name is tried against the root of the repo the check
 * runs in as well as against the folder itself (a check run from a subfolder used to find nothing). An absolute
 * name is taken as it is, and belongs to whichever repository holds it, so a file in a sibling checkout is blamed
 * in its own repository. A file in no repository is never blamed.
 */
async function repoFile(cwd: string, name: string, cwdRoot: string | null): Promise<string | null> {
  const tries = path.isAbsolute(name) ? [name] : [path.resolve(cwd, name), ...(cwdRoot ? [path.resolve(cwdRoot, name)] : [])];
  for (const abs of new Set(tries)) {
    try {
      if (!(await stat(abs)).isFile()) continue;
    } catch {
      continue;
    }
    const root = await repoRootOf(path.dirname(abs));
    if (!root) continue;
    const rel = path.relative(root, await realpath(abs));
    if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) return abs;
  }
  return null;
}

async function targetsFor(text: string, cwd: string): Promise<Target[]> {
  const targets: Target[] = [];
  const diff = parseDiffOldRanges(text);
  const names = diff.size ? [...diff.keys()] : pathsNamedIn(text);
  // Prose and lockfiles are dropped before any git call.
  const wanted = names.filter((name) => !isProseOrGeneratedFile(name));
  if (!wanted.length) return targets;
  const cwdRoot = await repoRootOf(cwd);
  const seen = new Set<string>();
  for (const name of wanted) {
    if (targets.length >= MAX_FILES) break;
    const abs = await repoFile(cwd, name, cwdRoot);
    // One file named by its path and by its bare name is one target, so it counts once against the cap.
    if (abs && !seen.has(abs)) {
      seen.add(abs);
      targets.push(diff.size ? { file: abs, ranges: diff.get(name)!, via: 'blame-lines' } : { file: abs, ranges: null, via: 'blame-file' });
    }
  }
  return targets;
}

export async function blameCandidates(
  text: string,
  cwd: string,
  db: Pick<LocalDb, 'findBySourceRefs'>,
  opts: BlameOpts = {},
): Promise<BlameCandidate[]> {
  try {
    return await blameTargets(await targetsFor(text, cwd), db, opts);
  } catch {
    return [];
  }
}

/** The newest writers of one named file, with no prose to parse (`align ask <path>`). Same rules: a real file in a repo, writers only. */
export async function writersOfFile(file: string, cwd: string, db: Pick<LocalDb, 'findBySourceRefs'>, opts: BlameOpts = {}): Promise<BlameCandidate[]> {
  try {
    if (isProseOrGeneratedFile(file)) return [];
    const abs = await repoFile(cwd, file, await repoRootOf(cwd));
    return abs ? await blameTargets([{ file: abs, ranges: null, via: 'blame-file' }], db, opts) : [];
  } catch {
    return [];
  }
}

async function blameTargets(targets: Target[], db: Pick<LocalDb, 'findBySourceRefs'>, opts: BlameOpts): Promise<BlameCandidate[]> {
  try {
    if (!targets.length) return [];
    const deadline = Date.now() + (opts.timeoutMs ?? CANDIDATE_BUDGET_MS);
    const perFile = await Promise.all(targets.map(async (t): Promise<BlameCandidate[]> => {
      try {
        const run = (args: string[]) => makeGitRunner({ ...opts, timeoutMs: Math.max(1, deadline - Date.now()) }, path.dirname(t.file))(args);
        const ranges: Range[] = t.ranges ?? [[1, Math.min(MAX_FILE_LINES, (await readFile(t.file, 'utf8')).split('\n').length)]];
        const commits = (await blameCommits(t.file, ranges, run)).sort((a, b) => b.time - a.time);
        if (!commits.length) return [];
        const prUrls = await prUrlsFor(commits, run);
        return rowsFor(commits, prUrls, db, t.via);
      } catch {
        return [];
      }
    }));
    const seen = new Set<string>();
    return perFile.flat().filter((c) => (seen.has(c.row.id) ? false : (seen.add(c.row.id), true)));
  } catch {
    return [];
  }
}

/** Newest-first writers: each commit's decision (by sha, or by its PR url), filtered like the hook, capped per file for a whole-file blame. */
function rowsFor(commits: BlamedCommit[], prUrls: string[], db: Pick<LocalDb, 'findBySourceRefs'>, via: BlameVia): BlameCandidate[] {
  const prFor = (c: BlamedCommit): string[] => {
    const n = /\(#(\d+)\)\s*$/.exec(c.subject)?.[1] ?? /^Merge pull request #(\d+)\b/.exec(c.subject)?.[1];
    return n ? prUrls.filter((u) => u.endsWith(`/pull/${n}`)) : [];
  };
  const out: BlameCandidate[] = [];
  const seen = new Set<string>();
  for (const c of commits) {
    for (const row of db.findBySourceRefs([c.sha], prFor(c))) {
      if (seen.has(row.id) || !isWriterTitle(row.title)) continue;
      seen.add(row.id);
      out.push({ row, via });
    }
  }
  return via === 'blame-file' ? out.slice(0, MAX_WRITERS_PER_FILE) : out;
}
