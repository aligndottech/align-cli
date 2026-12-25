import path from 'node:path';
import type { AppAdapter } from '../types.js';
import { foldersUp, HOOK_SECONDS, isRecord, READ_ON, text } from './shared.js';

const parsed = (v: unknown): unknown => {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};

export const cursor: AppAdapter = {
  capabilities: {
    // canWarn is false because a real run showed it: a message sent without a refusal reached neither the person nor the agent.
    id: 'cursor', name: 'Cursor', plan: null, sees: 'tool_calls', canWarn: false, canStop: true, budgetMs: HOOK_SECONDS * 1000,
    onNoAnswer: 'goes_ahead', evidence: 'real_run', source: 'https://cursor.com/docs/hooks', checkedOn: READ_ON,
  },
  homeDir: (m) => path.join(m.home, '.cursor'),
  read(p) {
    if (!isRecord(p) || p['hook_event_name'] !== 'beforeMCPExecution') return null;
    const tool = text(p['tool_name']);
    const server = text(p['mcp_server_name']);
    if (!tool || !server) return null;
    const address = text(p['mcp_server_url']) ?? text(p['url']);
    const roots = p['workspace_roots'];
    const cwd = Array.isArray(roots) ? text(roots[0]) : null;
    return {
      sessionId: text(p['session_id']) ?? text(p['conversation_id']), toolUseId: text(p['tool_use_id']) ?? '', server, tool, input: parsed(p['tool_input']),
      ...(address ? { address } : {}), ...(cwd ? { cwd } : {}),
    };
  },
  configFiles: (m, cwd) => [
    { path: path.join(m.home, '.cursor', 'mcp.json'), format: 'json', at: [['mcpServers']] },
    ...foldersUp(m, cwd).map((dir) => ({ path: path.join(dir, '.cursor', 'mcp.json'), format: 'json' as const, at: [['mcpServers']] })),
  ],
  render: (say) => (say.kind === 'stop' ? { permission: 'deny', user_message: say.text, agent_message: say.text } : null),
  hook: {
    kind: 'json', path: (m) => path.join(m.home, '.cursor', 'hooks.json'), event: 'beforeMCPExecution', version: 1,
    entry: (command) => ({ command, timeout: HOOK_SECONDS }),
  },
};
