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
import { setTimeout as sleep } from 'node:timers/promises';
import { execa } from 'execa';
import { PLAIN_DIFF_ARGS } from './git-safe-env.js';
import { alignConfigDir } from './private-files.js';
import { acquireLock } from './sync/lock.js';

/** Fewer new commits than this is ordinary work in progress, not a stale graph. */
export const STALE_AFTER_COMMITS = 10;

/** A record is written in microseconds, so a second of retries outlasts any honest holder. */
const STORE_LOCK_ATTEMPTS = 40;
const STORE_LOCK_WAIT_MS = 25;
/** The range reads run in the background refresh, never on the edit hook, so they get a slow repository's time. */
const RANGE_GIT_TIMEOUT_MS = 30_000;

interface Opts { store?: string }
type Records = Record<string, { sha: string; at: string }>;

const PINNING_GIT_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX'];

async function git(cwd: string, args: string[], timeout = 1500): Promise<string | null> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of PINNING_GIT_ENV) delete env[k];
  try {
    const { stdout } = await execa('git', args, { cwd, timeout, reject: true, stdin: 'ignore', env, extendEnv: false });
    return stdout.trim();
  } catch {
    return null;
  }
}

const storeOf = (o: Opts): string => o.store ?? path.join(alignConfigDir(), 'import-heads.json');

/** A `rev-list --count` answer, or null: `Number('')` and `Number(null)` are both 0, which would read as up to date. */
const count = (out: string | null): number | null => (out !== null && /^\d+$/.test(out) ? Number(out) : null);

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

/** Record the HEAD an import just read, or `sha` when the import read up to a commit it named. Outside a repository, or on any failure, it does nothing. */
export async function recordImportedHead(cwd: string, o: Opts & { sha?: string; shouldWrite?: () => boolean; result?: { written?: boolean } } = {}): Promise<void> {
  try {
    const key = await repoKey(cwd);
    const sha = key ? (o.sha ?? await git(cwd, ['rev-parse', 'HEAD'])) : null;
    if (!key || !sha) return;
    const file = storeOf(o);
    mkdirSync(path.dirname(file), { recursive: true });
    // One file holds every repository's record, and two imports of two repositories can finish together: without the lock
    // the later rename drops the earlier key. The lock is held for one read and one rename.
    for (let attempt = 0; attempt < STORE_LOCK_ATTEMPTS; attempt++) {
      const lock = acquireLock('import-heads', { dir: path.dirname(file) });
      if (!lock.ok) { await sleep(STORE_LOCK_WAIT_MS); continue; }
      try {
        if (o.shouldWrite && !o.shouldWrite()) return;
        const records = readRecords(file);
        records[key] = { sha, at: new Date().toISOString() };
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, `${JSON.stringify(records, null, 2)}\n`);
        renameSync(tmp, file);
        if (o.result) o.result.written = true;
      } finally {
        lock.release();
      }
      return;
    }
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

export interface ImportedHead {
  /** The repository's shared git folder, the record's key. */
  key: string;
  /** The commit the last recorded import read up to. */
  sha: string;
  /** Commits on HEAD that import did not read. */
  behind: number;
}

/** The last recorded import of this repository and how far HEAD has moved past it; null when that cannot be known. */
export async function importedHead(cwd: string, o: Opts = {}): Promise<ImportedHead | null> {
  const key = await repoKey(cwd);
  if (!key) return null;
  const rec = readRecords(storeOf(o))[key];
  if (!rec || !/^[0-9a-f]{40,64}$/.test(rec.sha)) return null;
  const behind = count(await git(cwd, ['rev-list', '--count', `${rec.sha}..HEAD`]));
  return behind === null ? null : { key, sha: rec.sha, behind };
}

/** Whether `import-heads.json` holds a valid record for this repository's shared git folder. */
export async function hasImportedHead(cwd: string, o: Opts & { key?: string | null } = {}): Promise<boolean> {
  const key = o.key ?? (await repoKey(cwd));
  if (!key) return false;
  const records = readRecords(storeOf(o));
  const rec = Object.hasOwn(records, key) ? records[key] : undefined;
  if (rec && /^[0-9a-f]{40,64}$/.test(rec.sha)) return true;
  if (process.platform === 'win32') {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(records)) {
      if (k.toLowerCase() === lower && /^[0-9a-f]{40,64}$/.test(v.sha)) return true;
    }
  }
  return false;
}

/** Commits on HEAD that the last recorded import did not read; null when that cannot be known. */
export async function commitsBehind(cwd: string, o: Opts = {}): Promise<number | null> {
  return (await importedHead(cwd, o))?.behind ?? null;
}

/**
 * What a read from `sha` to the current HEAD covers: HEAD's own sha, the commits HEAD has and `sha` lacks, and the paths
 * they changed. `sha` need not be an ancestor: worktrees on different branches share one record, and everything `sha`
 * reaches was read already. Null when git does not know `sha` (gc after a force-push, a shallow clone that lost it).
 */
export async function unreadRange(cwd: string, sha: string): Promise<{ tip: string; behind: number; changed: string[] } | null> {
  const tip = await git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'], RANGE_GIT_TIMEOUT_MS);
  if (!tip || !/^[0-9a-f]{40,64}$/.test(sha)) return null;
  const behind = count(await git(cwd, ['rev-list', '--count', `${sha}..${tip}`], RANGE_GIT_TIMEOUT_MS));
  if (behind === null) return null;
  if (behind === 0) return { tip, behind, changed: [] };
  // Three dots: from the merge base, so a file changed only on `sha`'s side is not counted as changed here.
  const names = await git(cwd, ['diff', '--name-only', '-z', '--no-renames', ...PLAIN_DIFF_ARGS, `${sha}...${tip}`], RANGE_GIT_TIMEOUT_MS);
  if (names === null) return null;
  return { tip, behind, changed: names.split('\0').filter(Boolean) };
}

/** One line for a graph at least STALE_AFTER_COMMITS behind, or null. Never a block, only a note. */
export function staleGraphLine(behind: number | null): string | null {
  if (behind === null || behind < STALE_AFTER_COMMITS) return null;
  return `Align's graph is ${behind} commits behind this repo. Run align up to bring it up to date.`;
}
