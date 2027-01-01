#!/usr/bin/env node
import './lib/startup-env.js'; // FIRST: snapshot the shell's env before any module can change it
import './lib/startup-xdg.js'; // SECOND: drop a relative XDG_* before anything computes a directory from it
import './lib/startup-backfill-track.js'; // THIRD: if align_backfill started this process, record how it ends
import './lib/startup-git-env.js'; // FOURTH: no git call may start the file watcher a repository's config names
import './lib/startup-terminal.js'; // a terminal 0 columns wide would hang the spinner
import { stripBom } from './lib/bom.js';
import fs, { writeSync } from 'node:fs';
import path from 'node:path';
import envPaths from 'env-paths';
import { alignConfigDir } from './lib/private-files.js';
import { createConfigStore, migrateConfigDirectory } from './lib/config.js';
import { getLocalDbPath, isLegacyGraphPath, legacyLocalDbDir, migrateLocalDb, repointLegacyLocalDb } from './lib/local-mode.js';
import { excludeGraphFromBackups } from './lib/backup-exclusion.js';
import { buildProgram } from './cli.js';
import { invokedCommandName } from './lib/demo/invoked.js';
import { resolveDetectorVersion } from './detector/detector-version.js';
import { describeFatal } from './lib/fatal.js';
import { printRedactionNotice } from './lib/redaction-notice.js';

// Last-resort guard so no command ever dumps a raw Node stack trace at a user.
// Individual commands still handle their own expected errors; this only catches
// the unexpected (e.g. a native/db error escaping an async action).
function handleFatal(err: unknown): never {
  const r = describeFatal(err, Boolean(process.env['ALIGN_DEBUG']));
  if (r.stack) console.error(r.stack);
  for (const line of r.lines) console.error(line);
  process.exit(r.code);
}
process.on('uncaughtException', handleFatal);
process.on('unhandledRejection', handleFatal);
// A command that exits before its postAction hook still tells the person how many secrets it kept
// out of the local graph. Taking the notice resets it, so this never repeats one cli.ts printed.
// A synchronous write: an asynchronous stderr pipe (macOS) is not flushed once 'exit' runs.
process.on('exit', () => printRedactionNotice((line) => { try { writeSync(2, `${line}\n`); } catch { /* stderr closed */ } }));

class SkipStartupMigrations extends Error {}

// One-time directory migrations (Copilot review on #231), run exactly once at
// real process startup - never inside createConfigStore()/getLocalDbPath() themselves,
// which stay pure so tests that mock `conf` don't also need to mock the filesystem.
// A migration is a nice-to-have, never a requirement: an unreadable/unwritable
// ~/.config on some machine must not stop align from running the command the user
// actually asked for, so failures here are swallowed rather than reaching handleFatal.
// Not for `align demo`: it promises nothing is written under the caller's ~/.align, and these
// migrations copy a legacy config and graph into it. The demo's children run them in a temp HOME.
try {
  if (invokedCommandName(process.argv) === 'demo') throw new SkipStartupMigrations();
  // ~/.align is the one home now. Copy anything an older install left under the OS config
  // directory, from every place one was ever written.
  const legacyConfigDirs = [envPaths('align-cli', { suffix: 'nodejs' }).config, envPaths('align-cli', { suffix: '' }).config];
  for (const dir of legacyConfigDirs) migrateConfigDirectory(dir, alignConfigDir());
  migrateLocalDb(legacyLocalDbDir(), alignConfigDir());
  migrateLocalDb(envPaths('align-cli', { suffix: '' }).config, alignConfigDir());
  // A saved localDbPath that still names a legacy folder would keep the graph there and leave the copy unused.
  // Only when a config already exists: reading the store must not create one on a fresh machine.
  // The saved path is read straight from the file, and the store is opened only when a repoint is needed:
  // opening it normalises (rewrites) the config, which startup must not do on every run.
  const legacyGraphDirs = [legacyLocalDbDir(), envPaths('align-cli', { suffix: '' }).config];
  try {
    const raw = JSON.parse(stripBom(fs.readFileSync(path.join(alignConfigDir(), 'config.json'), 'utf8'))) as { environments?: { local?: { localDbPath?: unknown } } };
    const saved = raw.environments?.local?.localDbPath;
    if (typeof saved === 'string' && isLegacyGraphPath(saved, legacyGraphDirs)) repointLegacyLocalDb(createConfigStore(), legacyGraphDirs, alignConfigDir());
  } catch { /* no config yet, or unreadable: nothing to repoint */ }
  // An existing local graph is excluded from Time Machine and cache-aware backups on its first run
  // after an upgrade (once; a no-op without a graph). Best effort, never fatal (backup-exclusion.ts).
  excludeGraphFromBackups(getLocalDbPath());
} catch (e) {
  if (!(e instanceof SkipStartupMigrations) && process.env['ALIGN_DEBUG']) console.error('align: startup migration failed (non-fatal):', e);
}

// An unknown ALIGN_DETECTOR is fatal before any command runs: a typo must never run the default silently.
try {
  resolveDetectorVersion();
} catch (e) {
  handleFatal(e);
}

// The command tree lives in cli.ts, built from src/commands/registry.ts, so the
// help, the doc generator and the tests read the same list this entry point parses.
buildProgram().parseAsync().catch(handleFatal);
