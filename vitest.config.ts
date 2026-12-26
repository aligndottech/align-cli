import { defineConfig } from 'vitest/config';
import { availableParallelism } from 'node:os';
import { maxWorkersFor } from './vitest.workers.js';
import { fileURLToPath } from 'node:url';

// A CLI a test spawns inherits this and cannot reach the hosted gateway (see helpers/block-hosted.cjs). Forward
// slashes so the path survives NODE_OPTIONS parsing on Windows.
const blockHosted = fileURLToPath(new URL('./src/__tests__/helpers/block-hosted.cjs', import.meta.url)).replaceAll('\\', '/');
const nodeOptions = [process.env['NODE_OPTIONS'], `--require "${blockHosted}"`].filter(Boolean).join(' ');

export default defineConfig({
  test: {
    // See vitest.workers.ts: Windows commits to the local graph under fsync, and three workers starved each other.
    maxWorkers: maxWorkersFor(process.platform, availableParallelism()),
    // The default 5 s is right for Linux and macOS. The Windows runner opens and commits to the local graph an order of
    // magnitude slower (fsync per commit) and runs two workers on two cores, so ordinary DB tests there take 6-15 s and a
    // different handful timed out on every run (22 on main, then a different 4 once those were fixed). One platform-scaled
    // default beats a per-file number that the next slow test needs again. Tests that need more still set their own.
    testTimeout: process.platform === 'win32' ? 60_000 : 5_000,
    hookTimeout: process.platform === 'win32' ? 60_000 : 10_000,
    // L6: the launcher starts a detached `align sync` for a due source. No test may start a real one from a developer's own state directory.
    // No test may reach a real OS keychain (macOS Keychain, secret-tool, DPAPI): the token store stays on the config file unless a test injects a fake vault.
    // The edit hook starts a detached refresh of an imported local graph; only the tests of that refresh turn it back on.
    env: { ALIGN_NO_SYNC: '1', ALIGN_AUTO_REFRESH: '0', ALIGN_HOOK_DEFERRED: 'off', ALIGN_NO_TRUSTED_BIN: '1', ALIGN_TOKEN_STORE: 'file', NODE_OPTIONS: nodeOptions },
    // No test may read or write the developer's real home folder (~/.claude, ~/.config/align-cli, ~/.local/state).
    // This points HOME at a temp folder before any test module is imported; see helpers/isolated-home.ts.
    setupFiles: ['src/__tests__/helpers/isolated-home.setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/__tests__/**', 'src/**/*.test.ts', 'src/index.ts'],
      // Ratchet floor - raise over time. Set safely below current so CI gates
      // without flaking. (lines/statements ~55.6%, branches ~77%, functions ~77.6%
      // today, after the MCP-dispatch + login-flow coverage.)
      thresholds: {
        statements: 53,
        branches: 74,
        functions: 75,
        lines: 53,
      },
    },
  },
});
