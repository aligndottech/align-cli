import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { removeUserHooks, type UserHookTarget, writeUserHooks } from '../lib/user-hooks.js';

/**
 * The deterministic guardrail reached Claude Code, pi, Gemini CLI and OpenCode only.
 * Codex, Cursor and Copilot CLI each document a pre-tool hook that runs from a USER-level
 * file with no trust prompt (~/.codex/hooks.json, ~/.cursor/hooks.json, ~/.copilot/hooks/).
 * These writers put `align check --advisory --format <host>` there, next to the MCP entry
 * setup already writes for the same host.
 *
 * A user-level hooks file is shared with everything else the user runs, so the contract
 * is the one mcp-setup.ts already keeps for MCP configs: MERGE, never overwrite; a second
 * run adds nothing; --remove takes out exactly what we wrote and nothing else. Every field
 * name below is from the host's published hook schema (docs/agent-hooks.md cites them).
 */
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'align-user-hooks-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const readJson = (rel: string): any => JSON.parse(readFileSync(join(dir, rel), 'utf8'));
const target = (host: UserHookTarget['host'], rel: string): UserHookTarget => ({ host, path: join(dir, rel) });

describe('writeUserHooks - Codex (~/.codex/hooks.json, PreToolUse)', () => {
  it('writes a PreToolUse group on the file-editing tools, calling the advisory check in codex format', () => {
    writeUserHooks(target('codex', '.codex/hooks.json'));
    const groups = readJson('.codex/hooks.json').hooks.PreToolUse;
    expect(groups).toHaveLength(1);
    // Codex matches on tool_name; file edits go through apply_patch, for which the docs
    // also accept the Edit|Write aliases.
    expect(groups[0].matcher).toContain('apply_patch');
    expect(groups[0].hooks[0]).toMatchObject({ type: 'command', command: 'align check --advisory --format codex' });
    expect(groups[0].hooks[0].timeout).toBeLessThanOrEqual(10);
  });

  it('encodes a non-prod env into the command, and omits the default', () => {
    writeUserHooks(target('codex', 'a.json'), 'local');
    expect(readJson('a.json').hooks.PreToolUse[0].hooks[0].command).toBe('align check --advisory --format codex --env local');
    writeUserHooks(target('codex', 'b.json'), 'prod');
    expect(readJson('b.json').hooks.PreToolUse[0].hooks[0].command).not.toContain('--env');
  });
});

describe('writeUserHooks - Cursor (~/.cursor/hooks.json, preToolUse + postToolUse)', () => {
  it('writes version 1 with a Write-matching entry on both events', () => {
    writeUserHooks(target('cursor', '.cursor/hooks.json'));
    const cfg = readJson('.cursor/hooks.json');
    expect(cfg.version).toBe(1);
    // preToolUse can only allow/deny, so the non-blocking finding rides postToolUse's
    // additional_context - the same split as Gemini CLI. Both events are needed.
    for (const event of ['preToolUse', 'postToolUse']) {
      expect(cfg.hooks[event]).toHaveLength(1);
      expect(cfg.hooks[event][0].matcher).toBe('Write');
      expect(cfg.hooks[event][0].command).toBe('align check --advisory --format cursor');
      expect(cfg.hooks[event][0].timeout).toBeLessThanOrEqual(10);
    }
  });
});

describe('writeUserHooks - Copilot CLI (~/.copilot/hooks/align.json, preToolUse + postToolUse)', () => {
  it('writes version 1 with a bash command on the file-editing tools, on both events', () => {
    writeUserHooks(target('copilot', '.copilot/hooks/align.json'));
    const cfg = readJson('.copilot/hooks/align.json');
    expect(cfg.version).toBe(1);
    for (const event of ['preToolUse', 'postToolUse']) {
      expect(cfg.hooks[event]).toHaveLength(1);
      const entry = cfg.hooks[event][0];
      expect(entry.type).toBe('command');
      expect(entry.bash).toBe('command -v align >/dev/null 2>&1 || exit 0; align check --advisory --format copilot');
      // Copilot's own names for its file-editing tools (hooks reference): edit,
      // str_replace_editor, apply_patch map to Edit; create maps to Write.
      for (const tool of ['edit', 'create', 'str_replace_editor', 'apply_patch']) expect(entry.matcher).toContain(tool);
      expect(entry.timeoutSec).toBeLessThanOrEqual(10);
    }
  });
});

// Copilot CLI is the one host whose docs say a non-zero preToolUse exit DENIES the
// tool call, and this hook lives in the USER's home, so it fires in every project. With align
// uninstalled or off the hook shell's PATH the bare command exits 127, which would block every
// edit. The command must exit 0 when align is absent, and must not alter what a present align
// returns. Run the written string through bash, the shell Copilot's `bash` field names.
describe.skipIf(process.platform === 'win32')('Copilot hook command - align absent vs present', () => {
  const payload = '{"toolName":"edit","toolArgs":{"path":"a.txt"}}';
  function run(pathDirs: string[]): { status: number | null; stdout: string; stderr: string } {
    writeUserHooks(target('copilot', '.copilot/hooks/align.json'), 'local');
    const cfg = readJson('.copilot/hooks/align.json');
    const r = spawnSync('/bin/bash', ['-c', cfg.hooks.preToolUse[0].bash], {
      input: payload, encoding: 'utf8', env: { PATH: pathDirs.join(':') },
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  }
  function fakeAlign(body: string): string {
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'align'), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, 'align'), 0o755);
    return bin;
  }

  it('exits 0 and prints nothing when align is not on PATH', () => {
    const empty = join(dir, 'empty');
    mkdirSync(empty);
    const r = run([empty]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });

  it('hands the payload and arguments to a present align and returns its deny output untouched', () => {
    const bin = fakeAlign('cat >"$0.stdin"; echo "$@" >"$0.args"; echo \'{"permissionDecision":"deny"}\'');
    const r = run([bin, '/usr/bin', '/bin']);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('{"permissionDecision":"deny"}');
    expect(readFileSync(join(bin, 'align.stdin'), 'utf8')).toBe(payload);
    expect(readFileSync(join(bin, 'align.args'), 'utf8').trim()).toBe('check --advisory --format copilot --env local');
  });

  it('migrates a hook file written with the old bare command, without calling it a user edit', () => {
    mkdirSync(join(dir, '.copilot/hooks'), { recursive: true });
    const old = { type: 'command', matcher: 'edit|str_replace_editor|apply_patch|create', bash: 'align check --advisory --format copilot', timeoutSec: 10 };
    writeFileSync(join(dir, '.copilot/hooks/align.json'), JSON.stringify({ version: 1, hooks: { preToolUse: [old], postToolUse: [old] } }));
    const edited: string[] = [];
    writeUserHooks(target('copilot', '.copilot/hooks/align.json'), undefined, undefined, (f) => edited.push(f));
    expect(edited).toEqual([]);
    expect(readJson('.copilot/hooks/align.json').hooks.preToolUse[0].bash).toMatch(/^command -v align .*; align check --advisory --format copilot$/);
  });

  it('removes the guarded entry on remove', () => {
    writeUserHooks(target('copilot', '.copilot/hooks/align.json'));
    expect(removeUserHooks(target('copilot', '.copilot/hooks/align.json'))).toBe(true);
    expect(existsSync(join(dir, '.copilot/hooks/align.json'))).toBe(false);
  });

  it('keeps a present align\'s non-zero exit (the guard only covers the absent case)', () => {
    const bin = fakeAlign('exit 3');
    expect(run([bin, '/usr/bin', '/bin']).status).toBe(3);
  });
});

// The merge contract, asserted on every host: the file is the user's, we own one entry in it.
describe.each([
  ['codex', 'PreToolUse', (e: any) => e.hooks?.[0]?.command] as const,
  ['cursor', 'preToolUse', (e: any) => e.command] as const,
  ['copilot', 'preToolUse', (e: any) => e.bash] as const,
])('writeUserHooks / removeUserHooks - %s merges and never overwrites', (host, event, commandOf) => {
  const theirs = host === 'copilot'
    ? { type: 'command', bash: './scripts/lint.sh', matcher: 'edit' }
    : host === 'cursor'
      ? { command: './hooks/format.sh', matcher: 'Write' }
      : { matcher: 'Bash', hooks: [{ type: 'command', command: 'python3 ~/.codex/hooks/audit.py' }] };

  function seed(rel: string): void {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), JSON.stringify({ version: 1, hooks: { [event]: [theirs], sessionEnd: [{ command: 'x' }] }, keep: true }));
  }

  it('keeps someone else\'s hook on the same event, and every other key in the file', () => {
    seed('h.json');
    writeUserHooks(target(host, 'h.json'), 'local');
    const cfg = readJson('h.json');
    expect(cfg.keep).toBe(true);
    expect(cfg.hooks.sessionEnd).toEqual([{ command: 'x' }]);
    expect(cfg.hooks[event]).toHaveLength(2);
    expect(cfg.hooks[event][0]).toEqual(theirs);
    expect(commandOf(cfg.hooks[event][1])).toContain('align check --advisory');
  });

  it('is idempotent: a second run leaves exactly one align entry, and picks up an env change', () => {
    seed('h.json');
    writeUserHooks(target(host, 'h.json'), 'local');
    writeUserHooks(target(host, 'h.json'), 'preview');
    const list = readJson('h.json').hooks[event];
    expect(list).toHaveLength(2);
    expect(list.filter((e: unknown) => String(commandOf(e) ?? '').includes('align check'))).toHaveLength(1);
    expect(commandOf(list[1])).toContain('--env preview');
  });

  it('removes exactly what setup wrote and reports it', () => {
    seed('h.json');
    writeUserHooks(target(host, 'h.json'));
    expect(removeUserHooks(target(host, 'h.json'))).toBe(true);
    const cfg = readJson('h.json');
    expect(cfg.hooks[event]).toEqual([theirs]);
    expect(cfg.hooks.sessionEnd).toEqual([{ command: 'x' }]);
    expect(cfg.keep).toBe(true);
  });

  it('deletes the file on remove when it held nothing but what setup wrote', () => {
    writeUserHooks(target(host, 'only-ours.json'));
    expect(existsSync(join(dir, 'only-ours.json'))).toBe(true);
    expect(removeUserHooks(target(host, 'only-ours.json'))).toBe(true);
    expect(existsSync(join(dir, 'only-ours.json'))).toBe(false);
  });

  it('reports false when there is nothing of ours to remove, and when the file is absent', () => {
    seed('h.json');
    expect(removeUserHooks(target(host, 'h.json'))).toBe(false);
    expect(readJson('h.json').hooks[event]).toEqual([theirs]);
    expect(removeUserHooks(target(host, 'nope.json'))).toBe(false);
  });

  it('throws rather than clobbering a file containing invalid JSON, on write and on remove', () => {
    writeFileSync(join(dir, 'bad.json'), 'not json{{{');
    expect(() => writeUserHooks(target(host, 'bad.json'))).toThrow('invalid JSON');
    expect(() => removeUserHooks(target(host, 'bad.json'))).toThrow('invalid JSON');
    expect(readFileSync(join(dir, 'bad.json'), 'utf8')).toBe('not json{{{');
  });

  // Parseable but the wrong shape (Copilot, #282). `"hooks": []` is valid JSON; setting an
  // event key on an array adds a non-index property that JSON.stringify drops, so the write
  // would "succeed" and produce a file with no hook in it - a no-op that reads as done.
  it.each([['[]'], ['"x"'], ['3']])('throws on a parseable "hooks": %s rather than writing a no-op file', (bad) => {
    const before = `{ "version": 1, "hooks": ${bad} }`;
    writeFileSync(join(dir, 'shape.json'), before);
    expect(() => writeUserHooks(target(host, 'shape.json'))).toThrow(/"hooks" is not an object/);
    expect(() => removeUserHooks(target(host, 'shape.json'))).toThrow(/"hooks" is not an object/);
    expect(readFileSync(join(dir, 'shape.json'), 'utf8')).toBe(before);
  });
});

// An element carrying our command is ours to refresh only while it is exactly what
// we wrote. A user who added a nested command, or changed the timeout, inside it has edited it.
describe('writeUserHooks - a user edit inside our own element survives the next write', () => {
  it('Codex: keeps a group the user added a command to, once, and says so', () => {
    const file = '.codex/hooks.json';
    writeUserHooks(target('codex', file));
    const cfg = readJson(file);
    cfg.hooks.PreToolUse[0].hooks.push({ type: 'command', command: 'my-own-linter', timeout: 5 });
    mkdirSync(join(dir, '.codex'), { recursive: true });
    writeFileSync(join(dir, file), JSON.stringify(cfg));

    const edited: string[] = [];
    writeUserHooks(target('codex', file), undefined, undefined, (f) => edited.push(f));

    const groups = readJson(file).hooks.PreToolUse;
    expect(groups).toHaveLength(1);
    expect(groups[0].hooks.map((h: any) => h.command)).toEqual(['align check --advisory --format codex', 'my-own-linter']);
    expect(edited).toEqual([join(dir, file)]);
  });

  it('Cursor: keeps an entry whose timeout the user changed, on both events, and warns once', () => {
    const file = '.cursor/hooks.json';
    writeUserHooks(target('cursor', file));
    const cfg = readJson(file);
    for (const event of ['preToolUse', 'postToolUse']) cfg.hooks[event][0].timeout = 3;
    writeFileSync(join(dir, file), JSON.stringify(cfg));

    const edited: string[] = [];
    writeUserHooks(target('cursor', file), undefined, undefined, (f) => edited.push(f));

    for (const event of ['preToolUse', 'postToolUse']) {
      expect(readJson(file).hooks[event]).toHaveLength(1);
      expect(readJson(file).hooks[event][0].timeout).toBe(3);
    }
    expect(edited).toHaveLength(1);
  });

  it('Copilot: keeps an entry whose matcher the user narrowed, and warns once', () => {
    const file = '.copilot/hooks/align.json';
    writeUserHooks(target('copilot', file));
    const cfg = readJson(file);
    for (const event of ['preToolUse', 'postToolUse']) cfg.hooks[event][0].matcher = 'edit';
    writeFileSync(join(dir, file), JSON.stringify(cfg));

    const edited: string[] = [];
    writeUserHooks(target('copilot', file), undefined, undefined, (f) => edited.push(f));

    expect(readJson(file).hooks.preToolUse).toHaveLength(1);
    expect(readJson(file).hooks.preToolUse[0].matcher).toBe('edit');
    expect(edited).toHaveLength(1);
  });

  it('Cursor: an edit in ONE event keeps both, so the pair never checks two different envs', () => {
    const file = '.cursor/hooks.json';
    writeUserHooks(target('cursor', file));
    const cfg = readJson(file);
    cfg.hooks.preToolUse[0].timeout = 3;
    writeFileSync(join(dir, file), JSON.stringify(cfg));
    writeUserHooks(target('cursor', file), 'local');
    expect(readJson(file).hooks.postToolUse[0].command).toBe('align check --advisory --format cursor');
    expect(readJson(file).hooks.preToolUse[0].command).toBe('align check --advisory --format cursor');
  });

  it.each(['align check --advisory --format codex --verbose', 'FOO=1 align check --advisory --format codex'])(
    'Codex: a command the user edited (%s) is kept',
    (command) => {
      const file = 'c.json';
      writeUserHooks(target('codex', file));
      const cfg = readJson(file);
      cfg.hooks.PreToolUse[0].hooks[0].command = command;
      writeFileSync(join(dir, file), JSON.stringify(cfg));
      const edited: string[] = [];
      writeUserHooks(target('codex', file), undefined, undefined, (f) => edited.push(f));
      expect(readJson(file).hooks.PreToolUse).toHaveLength(1);
      expect(readJson(file).hooks.PreToolUse[0].hooks[0].command).toBe(command);
      expect(edited).toHaveLength(1);
    },
  );

  it('still refreshes an untouched element when the env changes, and does not warn', () => {
    const file = 'a.json';
    writeUserHooks(target('codex', file));
    const edited: string[] = [];
    writeUserHooks(target('codex', file), 'local', undefined, (f) => edited.push(f));
    const groups = readJson(file).hooks.PreToolUse;
    expect(groups).toHaveLength(1);
    expect(groups[0].hooks[0].command).toBe('align check --advisory --format codex --env local');
    expect(edited).toEqual([]);
  });
});

// the session-start (read path) hook. Codex SessionStart fires on startup, resume, clear
// and compact (learn.chatgpt.com/docs/hooks, read 2026-11-18); Copilot CLI sessionStart on startup,
// resume and new, no matcher (docs.github.com Copilot hooks reference). Cursor sessionStart is wired per
// cursor.com/docs/hooks (read 2026-11-18); delivery is unverified, see docs/agent-hooks.md.
describe('writeUserHooks - session start', () => {
  it('Codex: SessionStart runs `align context inject --format codex` on every source, compact included', () => {
    writeUserHooks(target('codex', 'c.json'));
    const groups = readJson('c.json').hooks.SessionStart;
    expect(groups).toHaveLength(1);
    expect(groups[0].matcher.split('|').sort()).toEqual(['clear', 'compact', 'fork', 'resume', 'startup']);
    expect(groups[0].hooks[0]).toMatchObject({ type: 'command', command: 'align context inject --format codex' });
    expect(groups[0].hooks[0].timeout).toBeLessThanOrEqual(10);
    // the edit check is still there, and the inject command never takes an env
    expect(readJson('c.json').hooks.PreToolUse).toHaveLength(1);
    writeUserHooks(target('codex', 'd.json'), 'local');
    expect(readJson('d.json').hooks.SessionStart[0].hooks[0].command).not.toContain('--env');
  });

  it('Copilot: sessionStart is a bash command guarded for an absent align, with no matcher', () => {
    writeUserHooks(target('copilot', 'p.json'));
    const entries = readJson('p.json').hooks.sessionStart;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      type: 'command',
      bash: 'command -v align >/dev/null 2>&1 || exit 0; align context inject --format copilot',
      timeoutSec: 10,
    });
  });

  it('Cursor: sessionStart runs `align context inject --format cursor`, no matcher, no env', () => {
    writeUserHooks(target('cursor', 'u.json'));
    expect(Object.keys(readJson('u.json').hooks).sort()).toEqual(['postToolUse', 'preToolUse', 'sessionStart']);
    expect(readJson('u.json').hooks.sessionStart).toEqual([
      { command: 'align context inject --format cursor', timeout: 10 },
    ]);
    writeUserHooks(target('cursor', 'v.json'), 'local');
    expect(readJson('v.json').hooks.sessionStart[0].command).not.toContain('--env');
  });

  it.each([['codex', 'SessionStart'], ['copilot', 'sessionStart'], ['cursor', 'sessionStart']] as const)(
    '%s: a re-run leaves one align session entry, keeps the user\'s own, and remove takes only ours',
    (host, event) => {
      const theirs = host === 'codex'
        ? { matcher: 'startup', hooks: [{ type: 'command', command: 'echo hi' }] }
        : host === 'cursor' ? { command: 'echo hi' } : { type: 'command', bash: 'echo hi' };
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 's.json'), JSON.stringify({ version: 1, hooks: { [event]: [theirs] } }));
      writeUserHooks(target(host, 's.json'));
      writeUserHooks(target(host, 's.json'));
      const list = readJson('s.json').hooks[event];
      expect(list).toHaveLength(2);
      expect(list[0]).toEqual(theirs);
      expect(removeUserHooks(target(host, 's.json'))).toBe(true);
      expect(readJson('s.json').hooks[event]).toEqual([theirs]);
    },
  );

  it('leaves a user\'s own bare `align context inject` entry alone on write and on remove', () => {
    const mine = { matcher: 'startup', hooks: [{ type: 'command', command: 'align context inject' }] };
    writeFileSync(join(dir, 'm.json'), JSON.stringify({ hooks: { SessionStart: [mine] } }));
    writeUserHooks(target('codex', 'm.json'));
    expect(readJson('m.json').hooks.SessionStart[0]).toEqual(mine);
    expect(readJson('m.json').hooks.SessionStart).toHaveLength(2);
    removeUserHooks(target('codex', 'm.json'));
    expect(readJson('m.json').hooks.SessionStart).toEqual([mine]);
  });

  it('keeps a session entry the user edited, and says so', () => {
    writeUserHooks(target('codex', 'e.json'));
    const cfg = readJson('e.json');
    cfg.hooks.SessionStart[0].hooks[0].timeout = 99;
    writeFileSync(join(dir, 'e.json'), JSON.stringify(cfg));
    const edited: string[] = [];
    writeUserHooks(target('codex', 'e.json'), undefined, undefined, (f) => edited.push(f));
    expect(edited).toHaveLength(1);
    expect(readJson('e.json').hooks.SessionStart[0].hooks[0].timeout).toBe(99);
  });

  it('Cursor: keeps a sessionStart entry whose timeout the user changed, and says so', () => {
    writeUserHooks(target('cursor', 'ce.json'));
    const cfg = readJson('ce.json');
    cfg.hooks.sessionStart[0].timeout = 99;
    writeFileSync(join(dir, 'ce.json'), JSON.stringify(cfg));
    const edited: string[] = [];
    writeUserHooks(target('cursor', 'ce.json'), undefined, undefined, (f) => edited.push(f));
    expect(edited).toHaveLength(1);
    expect(readJson('ce.json').hooks.sessionStart[0].timeout).toBe(99);
  });

  it('an edited session entry does not stop an env change reaching the edit-check hook', () => {
    writeUserHooks(target('codex', 'v.json'));
    const cfg = readJson('v.json');
    cfg.hooks.SessionStart[0].hooks[0].timeout = 99;
    writeFileSync(join(dir, 'v.json'), JSON.stringify(cfg));
    writeUserHooks(target('codex', 'v.json'), 'preview');
    const after = readJson('v.json');
    expect(after.hooks.PreToolUse[0].hooks[0].command).toContain('--env preview');
    expect(after.hooks.SessionStart[0].hooks[0].timeout).toBe(99);
  });

  it('remove takes out only our handler from a Codex group the user added a command to', () => {
    writeUserHooks(target('codex', 'x.json'));
    const cfg = readJson('x.json');
    cfg.hooks.SessionStart[0].hooks.push({ type: 'command', command: 'my-own-linter' });
    writeFileSync(join(dir, 'x.json'), JSON.stringify(cfg));
    removeUserHooks(target('codex', 'x.json'));
    const group = readJson('x.json').hooks.SessionStart;
    expect(group).toHaveLength(1);
    expect(group[0].matcher).toContain('compact');
    expect(group[0].hooks).toEqual([{ type: 'command', command: 'my-own-linter' }]);
  });

  it('a command that only mentions ours is not ours, on write and on remove', () => {
    const theirs = { matcher: 'startup', hooks: [{ type: 'command', command: "echo 'align context inject --format codex'" }] };
    writeFileSync(join(dir, 'y.json'), JSON.stringify({ hooks: { SessionStart: [theirs] } }));
    writeUserHooks(target('codex', 'y.json'));
    expect(readJson('y.json').hooks.SessionStart).toHaveLength(2);
    removeUserHooks(target('codex', 'y.json'));
    expect(readJson('y.json').hooks.SessionStart).toEqual([theirs]);
  });

  it('Copilot: an edited edit-check entry leaves the file byte for byte as found', () => {
    writeUserHooks(target('copilot', 'z.json'));
    const cfg = readJson('z.json');
    cfg.hooks.preToolUse[0].timeoutSec = 99;
    const text = JSON.stringify(cfg);
    writeFileSync(join(dir, 'z.json'), text);
    writeUserHooks(target('copilot', 'z.json'), 'preview');
    expect(readFileSync(join(dir, 'z.json'), 'utf8')).toBe(text);
  });
});

/**
 * A Codex group holds a list of handlers. A person who adds their own command beside Align's has a group
 * Align shares: taking Align out must take Align's handler and keep theirs, with the matcher they have.
 */
describe('removeUserHooks - a Codex group the person added a command to', () => {
  const MINE = { type: 'command', command: 'my-own-linter --fast', timeout: 5 };
  const MINE_TOO = { type: 'command', command: 'echo started', timeout: 5 };

  it('keeps their command, and the group matcher, in PreToolUse', () => {
    const t = target('codex', 'shared-pre.json');
    writeUserHooks(t);
    const cfg = readJson('shared-pre.json');
    cfg.hooks.PreToolUse[0].matcher = 'Bash|apply_patch';
    cfg.hooks.PreToolUse[0].hooks.push(MINE);
    writeFileSync(t.path, JSON.stringify(cfg));
    expect(removeUserHooks(t)).toBe(true);
    const groups = readJson('shared-pre.json').hooks.PreToolUse;
    expect(groups).toEqual([{ matcher: 'Bash|apply_patch', hooks: [MINE] }]);
  });

  it('keeps their command in SessionStart too', () => {
    const t = target('codex', 'shared-session.json');
    writeUserHooks(t);
    const cfg = readJson('shared-session.json');
    cfg.hooks.SessionStart[0].hooks.unshift(MINE_TOO);
    writeFileSync(t.path, JSON.stringify(cfg));
    expect(removeUserHooks(t)).toBe(true);
    const cfg2 = readJson('shared-session.json');
    expect(cfg2.hooks.SessionStart).toHaveLength(1);
    expect(cfg2.hooks.SessionStart[0].hooks).toEqual([MINE_TOO]);
    expect(cfg2.hooks.PreToolUse).toBeUndefined();
  });

  it('still drops a group that holds nothing but Align, and deletes a file that held nothing else', () => {
    const t = target('codex', 'only-ours.json');
    writeUserHooks(t);
    expect(removeUserHooks(t)).toBe(true);
    expect(existsSync(t.path)).toBe(false);
  });

  it('leaves a group of the person\'s own, beside ours, exactly as it was', () => {
    const t = target('codex', 'other-group.json');
    writeUserHooks(t);
    const cfg = readJson('other-group.json');
    const theirs = { matcher: 'Bash', hooks: [MINE] };
    cfg.hooks.PreToolUse.unshift(theirs);
    writeFileSync(t.path, JSON.stringify(cfg));
    removeUserHooks(t);
    expect(readJson('other-group.json').hooks.PreToolUse).toEqual([theirs]);
  });

  it('keeps a handler of theirs that only MENTIONS our command (a wrapper, a log line), as the session path does', () => {
    const t = target('codex', 'mentions.json');
    writeUserHooks(t);
    const cfg = readJson('mentions.json');
    const wrapper = { type: 'command', command: 'tee -a /tmp/x.log # wraps align check --advisory output', timeout: 5 };
    const echoing = { type: 'command', command: 'echo "align check --advisory is on"', timeout: 5 };
    cfg.hooks.PreToolUse[0].hooks.push(wrapper, echoing);
    writeFileSync(t.path, JSON.stringify(cfg));
    expect(removeUserHooks(t)).toBe(true);
    expect(readJson('mentions.json').hooks.PreToolUse[0].hooks).toEqual([wrapper, echoing]);
  });

  it('still takes out our handler with an --env, and the Copilot guard form', () => {
    const t = target('codex', 'env.json');
    writeUserHooks(t, 'acme');
    expect(removeUserHooks(t)).toBe(true);
    expect(existsSync(t.path)).toBe(false);
    const c = target('copilot', 'c.json');
    writeUserHooks(c, 'acme');
    expect(removeUserHooks(c)).toBe(true);
    expect(existsSync(c.path)).toBe(false);
  });
});
