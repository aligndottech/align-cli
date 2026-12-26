import path from 'node:path';
import type { AppAdapter, Machine, Say } from '../types.js';
import { dirFrom, foldersUp, HOOK_SECONDS, isRecord, READ_ON, splitMcpName, text } from './shared.js';

/** Codex reads the same output shape, so it uses this too. A note never says "allow": that would skip the person's own approval prompt. */
export const renderPreToolUse = (say: Say): unknown | null => {
  if (say.kind === 'silent') return null;
  if (say.kind === 'stop') return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: say.text } };
  return { systemMessage: say.text, hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: say.text } };
};

/** The payload's folder follows `cd`. The project's own files are in the folder the session started in. */
const folders = (m: Machine, cwd: string | undefined): string[] => [...new Set([...(m.env['CLAUDE_PROJECT_DIR'] ? [m.env['CLAUDE_PROJECT_DIR']] : []), ...foldersUp(m, cwd)])];

/** The payload's own server name decides, so another configured server whose name starts the same way cannot cut the tool's name short. */
function splitAfterGiven(name: string, given: string): { server: string; tool: string } | null {
  // In the tool's name, whatever is not a letter, a digit, "_" or "-" is written as "_".
  const prefix = [given, given.replace(/[^A-Za-z0-9_-]/g, '_')].map((s) => `mcp__${s}__`).find((s) => name.startsWith(s) && name.length > s.length);
  return prefix ? { server: given, tool: name.slice(prefix.length) } : null;
}

export const claudeCode: AppAdapter = {
  capabilities: {
    id: 'claude-code', name: 'Claude Code', plan: null, sees: 'tool_calls', canWarn: true, canStop: true, budgetMs: HOOK_SECONDS * 1000,
    onNoAnswer: 'goes_ahead', evidence: 'real_run', source: 'https://code.claude.com/docs/en/hooks', checkedOn: READ_ON,
  },
  homeDir: (m) => dirFrom(m, 'CLAUDE_CONFIG_DIR', '.claude'),
  read(p, servers) {
    if (!isRecord(p) || p['hook_event_name'] !== 'PreToolUse') return null;
    const name = text(p['tool_name']);
    // The payload names the server outright on recent versions. Older ones only have it in the tool's name.
    const given = isRecord(p['mcp_server']) ? text(p['mcp_server']['name']) : null;
    if (!name) return null;
    const split = (given && splitAfterGiven(name, given)) || splitMcpName(name, servers);
    if (!split) return 'other';
    return {
      sessionId: text(p['session_id']), toolUseId: text(p['tool_use_id']) ?? '', server: given ?? split.server, tool: split.tool, input: p['tool_input'],
      ...(text(p['cwd']) ? { cwd: text(p['cwd'])! } : {}),
    };
  },
  configFiles: (m, cwd) => [
    { path: m.env['CLAUDE_CONFIG_DIR'] ? path.join(m.env['CLAUDE_CONFIG_DIR'], '.claude.json') : path.join(m.home, '.claude.json'), format: 'json', at: [['mcpServers'], ...folders(m, cwd).map((dir) => ['projects', dir, 'mcpServers'])] },
    ...folders(m, cwd).map((dir) => ({ path: path.join(dir, '.mcp.json'), format: 'json' as const, at: [['mcpServers']] })),
  ],
  render: renderPreToolUse,
  hook: {
    kind: 'json', path: (m) => path.join(dirFrom(m, 'CLAUDE_CONFIG_DIR', '.claude'), 'settings.json'), event: 'PreToolUse',
    entry: (command) => ({ matcher: 'mcp__.*', hooks: [{ type: 'command', command, timeout: HOOK_SECONDS }] }),
  },
};
