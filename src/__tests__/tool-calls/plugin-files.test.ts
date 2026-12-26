/** The two files that run inside an agent, run here against a stand-in `align` on PATH and the shapes captured from real runs. */
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appById } from '../../lib/tool-calls/apps/index.js';

const fixture = (id: string) => (JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'tool-calls', `${id}.json`), 'utf8')) as { payload: Record<string, any> }).payload;
let dir: string;
let n = 0;
beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), 'align-plugin-')); vi.stubEnv('PATH', `${dir}${path.delimiter}${process.env['PATH']}`); });
afterEach(() => vi.unstubAllEnvs());

function alignSays(answer: string, exit = 0): void {
  writeFileSync(path.join(dir, 'align'), `#!/bin/sh\necho "$@" > "${dir}/args"\ncat > "${dir}/stdin"\nprintf '%s' '${answer}'\nexit ${exit}\n`);
  chmodSync(path.join(dir, 'align'), 0o755);
}
const given = () => JSON.parse(readFileSync(path.join(dir, 'stdin'), 'utf8')) as Record<string, unknown>;
async function load(id: string): Promise<any> {
  const hook = appById(id)!.hook;
  if (hook.kind !== 'file') throw new Error('not a plugin file');
  const file = path.join(dir, `plugin-${n++}.mjs`);
  writeFileSync(file, hook.body(['--tool-call-host', 'gw.test']));
  return (await import(/* @vite-ignore */ pathToFileURL(file).href)).default;
}

describe.skipIf(process.platform === 'win32')('OpenCode 2', () => {
  async function plugin() {
    const hooks: Record<string, (e: any) => Promise<void> | void> = {};
    await (await load('opencode')).setup({ tool: { hook: (name: string, fn: any) => { hooks[name] = fn; } } });
    return hooks;
  }
  const event = () => ({ ...fixture('opencode'), input: { title: 'T' } });

  it('hands align the call in a shape its own reader accepts', async () => {
    alignSays('');
    await (await plugin())['execute.before']!(event());
    expect(readFileSync(path.join(dir, 'args'), 'utf8').trim()).toBe('check --tool-call opencode --tool-call-host gw.test');
    expect(appById('opencode')!.read(given(), () => [])).toMatchObject({ server: 'linear', tool: 'save_issue', input: { title: 'T' } });
  });
  it('a stop throws, which is how that call is refused', async () => {
    alignSays('{"stop":"No."}');
    await expect((await plugin())['execute.before']!(event())).rejects.toThrow('No.');
  });
  it('a note waits for the result the agent reads, not the one inside its script', async () => {
    alignSays('{"note":"N."}');
    const hooks = await plugin();
    await hooks['execute.before']!(event());
    const inner = { ...event(), result: { content: [] as unknown[] } };
    await hooks['execute.after']!(inner);
    expect(inner.result.content).toEqual([]);
    const outer = { ...event(), codemode: false, tool: 'execute', result: { content: [{ type: 'text', text: 'ok' }] } };
    await hooks['execute.after']!(outer);
    expect(outer.result.content).toEqual([{ type: 'text', text: 'ok' }, { type: 'text', text: 'N.' }]);
  });
  it('a failed script takes its note into the error, and none is left for the next script', async () => {
    alignSays('{"note":"N."}');
    const hooks = await plugin();
    await hooks['execute.before']!(event());
    const failed = { ...event(), codemode: false, tool: 'execute', status: 'error', error: { message: 'boom' } };
    await hooks['execute.after']!(failed);
    expect(failed.error.message).toBe('boom\n\nN.');
    const next = { ...event(), codemode: false, tool: 'execute', result: { content: [] as unknown[] } };
    await hooks['execute.after']!(next);
    expect(next.result.content).toEqual([]);
  });
  it('a failed call takes its own note into the error', async () => {
    alignSays('{"note":"N."}');
    const hooks = await plugin();
    await hooks['execute.before']!({ ...event(), codemode: false, id: 'direct' });
    const failed = { ...event(), codemode: false, id: 'direct', status: 'error', error: { message: 'boom' } };
    await hooks['execute.after']!(failed);
    expect(failed.error.message).toBe('boom\n\nN.');
  });
  it('a script that was cut off, and so has no result, leaves no note for a later one', async () => {
    alignSays('{"note":"N."}');
    const hooks = await plugin();
    await hooks['execute.before']!({ ...event(), messageID: 'first' });
    const later = { ...event(), messageID: 'second', codemode: false, tool: 'execute', result: { content: [] as unknown[] } };
    await hooks['execute.after']!(later);
    expect(later.result.content).toEqual([]);
  });
  it("the agent's own tools never start align", async () => {
    alignSays('{"stop":"No."}');
    await (await plugin())['execute.before']!({ tool: 'bash', info: { name: 'bash' }, input: {} });
    expect(existsSync(path.join(dir, 'args'))).toBe(false);
  });
  it('a note belongs to its own call, whatever finishes first', async () => {
    alignSays('{"note":"N."}');
    const hooks = await plugin();
    await hooks['execute.before']!({ ...event(), codemode: false, id: 'direct' });
    const other = { tool: 'bash', id: 'b', codemode: false, sessionID: event()['sessionID'], result: { content: [] as unknown[] } };
    await hooks['execute.after']!(other);
    expect(other.result.content).toEqual([]);
    const own = { ...event(), codemode: false, id: 'direct', result: { content: [] as unknown[] } };
    await hooks['execute.after']!(own);
    expect(own.result.content).toHaveLength(1);
  });
  it('an align that cannot run is said once, not on every call', async () => {
    alignSays('', 1);
    const hooks = await plugin();
    const seen: number[] = [];
    for (const id of ['1', '2']) {
      await hooks['execute.before']!({ ...event(), codemode: false, id });
      const done = { ...event(), codemode: false, id, result: { content: [] as unknown[] } };
      await hooks['execute.after']!(done);
      seen.push(done.result.content.length);
    }
    expect(seen).toEqual([1, 0]);
  });
  it.each([['{"stop":"No."}', 1], ['garbage', 0], ['', 0]])('a broken align lets the call go: %s exit %i', async (answer, exit) => {
    alignSays(answer, exit);
    await expect((await plugin())['execute.before']!(event())).resolves.toBeUndefined();
  });
  it('a missing align lets the call go', async () => {
    const hooks = await plugin();
    vi.stubEnv('PATH', path.join(dir, 'nowhere'));
    await expect(hooks['execute.before']!(event())).resolves.toBeUndefined();
  });
});

describe.skipIf(process.platform === 'win32')('OpenCode 1', () => {
  it('stops by throwing, and puts a note after the output', async () => {
    const p = await (await load('opencode')).server();
    alignSays('{"note":"N."}');
    await p['tool.execute.before']({ tool: 'linear_save_issue', callID: 'c', sessionID: 's' }, { args: { title: 'T' } });
    expect(appById('opencode')!.read(given(), () => ['linear'])).toMatchObject({ server: 'linear', tool: 'save_issue' });
    const out = { output: 'ok' };
    await p['tool.execute.after']({ callID: 'c' }, out);
    expect(out.output).toBe('ok\n\nN.');
    alignSays('{"stop":"No."}');
    await expect(p['tool.execute.before']({ tool: 'linear_save_issue', callID: 'd' }, { args: {} })).rejects.toThrow('No.');
  });
});

describe.skipIf(process.platform === 'win32')('pi', () => {
  async function plugin() {
    const hooks: Record<string, (e: any, ctx?: any) => Promise<any>> = {};
    (await load('pi'))({ on: (name: string, fn: any) => { hooks[name] = fn; } });
    return hooks;
  }
  const event = () => ({ ...fixture('pi'), toolCallId: 'p/1', parentToolCallId: 'p', input: { title: 'T' } });
  it('blocks a stopped call', async () => {
    alignSays('{"stop":"No."}');
    expect(await (await plugin())['tool_call']!(event(), { cwd: '/w' })).toEqual({ block: true, reason: 'No.' });
    expect(appById('pi')!.read(given(), () => [])).toMatchObject({ server: 'linear', tool: 'save_issue', input: { title: 'T' }, cwd: '/w' });
  });
  it('a note reaches the result of the script the call ran in', async () => {
    alignSays('{"note":"N."}');
    const hooks = await plugin();
    expect(await hooks['tool_call']!(event())).toBeUndefined();
    expect(await hooks['tool_result']!({ toolCallId: 'p/1', content: [] })).toBeUndefined();
    expect(await hooks['tool_result']!({ toolCallId: 'p', content: [] })).toEqual({ content: [{ type: 'text', text: 'N.' }] });
  });
  it('a broken align lets the call go, and its own tools never start it', async () => {
    alignSays('{"stop":"No."}', 1);
    const hooks = await plugin();
    expect(await hooks['tool_call']!(event())).toBeUndefined();
    alignSays('{"stop":"No."}');
    expect(await hooks['tool_call']!({ toolName: 'bash', input: {} })).toBeUndefined();
  });
});
