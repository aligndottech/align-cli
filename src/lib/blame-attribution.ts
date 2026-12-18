import { execa } from 'execa';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isHousekeepingTitle, isNonBehaviouralType } from './commit-shape.js';
import type { HookToolEdit, HookToolInput } from './hook-payload.js';
import { isApplyPatch, patchTargetPaths } from './patch-targets.js';
import { repoFromRemoteUrl } from './repo-identity.js';

export { isApplyPatch };

/**
 * The decisions that WROTE the lines an agent is about to change.
 *
 * Content search finds decisions on the same subject; it cannot say which decision put these
 * exact lines here. `git blame` can, deterministically and locally, so the advisory hook asks
 * it first. No AI call, no network. Everything here fails open to `null`: no repo, an
 * untracked or missing file, text not found, a blame error or a timeout all mean "no
 * attribution", and the hook carries on exactly as it did before.
 */
/**
 * Blame ran into something other than "nothing to attribute": it timed out, or git failed. That is a
 * different answer from null. Null means there is nothing here to attribute (no repo, a new or untracked
 * file, text not found). This means Align could not look, so the lines may well belong to a decision.
 */
export interface CouldNotLook {
  couldNotLook: 'timed out' | 'git failed';
}

/** Git saying the file has nothing to blame: not in a repository, not tracked, or a repo with no commits. */
const NOTHING_TO_BLAME = /no such path|not a git repository|outside repository|no such ref|bad revision 'HEAD'/i;

export interface LineWriters {
  /** Full SHAs of the commits that wrote the lines the edit replaces. */
  commitShas: string[];
  /** Lower-cased `https://github.com/<owner>/<repo>/pull/<n>` for squash-merged PRs. */
  prUrls: string[];
  /** Present on a multi-file edit when earlier files were attributed before a later file timed out or failed. */
  couldNotLook?: CouldNotLook['couldNotLook'];
}

/** Inside the hook's 10s timeout and the 2.5s retrieval race it runs beside. */
export const BLAME_TIMEOUT_MS = 1500;
/** A rewrite of a huge file (or a huge multi-file batch) would blame thousands of lines for no extra signal. */
export const MAX_BLAME_LINES = 400;
/** Upper bound on files blamed in a single multi-file edit so subprocess fan-out stays bounded. */
export const MAX_BLAME_FILES = 8;
const MAX_OCCURRENCES = 3;

export type Range = [start: number, end: number];

const lineOf = (text: string, index: number): number => {
  let n = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < index; i = text.indexOf('\n', i + 1)) n++;
  return n;
};

/** 1-based line ranges in `current` covered by each occurrence of `needle`. */
function rangesOfText(current: string, needle: string): Range[] {
  const out: Range[] = [];
  const trimmed = needle.replace(/\n+$/, '');
  if (!trimmed) return out;
  const span = trimmed.split('\n').length - 1;
  for (let at = current.indexOf(trimmed); at !== -1 && out.length < MAX_OCCURRENCES; at = current.indexOf(trimmed, at + trimmed.length)) {
    const start = lineOf(current, at);
    out.push([start, start + span]);
  }
  return out;
}

/** For a Write: the lines of the current file the new content does not keep (common prefix and suffix trimmed). */
function rangesChangedBy(current: string, next: string): Range[] {
  const a = current.split('\n');
  const b = next.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const end = a.length - tail; // exclusive, 0-based
  return end > head ? [[head + 1, end]] : [];
}

const PATCH_HEADER = /^\*\*\* (Update|Add|Delete) File: (.+?)\s*$/;
const PATCH_MOVE = /^\*\*\* Move to: (.+?)\s*$/;

/** Resolve the on-disk source path for an apply_patch target (maps a `Move to:` destination back to its `Update File:` source). */
function patchSourcePathFor(patch: string, file: string, cwd: string): string {
  const target = path.resolve(cwd, file);
  let pendingUpdate: string | null = null;
  for (const raw of patch.split(/\r?\n/)) {
    const header = PATCH_HEADER.exec(raw);
    if (header) {
      pendingUpdate = header[1] === 'Update' ? header[2]! : null;
      if (pendingUpdate && path.resolve(cwd, pendingUpdate) === target) return pendingUpdate;
      continue;
    }
    const move = PATCH_MOVE.exec(raw);
    if (move && pendingUpdate) {
      if (path.resolve(cwd, move[1]!) === target) return pendingUpdate;
      pendingUpdate = null;
    } else if (raw.startsWith('@@') || raw.startsWith('*** End Patch')) {
      pendingUpdate = null;
    }
  }
  return file;
}

/**
 * For an apply_patch: the lines of the current file that the hunks for `file` remove or replace.
 * Each hunk's old side (context and `-` lines) is located in the current file; the `-` lines are
 * the changed range. A hunk that only adds lines changes none. Returns null when any hunk for the
 * file cannot be located, so blame is skipped rather than guessed.
 */
function rangesOfPatch(current: string, patch: string, file: string, cwd: string): Range[] | null {
  const lines = current.split('\n');
  const target = path.resolve(cwd, file);
  const hunks: string[][] = [];
  let inFile = false;
  let hunk: string[] | null = null;
  for (const raw of patch.split(/\r?\n/)) {
    const header = PATCH_HEADER.exec(raw);
    if (header) {
      inFile = header[1] === 'Update' && path.resolve(cwd, header[2]!) === target;
      hunk = null;
      continue;
    }
    // Other `*** ` lines: Move to / End of File stay in this file's section; End Patch ends it.
    if (raw.startsWith('*** ')) {
      if (/^\*\*\* End Patch/.test(raw)) inFile = false;
      continue;
    }
    if (!inFile) continue;
    if (raw.startsWith('@@')) {
      hunk = [];
      hunks.push(hunk);
      continue;
    }
    if (!hunk) {
      hunk = [];
      hunks.push(hunk);
    }
    hunk.push(raw);
  }
  const out: Range[] = [];
  let from = 0;
  for (const h of hunks) {
    const old = h.filter((l) => l.startsWith(' ') || l.startsWith('-'));
    const removed = old.map((l, i) => (l.startsWith('-') ? i : -1)).filter((i) => i >= 0);
    const body = old.map((l) => l.slice(1));
    let at = -1;
    for (let i = from; i + body.length <= lines.length; i++) {
      if (body.every((b, j) => lines[i + j] === b)) { at = i; break; }
    }
    if (at < 0) return null;
    for (const r of removed) out.push([at + r + 1, at + r + 1]);
    from = at + body.length;
  }
  return out;
}

function mergeRanges(ranges: Range[]): Range[] {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Range[] = [[sorted[0]![0], sorted[0]![1]]];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i]!;
    const prev = out[out.length - 1]!;
    if (s <= prev[1] + 1) prev[1] = Math.max(prev[1], e);
    else out.push([s, e]);
  }
  return out;
}

function capped(ranges: Range[], budget = MAX_BLAME_LINES): { ranges: Range[]; used: number } {
  let left = budget;
  const out: Range[] = [];
  for (const [s, e] of mergeRanges(ranges)) {
    if (left <= 0) break;
    const end = Math.min(e, s + left - 1);
    out.push([s, end]);
    left -= end - s + 1;
  }
  return { ranges: out, used: budget - left };
}

/** owner/repo from a GitHub remote url, lower-cased; null for anything else. Read as the repo identity is, so the two agree on every remote. */
export function githubRepoOf(remote: string): string | null {
  const m = /^github\.com\/([^/\s]+\/[^/\s]+)$/.exec(repoFromRemoteUrl(remote.trim()) ?? '');
  return m ? m[1]! : null;
}

const prNumberOf = (subject: string): string | null =>
  /\(#(\d+)\)\s*$/.exec(subject)?.[1] ?? /^Merge pull request #(\d+)\b/.exec(subject)?.[1] ?? null;

const PROSE_EXTENSION = /\.(?:md|mdx|markdown|txt|rst|adoc)$/i;
// LICENSE, LICENCE, CHANGELOG, CHANGES, AUTHORS, CONTRIBUTORS, NOTICE and their variants (LICENSE-MIT, LICENSE-APACHE-2.0).
const PROSE_BASENAME = /^(?:licen[sc]e|changelog|changes|authors|contributors|notice)/i;
// A real extension starts with a letter: ".js" is one, the ".0" of "LICENSE-APACHE-2.0" is not.
const CODE_EXTENSION = /\.[a-z][a-z0-9]*$/i;
const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'cargo.lock', 'gemfile.lock', 'poetry.lock', 'composer.lock', 'go.sum']);

/**
 * Files whose lines carry no decision an edit could violate: prose documents, licence and changelog
 * style files, and generated lockfiles. On a repo whose history is not conventional-commit typed, a
 * prose edit would otherwise be pinned on whatever untyped commit last touched the line. Checked before
 * any git call, so these edits cost nothing and keep the content-search related list as it was.
 * Its complement is everything else, still blamed: source, .json/.yaml/.toml config, .sql, Dockerfiles,
 * extensionless scripts, and a code file that merely starts like a licence ("LICENSE-tool.js").
 */
export function isProseOrGeneratedFile(file: string): boolean {
  const base = path.basename(file);
  const lower = base.toLowerCase();
  if (PROSE_EXTENSION.test(base) || LOCKFILES.has(lower) || lower.endsWith('.lock')) return true;
  return PROSE_BASENAME.test(base) && !CODE_EXTENSION.test(base);
}

export interface BlameOpts {
  timeoutMs?: number;
  /** Test seam: runs one git command. Defaults to the real git; the budget is enforced around it either way. */
  runGit?: (args: string[], cwd: string, timeoutMs: number) => Promise<{ stdout: string }>;
  /** Explicit qualifying target paths to blame (used by the advisory hook for multi-file edits). */
  paths?: string[];
}

export type GitRun = (args: string[]) => Promise<{ stdout: string }>;

/** One git runner whose budget holds for any underlying runner, not only execa's own kill. */
export function makeGitRunner(opts: BlameOpts, cwd: string): GitRun {
  const timeout = opts.timeoutMs ?? BLAME_TIMEOUT_MS;
  const runGit = opts.runGit ?? ((args, dir, ms) => execa('git', args, { cwd: dir, timeout: ms, reject: true, stdin: 'ignore' }));
  return (args) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('blame budget exceeded')), timeout); });
    return Promise.race([runGit(args, cwd, timeout), expired]).finally(() => clearTimeout(timer));
  };
}

export interface BlamedCommit {
  sha: string;
  subject: string;
  /** Committer time, epoch seconds (0 when git did not say). */
  time: number;
}

/** `git blame -w -M --porcelain` over the given 1-based line ranges; commits in first-seen order, uncommitted lines dropped. */
export async function blameCommits(file: string, ranges: Range[], run: GitRun): Promise<BlamedCommit[]> {
  const blame = await run(['blame', '--no-textconv', '-w', '-M', '--porcelain', ...ranges.flatMap(([s, e]) => ['-L', `${s},${e}`]), '--', path.basename(file)]);
  const commits = new Map<string, BlamedCommit>();
  let current: BlamedCommit | null = null;
  for (const line of blame.stdout.split('\n')) {
    const head = /^([0-9a-f]{40}) \d+ \d+/.exec(line);
    if (head) {
      current = /^0+$/.test(head[1]) ? null : (commits.get(head[1]) ?? { sha: head[1], subject: '', time: 0 });
      if (current) commits.set(current.sha, current);
    } else if (current && line.startsWith('summary ')) {
      current.subject = line.slice('summary '.length);
    } else if (current && line.startsWith('committer-time ')) {
      current.time = Number(line.slice('committer-time '.length)) || 0;
    }
  }
  return [...commits.values()];
}

/** PR urls for squash-merged commits, from "(#N)" / "Merge pull request #N" subjects and the origin remote. No origin only costs the mapping. */
export async function prUrlsFor(commits: BlamedCommit[], run: GitRun): Promise<string[]> {
  const prNumbers = new Set(commits.flatMap((c) => prNumberOf(c.subject) ?? []));
  if (!prNumbers.size) return [];
  const repo = githubRepoOf(await run(['remote', 'get-url', 'origin']).then((r) => r.stdout, () => ''));
  return repo ? [...prNumbers].map((n) => `https://github.com/${repo}/pull/${n}`) : [];
}

interface BlamePlanItem {
  /** Path string relative to cwd or absolute, used for prose filtering and patch matching. */
  target: string;
  /** Resolved on-disk path to read and blame. */
  file: string;
  mode:
    | { kind: 'patch'; patch: string }
    | { kind: 'write'; content: string }
    | { kind: 'edits'; edits: HookToolEdit[] };
}

function buildBlamePlan(input: HookToolInput, cwd: string, opts: BlameOpts): BlamePlanItem[] {
  const allowed = opts.paths?.length ? new Set(opts.paths.map((p) => path.resolve(cwd, p))) : null;
  const seen = new Set<string>();
  const out: BlamePlanItem[] = [];

  if (typeof input.content === 'string' && isApplyPatch(input.content)) {
    const candidates = opts.paths?.length
      ? opts.paths
      : typeof input.file_path === 'string' && input.file_path
        ? [input.file_path]
        : patchTargetPaths(input.content);
    for (const candidate of candidates) {
      if (!candidate) continue;
      const source = patchSourcePathFor(input.content, candidate, cwd);
      const file = path.resolve(cwd, source);
      if (seen.has(file)) continue;
      seen.add(file);
      out.push({ target: source, file, mode: { kind: 'patch', patch: input.content } });
    }
    return out;
  }

  if (Array.isArray(input.edits)) {
    const byFile = new Map<string, { target: string; edits: HookToolEdit[] }>();
    for (const e of input.edits) {
      const target = typeof e?.file_path === 'string' && e.file_path ? e.file_path : input.file_path;
      if (typeof target !== 'string' || !target) continue;
      const file = path.resolve(cwd, target);
      if (allowed && !allowed.has(file)) continue;
      const group = byFile.get(file);
      if (group) group.edits.push(e);
      else byFile.set(file, { target, edits: [e] });
    }
    for (const [file, { target, edits }] of byFile) {
      out.push({ target, file, mode: { kind: 'edits', edits } });
    }
    return out;
  }

  if (typeof input.file_path !== 'string' || !input.file_path) return out;
  const file = path.resolve(cwd, input.file_path);
  if (allowed && !allowed.has(file)) return out;
  if (typeof input.content === 'string') {
    out.push({ target: input.file_path, file, mode: { kind: 'write', content: input.content } });
  } else {
    out.push({ target: input.file_path, file, mode: { kind: 'edits', edits: [{ old_string: input.old_string, new_string: input.new_string }] } });
  }
  return out;
}

function rangesForPlanItem(item: BlamePlanItem, current: string, cwd: string): Range[] | null {
  if (item.mode.kind === 'patch') {
    return rangesOfPatch(current, item.mode.patch, item.target, cwd);
  }
  if (item.mode.kind === 'write') {
    return rangesChangedBy(current, item.mode.content);
  }
  const ranges: Range[] = [];
  for (const e of item.mode.edits) {
    if (typeof e.old_string === 'string') ranges.push(...rangesOfText(current, e.old_string));
    else if (typeof e.content === 'string') ranges.push(...rangesChangedBy(current, e.content));
  }
  return ranges;
}

export async function findLineWriters(
  input: HookToolInput | undefined,
  cwd: string,
  opts: BlameOpts = {},
): Promise<LineWriters | CouldNotLook | null> {
  try {
    if (!input) return null;
    const plan = buildBlamePlan(input, cwd, opts);
    if (!plan.length) return null;

    const totalBudgetMs = opts.timeoutMs ?? BLAME_TIMEOUT_MS;
    const deadline = Date.now() + totalBudgetMs;
    const remainingMs = (): number => deadline - Date.now();

    const seenCommits = new Map<string, BlamedCommit>();
    let firstBlamedDir: string | null = null;
    let remainingLines = MAX_BLAME_LINES;
    let blamedFiles = 0;
    let failure: CouldNotLook['couldNotLook'] | null = null;

    for (const item of plan) {
      if (blamedFiles >= MAX_BLAME_FILES || remainingLines <= 0) break;
      if (isProseOrGeneratedFile(item.target)) continue;

      let current: string;
      try {
        current = await readFile(item.file, 'utf8');
      } catch {
        // Missing/new/unreadable file has nothing on disk to blame; keep checking later files.
        continue;
      }

      const rawRanges = rangesForPlanItem(item, current, cwd);
      if (!rawRanges || !rawRanges.length) continue;
      const { ranges, used } = capped(rawRanges, remainingLines);
      if (!ranges.length) break;

      const leftMs = remainingMs();
      if (leftMs <= 0) {
        failure = 'timed out';
        break;
      }

      blamedFiles++;
      remainingLines -= used;
      const run = makeGitRunner({ ...opts, timeoutMs: leftMs }, path.dirname(item.file));
      let commits: BlamedCommit[];
      try {
        commits = await blameCommits(item.file, ranges, run);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (NOTHING_TO_BLAME.test(message)) {
          // Untracked or outside-repo file: restore the line budget so tracked files after it are still blamed.
          remainingLines += used;
          continue;
        }
        const kind: CouldNotLook['couldNotLook'] =
          message.includes('blame budget exceeded') || /timed out/i.test(message) ? 'timed out' : 'git failed';
        failure = kind;
        if (kind === 'timed out') break;
        continue;
      }

      if (commits.length && firstBlamedDir === null) firstBlamedDir = path.dirname(item.file);
      for (const c of commits) {
        if (!seenCommits.has(c.sha)) seenCommits.set(c.sha, c);
      }
    }

    const allCommits = [...seenCommits.values()];
    if (!allCommits.length) {
      return failure ? { couldNotLook: failure } : null;
    }

    const remoteBudgetMs = remainingMs();
    const prUrls = firstBlamedDir && remoteBudgetMs > 0
      ? await prUrlsFor(allCommits, makeGitRunner({ ...opts, timeoutMs: remoteBudgetMs }, firstBlamedDir))
      : [];
    return {
      commitShas: allCommits.map((c) => c.sha),
      prUrls,
      ...(failure ? { couldNotLook: failure } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Whether a decision may be shown as "the decision that wrote these lines". Routine conventional-commit
 * types (docs, style, test, chore, ci, build, release) decide nothing an edit could violate, and a
 * refactor rewrites lines without deciding what they do, so naming it would hide the real writer.
 * Naming any of them would fire on most routine edits and teach people to ignore the hook. They stay
 * eligible for the content-search related list. fix, feat, perf and untyped titles qualify.
 * The shapes come from commit-shape.ts (non-behavioural types, plus the housekeeping shapes: merges,
 * drafts, backports, version bumps), so there is one list of what a mechanical subject looks like.
 */
export function isWriterTitle(title: string): boolean {
  return !isNonBehaviouralType(title) && !isHousekeepingTitle(title);
}
