import { stripBom } from '../bom.js';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { hasSymlinkOnPath, recordedWrite, safeWriteJson, safeWriteText } from '../safe-config-write.js';
import { APPS } from './apps/index.js';
import { OWNED } from './apps/plugin.js';
import { isRecord } from './apps/shared.js';
import type { AppAdapter, Machine } from './types.js';

/**
 * Put the tool-call hook into an agent's own user-level config, and take it out again. It is always a separate entry from the
 * edit check, because a person says yes to each on its own: this one sends what a tool call says to their team's Align.
 */
const COMMAND = 'align check --tool-call';
const SAFE = '[A-Za-z0-9._:-]+';
const SAFE_WORD = new RegExp(`^${SAFE}$`);
/** An IPv6 address, as `URL.host` writes it. A shell reads bare brackets as a file pattern, so in a command line it is quoted. */
const IPV6 = '\\[[0-9A-Fa-f:.]+\\](?::\\d+)?';
const IPV6_HOST = new RegExp(`^${IPV6}$`);

/** The one Align the person said yes to. The hook refuses to ask any other, whatever the shell or a project's .env says. */
export interface HookTarget {
  host: string;
  env: string;
  /** The company's id, when the sign-in names it. Several companies can share one host. */
  company?: string;
}

const targetArgs = ({ host, env, company }: HookTarget): string[] => {
  // All three end up in a line a shell reads.
  if (!SAFE_WORD.test(host) && !IPV6_HOST.test(host)) throw new Error('That Align address cannot be used in a hook.');
  if (!SAFE_WORD.test(env)) throw new Error('That environment name cannot be used in a hook.');
  if (company !== undefined && !SAFE_WORD.test(company)) throw new Error('That company id cannot be used in a hook.');
  // The environment is always named: with none, the hook would follow whatever the default is that day.
  return ['--env', env, '--tool-call-host', host, ...(company ? ['--tool-call-company', company] : [])];
};

export function hookCommand(app: AppAdapter, target: HookTarget): string {
  const command = [COMMAND, app.capabilities.id, ...targetArgs(target).map((a) => (IPV6_HOST.test(a) ? `"${a}"` : a))].join(' ');
  // Where a failed hook means "refused", a missing or broken align would stop every call.
  return app.failedHookStops ? `command -v align >/dev/null 2>&1 || exit 0; ${command} || exit 0` : command;
}

function isOurCommand(app: AppAdapter, command: unknown): boolean {
  if (typeof command !== 'string') return false;
  const found = new RegExp(` --env (${SAFE}) --tool-call-host (${SAFE}|"${IPV6}")(?: --tool-call-company (${SAFE}))?(?: \\|\\| exit 0)?$`).exec(command);
  return found !== null && command === hookCommand(app, { env: found[1]!, host: found[2]!.replaceAll('"', ''), ...(found[3] ? { company: found[3] } : {}) });
}

const OURS = Symbol('only our handler was in it');

/** The entry without our handler. Another program's handler in the same group stays. */
function withoutOurs(app: AppAdapter, entry: unknown): unknown {
  if (!isRecord(entry)) return entry;
  if (isOurCommand(app, entry['command']) || isOurCommand(app, entry['bash'])) return OURS;
  const hooks = entry['hooks'];
  if (!Array.isArray(hooks)) return entry;
  const rest = hooks.filter((h) => !(isRecord(h) && isOurCommand(app, h['command'])));
  if (rest.length === hooks.length) return entry;
  return rest.length > 0 ? { ...entry, hooks: rest } : OURS;
}

function isJson(file: string): boolean {
  try {
    JSON.parse(stripBom(readFileSync(file, 'utf8')));
    return true;
  } catch {
    return false;
  }
}

/** Beside it, then renamed over it, so a crash never leaves half of the person's settings. */
function replaceFile(file: string, text: string): void {
  const next = `${file}.${randomBytes(4).toString('hex')}.align-tmp`;
  writeFileSync(next, text, { encoding: 'utf8', mode: statSync(file).mode & 0o777, flag: 'wx' });
  renameSync(next, file);
}

const listAt = (hooks: Record<string, unknown>, event: string): unknown[] => (Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : []);

function hooksOf(config: Record<string, unknown>, file: string): Record<string, unknown> {
  const hooks = config['hooks'] ?? {};
  if (!isRecord(hooks)) throw new Error(`${file}: "hooks" is not an object. Fix it by hand, then run this again.`);
  return hooks;
}

/** The agents on this machine, by their own config folder. */
export const appsHere = (m: Machine, platform: string = process.platform): AppAdapter[] => APPS.filter((a) => existsSync(a.homeDir(m)) && !(a.notOnWindows && platform === 'win32'));

export type InstallResult = 'written' | 'unchanged' | 'left';

/** `left`: the file is a link, or is somebody else's, so it was not touched. */
export function installHook(app: AppAdapter, m: Machine, target: HookTarget): InstallResult {
  const place = app.hook;
  const file = place.path(m);
  if (place.kind === 'file') {
    const status = safeWriteText(file, (cur) => (cur !== null && !cur.startsWith(OWNED) ? undefined : place.body(targetArgs(target))));
    return status === 'written' || status === 'unchanged' ? status : 'left';
  }
  const status = safeWriteJson(file, (config) => {
    const hooks = hooksOf(config, file);
    hooks[place.event] = [...listAt(hooks, place.event).map((e) => withoutOurs(app, e)).filter((e) => e !== OURS), place.entry(hookCommand(app, target))];
    config['hooks'] = hooks;
    if (place.version !== undefined) config['version'] ??= place.version;
    return config;
  }, { trailingNewline: true, invalidJsonAdvice: ', then run this again' });
  return status === 'written' || status === 'unchanged' ? status : 'left';
}

/** Whether our hook is there now. Never throws. */
export function hasHook(app: AppAdapter, m: Machine): boolean {
  try {
    const cur = readFileSync(app.hook.path(m), 'utf8');
    if (app.hook.kind === 'file') return cur.startsWith(OWNED);
    const hooks = (JSON.parse(stripBom(cur)) as { hooks?: unknown }).hooks;
    return isRecord(hooks) && listAt(hooks, app.hook.event).some((e) => withoutOurs(app, e) !== e);
  } catch {
    return false;
  }
}

/** Our command is in a file this cannot take apart, so a person has to. */
function mentionsHook(app: AppAdapter, file: string): boolean {
  try {
    return readFileSync(file, 'utf8').includes(`${COMMAND} ${app.capabilities.id}`);
  } catch {
    return false;
  }
}

/** Take exactly our hook out. False when there was none. A file Align made goes too, once nothing else is in it. */
export function removeHook(app: AppAdapter, m: Machine): boolean {
  const file = app.hook.path(m);
  const byHand = (why: string): Error => new Error(`${file} ${why}, so it was left alone. Take out the hook that runs "${COMMAND} ${app.capabilities.id}" by hand.`);
  if (!hasHook(app, m)) {
    if (app.hook.kind === 'json' && !isJson(file) && mentionsHook(app, file)) throw byHand('is not plain JSON');
    return false;
  }
  if (hasSymlinkOnPath(file, m.home)) throw byHand('is a link');
  if (app.hook.kind === 'file') {
    unlinkSync(file);
    return true;
  }
  const config = JSON.parse(stripBom(readFileSync(file, 'utf8'))) as Record<string, unknown>;
  const hooks = hooksOf(config, file);
  const rest = listAt(hooks, app.hook.event).map((e) => withoutOurs(app, e)).filter((e) => e !== OURS);
  if (rest.length > 0) hooks[app.hook.event] = rest;
  else delete hooks[app.hook.event];
  if (Object.keys(hooks).length === 0) delete config['hooks'];
  if (Object.keys(config).every((k) => k === 'version') && recordedWrite(file)?.created !== false) unlinkSync(file);
  else replaceFile(file, `${JSON.stringify(config, null, 2)}\n`);
  return true;
}
