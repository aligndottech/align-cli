import { readFileSync } from 'node:fs';
import { parse as parseToml } from 'smol-toml';
import { isAlignHost } from '../destination-trust.js';
import { isThisMachine } from './check.js';
import type { ConfigFile } from './types.js';
import type { ToolCallCheckRequest } from './wire.js';

/**
 * Which calls Align is asked about, and what is said about where they go. Nothing is sent for a tool Align has no rules for, for
 * Align's own tools, or for a server that already runs through Align's proxy, which checks the call itself.
 *
 * To cover another tool, add its address or its name here. Align decides what it means.
 */
const COVERED_ORIGINS = new Set(['https://mcp.linear.app', 'https://mcp.atlassian.com', 'https://mcp.hubspot.com', 'https://drivemcp.googleapis.com']);
const COVERED_NAMES = [['linear'], ['jira'], ['confluence'], ['atlassian'], ['hubspot'], ['outlook'], ['gdrive'], ['google', 'drive']];

export type Place = { ask: false } | { ask: true; server: NonNullable<ToolCallCheckRequest['server']> };

/** Lower-case words of a name in snake, kebab, camel or Pascal case. */
const wordsOf = (name: string): string[] =>
  name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w.toLowerCase());

/** Scheme and host only. A path or a query can hold a key, so neither is ever kept. */
function originOf(address: string): string | null {
  try {
    const u = new URL(address);
    return u.protocol === 'https:' || u.protocol === 'http:' ? `${u.protocol}//${u.host}` : null;
  } catch {
    return null;
  }
}

/** An address of null is one that could not be read: the server is set up, and nothing says where it goes. */
export function placeOf(name: string, addresses: ReadonlyArray<string | null>, alignOrigins: readonly string[]): Place {
  const read = addresses.map((a) => (a === null ? null : originOf(a)));
  const origins = [...new Set(read.filter((o): o is string => o !== null))];
  const unknown = read.includes(null);
  const isAlign = (o: string): boolean => alignOrigins.includes(o) || isAlignHost(new URL(o).host);
  // Only when every one is known to go through Align. An entry nobody can read may be the one the app uses.
  if (!unknown && origins.length > 0 && origins.every(isAlign)) return { ask: false };
  // Two configs that disagree, or one that cannot be read: nothing here says which the app used, so no address is claimed.
  const origin = !unknown && origins.length === 1 && !isThisMachine(origins[0]!) ? origins[0] : undefined;
  const words = wordsOf(name);
  if (!origins.some((o) => COVERED_ORIGINS.has(o))) {
    if (words[0] === 'align') return { ask: false };
    if (!COVERED_NAMES.some((need) => need.every((w) => words.includes(w)))) return { ask: false };
  }
  return { ask: true, server: { name: name.slice(0, 200), ...(origin ? { origin } : {}) } };
}

/** Words that name the product rather than the action: `jira_get_issue`, `hubspot-list-objects`. */
const PRODUCTS = new Set(['linear', 'jira', 'confluence', 'atlassian', 'hubspot', 'outlook', 'google', 'drive', 'gdrive', 'batch']);
const READS = new Set(['get', 'list', 'search', 'read', 'retrieve', 'describe', 'query', 'find', 'fetch', 'view', 'lookup', 'count']);
const WRITES = new Set(['create', 'update', 'delete', 'add', 'set', 'save', 'send', 'post', 'write', 'move', 'remove', 'archive', 'edit', 'replace', 'upsert', 'merge', 'assign', 'transition', 'share', 'upload']);

/**
 * A tool whose name plainly reads is not asked about: it costs a wait and sends a search to Align for nothing. Any doubt is a
 * write, so a tool that hides a write behind a reading name is the one thing this misses.
 */
export function isReadOnly(tool: string): boolean {
  const words = wordsOf(tool);
  if (words.some((w) => WRITES.has(w))) return false;
  const first = words.find((w) => !PRODUCTS.has(w));
  return first !== undefined && READS.has(first);
}

/** JSON as people write it in config files: comments and trailing commas are dropped, outside strings only. */
export function parseJsonc(raw: string): unknown {
  const text = raw.replace(/^\uFEFF/, '');
  try {
    return JSON.parse(text);
  } catch {
    const bare = text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, str: string | undefined) => str ?? ' ');
    return JSON.parse(bare.replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g, (_, str: string | undefined) => str ?? ''));
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Not there at all, which is usual: most of the places looked in do not exist. */
const isMissing = (err: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((err as { code?: string }).code ?? '');

/** The server entries of each file, and whether one of the files is there but cannot be read. */
function entriesIn(files: readonly ConfigFile[]): { entries: Array<[string, Record<string, unknown>]>; unreadable: boolean } {
  const out: Array<[string, Record<string, unknown>]> = [];
  let unreadable = false;
  for (const file of files) {
    let root: unknown;
    try {
      const text = readFileSync(file.path, 'utf8');
      root = file.format === 'toml' ? parseToml(text) : parseJsonc(text);
    } catch (err) {
      if (!isMissing(err)) unreadable = true;
      continue;
    }
    for (const keys of file.at) {
      const servers = keys.reduce<unknown>((node, k) => (isRecord(node) ? node[k] : undefined), root);
      if (!isRecord(servers)) continue;
      for (const [name, entry] of Object.entries(servers)) if (isRecord(entry)) out.push([name, entry]);
    }
  }
  return { entries: out, unreadable };
}

function addressOf(entry: Record<string, unknown>): string | null {
  for (const key of ['url', 'httpUrl', 'serverUrl']) if (typeof entry[key] === 'string') return entry[key];
  const command = [entry['command'], entry['args']].flat().filter((a): a is string => typeof a === 'string');
  // mcp-remote is a local bridge to one address, named in its arguments.
  if (!command.some((a) => /(^|[/\\])mcp-remote(@|$)/.test(a))) return null;
  return command.find((a) => /^https?:\/\//.test(a)) ?? null;
}

/** An entry that only switches a server on or off says nothing about where it goes. */
const isSwitch = (entry: Record<string, unknown>): boolean => Object.keys(entry).every((k) => k === 'enabled' || k === 'disabled');

/**
 * Every address the files give for a server. null: an entry, or a whole file, that cannot be read. It could be the one the app uses,
 * so it is kept: the call is still checked, on its content only.
 */
export function addressesIn(files: readonly ConfigFile[], server: string): Array<string | null> {
  const { entries, unreadable } = entriesIn(files);
  return [...entries.filter(([name, e]) => name === server && !isSwitch(e)).map(([, e]) => addressOf(e)), ...(unreadable ? [null] : [])];
}

export function serverNamesIn(files: readonly ConfigFile[]): string[] {
  return [...new Set(entriesIn(files).entries.map(([name]) => name))];
}
