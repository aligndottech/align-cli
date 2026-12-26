import path from 'node:path';
import type { AppAdapter } from '../types.js';
import { dirFrom, foldersUp, HOOK_SECONDS, isRecord, READ_ON, splitAfterServer, text } from './shared.js';

export const copilotCli: AppAdapter = {
  capabilities: {
    id: 'copilot-cli', name: 'GitHub Copilot CLI', plan: null, sees: 'tool_calls', canWarn: true, canStop: true, budgetMs: HOOK_SECONDS * 1000,
    onNoAnswer: 'goes_ahead', evidence: 'real_run', source: 'https://docs.github.com/en/copilot/reference/hooks-reference', checkedOn: READ_ON,
  },
  homeDir: (m) => dirFrom(m, 'COPILOT_HOME', '.copilot'),
  read(p, servers) {
    const name = isRecord(p) ? text(p['toolName']) : null;
    if (!isRecord(p) || !name) return null;
    // `linear-save_issue`. Its own tools (bash, edit, view) have no hyphen.
    const split = splitAfterServer(name, '-', servers);
    if (!split) return 'other';
    return {
      sessionId: text(p['sessionId']), toolUseId: text(p['toolCallId']) ?? '', ...split, input: p['toolArgs'],
      ...(text(p['cwd']) ? { cwd: text(p['cwd'])! } : {}),
    };
  },
  configFiles: (m, cwd) => [
    { path: path.join(dirFrom(m, 'COPILOT_HOME', '.copilot'), 'mcp-config.json'), format: 'json', at: [['mcpServers']] },
    ...foldersUp(m, cwd).flatMap((dir) => ['.mcp.json', path.join('.github', 'mcp.json')].map((f) => ({ path: path.join(dir, f), format: 'json' as const, at: [['mcpServers']] }))),
  ],
  // `additionalContext` is not on the vendor's list for this event. A real run showed it reaches the model.
  render: (say) => (say.kind === 'silent' ? null : say.kind === 'stop' ? { permissionDecision: 'deny', permissionDecisionReason: say.text } : { additionalContext: say.text }),
  failedHookStops: true,
  // The entry holds a `bash` line. The vendor has a separate `powershell` one, which nobody has run with this.
  notOnWindows: true,
  hook: {
    kind: 'json', path: (m) => path.join(dirFrom(m, 'COPILOT_HOME', '.copilot'), 'hooks', 'align-tool-calls.json'), event: 'preToolUse', version: 1,
    entry: (command) => ({ type: 'command', matcher: '.+-.+', bash: command, timeoutSec: HOOK_SECONDS }),
  },
};
