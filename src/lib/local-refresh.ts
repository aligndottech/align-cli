/**
 * Keeps a local graph's git import current without a person running `align up`. The cloud graph follows a repository
 * through webhooks; a local one read history once, so every commit after that was invisible to blame and retrieval
 * until somebody re-imported (import-head.ts can only say how far behind it is).
 *
 * The edit hook decides and starts; a detached child does the work, so the hook waits for nothing:
 *  - `startLocalRefresh` (hook, synchronous, never throws): only a repository that was already imported, at most
 *    MAX_REFRESH_COMMITS behind, and only the first hook in a REFRESH_COOLDOWN_MS window per repository (an exclusive
 *    claim file, bg-claim.ts), so a burst of parallel hooks starts one child.
 *  - `runLocalRefresh` (child, `align check --refresh-local`): one writer per repository (the sync lock, lock.ts, with
 *    its dead-pid and age takeover), reads the commits after the recorded head plus the docs those commits changed,
 *    stores them through the same local ingest as `align connect git`, and moves the record only when every batch landed.
 *
 * Both are keyed by the repository's shared git folder, so linked worktrees share one claim, one lock and one record.
 * Nothing here calls a model or the network: the ingest is the local embedding with classify off, and the child's
 * environment is the sync child's allow-list, which carries no provider key.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { alignStateDir, type ChildCaller, startBackfillChild } from './backfill-state.js';
import { type ImportedHead, importedHead, recordImportedHead, unreadRange } from './import-head.js';
import { releaseClaim, takeClaim } from './sync/bg-claim.js';
import { acquireLock } from './sync/lock.js';
import { syncChildEnv } from './sync/spawn-background.js';
import { upChildCommand } from '../commands/up.js';

/** One new commit is enough: blame names the commit that wrote a line, and a graph one commit behind cannot name it. */
export const REFRESH_AFTER_COMMITS = 1;
/** More than this is a catch-up for `align up` in the foreground, where a person sees it run; the stale line keeps saying so. */
export const MAX_REFRESH_COMMITS = 50;
/** The same interval the launch-time sync keeps per source. */
export const REFRESH_COOLDOWN_MS = 15 * 60_000;
export const REFRESH_CHILD_ARGV = ['check', '--refresh-local'] as const;

/** Lock and claim name for one repository: lock.ts accepts only [a-z0-9-], and a path is not that. */
export function refreshName(key: string): string {
  return `git-refresh-${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
}

export function wantsRefresh(head: ImportedHead | null): head is ImportedHead {
  return head !== null && head.behind >= REFRESH_AFTER_COMMITS && head.behind <= MAX_REFRESH_COMMITS;
}

type Start = (source: string, argv: string[], file: undefined, cmd: { command: string; args: string[] }, caller: ChildCaller, env: Record<string, string | undefined>, cwd: string) => Promise<{ ok: boolean }>;

export interface TriggerDeps {
  env: Record<string, string | undefined>;
  stateDir(): string | null;
  now(): number;
  start: Start;
}

/**
 * Start a background refresh of the repository at `cwd` if it is due. Returns whether a child was started. Never waits
 * for it: the child is confirmed or not after this returns, and a start that fails gives the claim back.
 */
export function startLocalRefresh(head: ImportedHead | null, cwd: string, d: Partial<TriggerDeps> = {}): boolean {
  try {
    const env = d.env ?? process.env;
    if (env['ALIGN_AUTO_REFRESH'] === '0' || !wantsRefresh(head)) return false;
    const dir = (d.stateDir ?? alignStateDir)();
    if (dir === null) return false;
    const now = (d.now ?? Date.now)();
    const name = refreshName(head.key);
    // takeClaim reads before it writes: inside the cooldown, which is nearly every edit, the hook pays two small reads.
    if (!takeClaim(dir, name, now, REFRESH_COOLDOWN_MS).ok) return false;
    const argv = [...REFRESH_CHILD_ARGV];
    const release = (): void => releaseClaim(dir, name, now, REFRESH_COOLDOWN_MS);
    try {
      void (d.start ?? startBackfillChild)(name, argv, undefined, upChildCommand(argv), 'mcp', syncChildEnv(env), cwd)
        .then((r) => { if (!r.ok) release(); }, release);
    } catch {
      release();
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export type RefreshOutcome = 'not-local' | 'no-record' | 'busy' | 'rewritten' | 'current' | 'too-far' | 'failed' | 'refreshed';

const isDocFile = (file: string): boolean => /\.(mdx?|markdown|adoc|asciidoc)$/i.test(file);

/** Strip only a trailing section/rule anchor (`#slug` or `#slug~key`) after a doc extension, preserving `#` in directory or file names. */
const stripDocAnchor = (url: string): string =>
  isDocFile(url) ? url : url.replace(/(\.(?:mdx?|markdown|adoc|asciidoc))#[a-z0-9-~]*$/i, '$1');

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Derive already-imported doc paths and custom `--docs-path` directories for `changedDocs` from the repo's
 * stored `platform: 'docs'` URLs. Returns null when this repo has no imported docs in the local graph.
 */
async function storedDocsScope(
  dbPath: string,
  cwd: string,
  changedDocs: readonly string[],
): Promise<{ storedPaths: Set<string>; extraDocsDirs: Set<string> } | null> {
  const [{ currentRepoIdentity, localBlobScope }, { createLocalDb }, { getCurrentBranch, getRemoteUrl }, { repoWebBase }, { isKnownSingleDocPath }] = await Promise.all([
    import('./repo-identity.js'), import('./local-db.js'), import('./git.js'), import('./remote-url.js'), import('./fetchers/docs.js'),
  ]);
  const repo = await currentRepoIdentity({ cwd });
  if (repo === null) return null;
  const db = createLocalDb(dbPath);
  let baseUrls: string[];
  try {
    const rows = db.listDecisions({ platform: 'docs', repo });
    if (rows.length === 0) return null;
    baseUrls = [...new Set(rows.map((r) => stripDocAnchor(r.sourceUrl ?? '')).filter(Boolean))];
  } finally {
    db.close();
  }

  const [remoteUrl, branch] = await Promise.all([getRemoteUrl({ cwd }), getCurrentBranch({ cwd }).catch(() => 'main')]);
  const web = repoWebBase(remoteUrl);
  const remotePrefix = web ? (web.kind === 'gitlab' ? `${web.base}/-/blob/` : `${web.base}/blob/`) : null;
  const localScope = web ? null : await localBlobScope({ cwd });
  const storedPaths = new Set<string>();
  const extraDocsDirs = new Set<string>();

  // Extract exact relative paths when the URL matches the current branch (including slash branches like feat/x).
  const knownRelPaths: string[] = [];
  const otherBranchUrls: string[] = [];
  for (const url of baseUrls) {
    let rest: string;
    if (remotePrefix && url.startsWith(remotePrefix)) {
      rest = url.slice(remotePrefix.length);
    } else if (url.startsWith('git://blob/')) {
      rest = url.slice('git://blob/'.length);
      if (localScope && rest.startsWith(`${localScope}/`)) {
        rest = rest.slice(localScope.length + 1);
      }
    } else {
      const idx = url.indexOf('/blob/');
      if (idx === -1) continue;
      rest = url.slice(idx + 6);
    }
    if (rest.startsWith(`${branch}/`)) {
      knownRelPaths.push(rest.slice(branch.length + 1));
    } else {
      otherBranchUrls.push(rest);
    }
  }

  const knownRelSet = new Set(knownRelPaths);
  for (const rel of knownRelPaths) {
    const dir = path.posix.dirname(rel);
    if (dir !== '.' && !isKnownSingleDocPath(rel)) extraDocsDirs.add(dir);
  }

  for (const rawPath of changedDocs) {
    const p = rawPath.split('\\').join('/');
    if (knownRelSet.has(p) || otherBranchUrls.some((rest) => rest.endsWith(`/${p}`))) {
      storedPaths.add(p);
    }
    const dir = path.posix.dirname(p);
    if (dir === '.' || extraDocsDirs.has(dir)) continue;
    const dirPattern = new RegExp(`/${escapeRegExp(dir)}/([^/]+)$`);
    for (const rest of otherBranchUrls) {
      const m = dirPattern.exec(rest);
      if (m && !isKnownSingleDocPath(`${dir}/${m[1]}`)) {
        extraDocsDirs.add(dir);
        break;
      }
    }
  }

  return { storedPaths, extraDocsDirs };
}

/** The background child. Reads only this machine's git and files and writes only the local graph and the record. */
export async function runLocalRefresh(start: string = process.cwd()): Promise<RefreshOutcome> {
  const [{ createConfigStore }, { createGatewayClient }, { getCommitHistoryDetailed, getRemoteUrl, getRepoRoot }, { gitImportItems }, { fetchDocsItemsAtCommit }, { runPersonalImport }, { resolveAppUrl }, { SYNC_CEILINGS }] = await Promise.all([
    import('./config.js'), import('./gateway-client.js'), import('./git.js'), import('./fetchers/git.js'), import('./fetchers/docs.js'),
    import('./personal-import.js'), import('./env-resolver.js'), import('./import-defaults.js'),
  ]);
  const env = createConfigStore().getEnvironment('local');
  if (env.mode !== 'local-embedded' || !env.localDbPath) return 'not-local';
  // The hook starts this wherever the agent's session sits; the docs reader names files from the folder it is given.
  const cwd = (await getRepoRoot({ cwd: start })) ?? start;
  const head = await importedHead(cwd);
  if (head === null) return 'no-record';
  const lock = acquireLock(refreshName(head.key));
  if (!lock.ok) return 'busy';
  try {
    // Read again under the lock: a refresh that held it a moment ago may have moved the record.
    const fresh = (await importedHead(cwd)) ?? head;
    const range = await unreadRange(cwd, fresh.sha);
    if (range === null) return 'rewritten';
    if (range.behind < REFRESH_AFTER_COMMITS) return 'current';
    if (range.behind > MAX_REFRESH_COMMITS) return 'too-far';

    // The tip is pinned: commits that land while this runs are the next refresh's, not recorded as read by this one.
    const { commits } = await getCommitHistoryDetailed({ range: `${fresh.sha}..${range.tip}`, limit: range.behind, cwd });
    const { items } = gitImportItems(commits, await getRemoteUrl({ cwd }), env);
    // Only changed docs, read from the pinned commit `range.tip` (never the working tree), and only in a repo whose
    // docs are already in the graph: a person who imported only its commits did not ask for its docs.
    const changedDocs = range.changed.filter(isDocFile);
    let docs: Awaited<ReturnType<typeof fetchDocsItemsAtCommit>>['items'] = [];
    let docsIncomplete = false;
    if (changedDocs.length) {
      const scope = await storedDocsScope(env.localDbPath, cwd, changedDocs);
      if (scope) {
        const fetched = await fetchDocsItemsAtCommit({
          cwd,
          ref: range.tip,
          paths: changedDocs,
          extraDocsDirs: scope.extraDocsDirs,
          storedPaths: scope.storedPaths,
          limit: SYNC_CEILINGS.docs,
        });
        docs = fetched.items;
        docsIncomplete = fetched.incomplete;
      }
    }

    const client = createGatewayClient(env);
    try {
      const quiet = { approve: true, quiet: true, silent: true, exitOnTotalFailure: false, noDoctorHint: true, noFooter: true, appUrl: resolveAppUrl(env) };
      const gitRun: { failedBatches?: number } = {};
      const docsRun: { failedBatches?: number } = {};
      await runPersonalImport(items, client, { ...quiet, label: 'git history', result: gitRun });
      if (docs.length) await runPersonalImport(docs, client, { ...quiet, label: 'repo docs', result: docsRun });
      if (docsIncomplete || gitRun.failedBatches !== 0 || (docsRun.failedBatches ?? 0) !== 0) return 'failed';
      // Re-check lock ownership synchronously inside the import-heads store lock right before writing, so a
      // refresh that paused past lock expiry cannot overwrite a successor's checkpoint.
      const saved: { written?: boolean } = {};
      await recordImportedHead(cwd, { sha: range.tip, shouldWrite: () => lock.owned(), result: saved });
      return saved.written ? 'refreshed' : 'failed';
    } finally {
      (client as { close?: () => void }).close?.();
    }
  } finally {
    lock.release();
  }
}
