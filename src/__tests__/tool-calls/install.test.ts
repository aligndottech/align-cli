import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { APPS } from '../../lib/tool-calls/apps/index.js';
import { appsHere, hasHook, hookCommand, installHook, removeHook } from '../../lib/tool-calls/install.js';
import type { Machine } from '../../lib/tool-calls/types.js';

const apps = APPS.map((a) => [a.capabilities.id, a] as const);
const jsonApps = apps.filter(([, a]) => a.hook.kind === 'json');
const at = { env: 'prod', host: 'gw.test', company: 'c-1' };
let m: Machine;
beforeEach(() => { m = { home: mkdtempSync(path.join(os.homedir(), 'install-')), env: {} }; });
const put = (file: string, text: string) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text); };

describe.each(apps)('%s', (id, app) => {
  it('goes in once, and comes out with nothing left behind', () => {
    const file = app.hook.path(m);
    expect(hasHook(app, m)).toBe(false);
    expect(installHook(app, m, at)).toBe('written');
    expect(hasHook(app, m)).toBe(true);
    const first = readFileSync(file, 'utf8');
    expect(installHook(app, m, at)).toBe('unchanged');
    expect(readFileSync(file, 'utf8')).toBe(first);
    expect(first).toContain(id);
    expect(removeHook(app, m)).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(removeHook(app, m)).toBe(false);
  });

  it('a new environment replaces the old hook', () => {
    installHook(app, m, { ...at, env: 'preview' });
    expect(readFileSync(app.hook.path(m), 'utf8')).toContain('preview');
    installHook(app, m, at);
    expect(readFileSync(app.hook.path(m), 'utf8')).not.toContain('preview');
    expect(removeHook(app, m)).toBe(true);
  });

  it('refuses an environment name a shell could read as more than a name', () => {
    expect(() => installHook(app, m, { ...at, env: 'a; rm -rf /' })).toThrow(/environment name/);
    expect(existsSync(app.hook.path(m))).toBe(false);
  });

  it('refuses an address a shell could read as more than an address', () => {
    expect(() => installHook(app, m, { ...at, host: 'gw.test$(id)' })).toThrow(/address/);
  });

  it.each(['[::1]:8443', '[2001:db8::7]'])('an IPv6 address goes in, and comes out again: %s', (host) => {
    expect(installHook(app, m, { ...at, host })).toBe('written');
    expect(hasHook(app, m)).toBe(true);
    expect(readFileSync(app.hook.path(m), 'utf8')).toContain(host);
    expect(installHook(app, m, { ...at, host })).toBe('unchanged');
    expect(removeHook(app, m)).toBe(true);
    expect(existsSync(app.hook.path(m))).toBe(false);
  });

  it.each(['[::1]$(id)', '[::1" & x "]', '[a b]', '[::1]:8443 --env x', '["]'])('brackets do not let anything else in: %s', (host) => {
    expect(() => installHook(app, m, { ...at, host })).toThrow(/address/);
  });

  it('names the environment and the company, so neither can follow a default', () => {
    installHook(app, m, at);
    expect(readFileSync(app.hook.path(m), 'utf8')).toMatch(/--env"?,? ?"?prod.*--tool-call-host"?,? ?"?gw\.test.*--tool-call-company"?,? ?"?c-1/);
  });

  it('a file that became a link is left alone, and removal says so', () => {
    if (process.platform === 'win32') return;
    installHook(app, m, at);
    const file = app.hook.path(m);
    const elsewhere = path.join(m.home, 'dotfile');
    renameSync(file, elsewhere);
    symlinkSync(elsewhere, file);
    const before = readFileSync(elsewhere, 'utf8');
    expect(() => removeHook(app, m)).toThrow(/is a link/);
    expect(readFileSync(elsewhere, 'utf8')).toBe(before);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
  });

  it('is found by its own folder, and on Windows only where its hook can run', () => {
    const found = (platform: string) => appsHere(m, platform).map((a) => a.capabilities.id);
    expect([found('linux'), found('win32')]).toEqual([[], []]);
    mkdirSync(app.homeDir(m), { recursive: true });
    expect(found('linux')).toContain(id);
    expect(found('win32').includes(id)).toBe(id !== 'copilot-cli');
  });
});

describe.each(jsonApps)("%s: the person's own settings", (_id, app) => {
  const event = app.hook.kind === 'json' ? app.hook.event : '';
  const theirs = { command: 'echo mine', bash: 'echo mine' };
  const edit = { matcher: 'Write', hooks: [{ type: 'command', command: 'align check --advisory' }] };
  it('keeps every other setting and hook, the edit check included', () => {
    const file = app.hook.path(m);
    const before = { version: 1, theme: 'dark', hooks: { [event]: [theirs, edit], Other: [theirs] } };
    put(file, JSON.stringify(before));
    installHook(app, m, at);
    const now = JSON.parse(readFileSync(file, 'utf8')) as typeof before;
    expect(now.theme).toBe('dark');
    expect(now.hooks[event]!.slice(0, 2)).toEqual([theirs, edit]);
    expect(now.hooks[event]).toHaveLength(3);
    removeHook(app, m);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(before);
  });
  it('leaves a broken file alone', () => {
    const file = app.hook.path(m);
    put(file, '{ broken');
    expect(() => installHook(app, m, at)).toThrow(/invalid JSON/);
    expect(readFileSync(file, 'utf8')).toBe('{ broken');
    expect(removeHook(app, m)).toBe(false);
  });
  it('a file with comments that holds our hook is not called clean', () => {
    const file = app.hook.path(m);
    installHook(app, m, at);
    writeFileSync(file, `// mine\n${readFileSync(file, 'utf8')}`);
    expect(() => removeHook(app, m)).toThrow(/by hand/);
  });
  it('keeps an odd entry it does not understand', () => {
    const file = app.hook.path(m);
    put(file, JSON.stringify({ hooks: { [event]: [null, 'x'] } }));
    installHook(app, m, at);
    removeHook(app, m);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ hooks: { [event]: [null, 'x'] }, ...(app.hook.kind === 'json' && app.hook.version ? { version: 1 } : {}) });
  });
  it('a command that only mentions ours is theirs', () => {
    const file = app.hook.path(m);
    const own = { command: `echo ${hookCommand(app, at)}`, bash: `echo ${hookCommand(app, at)}` };
    put(file, JSON.stringify({ hooks: { [event]: [own] } }));
    expect(hasHook(app, m)).toBe(false);
    expect(removeHook(app, m)).toBe(false);
  });
});

it("a plugin file somebody else wrote is left alone", () => {
  for (const [, app] of apps.filter(([, a]) => a.hook.kind === 'file')) {
    put(app.hook.path(m), '// mine');
    expect(installHook(app, m, at)).toBe('left');
    expect(removeHook(app, m)).toBe(false);
    expect(readFileSync(app.hook.path(m), 'utf8')).toBe('// mine');
  }
});

it('an app that reads a failed hook as a refusal gets a command that cannot fail', () => {
  for (const [id, app] of apps) expect(hookCommand(app, at).includes('|| exit 0')).toBe(id === 'copilot-cli');
});

it.skipIf(process.platform === 'win32').each(['sh', 'bash', 'zsh'])('%s hands an IPv6 address over as it is, whatever files are in the folder', (shell) => {
  if (spawnSync(shell, ['-c', 'exit 0']).status !== 0) return;
  // A bare [::1]:8443 is a pattern that matches this file, and with no match zsh runs nothing at all.
  writeFileSync(path.join(m.home, '1:8443'), '');
  const bin = path.join(m.home, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'align'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env['PATH']}` };
  for (const [, app] of jsonApps) {
    const said = spawnSync(shell, ['-c', hookCommand(app, { ...at, host: '[::1]:8443' })], { cwd: m.home, env, encoding: 'utf8' }).stdout.split('\n');
    expect(said[said.indexOf('--tool-call-host') + 1]).toBe('[::1]:8443');
  }
});

it('an agent whose hook only has a Unix command is not offered on Windows', () => {
  for (const [, app] of apps) mkdirSync(app.homeDir(m), { recursive: true });
  const names = (platform: string) => appsHere(m, platform).map((a) => a.capabilities.id);
  expect(names('linux')).toContain('copilot-cli');
  expect(names('win32')).not.toContain('copilot-cli');
  expect(names('win32')).toHaveLength(names('linux').length - 1);
});
