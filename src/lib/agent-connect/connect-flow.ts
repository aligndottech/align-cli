import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse as parseToml } from 'smol-toml';
import type { createConfigStore, EnvName } from '../config.js';
import { validateDestinationName } from '../destination-name.js';
import { assertTransport, describeHost, isAlignHost, TransportError } from '../destination-trust.js';
import { resolveAppUrl } from '../env-resolver.js';
import { detectEditors, type EditorTarget, jsonTopKey, removeMcpConfig, writeMcpConfig } from '../mcp-setup.js';
import { visible } from '../share/visible.js';
import { removeUserHooks } from '../user-hooks.js';
import { capabilityConcern, checkAgentToken, findOwnAgentToken, revokeOwnToken, verifyBounded } from './agent-token.js';
import { capabilityLine, manualBlock, tokenInstructions, tokenNameFor } from './messages.js';
import { pathIsLinked, previewClient } from './preview.js';

/**
 * `align connect agents`: point the coding agents on this machine at an Align gateway, with a
 * token made for an agent, only after showing each file's diff and getting a yes.
 *
 * The order is the safety: look, show, ask, check the credential, and only then write. A refusal at
 * any step leaves every agent file exactly as it was. The person's own token is never copied into an
 * agent's config: the entry runs `align mcp --env <destination>`, and the destination holds the agent
 * token (this CLI's 0600 credential file), so no secret is ever in a file another program reads.
 *
 * It needs a terminal. Writing user-wide config and storing a credential is a person's act, so only the
 * two read-only modes (--dry-run, --print) run anywhere. A terminal check stops a script or a plain
 * agent process; it cannot stop an agent that opens its own pseudo-terminal, which no such check can.
 */

type ConfigStore = ReturnType<typeof createConfigStore>;

export interface ConnectAgentsDeps {
  config: Pick<ConfigStore, 'getEnvironment' | 'hasTeamDestination' | 'saveTeamDestination' | 'clear' | 'getAgentConnect' | 'setAgentConnect' | 'clearAgentConnect'>;
  /** Both stdin and stdout are terminals, so a person can answer. */
  interactive: boolean;
  /** Inside an agent align launched (ALIGN_WRAPPED): such a process is not the person, so it cannot do this. */
  wrapped: boolean;
  env: Record<string, string | undefined>;
  host: string;
  out(line: string): void;
  confirm(question: string): Promise<boolean>;
  /** One hidden line, or null when cancelled. Only called on a terminal. */
  secret(question: string): Promise<string | null>;
  now(): Date;
  /** A few letters that are new on every run, for the token's name. Default: random. */
  suffix?(): string;
}

export interface ConnectAgentsOptions {
  env: EnvName;
  /** The destination to save the agent token as. Default: `<env>-agent`. */
  name?: string;
  /** Only these agents, by name. */
  client?: string[];
  /** Approve the file changes shown, without a question per agent. The diffs still print first, and a terminal is still needed. */
  yes?: boolean;
  /** Show what would change and stop. */
  dryRun?: boolean;
  /** Print the entry for every supported agent, and stop. Reads and writes nothing. */
  print?: boolean;
}

const TOKEN_SHAPE = /^[\x21-\x7e]{8,512}$/;
const NAME_MAX = 100;

const refuse = (d: ConnectAgentsDeps, why: string): number => {
  d.out(`\nNothing was changed.\n  ${why}`);
  return 1;
};

function destinationFor(opts: { env: EnvName; name?: string }): string {
  return opts.name ?? `${opts.env}-agent`;
}

function pickClients(all: EditorTarget[], wanted: string[] | undefined): EditorTarget[] | string {
  if (!wanted || wanted.length === 0) return all;
  const lower = wanted.map((w) => w.toLowerCase());
  const unknown = lower.filter((w) => !all.some((t) => t.name.toLowerCase() === w));
  if (unknown.length > 0) return `No such agent here: ${unknown.map((u) => visible(u.slice(0, 40))).join(', ')}. Detected: ${all.map((t) => t.name).join(', ') || 'none'}.`;
  return all.filter((t) => lower.includes(t.name.toLowerCase()));
}

// A JSON string token is `"`, then non-quote non-backslash characters or backslash pairs, then `"`: an escaped quote inside a value does
// not end it early. A TOML key may be quoted too.
const STR = String.raw`"(?:[^"\\\n]|\\.)*"`;
const NAMED = String.raw`(?:token|secret|key|password|passwd|auth)`;
const SECRET_JSON = new RegExp(String.raw`("(?:[^"\\\n]|\\.)*${NAMED}(?:[^"\\\n]|\\.)*"\s*:\s*)${STR}`, 'gi');
// A TOML line `key = value`, the key bare or quoted. Whether the key is secret-named is decided in the replacer, so a quoted key counts.
const TOML_LINE = /^([+\- ]\s*)((?:[\w.-]|"[^"\n]*"|'[^'\n]*')+)(\s*=\s*).*$/gim;
const NAMED_KEY = new RegExp(NAMED, 'i');

/**
 * A diff is for a person to approve, and a config it reformats can hold other tools' keys. Escapes are made
 * visible (the "before" lines are the person's file, and an old hostile write could have put a cursor
 * movement in it), and the value of anything named like a secret is hidden: the structure is what is approved.
 */
function showDiff(diff: string): string {
  return visible(diff, { keepNewline: true })
    .replace(SECRET_JSON, '$1"***"')
    .replace(TOML_LINE, (line, lead: string, key: string, eq: string) => (NAMED_KEY.test(key) ? `${lead}${key}${eq}"***"` : line));
}

export async function runConnectAgents(d: ConnectAgentsDeps, opts: ConnectAgentsOptions): Promise<number> {
  // First: this writes user-wide config and stores a credential, so it is a person's act. An agent that
  // has been handed the command must not finish it. The read-only modes do nothing a person could regret.
  const readOnly = opts.print === true || opts.dryRun === true;
  if (d.wrapped && !readOnly) return refuse(d, 'align connect agents has to be run by you, in your own terminal, not from inside an agent.');
  if (!readOnly && !d.interactive) return refuse(d, 'align connect agents needs a terminal: both input and output must be a terminal, so a person answers. --dry-run and --print work without one.');
  if (opts.env === 'local') {
    return refuse(d, 'The local graph needs no credential. Connect agents to it with: align mcp --setup --env local');
  }
  const dest = destinationFor(opts);
  const bad = validateDestinationName(dest);
  if (bad) return refuse(d, `"${visible(dest.slice(0, 40))}" cannot be used as a destination name: ${bad}. Choose one with --name <name>.`);

  const envCfg = d.config.getEnvironment(opts.env);
  let gatewayUrl: string;
  try {
    gatewayUrl = assertTransport(envCfg.gatewayUrl);
  } catch (e) {
    return refuse(d, `The server address for ${opts.env} is not acceptable: ${e instanceof TransportError ? e.message : 'not a URL'}.`);
  }

  if (opts.print) {
    d.out(`Entries for every supported agent, pointing at the destination "${dest}". Nothing is read or written.\n`);
    for (const t of detectEditors(() => true)) d.out(`${manualBlock(t, previewClient(t, dest, { emptyBefore: true }), dest)}\n`);
    return 0;
  }

  const existing = d.config.getAgentConnect(dest);
  if (d.config.hasTeamDestination(dest) && !existing) {
    return refuse(d, `"${dest}" is already a destination you made another way (align join). Choose another name with --name <name>.`);
  }

  d.out(`Instance: ${gatewayUrl} (${opts.env})`);
  const picked = pickClients(detectEditors(), opts.client);
  if (typeof picked === 'string') return refuse(d, picked);
  if (picked.length === 0) {
    d.out('\nNo supported agent was found on this machine. Add the entry by hand:\n');
    for (const t of detectEditors(() => true)) d.out(`${manualBlock(t, previewClient(t, dest, { emptyBefore: true }), dest)}\n`);
    return 0;
  }

  // 1. Look and show. Nothing is written in this step.
  const todo: Array<{ target: EditorTarget; files: Array<{ path: string; before: string | null; after: string }> }> = [];
  const connected: string[] = [];
  const manual: string[] = [];
  for (const target of picked) {
    const preview = previewClient(target, dest);
    d.out(`\n${target.name}`);
    d.out(`  ${capabilityLine(target)}`);
    if (!preview.ok) {
      manual.push(target.name);
      d.out(`  Cannot change it: ${visible(preview.reason)}\n${manualBlock(target, previewClient(target, dest, { emptyBefore: true }), dest)}`);
      continue;
    }
    for (const file of preview.keptEditedHooks) d.out(`  ${file} holds an Align hook you edited. It is left as you wrote it.`);
    const changing = preview.files.filter((f) => f.changed && f.after !== null);
    if (changing.length === 0) {
      d.out('  Already connected: nothing to change.');
      connected.push(target.name);
      continue;
    }
    if (preview.replacesExisting) d.out('  This replaces the Align entry already in that file (shown as the - lines below). Undo removes the entry; it does not put the old one back.');
    for (const f of changing) d.out(`\n${showDiff(f.diff!)}`);
    todo.push({ target, files: changing.map((f) => ({ path: f.path, before: f.before, after: f.after! })) });
  }

  if (opts.dryRun) {
    d.out('\nNothing was written (--dry-run).');
    return 0;
  }
  if (todo.length === 0 && manual.length === 0 && existing === null) {
    d.out('\nNothing to write.');
    return 0;
  }

  // 2. Ask. A yes here is to the files listed, per agent.
  const approved: typeof todo = [];
  for (const item of todo) {
    const ok = opts.yes === true || (await d.confirm(`Write ${item.files.map((f) => f.path).join(' and ')} for ${item.target.name}?`));
    if (ok) approved.push(item);
    else d.out(`Left ${item.target.name} alone.`);
  }
  if (todo.length > 0 && approved.length === 0) {
    d.out('\nLeft every agent alone. Nothing was changed.');
    return 0;
  }
  // Only entries to add by hand: the destination they name still has to exist, so offer to make it.
  if (todo.length === 0 && manual.length > 0 && existing === null) {
    if (!(await d.confirm('Save the agent token now, so the entries above work once you add them?'))) return refuse(d, 'No agent was connected.');
  }

  // 3. The credential. Checked BEFORE any agent file is written.
  const cred = await ensureCredential(d, { dest, env: opts.env, ...(opts.name ? { name: opts.name } : {}), gatewayUrl, envCfg, existing: existing !== null });
  if (typeof cred === 'number') return cred;

  // 4. Write, each file only if it is still what was shown.
  const written: string[] = [];
  for (const { target, files } of approved) {
    const linked = files.find((f) => pathIsLinked(f.path));
    if (linked) {
      d.out(`${target.name}: ${linked.path} is, or sits inside, a symbolic link now, so it was left alone.`);
      continue;
    }
    const drifted = files.find((f) => readOrNull(f.path) !== f.before);
    if (drifted) {
      d.out(`${target.name}: ${drifted.path} changed since it was shown, so it was left alone. Run the command again.`);
      continue;
    }
    try {
      writeMcpConfig(target, dest);
    } catch (e) {
      d.out(`${target.name}: not written (${visible(String((e as Error).message).slice(0, 200))}).`);
      continue;
    }
    const mismatch = files.find((f) => readOrNull(f.path) !== f.after);
    if (mismatch) d.out(`${target.name}: written, but ${mismatch.path} does not match what was shown. Check it.`);
    else written.push(target.name);
  }

  // An idempotent re-run (nothing written, record already there) leaves the record, and its date, as it was.
  // A re-run that adds an agent keeps the token id the first run matched: this run did not look it up again.
  if (written.length > 0 || existing === null) {
    const keep = cred.tokenRef ?? (existing?.tokenId ? { tokenId: existing.tokenId, ...(existing.tokenName ? { tokenName: existing.tokenName } : {}) } : {});
    d.config.setAgentConnect(dest, {
      env: opts.env,
      gatewayUrl,
      clients: [...new Set([...(existing?.clients ?? []), ...written])],
      ...keep,
      connectedAt: d.now().toISOString(),
    });
  }

  d.out(`\nVerified: a read-only search with the agent token returned ${cred.visibleCount} decision${cred.visibleCount === 1 ? '' : 's'} visible to it (${cred.tenantName}).`);
  for (const name of [...connected, ...written]) d.out(`  ${name}: connected`);
  for (const name of manual) d.out(`  ${name}: NOT connected: add the entry shown above by hand`);
  if (written.length > 0) d.out(`Restart ${written.join(', ')} to pick it up.`);
  d.out(`Undo: align connect agents --undo${envPart(opts)}${opts.name ? ` --name ${opts.name}` : ''}`);
  return written.length === approved.length && manual.length === 0 ? 0 : 1;
}

interface Credential { visibleCount: number; tenantName: string; tokenRef?: { tokenId?: string; tokenName?: string } }

const WHY_UNCHECKED = {
  none: 'no agent token with that name is on your account',
  ambiguous: 'more than one agent token has that name',
  unavailable: 'your token list could not be read',
  nologin: 'you are not logged in, so Align cannot look it up',
} as const;

/** The agent token for this destination, saved only after it passed every check. A number is an exit code. */
async function ensureCredential(
  d: ConnectAgentsDeps,
  a: { dest: string; env: EnvName; name?: string; gatewayUrl: string; envCfg: ReturnType<ConnectAgentsDeps['config']['getEnvironment']>; existing: boolean },
): Promise<Credential | number> {
  // A server address that came from the shell (ALIGN_GATEWAY_URL) or an unfamiliar host is about to be sent the person's own
  // login, to check the token. Say so first. A destination saved by align join was confirmed then, and plain http is only loopback.
  const url = new URL(a.gatewayUrl);
  if (a.envCfg.kind !== 'team' && url.protocol === 'https:' && !isAlignHost(url.host)) {
    if (!(await d.confirm(`Connect your agents to ${describeHost(url.host).text}? Align sends your login to it to check the token, and it is not an align.tech address.`))) {
      return refuse(d, 'That server was not confirmed, so no request was sent to it.');
    }
  }

  const own = a.envCfg.authToken ? await verifyBounded(a.gatewayUrl, a.envCfg.authToken) : null;
  const ownIdentity = own !== null && typeof own !== 'string' ? { email: own.email, tenantId: own.tenantId } : null;

  // A destination from an earlier run is reused, and re-checked: a revoked token should say so now, not at the agent's first call.
  if (a.existing) {
    const savedEnv = d.config.getEnvironment(a.dest as EnvName);
    // A saved destination that names another server is not this one's token: it would be sent to the wrong place, and shown as verified.
    if (savedEnv.gatewayUrl.replace(/\/+$/, '') !== a.gatewayUrl) {
      return refuse(d, `"${a.dest}" is saved for ${visible(savedEnv.gatewayUrl)}, not ${a.gatewayUrl}. Run align connect agents --undo${envPart({ env: a.env })}${a.name ? ` --name ${a.name}` : ''}, then connect again.`);
    }
    const saved = savedEnv.authToken;
    if (saved) {
      const again = await checkAgentToken({ gatewayUrl: a.gatewayUrl, token: saved, own: ownIdentity });
      if (again.ok) return { visibleCount: again.visibleCount, tenantName: visible(again.identity.tenantName).slice(0, NAME_MAX) };
      return refuse(d, `The agent token saved for "${a.dest}" no longer works: ${again.reason} Run align connect agents --undo, then connect again.`);
    }
  }

  const tokenName = tokenNameFor(d.host, (d.suffix ?? (() => randomBytes(2).toString('hex')))());
  const fromEnv = d.env['ALIGN_AGENT_TOKEN'];
  let token = fromEnv && fromEnv.trim() !== '' ? fromEnv.trim() : null;
  // Someone who already holds the token (ALIGN_AGENT_TOKEN) does not need the steps to make one.
  if (token === null) {
    d.out(`\n${tokenInstructions({ appUrl: resolveAppUrl(a.envCfg), appUrlGuessed: !(a.envCfg.kind === 'team' && a.envCfg.appUrl), gatewayUrl: a.gatewayUrl, tokenName })}`);
    token = (await d.secret('Paste the agent token (it is not shown): '))?.trim() ?? null;
    if (token === null || token === '') return refuse(d, 'No token was entered.');
  }
  if (!TOKEN_SHAPE.test(token)) return refuse(d, 'That does not look like a token (printable characters, 8 to 512 of them).');

  const checked = await checkAgentToken({ gatewayUrl: a.gatewayUrl, token, own: ownIdentity });
  if (!checked.ok) return refuse(d, checked.reason);
  const tenantName = visible(checked.identity.tenantName).slice(0, NAME_MAX);

  // With no login of our own to compare against, the tenant cannot be checked here: a person says it is theirs.
  if (ownIdentity === null) {
    const q = `This token belongs to ${visible(checked.identity.email)} in "${tenantName}" (${visible(checked.identity.tenantId)}). Align could not check that against your own login. Is that right?`;
    if (!(await d.confirm(q))) return refuse(d, 'The tenant was not confirmed, so the token was not saved. Log in with align login first, and Align checks it for you.');
  }

  // What the token may do is read from the server by the name the person was asked to use. A name is not an identity, so this is
  // a check that can be unable to answer: then the person is asked, and what they say is all there is.
  let tokenRef: Credential['tokenRef'];
  let why: keyof typeof WHY_UNCHECKED | null = 'nologin';
  if (a.envCfg.authToken && typeof own !== 'string') {
    const found = await findOwnAgentToken({ gatewayUrl: a.gatewayUrl, ownToken: a.envCfg.authToken, name: tokenName });
    if (found.kind === 'found') {
      why = null;
      tokenRef = { tokenId: found.row.id, tokenName };
      const concern = capabilityConcern(found.row);
      if (concern) {
        d.out(`\nThis token is wider than reading only: ${concern}. Align needs only read.`);
        if (!(await d.confirm('Use it anyway?'))) return refuse(d, 'The token was not saved. Make a new one with only "Read decisions and run checks".');
      }
    } else {
      why = found.kind;
    }
  }
  if (why !== null) {
    d.out(`\nCould not check what this token may do: ${WHY_UNCHECKED[why]}. Settings, API tokens shows it.`);
    if (!(await d.confirm('Did you leave only "Read decisions and run checks" ticked when you made it?'))) return refuse(d, 'The token was not saved. Make a new one with only "Read decisions and run checks".');
  }

  d.config.saveTeamDestination(a.dest, {
    gatewayUrl: a.gatewayUrl,
    appUrl: resolveAppUrl(a.envCfg),
    authToken: token,
    tenantId: checked.identity.tenantId,
    orgNameClaimed: tenantName,
  }, d.now());
  return { visibleCount: checked.visibleCount, tenantName, ...(tokenRef ? { tokenRef } : {}) };
}

function readOrNull(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export interface UndoOptions {
  env: EnvName;
  name?: string;
  /** Revoke this token id on the server too. */
  revoke?: string;
  yes?: boolean;
}

type EntryState = 'ours' | 'foreign' | 'absent' | 'unreadable';

/** Does this entry run `align mcp --env <destination>`? Compared argument by argument, not as text. */
function runsDestination(entry: unknown, dest: string): boolean {
  if (typeof entry !== 'object' || entry === null) return false;
  return Object.values(entry).some((v) => Array.isArray(v) && v.some((arg, i) => arg === '--env' && v[i + 1] === dest));
}

/** What this agent's `align` entry is, as the file stands now. `unreadable` is a file that cannot be parsed, never "not ours". */
function entryState(target: EditorTarget, dest: string): EntryState {
  const raw = readOrNull(target.configPath);
  if (raw === null) return 'absent';
  try {
    const entry = target.format === 'codex'
      ? (parseToml(raw) as { mcp_servers?: Record<string, unknown> }).mcp_servers?.['align']
      : ((JSON.parse(raw) as Record<string, Record<string, unknown> | undefined>)[jsonTopKey(target.format)])?.['align'];
    if (entry === undefined) return 'absent';
    return runsDestination(entry, dest) ? 'ours' : 'foreign';
  } catch {
    return 'unreadable';
  }
}

const envPart = (o: { env: EnvName }): string => (o.env === 'prod' ? '' : ` --env ${o.env}`);

/** Take back exactly what `connect agents` did, for this destination. Safe to run twice. */
export async function runUndoAgents(d: ConnectAgentsDeps, opts: UndoOptions): Promise<number> {
  if (d.wrapped) return refuse(d, 'align connect agents --undo has to be run by you, in your own terminal, not from inside an agent.');
  if (!d.interactive) return refuse(d, 'align connect agents --undo needs a terminal: both input and output must be a terminal, so a person answers.');
  const dest = destinationFor(opts);
  const bad = validateDestinationName(dest);
  if (bad) return refuse(d, `"${visible(dest.slice(0, 40))}" cannot be used as a destination name: ${bad}.`);
  const record = d.config.getAgentConnect(dest);
  if (record === null) {
    // A person who declined the revoke on the first undo comes back with the id it printed: that still works.
    if (opts.revoke !== undefined) return revokeOnly(d, opts.env, opts.revoke, opts.yes === true);
    d.out(`Nothing to undo: "${dest}" was not made by align connect agents here (or it is already undone).`);
    return 0;
  }

  const all = detectEditors(() => true);
  let unfinished = 0;
  for (const name of record.clients) {
    const target = all.find((t) => t.name === name);
    if (!target) continue;
    const state = entryState(target, dest);
    try {
      if (state === 'unreadable') {
        unfinished++;
        d.out(`${name}: ${target.configPath} cannot be read as ${target.format === 'codex' ? 'TOML' : 'JSON'}, so its Align entry was not removed. Fix the file or delete the "align" entry by hand, then run this again.`);
      } else if (state === 'ours') {
        removeMcpConfig(target);
        // The remover's yes/no also counts a hook it took out, and leaves a Codex table whose marker line was deleted by hand. Look again.
        if (entryState(target, dest) === 'ours') {
          unfinished++;
          d.out(`${name}: its Align entry in ${target.configPath} is still there (it is not inside Align's markers, so it could not be removed safely). Delete the "align" entry by hand, then run this again.`);
        } else {
          d.out(`${name}: removed the Align entry${target.hooks ? ' and hook' : ''} from ${[target.configPath, target.hooks?.path].filter(Boolean).join(' and ')}`);
        }
      } else {
        d.out(state === 'foreign' ? `${name}: its Align entry no longer points at "${dest}", so it was left alone.` : `${name}: no Align entry to remove.`);
        // The hook is a separate file that names the destination too. It goes when it still names this one.
        if (target.hooks && (readOrNull(target.hooks.path) ?? '').includes(`--env ${dest}`) && removeUserHooks(target.hooks)) {
          d.out(`${name}: removed its Align hook from ${target.hooks.path}, which still named "${dest}".`);
        }
      }
    } catch (e) {
      unfinished++;
      d.out(`${name}: not changed (${visible(String((e as Error).message).slice(0, 200))}). Run this again once that is fixed.`);
    }
  }
  if (unfinished > 0) {
    d.out(`\nNot finished: ${unfinished} agent${unfinished === 1 ? '' : 's'} still point${unfinished === 1 ? 's' : ''} at "${dest}". The saved token and the record are kept so you can run this again.`);
    return 1;
  }

  // Held in memory past the delete, to check below that a revoke reached THIS token and not another that shares a name.
  let savedToken: string | null = null;
  try { savedToken = d.config.getEnvironment(dest as EnvName).authToken; } catch { savedToken = null; }
  d.config.clear(dest as EnvName);
  d.config.clearAgentConnect(dest);
  d.out(`Removed the saved agent token for "${dest}" from this machine.`);

  // The server still holds the token until it is revoked. The person's own login (never the agent's) does that.
  let ownToken: string | null = null;
  try {
    const ownEnv = d.config.getEnvironment(record.env as EnvName);
    // The login is sent only to the server this record was made for. An env that points somewhere else now (ALIGN_GATEWAY_URL) gets nothing.
    ownToken = ownEnv.gatewayUrl.replace(/\/+$/, '') === record.gatewayUrl ? ownEnv.authToken : null;
  } catch { ownToken = null; }
  const id = opts.revoke ?? record.tokenId;
  if (ownToken && id) {
    const label = record.tokenName && id === record.tokenId ? `"${visible(record.tokenName)}" (${id})` : id;
    if (opts.yes === true || await d.confirm(`Also revoke the agent token ${label} on ${record.gatewayUrl}?`)) {
      const r = await revokeOwnToken({ gatewayUrl: record.gatewayUrl, ownToken, id });
      d.out(r.ok ? `Revoked ${label} on ${record.gatewayUrl}.` : r.reason === 'not_found' ? `${label} is already gone from ${record.gatewayUrl}.` : `Could not revoke it (${r.reason}). Do it in Settings, API tokens.`);
      if (r.ok || r.reason === 'not_found') {
        // The row was matched by name. If the token that was on this machine still works, the row was a different token's.
        if (savedToken && typeof await verifyBounded(record.gatewayUrl, savedToken) !== 'string') {
          d.out(`The token that was saved on this machine still works, so that row was not it. Revoke it in Settings, API tokens${record.tokenName ? `: the one you made for this run, not "${visible(record.tokenName)}"` : ''}.`);
          return 1;
        }
      }
      return r.ok || r.reason === 'not_found' ? 0 : 1;
    }
  }
  d.out(`The token is still valid on ${record.gatewayUrl} until you revoke it: Settings, API tokens${record.tokenName ? `, the one named "${visible(record.tokenName)}"` : ''}${ownToken ? `, or: align connect agents --undo${envPart(opts)}${opts.name ? ` --name ${opts.name}` : ''} --revoke ${id ?? '<token id>'}` : ''}.`);
  return 0;
}

/** Revoke one token id with the person's own login, when no undo record is left to say which server. */
async function revokeOnly(d: ConnectAgentsDeps, env: EnvName, id: string, yes: boolean): Promise<number> {
  const cfg = d.config.getEnvironment(env);
  try { assertTransport(cfg.gatewayUrl); } catch (e) { return refuse(d, `The server address for ${env} is not acceptable: ${e instanceof TransportError ? e.message : 'not a URL'}.`); }
  if (!cfg.authToken) return refuse(d, `You are not logged in to ${env}, so there is no login to revoke with. Revoke it in Settings, API tokens.`);
  if (!yes && !(await d.confirm(`Revoke token ${id} on ${cfg.gatewayUrl}?`))) {
    d.out('Not revoked.');
    return 0;
  }
  const r = await revokeOwnToken({ gatewayUrl: cfg.gatewayUrl, ownToken: cfg.authToken, id });
  d.out(r.ok ? `Revoked ${id}.` : r.reason === 'not_found' ? `${id} is already gone.` : `Could not revoke it (${r.reason}). Do it in Settings, API tokens.`);
  return r.ok || r.reason === 'not_found' ? 0 : 1;
}
