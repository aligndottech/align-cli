import path from 'node:path';
import type { AppAdapter } from '../types.js';
import { dirFrom, foldersUp, HOOK_SECONDS, isRecord, READ_ON, text } from './shared.js';

export const geminiCli: AppAdapter = {
  capabilities: {
    id: 'gemini-cli', name: 'Gemini CLI', plan: null, sees: 'tool_calls', canWarn: true, canStop: true, budgetMs: HOOK_SECONDS * 1000,
    onNoAnswer: 'goes_ahead', evidence: 'real_run', source: 'https://geminicli.com/docs/hooks/reference/', checkedOn: READ_ON,
  },
  homeDir: (m) => path.join(dirFrom(m, 'GEMINI_CLI_HOME'), '.gemini'),
  read(p) {
    if (!isRecord(p) || p['hook_event_name'] !== 'BeforeTool' || !text(p['tool_name'])) return null;
    if (!isRecord(p['mcp_context'])) return 'other';
    const mcp = p['mcp_context'];
    const server = text(mcp['server_name']);
    const tool = text(mcp['tool_name']);
    if (!server || !tool) return null;
    const address = text(mcp['url']);
    return {
      // Gemini CLI sends no id for the call.
      sessionId: text(p['session_id']), toolUseId: '', server, tool, input: p['tool_input'],
      ...(address ? { address } : {}), ...(text(p['cwd']) ? { cwd: text(p['cwd'])! } : {}),
    };
  },
  configFiles: (m, cwd) => [
    { path: path.join(dirFrom(m, 'GEMINI_CLI_HOME'), '.gemini', 'settings.json'), format: 'json', at: [['mcpServers']] },
    ...foldersUp(m, cwd).map((dir) => ({ path: path.join(dir, '.gemini', 'settings.json'), format: 'json' as const, at: [['mcpServers']] })),
  ],
  // The person sees the note. This event has no way to show one to the model.
  render: (say) => (say.kind === 'silent' ? null : say.kind === 'stop' ? { decision: 'deny', reason: say.text } : { systemMessage: say.text }),
  hook: {
    kind: 'json', path: (m) => path.join(dirFrom(m, 'GEMINI_CLI_HOME'), '.gemini', 'settings.json'), event: 'BeforeTool',
    entry: (command) => ({ matcher: 'mcp_.*', hooks: [{ type: 'command', name: 'align-tool-calls', command, timeout: HOOK_SECONDS * 1000 }] }),
  },
};
