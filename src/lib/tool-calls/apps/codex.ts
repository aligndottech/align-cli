import path from 'node:path';
import type { AppAdapter } from '../types.js';
import { renderPreToolUse } from './claude-code.js';
import { dirFrom, foldersUp, HOOK_SECONDS, isRecord, READ_ON, splitMcpName, text } from './shared.js';

export const codex: AppAdapter = {
  capabilities: {
    id: 'codex', name: 'Codex', plan: null, sees: 'tool_calls', canWarn: true, canStop: true, budgetMs: HOOK_SECONDS * 1000,
    onNoAnswer: 'goes_ahead', evidence: 'real_run', source: 'https://learn.chatgpt.com/docs/hooks', checkedOn: READ_ON,
  },
  homeDir: (m) => dirFrom(m, 'CODEX_HOME', '.codex'),
  read(p, servers) {
    if (!isRecord(p) || p['hook_event_name'] !== 'PreToolUse') return null;
    const name = text(p['tool_name']);
    if (!name) return null;
    const split = splitMcpName(name, servers);
    if (!split) return 'other';
    return {
      sessionId: text(p['session_id']), toolUseId: text(p['tool_use_id']) ?? '', ...split, input: p['tool_input'],
      ...(text(p['cwd']) ? { cwd: text(p['cwd'])! } : {}),
    };
  },
  configFiles: (m, cwd) => [
    { path: path.join(dirFrom(m, 'CODEX_HOME', '.codex'), 'config.toml'), format: 'toml', at: [['mcp_servers']] },
    ...foldersUp(m, cwd).map((dir) => ({ path: path.join(dir, '.codex', 'config.toml'), format: 'toml' as const, at: [['mcp_servers']] })),
  ],
  render: renderPreToolUse,
  afterInstall: 'Codex: open Codex once in a terminal and approve the Align hook. Codex skips a new hook until then, and `codex exec` never asks.',
  hook: {
    kind: 'json', path: (m) => path.join(dirFrom(m, 'CODEX_HOME', '.codex'), 'hooks.json'), event: 'PreToolUse',
    entry: (command) => ({ matcher: 'mcp__.*', hooks: [{ type: 'command', command, timeout: HOOK_SECONDS }] }),
  },
};
