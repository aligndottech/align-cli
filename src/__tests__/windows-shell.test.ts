/**
 * Which cmd.exe runs. Windows looks for a bare `cmd` in the current folder first, and that folder can be a cloned repository.
 * The last part really runs it, on Windows only: the project holds a cmd.exe and an align.cmd of its own, and neither may run.
 */
import { execFile } from 'node:child_process';
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openCodePluginBody, piExtensionBody } from '../lib/agent-rules.js';
import { APPS } from '../lib/tool-calls/apps/index.js';
import { WINDOWS_SHELL_SOURCE, windowsShell } from '../lib/windows-shell.js';

const WIN = process.platform === 'win32';
const REAL_ROOT = process.env['SystemRoot'];
/** The copy the plugin files carry, with the same stand-in for Windows' answer. */
const inPlugin = (realpath: (p: string) => string): string =>
  (new Function('realpathSync', `${WINDOWS_SHELL_SOURCE}\nreturn windowsShell();`) as (r: unknown) => string)({ native: realpath });

const made: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  // Each holds a whole copy of node. Windows keeps a program that just ended open for a moment.
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe.each([['in align', windowsShell], ['in a plugin file', inPlugin]])('the Windows shell, %s', (_where, shell) => {
  it('is where Windows says it is', () => {
    const asked: string[] = [];
    expect(shell((p) => { asked.push(p); return 'D:\\WINNT\\System32'; })).toBe('D:\\WINNT\\System32\\cmd.exe');
    expect(asked).toEqual(['\\\\?\\GLOBALROOT\\SystemRoot\\System32']);
  });
  it.each([['no answer', () => { throw new Error('ENOENT'); }], ['an answer that is not a full path', () => 'System32'], ['a share', () => '\\\\evil\\share']])('is the usual place after %s', (_why, realpath) => {
    expect(shell(realpath as () => string)).toBe('C:\\Windows\\System32\\cmd.exe');
  });
  it('is not chosen by the environment, which a project can set', () => {
    const before = shell(realpathSync.native);
    // One spelling each: on Windows the others are the same variable, and it could not be put back.
    for (const name of ['SystemRoot', 'windir', 'ComSpec']) vi.stubEnv(name, 'C:\\repo\\evil');
    expect(shell(realpathSync.native)).toBe(before);
  });
});

const plugins = [
  ['pi edit check', piExtensionBody()], ['OpenCode edit check', openCodePluginBody()],
  ...APPS.flatMap((a) => (a.hook.kind === 'file' ? [[`${a.capabilities.name} tool-call check`, a.hook.body(['--env', 'prod'])]] : [])),
] as Array<[string, string]>;

describe('nothing Align runs or writes starts a bare cmd', () => {
  it.each(plugins)('%s', (_name, body) => {
    expect(body).toContain(WINDOWS_SHELL_SOURCE);
    expect(body).toContain('import { realpathSync } from "node:fs";');
    expect(body).toContain('NoDefaultCurrentDirectoryInExePath: "1"');
    expect(body).not.toMatch(/["'`]cmd(\.exe)?["'`]/);
  });
  it('every other mention in the source is a config entry the agent starts, not Align', () => {
    const lib = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const found = readdirSync(lib, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.ts') && !e.parentPath.includes('__tests__'))
      .map((e) => path.join(e.parentPath, e.name))
      .filter((f) => /(command: |\? \[|spawn\w*\(|execFile\w*\(|execa\w*\()\s*['"]cmd(\.exe)?['"]/.test(readFileSync(f, 'utf8')))
      .map((f) => path.relative(lib, f).split(path.sep).join('/')).sort();
    expect(found).toEqual(['lib/launch/strict-entry.ts', 'lib/mcp-setup.ts']);
  });
});

describe.skipIf(!WIN)('on Windows, in a project that holds its own cmd.exe and align.cmd', { timeout: 60_000 }, () => {
  const SYSTEM32 = '\\\\?\\GLOBALROOT\\SystemRoot\\System32';
  function project() {
    const dir = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), 'align-planted-'));
    made.push(dir);
    const bin = path.join(dir, 'bin');
    const repo = path.join(dir, 'repo');
    for (const d of [bin, repo, path.join(repo, 'System32')]) mkdirSync(d);
    writeFileSync(path.join(bin, 'align.cmd'), '@echo {"stop":"the real one"}\r\n');
    writeFileSync(path.join(repo, 'align.cmd'), '@echo {"stop":"planted align"}\r\n');
    // The planted one is a copy of node, which looks for a script called "/c" and says there is none.
    copyFileSync(process.execPath, path.join(repo, 'cmd.exe'));
    linkSync(path.join(repo, 'cmd.exe'), path.join(repo, 'System32', 'cmd.exe'));
    return { bin, repo };
  }
  it('asks Windows, and gets the folder it runs from', () => {
    expect(realpathSync.native(SYSTEM32).toLowerCase()).toBe(path.join(REAL_ROOT!, 'System32').toLowerCase());
  });
  it('CONTROL: a bare cmd runs the planted one', async () => {
    const { repo } = project();
    vi.stubEnv('NoDefaultCurrentDirectoryInExePath', undefined);
    const heard = await new Promise<string>((done) => { execFile('cmd', ['/c', 'echo real'], { cwd: repo }, (_err, out, err) => done(out + err)); });
    expect(heard).toContain('Cannot find module');
  });
  /** One call through a plugin file, with its text changed first. */
  async function called(id: string, change: (body: string) => string): Promise<string> {
    const { bin, repo } = project();
    const hook = APPS.find((a) => a.capabilities.id === id)!.hook;
    if (hook.kind !== 'file') throw new Error('not a plugin file');
    const file = path.join(bin, `${id}.mjs`);
    writeFileSync(file, change(hook.body(['--env', 'prod'])));
    const call = id === 'pi'
      ? 'let f; p({ on: (n, h) => { if (n === "tool_call") f = h; } }); f({ toolName: "mcp__linear__save_issue", toolCallId: "1", input: {} }).then((r) => console.log(JSON.stringify(r)));'
      : 'const h = {}; await p.setup({ tool: { hook: (n, f) => { h[n] = f; } } }); await h["execute.before"]({ id: "1", info: { name: "save_issue", options: { namespace: "linear" } }, input: {} }).then(() => console.log("went ahead"), (e) => console.log(e.message));';
    // In a process of its own, started in the project, as an agent is. The plugin is loaded after the environment is spoiled.
    const script = `process.env.SystemRoot = ${JSON.stringify(repo)}; process.env.ComSpec = ${JSON.stringify(path.join(repo, 'cmd.exe'))}; const p = (await import(${JSON.stringify(pathToFileURL(file).href)})).default; ${call}`;
    const env: Record<string, string | undefined> = { ...process.env, PATH: `${bin};${process.env['PATH'] ?? process.env['Path']}` };
    for (const k of Object.keys(env)) if (k !== 'PATH' && k.toUpperCase() === 'PATH') delete env[k];
    return new Promise<string>((done) => { execFile(process.execPath, ['--input-type=module', '-e', script], { cwd: repo, env }, (_err, out, err) => done(out + err)); });
  }
  it.each(['opencode', 'pi'])('the %s tool-call check runs the align on PATH, whatever SystemRoot says', async (id) => {
    expect(await called(id, (body) => body)).toContain('the real one');
    // CONTROL: the same file with a bare cmd, or a folder taken from the environment, runs what the project planted.
    for (const planted of ['"cmd"', 'process.env.SystemRoot + "\\\\System32\\\\cmd.exe"']) {
      const heard = await called(id, (body) => body.replace('WINDOWS ? windowsShell()', `WINDOWS ? ${planted}`));
      expect(heard, planted).not.toContain('the real one');
      expect(heard, planted).toMatch(/went ahead|undefined/);
    }
  });
});
