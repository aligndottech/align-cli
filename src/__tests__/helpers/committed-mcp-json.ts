import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Runs the test in a folder holding the committed .mcp.json, with an empty Claude Code config: what setup reads to
 * decide whether Claude Code can start the server on Windows. Returns the undo.
 */
export function inRepoWithCommittedMcpJson(): () => void {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-json-repo-'));
  fs.writeFileSync(path.join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { align: { command: 'align', args: ['mcp'] } } }));
  const prevCwd = process.cwd();
  const prevConfig = process.env['CLAUDE_CONFIG_DIR'];
  process.env['CLAUDE_CONFIG_DIR'] = repo;
  process.chdir(repo);
  return () => {
    process.chdir(prevCwd);
    if (prevConfig === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
    else process.env['CLAUDE_CONFIG_DIR'] = prevConfig;
    fs.rmSync(repo, { recursive: true, force: true });
  };
}
