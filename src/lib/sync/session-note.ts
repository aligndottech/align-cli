/**
 * ALI-2135: the note an agent session starts with when a connected source is behind, so a stalled sync is
 * not something the person has to go looking for. Reads the local graph and the lock files only: no network.
 * Null for anything else (a hosted graph, no graph, up to date, unreadable), because a hook fails open.
 */
import fs from 'node:fs';
import { createConfigStore } from '../config.js';
import type { GraphEnv } from '../context-from-graph.js';
import { resolveEnv } from '../resolve-env.js';
import { realStatusDeps } from './real-env.js';
import { collectStatus, sessionSyncNote, type StatusDeps } from './status.js';

interface NoteDeps { env(): GraphEnv | undefined; statusDeps(dbPath: string): StatusDeps }

const real: NoteDeps = {
  env: () => createConfigStore().getEnvironment(resolveEnv(undefined, { preferLocalEmbedded: true })),
  statusDeps: (dbPath) => realStatusDeps(dbPath),
};

export function localSessionSyncNote(d: NoteDeps = real): string | null {
  try {
    const env = d.env();
    if (env?.mode !== 'local-embedded' || !env.localDbPath || !fs.existsSync(env.localDbPath)) return null;
    return sessionSyncNote(collectStatus(d.statusDeps(env.localDbPath)));
  } catch {
    return null;
  }
}
