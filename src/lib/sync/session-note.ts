/**
 * ALI-2135: the note an agent session starts with when a connected source is behind, so a stalled sync is
 * not something the person has to go looking for. Reads the local graph, the lock files and the config file
 * only: no network, and never a token. It shares a ten second hook with the decisions, which matter more.
 * Null for anything else (a hosted graph, no graph, up to date, unreadable), because a hook fails open.
 */
import fs from 'node:fs';
import { createConfigStore } from '../config.js';
import type { GraphEnv } from '../context-from-graph.js';
import { resolveEnv } from '../resolve-env.js';
import { scopeRepoKey } from '../scope-real.js';
import { envCredentials } from '../token-env.js';
import { realStatusDeps } from './real-env.js';
import { collectSources, sessionSyncNote, type StatusDeps } from './status.js';

interface NoteDeps { env(): GraphEnv | undefined; statusDeps(dbPath: string, repoDir?: string): StatusDeps }

/** Waits this long on a locked graph, then says nothing. */
const NOTE_BUSY_MS = 500;

export function noteStatusDeps(dbPath: string, repoDir?: string, config = createConfigStore()): StatusDeps {
  return {
    ...realStatusDeps(dbPath, config, () => scopeRepoKey(process.env, repoDir)),
    // Not `isConnected`: that reads the token, which starts the credential store's tool once per source
    // and moves a plaintext copy into it. A session starting must do neither.
    isConnected: (id) => config.hasStoredToken('local', id) || envCredentials(id) !== null,
    busyMs: NOTE_BUSY_MS,
  };
}

const real: NoteDeps = {
  env: () => createConfigStore().getEnvironment(resolveEnv(undefined, { preferLocalEmbedded: true })),
  statusDeps: noteStatusDeps,
};

export function localSessionSyncNote(d: NoteDeps = real, repoDir?: string): string | null {
  try {
    const env = d.env();
    if (env?.mode !== 'local-embedded' || !env.localDbPath || !fs.existsSync(env.localDbPath)) return null;
    return sessionSyncNote({ sources: collectSources(d.statusDeps(env.localDbPath, repoDir)) });
  } catch {
    return null;
  }
}
