import { stripBom } from './bom.js';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { carriesLocalEnv, type OnForeign } from './foreign-env.js';
import { safeWriteJson } from './safe-config-write.js';

// User-level advisory hooks for the hosts whose hook API lives in a file under the
// user's home rather than in the project. Written by mcp-setup.ts next to the MCP entry for
// the same host, so every path that wires an agent (setup, `align local start`,
// `align mcp --setup`) wires the hook too, and `align mcp --remove` takes both out.
//
// One engine, N hosts (docs/agent-hooks.md): each entry runs
// `align check --advisory --format <host>`, which reads the host's payload on stdin and
// prints the shape that host reads back. Fail-open is the whole point - the check always
// exits 0, and a hook that blocks or errors on every edit gets turned off.
//
// The file is the USER'S, shared with everything else they run. So: merge, never overwrite;
// strip exactly our prior entry before adding the new one, so a re-run is idempotent and
// picks up an env change; refuse to touch a file we cannot parse.

export type HookHost = 'codex' | 'cursor' | 'copilot';

export interface UserHookTarget {
  host: HookHost;
  /** The hook file for this host, e.g. ~/.codex/hooks.json. */
  path: string;
}

// The hook budget on every host is <=10s (check.ts); the same number Claude Code's hook uses.
const HOOK_TIMEOUT_SECONDS = 10;
const OURS = 'align check --advisory';
const COPILOT_ABSENT_GUARD = 'command -v align >/dev/null 2>&1 || exit 0; ';

export function advisoryHookCommand(host: HookHost, env?: string): string {
  // prod is the default env, so leave it off - the same rule agent-rules.ts follows.
  const envArg = env && env !== 'prod' ? ` --env ${env}` : '';
  const command = `${OURS} --format ${host}${envArg}`;
  // Copilot CLI denies a tool call when a preToolUse hook exits non-zero, and this file is the
  // user's, so it fires in every project. A missing align (uninstalled, or not on the hook
  // shell's PATH) is exit 127 and would block every edit. Guard the absent case only: a present
  // align keeps its own exit status and output. The entry only has a `bash` field, so this guard covers hosts that run it; Windows is unchanged.
  // The other hosts treat a non-zero exit as a non-blocking error, so they keep the bare form.
  return host === 'copilot' ? `${COPILOT_ABSENT_GUARD}${command}` : command;
}

interface HostSpec {
  /** Top-level `version` the host requires, if any. */
  version?: number;
  /** The events to register. Both are needed where the pre event has no context channel. */
  events: readonly string[];
  /** Build this host's entry for one event. */
  entry: (command: string) => Record<string, unknown>;
  /** Every command string an entry carries, so ours can be recognised on re-run and remove. */
  commandsOf: (entry: unknown) => string[];
}

// Every field name here comes from the host's published hook schema:
//   Codex    ~/.codex/hooks.json   {hooks:{PreToolUse:[{matcher, hooks:[{type,command,timeout}]}]}}
//            Claude Code's shape. matcher is a regex on tool_name; file edits go through
//            apply_patch, for which Edit|Write are documented aliases. PreToolUse has an
//            additionalContext channel, so one event carries the non-blocking finding.
//   Cursor   ~/.cursor/hooks.json  {version:1, hooks:{preToolUse:[{command,matcher,timeout}]}}
//            matcher is the tool type (Write covers file edits). preToolUse reads only
//            permission/user_message/agent_message, so the finding rides postToolUse's
//            additional_context - the Gemini split.
//   Copilot  ~/.copilot/hooks/*.json {version:1, hooks:{preToolUse:[{type,bash,matcher,timeoutSec}]}}
//            matcher is a regex on toolName; edit/str_replace_editor/apply_patch/create are
//            its file-editing tools. Same pre/post split as Cursor. Note: a non-timeout
//            non-zero exit DENIES the tool call there, which is why the check exits 0 always.
const HOSTS: Record<HookHost, HostSpec> = {
  codex: {
    events: ['PreToolUse'],
    entry: (command) => ({
      matcher: 'apply_patch|Edit|Write',
      hooks: [{ type: 'command', command, timeout: HOOK_TIMEOUT_SECONDS }],
    }),
    commandsOf: (entry) => {
      const hooks = (entry as { hooks?: Array<{ command?: unknown }> } | null)?.hooks;
      return Array.isArray(hooks) ? hooks.map((h) => String(h?.command ?? '')) : [];
    },
  },
  cursor: {
    version: 1,
    events: ['preToolUse', 'postToolUse'],
    entry: (command) => ({ command, matcher: 'Write', timeout: HOOK_TIMEOUT_SECONDS }),
    commandsOf: (entry) => [String((entry as { command?: unknown } | null)?.command ?? '')],
  },
  copilot: {
    version: 1,
    events: ['preToolUse', 'postToolUse'],
    entry: (command) => ({
      type: 'command',
      matcher: 'edit|str_replace_editor|apply_patch|create',
      bash: command,
      timeoutSec: HOOK_TIMEOUT_SECONDS,
    }),
    commandsOf: (entry) => [String((entry as { bash?: unknown } | null)?.bash ?? '')],
  },
};

// The session-start (read path) hook, for the user-level hosts whose docs describe one that injects.
// Read 2026-11-18, cited in docs/agent-hooks.md. Cursor is here because its docs describe
// `sessionStart` + `additional_context`, but its own forum has open reports that the text never
// reaches the model, so Cursor is wired per the docs with delivery unverified.
// This command reads a local file and takes no --env.
const INJECT = 'align context inject';

interface SessionSpec {
  event: string;
  entry: (command: string) => Record<string, unknown>;
  commandsOf: HostSpec['commandsOf'];
}

const SESSION_HOSTS: Partial<Record<HookHost, SessionSpec>> = {
  // Codex SessionStart fires on startup, resume, clear, compact and fork; `compact` is the one that
  // puts the decisions back after a compaction. Plain Claude Code hook shape.
  codex: {
    event: 'SessionStart',
    entry: (command) => ({
      matcher: 'startup|resume|clear|compact|fork',
      hooks: [{ type: 'command', command, timeout: HOOK_TIMEOUT_SECONDS }],
    }),
    commandsOf: (entry) => HOSTS.codex.commandsOf(entry),
  },
  // Cursor sessionStart: fire-and-forget, no matcher (cursor.com/docs/hooks). Flat entry like its
  // preToolUse one.
  cursor: {
    event: 'sessionStart',
    entry: (command) => ({ command, timeout: HOOK_TIMEOUT_SECONDS }),
    commandsOf: (entry) => HOSTS.cursor.commandsOf(entry),
  },
  // Copilot CLI sessionStart (startup, resume, new) has no matcher and no compact source.
  copilot: {
    event: 'sessionStart',
    entry: (command) => ({ type: 'command', bash: command, timeoutSec: HOOK_TIMEOUT_SECONDS }),
    commandsOf: (entry) => HOSTS.copilot.commandsOf(entry),
  },
};

export function sessionHookCommand(host: HookHost): string | null {
  if (!SESSION_HOSTS[host]) return null;
  const command = `${INJECT} --format ${host}`;
  return host === 'copilot' ? `${COPILOT_ABSENT_GUARD}${command}` : command;
}

/** The Codex SessionStart entry `align setup` writes, for the Codex plugin's hooks file to be pinned against. */
export function codexSessionHookEntry(command: string): Record<string, unknown> {
  return SESSION_HOSTS.codex!.entry(command);
}

// Ownership is the exact command align writes, never a substring: `echo 'align context inject ...'`
// or a bare `align context inject` is the user's.
function isOurSessionEntry(host: HookHost, session: SessionSpec, entry: unknown): boolean {
  const ours = sessionHookCommand(host);
  return ours !== null && session.commandsOf(entry).some((c) => c === ours);
}

// The entry without our handler: null when nothing else is left in it. A Codex group the user added
// a command to keeps that command and its matcher; Copilot's entries hold one command each.
function withoutOurSessionHandler(host: HookHost, session: SessionSpec, entry: unknown): unknown | null {
  const ours = sessionHookCommand(host);
  const hooks = (entry as { hooks?: unknown[] } | null)?.hooks;
  if (!Array.isArray(hooks)) return null;
  const rest = hooks.filter((h) => String((h as { command?: unknown } | null)?.command ?? '') !== ours);
  return rest.length ? { ...(entry as object), hooks: rest } : null;
}

// A handler is ours only when it is a command align writes: `align check --advisory --format <host>`, with an optional
// --env, behind Copilot's absent-align guard where that host has one. A person's wrapper or log line that merely
// mentions our command is theirs, the same rule the session path uses (isOurSessionEntry).
function isOurHandlerCommand(host: HookHost, command: unknown): boolean {
  if (typeof command !== 'string') return false;
  const bare = host === 'copilot' && command.startsWith(COPILOT_ABSENT_GUARD) ? command.slice(COPILOT_ABSENT_GUARD.length) : command;
  return new RegExp(`^${OURS} --format ${host}( --env \\S+)?$`).test(bare);
}

// The edit-check entry without our handlers: null when nothing else is left in it. A Codex group the person added a
// command to is theirs too, so their command and the group's matcher stay. Cursor and Copilot entries hold one command each.
function withoutOurHandlers(host: HookHost, entry: unknown): { rest: unknown | null; took: boolean } {
  const hooks = (entry as { hooks?: unknown[] } | null)?.hooks;
  if (!Array.isArray(hooks)) return { rest: null, took: true };
  const rest = hooks.filter((h) => !isOurHandlerCommand(host, (h as { command?: unknown } | null)?.command));
  if (rest.length === hooks.length) return { rest: entry, took: false };
  return { rest: rest.length ? { ...(entry as object), hooks: rest } : null, took: true };
}

// Exactly what align writes, or the user edited it (same rule as isPristine).
function isPristineSession(host: HookHost, session: SessionSpec, entry: unknown): boolean {
  const command = sessionHookCommand(host);
  return command !== null && isDeepStrictEqual(entry, session.entry(command));
}

/** The Codex hook entry `align setup` writes, for the Codex plugin's hooks file to be pinned against. */
export function codexHookEntry(command: string): Record<string, unknown> {
  return HOSTS.codex.entry(command);
}

function isOurs(spec: HostSpec, entry: unknown): boolean {
  return spec.commandsOf(entry).some((c) => c.includes(OURS));
}

// An element of ours is ours to refresh only while it is exactly what align writes
// for the command it carries. Anything else (a nested command added, a timeout changed) is the
// user's edit, and replacing it would discard that edit without a word.
function isPristine(host: HookHost, spec: HostSpec, entry: unknown): boolean {
  const command = spec.commandsOf(entry).find((c) => c.includes(OURS));
  // The command itself must be one align writes: an appended flag or a wrapper is an edit too.
  // Copilot's command carries the absent-align guard; the bare form older versions
  // wrote is pristine too, which is what lets a re-run migrate it.
  const bare = host === 'copilot' && command?.startsWith(COPILOT_ABSENT_GUARD) ? command.slice(COPILOT_ABSENT_GUARD.length) : command;
  return command !== undefined && bare !== undefined
    && new RegExp(`^${OURS} --format ${host}( --env \\S+)?$`).test(bare)
    && isDeepStrictEqual(entry, spec.entry(command));
}

// Throws on a file we cannot parse rather than rewriting it - the same rule every JSON
// writer in mcp-setup.ts follows, for the same reason: a rewrite destroys whatever the user
// was part-way through editing.
function readHooksFile(file: string): Record<string, unknown> | null {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return null;
    throw err;
  }
  if (!raw.trim()) return null;
  try {
    return JSON.parse(stripBom(raw)) as Record<string, unknown>;
  } catch {
    throw new Error(`${file} contains invalid JSON - fix it manually before running align mcp --setup`);
  }
}

// The `hooks` map, validated (Copilot, #282). `"hooks": []` is valid JSON, and setting an
// event key on an array adds a non-index property that JSON.stringify drops - so the write
// would succeed and produce a file with no hook in it, a no-op that reads as done. Anything
// parseable but not an object is the same rule as invalid JSON: refuse, name the file.
function hooksOf(config: Record<string, unknown>, file: string): Record<string, unknown> {
  const hooks = config['hooks'];
  if (hooks === undefined) return {};
  if (hooks === null || typeof hooks !== 'object' || Array.isArray(hooks)) {
    throw new Error(`${file}: "hooks" is not an object - fix it manually before running align mcp --setup`);
  }
  return hooks as Record<string, unknown>;
}

/**
 * Codex and Cursor hook files go through the safe writer (C4): backup once, change
 * detection, atomic rename, no writing through a symlink. Copilot's file is one of ours under
 * its own hooks/ dir, so it stays on the plain writer.
 */
const SAFE_HOSTS: ReadonlySet<HookHost> = new Set(['codex', 'cursor']);

export function writeUserHooks(
  target: UserHookTarget,
  env?: string,
  onForeign?: OnForeign,
  /** Called once per file where a user-edited align element was kept instead of refreshed. */
  onEdited?: (file: string) => void,
): boolean {
  const spec = HOSTS[target.host];
  const command = advisoryHookCommand(target.host, env);
  let foreign = false;
  let edited = false;

  // Mutates and returns `config`; undefined means "leave the file alone".
  const merge = (config: Record<string, unknown>): Record<string, unknown> | undefined => {
    const hooks = hooksOf(config, target.path);
    // The local wizard never replaces a hook that checks against a team env.
    if (onForeign && env === 'local' && spec.events.some((event) =>
      (Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : []).some((e) => isOurs(spec, e) && !carriesLocalEnv(JSON.stringify(e))))) {
      foreign = true;
      return undefined;
    }
    // All events or none: Cursor and Copilot need both, and a pair on different envs checks two graphs.
    const eventList = (event: string) => (Array.isArray(hooks[event]) ? hooks[event] : []) as unknown[];
    if (spec.events.some((event) => eventList(event).some((e) => isOurs(spec, e) && !isPristine(target.host, spec, e)))) {
      edited = true;
      return undefined;
    }
    const session = SESSION_HOSTS[target.host];
    // An edited session entry is kept as the user left it. It does not stop the edit-check hooks
    // below from taking an env change, or the pair would check different graphs.
    const sessionEdited = !!session && eventList(session.event).some((e) => isOurSessionEntry(target.host, session, e) && !isPristineSession(target.host, session, e));
    if (sessionEdited) edited = true;
    for (const event of spec.events) {
      const existing = eventList(event);
      const preserved = existing.filter((e) => !isOurs(spec, e));
      preserved.push(spec.entry(command));
      hooks[event] = preserved;
    }
    if (session && !sessionEdited) {
      hooks[session.event] = [...eventList(session.event).filter((e) => !isOurSessionEntry(target.host, session, e)), session.entry(sessionHookCommand(target.host)!)];
    }
    config['hooks'] = hooks;
    if (spec.version !== undefined && config['version'] === undefined) config['version'] = spec.version;
    return config;
  };

  if (SAFE_HOSTS.has(target.host)) {
    const status = safeWriteJson(target.path, merge, { trailingNewline: true, invalidJsonAdvice: ' before running align mcp --setup' });
    if (foreign) {
      onForeign!(target.path);
      return false;
    }
    if (edited) onEdited?.(target.path);
    return status !== 'symlink';
  }

  const config = readHooksFile(target.path) ?? {};
  const merged = merge(config);
  if (foreign) {
    onForeign!(target.path);
    return false;
  }
  if (edited) onEdited?.(target.path);
  if (merged === undefined) return true;
  const dir = path.dirname(target.path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(target.path, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return true;
}

/**
 * Take our entries back out. Returns whether there was anything of ours to remove.
 * Deletes the file only when nothing but what we wrote (plus the version we added) is left,
 * so a file the user pre-populated survives with their hooks in it.
 */
export function removeUserHooks(target: UserHookTarget): boolean {
  const spec = HOSTS[target.host];
  const config = readHooksFile(target.path);
  if (!config) return false;

  const hooks = hooksOf(config, target.path);
  let removed = false;
  for (const event of spec.events) {
    const existing = (Array.isArray(hooks[event]) ? hooks[event] : []) as unknown[];
    const preserved = existing.flatMap((e) => {
      if (!isOurs(spec, e)) return [e];
      const { rest, took } = withoutOurHandlers(target.host, e);
      if (took) removed = true;
      return rest === null ? [] : [rest];
    });
    if (preserved.length) hooks[event] = preserved;
    else delete hooks[event];
  }
  const session = SESSION_HOSTS[target.host];
  if (session) {
    const existing = (Array.isArray(hooks[session.event]) ? hooks[session.event] : []) as unknown[];
    const preserved = existing.flatMap((e) => {
      if (!isOurSessionEntry(target.host, session, e)) return [e];
      removed = true;
      const rest = withoutOurSessionHandler(target.host, session, e);
      return rest === null ? [] : [rest];
    });
    if (preserved.length) hooks[session.event] = preserved;
    else delete hooks[session.event];
  }
  if (!removed) return false;

  const otherKeys = Object.keys(config).filter((k) => k !== 'hooks' && k !== 'version');
  if (Object.keys(hooks).length === 0 && otherKeys.length === 0) {
    unlinkSync(target.path);
    return true;
  }
  config['hooks'] = hooks;
  writeFileSync(target.path, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return true;
}

/** The line shown when a user-edited align hook element was kept. */
export function editedHookNotice(file: string): string {
  return `Kept your edits to the align hook in ${file}, so it still runs its old command and env. To refresh it, delete that hook entry and run align mcp --setup again.`;
}

/**
 * Codex skips a hook in ~/.codex/hooks.json until it is approved in Codex's one-time interactive hook
 * trust review, and `codex exec` never asks, so a hook we just wrote does nothing until then. Null unless
 * the Codex hook file is among the files this run wrote.
 */
export function codexHookTrustNotice(hooks: UserHookTarget | undefined, written: readonly string[]): string | null {
  if (hooks?.host !== 'codex' || !written.includes(hooks.path)) return null;
  return 'Codex: open Codex once interactively and approve the Align hook, or it will not run. Codex skips a new hook until then, and `codex exec` never asks.';
}
