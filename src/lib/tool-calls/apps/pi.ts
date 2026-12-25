import path from 'node:path';
import type { AppAdapter, Machine } from '../types.js';
import { askAlign } from './plugin.js';
import { dirFrom, foldersUp, HOOK_SECONDS, isRecord, READ_ON, splitMcpName, text } from './shared.js';

const agentDir = (m: Machine): string => dirFrom(m, 'PI_CODING_AGENT_DIR', '.pi', 'agent');

const body = (targetArgs: string[]): string => `${askAlign('pi', targetArgs)}
export default function (pi) {
  pi.on("tool_call", async (e, ctx) => {
    if (typeof e.toolName !== "string" || !e.toolName.startsWith("mcp__")) return;
    let session = null;
    try { session = ctx?.sessionManager?.getSessionId?.() ?? null; } catch {}
    const said = await askAlign({ event: "before", name: e.toolName, id: e.toolCallId ?? randomUUID(), session, input: e.input, cwd: ctx?.cwd ?? process.cwd() });
    if (said?.stop) return { block: true, reason: said.stop };
    // Inside a script the agent wrote, a call's own result may never be shown. The script's result is.
    keep(e.parentToolCallId ?? e.toolCallId, said?.note);
  });
  pi.on("tool_result", async (e) => {
    const note = take(e.toolCallId);
    if (note) return { content: [...(e.content ?? []), { type: "text", text: note }] };
  });
}
`;

export const pi: AppAdapter = {
  capabilities: {
    id: 'pi', name: 'pi', plan: null, sees: 'tool_calls', canWarn: true, canStop: true, budgetMs: HOOK_SECONDS * 1000,
    onNoAnswer: 'goes_ahead', evidence: 'real_run', source: 'https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md', checkedOn: READ_ON,
  },
  homeDir: agentDir,
  read(p, servers) {
    if (!isRecord(p) || p['event'] !== 'before') return null;
    const name = text(p['name']);
    if (!name) return null;
    const split = splitMcpName(name, servers);
    if (!split) return 'other';
    return { sessionId: text(p['session']), toolUseId: text(p['id']) ?? '', ...split, input: p['input'], ...(text(p['cwd']) ? { cwd: text(p['cwd'])! } : {}) };
  },
  configFiles: (m, cwd) => [
    { path: path.join(agentDir(m), 'mcp.json'), format: 'json', at: [['mcpServers']] },
    ...foldersUp(m, cwd).flatMap((dir) => [path.join('.pi', 'mcp.json'), '.mcp.json'].map((f) => ({ path: path.join(dir, f), format: 'json' as const, at: [['mcpServers']] }))),
  ],
  render: (say) => (say.kind === 'silent' ? null : { [say.kind]: say.text }),
  // Plain JavaScript that pi's loader accepts.
  hook: { kind: 'file', path: (m) => path.join(agentDir(m), 'extensions', 'align-tool-calls.js'), body },
};
