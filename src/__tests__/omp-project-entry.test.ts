import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setupAgentAlignment } from '../lib/agent-rules.js';

/*
 * Oh My Pi reads the shared .mcp.json, but ranks the user's own ~/.omp/agent/mcp.json above it, so a
 * person who once ran a local setup would answer from their local graph in a repo that names a team
 * one. Only .omp/mcp.json outranks the user's file (seen in omp 19.8.15), so the repo's choice goes there.
 */
let cwd: string;
const ompFile = () => path.join(cwd, '.omp', 'mcp.json');
const sharedFile = () => path.join(cwd, '.mcp.json');
const put = (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

beforeEach(() => { cwd = mkdtempSync(path.join(os.tmpdir(), 'align-omp-entry-')); });
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

describe('the align entry omp loads in a project', () => {
  it('names the env setup ran with, in the plain form: omp has no exposure key', () => {
    const written = setupAgentAlignment({ cwd, env: 'staging' });
    expect(written).toContain('.omp/mcp.json');
    expect(readJson(ompFile()).mcpServers.align).toEqual({ command: 'align', args: ['mcp', '--env', 'staging'] });
  });

  it('names the team destination, not the local graph, when the shared file keeps a team entry', () => {
    const team = { command: 'align', args: ['mcp', '--env', 'prod'], env: { TEAM_KEY: 'kept' } };
    put(sharedFile(), JSON.stringify({ mcpServers: { align: team } }));
    const run = () => setupAgentAlignment({ cwd, env: 'local', onForeign: () => {} });
    run();
    expect(readJson(ompFile()).mcpServers.align).toEqual(team);
    const bytes = readFileSync(ompFile(), 'utf8');
    run();
    expect(readFileSync(ompFile(), 'utf8')).toBe(bytes);
  });

  it('leaves a team entry in omp\'s own file alone when the setup run is local, and says which file', () => {
    const team = JSON.stringify({ mcpServers: { align: { command: 'align', args: ['mcp', '--env', 'prod'] } } });
    put(ompFile(), team);
    const foreign: string[] = [];
    setupAgentAlignment({ cwd, env: 'local', onForeign: (f) => foreign.push(f) });
    expect(readFileSync(ompFile(), 'utf8')).toBe(team);
    expect(foreign).toContain(path.join('.omp', 'mcp.json'));
  });

  it('merges into a file that already holds other servers and unrelated keys', () => {
    put(ompFile(), JSON.stringify({ mcpServers: { other: { command: 'x' } }, disabledServers: ['y'] }));
    setupAgentAlignment({ cwd });
    expect(readJson(ompFile())).toEqual({ mcpServers: { other: { command: 'x' }, align: { command: 'align', args: ['mcp'] } }, disabledServers: ['y'] });
  });
});
