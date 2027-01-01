/**
 * L4: the production wiring of `ScopeDeps`: the real config store (local environment), the real folder, the real `fetch`.
 * Kept apart from scope.ts so that file stays a function of its injected world. The GitHub fetcher is imported lazily, only when a folder is read.
 */
import { createConfigStore } from './config.js';
import { currentRepoIdentity, currentRepoIdentitySync, SYNC_REPO_ENV } from './repo-identity.js';
import { CONFLUENCE_NEEDS_SPACES, type ScopeDeps, type ScopeStore } from './scope.js';
import { type ActiveScope, describeTeamScope, type ScopedSource, scopeKeyOf } from './scope-values.js';

/** `group/project` from `gitlab.com/group/project`. Self-managed hosts are not detected: name them with `--project`. */
export function gitlabPlaceOf(identity: string | null): string | undefined {
  return identity?.startsWith('gitlab.com/') ? identity.slice('gitlab.com/'.length) : undefined;
}

export { SYNC_REPO_ENV };

/**
 * The repo a scope choice belongs to: the one a background child was started for, else the folder's. Null outside a git repo, where
 * a choice is per machine. A scope is per repo so that picking a Linear team in one clone does not read it in every other.
 */
export function scopeRepoKey(env: Record<string, string | undefined> = process.env, at?: string): string | null {
  const given = env[SYNC_REPO_ENV];
  if (given !== undefined && given !== '') return given;
  // Git is asked once per directory in this process (a "not a repo" answer too): every scope read asks, and the answer does not move.
  const dir = at ?? process.cwd();
  const known = repoKeyByDir.get(dir);
  if (known !== undefined) return known;
  // A null (not a repo, or git timed out) is asked again next time: only a real identity is kept.
  const found = currentRepoIdentitySync(at === undefined ? {} : { cwd: at });
  if (found !== null) repoKeyByDir.set(dir, found);
  return found;
}
const repoKeyByDir = new Map<string, string>();

/** The scope store backed by the config file, keyed per repo by `repo()`. Tests hand `repo` a fixed identity. */
export function configScopeStore(config = createConfigStore(), repo: () => string | null = scopeRepoKey): ScopeStore {
  return {
    getScope: (source) => config.getConnectorScope('local', source, repo()),
    saveScope: (source, scope) => {
      const id = repo();
      // A skip is a statement about THIS repo; saved per machine it would switch the source off everywhere.
      if (scope.kind === 'skip' && id === null) throw new Error('Skipping a source is chosen for one repo, and this folder is not in a git repo.');
      config.setConnectorScope('local', source, scope, id);
    },
    clearScope: (source) => config.clearConnectorScope('local', source, repo()),
    fields: (source) => config.getConnectorFields('local', source),
    isDisclosed: (source, scopeKey) => config.isTeamScopeDisclosed(source, scopeKey),
    markDisclosed: (source, scopeKey) => config.markTeamScopeDisclosed(source, scopeKey),
    clearDisclosed: (source) => config.clearTeamScopeDisclosed(source),
  };
}

/** The stored choice IN FORCE for a source (a waiting agent choice is not), or null when nothing was chosen. For callers outside the scope code. */
export function activeStoredScope(source: string, config = createConfigStore(), repo: () => string | null = scopeRepoKey): ActiveScope | null {
  const s = configScopeStore(config, repo).getScope(source);
  return s?.kind === 'team' && s.pending ? s.pending.previous : s;
}

/** What the sync status needs to know about the scope in force, from the stored choice. An unchosen source answers undefined (the most recently started row is used). */
export function scopeStatusHooks(config = createConfigStore(), repo: () => string | null = scopeRepoKey): {
  activeScopeKey(id: string): string | undefined; pendingScope(id: string): string | undefined; blockedScope(id: string): string | undefined; skipped(id: string): boolean;
} {
  const store = configScopeStore(config, repo);
  /** The scope key a stored choice reads under: `yours`, or the team key with any narrowing. */
  const key = (source: string, s: ActiveScope | null): string | undefined =>
    s === null || s.kind === 'skip' || s.kind === 'unreadable' ? undefined : s.kind === 'yours' ? 'yours' : scopeKeyOf(source as ScopedSource, s.labels, s.narrow);
  return {
    activeScopeKey: (id) => {
      const s = store.getScope(id);
      // A waiting choice is never in force. With nothing before it the default applies, whose key is `yours`.
      return s?.kind === 'team' && s.pending ? key(id, s.pending.previous) ?? 'yours' : key(id, s);
    },
    blockedScope: (id) => (id === 'confluence' && !['team', 'skip'].includes(activeStoredScope(id, config, repo)?.kind ?? '') ? CONFLUENCE_NEEDS_SPACES : undefined),
    skipped: (id) => store.getScope(id)?.kind === 'skip',
    pendingScope: (id) => {
      const s = store.getScope(id);
      return s?.kind === 'team' && s.pending ? describeTeamScope(id as ScopedSource, s.labels, s.narrow) : undefined;
    },
  };
}

export function realScopeDeps(dbPath: string | undefined, o: { config?: ReturnType<typeof createConfigStore> } = {}): ScopeDeps {
  return {
    store: configScopeStore(o.config),
    dbPath,
    now: () => new Date(),
    isTty: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
    // The own folder detection, so GitHub has one reader of "which repo am I in" (it is imported lazily: a connector-core fetcher).
    cwdRepo: async () => (await import('./fetchers/github.js')).resolveGitHubRepoScope({}),
    cwdGitlabProject: async () => gitlabPlaceOf(await currentRepoIdentity()),
    fetch: (url, init) => fetch(url, init),
  };
}
