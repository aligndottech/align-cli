import path from 'node:path';
import type { AppAdapter, Machine } from '../types.js';
import { askAlign } from './plugin.js';
import { foldersUp, HOOK_SECONDS, isRecord, READ_ON, splitAfterServer, text } from './shared.js';

const configDir = (m: Machine): string => {
  const xdg = m.env['XDG_CONFIG_HOME'];
  return path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(m.home, '.config'), 'opencode');
};

const body = (targetArgs: string[]): string => `${askAlign('opencode', targetArgs)}
const isMcpName = (name) => typeof name === "string" && name !== "apply_patch" && name.includes("_");

// The calls of one script and the script itself carry the same message id.
const script = (e) => "script " + e.sessionID + " " + e.messageID;

async function before(call, key) {
  const said = await askAlign(call);
  if (said?.stop) throw new Error(said.stop);
  keep(key, said?.note);
}

export default {
  id: "align-tool-calls",
  // OpenCode 2.
  async setup(ctx) {
    await ctx.tool.hook("execute.before", async (e) => {
      const server = e.info?.options?.namespace;
      if (typeof server !== "string") return;
      // Inside a script the agent wrote, a call's own result may never be shown. The script's result is.
      await before({ event: "before", server, tool: e.info.name, id: e.id ?? randomUUID(), session: e.sessionID, input: e.input, cwd: process.cwd() }, e.codemode ? script(e) : e.id);
    });
    await ctx.tool.hook("execute.after", (e) => {
      if (e.codemode) return;
      // Taken whatever became of the call, so a note never turns up on a later one.
      const note = take(e.tool === "execute" ? script(e) : e.id);
      if (!note) return;
      if (Array.isArray(e.result?.content)) e.result.content.push({ type: "text", text: note });
      // A failed call has an error in place of a result, and the agent reads its message.
      else if (typeof e.error?.message === "string") e.error.message += "\\n\\n" + note;
    });
  },
  // OpenCode 1. Its event has the joined name only, so align works out the server.
  async server() {
    return {
      "tool.execute.before": async (i, o) => {
        if (isMcpName(i.tool)) await before({ event: "before", name: i.tool, id: i.callID, session: i.sessionID, input: o.args, cwd: process.cwd() }, i.callID);
      },
      "tool.execute.after": async (i, o) => {
        const note = take(i.callID);
        if (note) o.output = \`\${o.output ?? ""}\\n\\n\${note}\`;
      },
    };
  },
};
`;

export const opencode: AppAdapter = {
  capabilities: {
    id: 'opencode', name: 'OpenCode', plan: null, sees: 'tool_calls', canWarn: true, canStop: true, budgetMs: HOOK_SECONDS * 1000,
    onNoAnswer: 'goes_ahead', evidence: 'real_run', source: 'https://opencode.ai/docs/build/plugins/server', checkedOn: READ_ON,
  },
  homeDir: configDir,
  // The shape the plugin below sends, not one of OpenCode's own.
  read(p, servers) {
    if (!isRecord(p) || p['event'] !== 'before') return null;
    const server = text(p['server']);
    const tool = text(p['tool']);
    const name = text(p['name']);
    const named = server && tool ? { server, tool } : name ? splitAfterServer(name, '_', servers) : null;
    if (!named) return name ? 'other' : null;
    return { sessionId: text(p['session']), toolUseId: text(p['id']) ?? '', ...named, input: p['input'], ...(text(p['cwd']) ? { cwd: text(p['cwd'])! } : {}) };
  },
  configFiles: (m, cwd) => [configDir(m), ...foldersUp(m, cwd).flatMap((dir) => [dir, path.join(dir, '.opencode')])]
    .flatMap((dir) => ['opencode.json', 'opencode.jsonc'].map((f) => ({ path: path.join(dir, f), format: 'json' as const, at: [['mcp']] }))),
  render: (say) => (say.kind === 'silent' ? null : { [say.kind]: say.text }),
  hook: { kind: 'file', path: (m) => path.join(configDir(m), 'plugins', 'align-tool-calls.js'), body },
};
