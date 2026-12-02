import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { mainRootOfLinkedWorktree } from '../repo-identity.js';

const GIT_TIMEOUT_MS = 5000;
const GIT_REPO_ENV_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CEILING_DIRECTORIES',
]);

/**
 * Resolves `target` through its nearest existing ancestor via `realpathSync.native`
 * and keeps any trailing non-existent segments, so symlinked paths (including macOS
 * `/var` -> `/private/var`) and pruned worktrees compare consistently.
 */
export function canonicalPath(target: string): string {
  const abs = path.resolve(target);
  const absent: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      return path.join(realpathSync.native(cur), ...absent);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      absent.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

function cleanGitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !GIT_REPO_ENV_KEYS.has(key.toUpperCase())) env[key] = value;
  }
  return env;
}

function gitSync(cwd: string, args: string[]): string | null {
  try {
    const out = execFileSync('git', args, {
      cwd,
      env: cleanGitEnv(),
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function isSameOrSubdir(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function nearestExistingAncestor(target: string): string {
  let cur = target;
  while (!existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
  return cur;
}

interface GitMarker {
  markerPath: string;
  isFile: boolean;
}

/** Walks up from an existing directory to the nearest `.git` directory or gitfile. */
function findNearestGitMarker(dir: string): GitMarker | null {
  let cur = dir;
  for (;;) {
    const candidate = path.join(cur, '.git');
    try {
      const st = statSync(candidate);
      if (st.isDirectory()) return { markerPath: canonicalPath(candidate), isFile: false };
      if (st.isFile()) return { markerPath: canonicalPath(candidate), isFile: true };
    } catch {
      // No .git entry at this level; walk up.
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

interface GitWorkspaceContext {
  commonGitDir: string;
  checkoutRoots: string[];
}

function readWorktreeConfig(cwd: string): { coreBare: string | null; coreWorktree: string | null } {
  const out = gitSync(cwd, ['config', '--get-regexp', '^core\\.(bare|worktree)$']);
  let coreBare: string | null = null;
  let coreWorktree: string | null = null;
  if (!out) return { coreBare, coreWorktree };
  for (const line of out.split(/\r?\n/)) {
    const sp = line.indexOf(' ');
    if (sp === -1) continue;
    const key = line.slice(0, sp).toLowerCase();
    const val = line.slice(sp + 1).trim();
    if (key === 'core.bare') {
      coreBare = /^(true|yes|on|1)$/i.test(val) ? 'true' : 'false';
    } else if (key === 'core.worktree' && val) {
      coreWorktree = val;
    }
  }
  return { coreBare, coreWorktree };
}

function resolveGitContext(targetCanonical: string): GitWorkspaceContext | null {
  if (!existsSync(targetCanonical)) return null;
  const out = gitSync(targetCanonical, ['rev-parse', '--is-inside-work-tree', '--git-dir', '--git-common-dir', '--show-toplevel']);
  if (!out) return null;
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 4 || lines[0] !== 'true') return null;

  const ownGitDir = canonicalPath(path.resolve(targetCanonical, lines[1]!));
  const commonGitDir = canonicalPath(path.resolve(targetCanonical, lines[2]!));
  const topLevel = canonicalPath(lines[3]!);

  const roots = new Set<string>([topLevel]);
  if (ownGitDir !== commonGitDir) {
    const { coreBare, coreWorktree } = readWorktreeConfig(targetCanonical);
    if (coreBare !== 'true') {
      if (coreWorktree) {
        // Git resolves a relative core.worktree against the git directory, not cwd.
        roots.add(canonicalPath(path.resolve(commonGitDir, coreWorktree)));
      } else {
        const ownPosix = ownGitDir.split(path.sep).join('/');
        const commonPosix = commonGitDir.split(path.sep).join('/');
        const mainRoot = mainRootOfLinkedWorktree(`${ownPosix}\n${commonPosix}`, coreBare);
        if (mainRoot) roots.add(canonicalPath(mainRoot));
      }
    }
  }

  return { commonGitDir, checkoutRoots: [...roots] };
}

function isSamePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isRootedAtHome(gitCtx: GitWorkspaceContext): boolean {
  const home = canonicalPath(homedir());
  return gitCtx.checkoutRoots.some((root) => isSamePath(root, home));
}

function liveWorktreeCommonGitDir(dir: string): string | null {
  const out = gitSync(dir, ['rev-parse', '--is-inside-work-tree', '--git-common-dir']);
  if (!out) return null;
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  // A sibling folder sitting next to a bare `.git` repo reports `--is-inside-work-tree` = false.
  if (lines.length < 2 || lines[0] !== 'true') return null;
  return canonicalPath(path.resolve(dir, lines[1]!));
}

export interface WorkspaceMatcher {
  matches(sessionCwd: string | null | undefined): boolean;
}

/**
 * Matches transcript working directories against `targetCwd`.
 * Inside a git repository, matches the main checkout, linked worktrees, subdirectories,
 * and pruned in-repo worktrees or deleted subdirectories, caching git lookups per unique
 * candidate cwd and git marker so scanning thousands of transcripts stays fast.
 * A repository rooted at the home folder matches the exact folder only.
 */
export function createWorkspaceMatcher(targetCwd: string): WorkspaceMatcher {
  const targetCanonical = canonicalPath(targetCwd);
  const resolvedGit = resolveGitContext(targetCanonical);
  // A dotfiles repo at the home folder would otherwise pull in every session under home.
  const targetGit = resolvedGit && !isRootedAtHome(resolvedGit) ? resolvedGit : null;
  const rawCache = new Map<string, boolean>();
  const canonicalCache = new Map<string, boolean>();
  const gitfileCommonCache = new Map<string, string | null>();

  const matchesInGit = (candidateCanonical: string, gitCtx: GitWorkspaceContext): boolean => {
    const insideKnownRoot = gitCtx.checkoutRoots.some((root) => isSameOrSubdir(candidateCanonical, root));
    // A deleted folder is judged by the git identity of its nearest existing ancestor.
    const probe = nearestExistingAncestor(candidateCanonical);

    const marker = findNearestGitMarker(probe);
    if (!marker) {
      // No `.git` ancestor: covers `core.worktree` checkouts that carry no `.git` file inside.
      return insideKnownRoot;
    }

    if (!marker.isFile && !existsSync(path.join(marker.markerPath, 'commondir'))) {
      if (marker.markerPath !== gitCtx.commonGitDir) return false;
      if (insideKnownRoot && !isSameOrSubdir(probe, marker.markerPath)) return true;
      return liveWorktreeCommonGitDir(probe) === gitCtx.commonGitDir;
    }

    let common = gitfileCommonCache.get(marker.markerPath);
    if (common === undefined) {
      common = liveWorktreeCommonGitDir(path.dirname(marker.markerPath));
      gitfileCommonCache.set(marker.markerPath, common);
    }
    return common !== null && common === gitCtx.commonGitDir;
  };

  return {
    matches(sessionCwd: string | null | undefined): boolean {
      if (!sessionCwd || !sessionCwd.trim()) return false;
      const cachedRaw = rawCache.get(sessionCwd);
      if (cachedRaw !== undefined) return cachedRaw;

      const candidateCanonical = canonicalPath(sessionCwd);
      const cachedCanonical = canonicalCache.get(candidateCanonical);
      if (cachedCanonical !== undefined) {
        rawCache.set(sessionCwd, cachedCanonical);
        return cachedCanonical;
      }

      let matched = false;
      if (candidateCanonical === targetCanonical) {
        matched = true;
      } else if (targetGit !== null) {
        matched = matchesInGit(candidateCanonical, targetGit);
      }

      canonicalCache.set(candidateCanonical, matched);
      rawCache.set(sessionCwd, matched);
      return matched;
    },
  };
}
