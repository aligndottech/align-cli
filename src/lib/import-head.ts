/**
 * How far the local graph is behind the repo it describes. A git import reads history up to HEAD; the
 * commits that land after it are not in the graph until the next `align up`, and nothing said so - a
 * person kept getting answers from a graph weeks old (field notes from Valentino Stoll's agent Minerva,
 * Dec 2026). So each import records the HEAD it read, per repository, and a check or a question can say
 * "N commits behind" with one git call.
 *
 * Keyed by the repository's shared git folder, so a linked worktree and its main checkout are one record.
 * Everything here fails quiet: no record, a commit git no longer knows, or no git at all is "unknown",
 * never a warning and never an error, because a wrong warning teaches people to ignore the right one.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { execa } from 'execa';
import { alignConfigDir } from './private-files.js';

/** Fewer new commits than this is ordinary work in progress, not a stale graph. */
export const STALE_AFTER_COMMITS = 10;

interface Opts { store?: string }
type Records = Record<string, { sha: string; at: string }>;

const PINNING_GIT_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX'];

async function git(cwd: string, args: string[]): Promise<string | null> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of PINNING_GIT_ENV) delete env[k];
  try {
    const { stdout } = await execa('git', args, { cwd, timeout: 1500, reject: true, stdin: 'ignore', env, extendEnv: false });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

const storeOf = (o: Opts): string => o.store ?? path.join(alignConfigDir(), 'import-heads.json');

function readRecords(file: string): Records {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Records) : {};
  } catch {
    return {};
  }
}

/** The repository's shared git folder, the same from every worktree of it; null outside a repository. */
async function repoKey(cwd: string): Promise<string | null> {
  const dir = await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!dir) return null;
  try { return await realpath(dir); } catch { return dir; }
}

/** Record the HEAD an import just read. Outside a repository, or on any failure, it does nothing. */
export async function recordImportedHead(cwd: string, o: Opts = {}): Promise<void> {
  try {
    const key = await repoKey(cwd);
    const sha = key ? await git(cwd, ['rev-parse', 'HEAD']) : null;
    if (!key || !sha) return;
    const file = storeOf(o);
    const records = readRecords(file);
    records[key] = { sha, at: new Date().toISOString() };
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(records, null, 2)}\n`);
    renameSync(tmp, file);
  } catch {
    // A record we could not write means no warning later, never a failed import.
  }
}

/**
 * Record after a git import, but only when it read what a check will later compare against: the current
 * branch (no --branch), with every batch stored. A failed or unknown import leaves the old record, so the
 * graph is reported behind rather than wrongly up to date.
 */
export async function afterGitImport(cwd: string, run: { failedBatches?: number; branch?: string }, o: Opts = {}): Promise<void> {
  if (run.branch || run.failedBatches !== 0) return;
  await recordImportedHead(cwd, o);
}

/** Commits on HEAD that the last recorded import did not read; null when that cannot be known. */
export async function commitsBehind(cwd: string, o: Opts = {}): Promise<number | null> {
  const key = await repoKey(cwd);
  if (!key) return null;
  const rec = readRecords(storeOf(o))[key];
  if (!rec || !/^[0-9a-f]{40,64}$/.test(rec.sha)) return null;
  const out = await git(cwd, ['rev-list', '--count', `${rec.sha}..HEAD`]);
  if (out === null) return null;
  const n = Number(out);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/** One line for a graph at least STALE_AFTER_COMMITS behind, or null. Never a block, only a note. */
export function staleGraphLine(behind: number | null): string | null {
  if (behind === null || behind < STALE_AFTER_COMMITS) return null;
  return `Align's graph is ${behind} commits behind this repo. Run align up to bring it up to date.`;
}
