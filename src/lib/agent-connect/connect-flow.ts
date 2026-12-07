import { readFileSync } from 'node:fs';
import type { createConfigStore, EnvName } from '../config.js';
import { validateDestinationName } from '../destination-name.js';
import { assertTransport, TransportError } from '../destination-trust.js';
import { resolveAppUrl } from '../env-resolver.js';
import { verifyToken } from '../join-flow.js';
import { detectEditors, type EditorTarget, removeMcpConfig, writeMcpConfig } from '../mcp-setup.js';
import { visible } from '../share/visible.js';
import { capabilityConcern, checkAgentToken, findOwnAgentToken, revokeOwnToken } from './agent-token.js';
import { capabilityLine, manualBlock, tokenInstructions, tokenNameFor } from './messages.js';
import { previewClient } from './preview.js';

/**
 * `align connect agents`: point the coding agents on this machine at an Align gateway, with a
 * token made for an agent, only after showing each file's diff and getting a yes.
 *
 * The order is the safety: look, show, ask, check the credential, and only then write. A refusal at
 * any step leaves every agent file exactly as it was. The person's own token is never copied into an
 * agent's config: the entry runs `align mcp --env <destination>`, and the destination holds the agent
 * token (this CLI's 0600 credential file), so no secret is ever in a file another program reads.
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
}

export interface ConnectAgentsOptions {
  env: EnvName;
  /** The destination to save the agent token as. Default: `<env>-agent`. */
  name?: string;
  /** Only these agents, by name. */
  client?: string[];
  /** Approve what is shown without asking, for a script. The diff is still printed first. */
  yes?: boolean;
  /** Show what would change and stop. */
  dryRun?: boolean;
  /** Print the entry for every supported agent, and stop. Reads and writes nothing. */
  print?: boolean;
}

const TOKEN_SHAPE = /^[\x21-\x7e]{8,512}$/;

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

export async function runConnectAgents(d: ConnectAgentsDeps, opts: ConnectAgentsOptions): Promise<number> {
  // First: this writes user-wide config and stores a credential, so it is a person's act. An agent that
  // has been handed the command must not finish it.
  if (d.wrapped) return refuse(d, 'align connect agents has to be run by you, in your own terminal, not from inside an agent.');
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
  for (const target of picked) {
    const preview = previewClient(target, dest);
    d.out(`\n${target.name}`);
    d.out(`  ${capabilityLine(target)}`);
    if (!preview.ok) {
      d.out(`  Cannot change it: ${preview.reason}\n${manualBlock(target, previewClient(target, dest, { emptyBefore: true }), dest)}`);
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
    for (const f of changing) d.out(`\n${f.diff}`);
    todo.push({ target, files: changing.map((f) => ({ path: f.path, before: f.before, after: f.after! })) });
  }

  if (opts.dryRun) {
    d.out('\nNothing was written (--dry-run).');
    return 0;
  }
  if (todo.length === 0 && existing === null) {
    d.out('\nNothing to write.');
    return 0;
  }

  // 2. Ask. A yes here is to the files listed, per agent.
  const approved: typeof todo = [];
  if (todo.length > 0) {
    if (!d.interactive && !opts.yes) {
      return refuse(d, "Changing an agent's user-wide config needs your yes and there is no terminal to ask in. Run it in a terminal, or pass --yes to approve exactly what is shown above.");
    }
    for (const item of todo) {
      const ok = opts.yes === true || (await d.confirm(`Write ${item.files.map((f) => f.path).join(' and ')} for ${item.target.name}?`));
      if (ok) approved.push(item);
      else d.out(`Left ${item.target.name} alone.`);
    }
    if (approved.length === 0) {
      d.out('\nLeft every agent alone. Nothing was changed.');
      return 0;
    }
  }

  // 3. The credential. Checked BEFORE any agent file is written.
  const cred = await ensureCredential(d, { opts, dest, gatewayUrl, envCfg, existing: existing !== null });
  if (typeof cred === 'number') return cred;

  // 4. Write, each file only if it is still what was shown.
  const written: string[] = [];
  for (const { target, files } of approved) {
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
  if (written.length > 0 || existing === null) {
    d.config.setAgentConnect(dest, {
      env: opts.env,
      gatewayUrl,
      clients: [...new Set([...(existing?.clients ?? []), ...written])],
      ...(cred.tokenRef ?? {}),
      connectedAt: d.now().toISOString(),
    });
  }

  d.out(`\nVerified: a read-only search with the agent token returned ${cred.visibleCount} decision${cred.visibleCount === 1 ? '' : 's'} visible to it (${visible(cred.tenantName)}).`);
  for (const name of [...connected, ...written]) d.out(`  ${name}: connected`);
  if (written.length > 0) d.out(`Restart ${written.join(', ')} to pick it up.`);
  d.out(`Undo: align connect agents --undo${opts.env === 'prod' ? '' : ` --env ${opts.env}`}${opts.name ? ` --name ${opts.name}` : ''}`);
  return written.length === approved.length ? 0 : 1;
}

const WHY_UNCHECKED = {
  none: 'no agent token with that name is on your account',
  ambiguous: 'more than one agent token has that name',
  unavailable: 'your token list could not be read',
} as const;

interface Credential { visibleCount: number; tenantName: string; tokenRef?: { tokenId?: string; tokenName?: string } }

/** The agent token for this destination, saved only after it passed every check. A number is an exit code. */
async function ensureCredential(
  d: ConnectAgentsDeps,
  a: { opts: ConnectAgentsOptions; dest: string; gatewayUrl: string; envCfg: ReturnType<ConnectAgentsDeps['config']['getEnvironment']>; existing: boolean },
): Promise<Credential | number> {
  const own = a.envCfg.authToken ? await verifyToken(a.gatewayUrl, a.envCfg.authToken) : null;
  const ownIdentity = own !== null && typeof own !== 'string' ? { email: own.email, tenantId: own.tenantId } : null;

  // A destination from an earlier run is reused, and re-checked: a revoked token should say so now, not at the agent's first call.
  if (a.existing) {
    const saved = d.config.getEnvironment(a.dest as EnvName).authToken;
    if (saved) {
      const again = await checkAgentToken({ gatewayUrl: a.gatewayUrl, token: saved, own: ownIdentity });
      if (again.ok) return { visibleCount: again.visibleCount, tenantName: again.identity.tenantName };
      return refuse(d, `The agent token saved for "${a.dest}" no longer works: ${again.reason} Run align connect agents --undo, then connect again.`);
    }
  }

  const tokenName = tokenNameFor(d.host);
  const fromEnv = d.env['ALIGN_AGENT_TOKEN'];
  let token = fromEnv && fromEnv.trim() !== '' ? fromEnv.trim() : null;
  // Someone who already holds the token (a script, ALIGN_AGENT_TOKEN) does not need the steps to make one.
  if (token === null) d.out(`\n${tokenInstructions({ appUrl: resolveAppUrl(a.envCfg), appUrlGuessed: !(a.envCfg.kind === 'team' && a.envCfg.appUrl), gatewayUrl: a.gatewayUrl, tokenName, canTypeIt: d.interactive })}`);
  if (token === null) {
    if (!d.interactive) return refuse(d, 'No agent token was given. Set ALIGN_AGENT_TOKEN, or run this in a terminal.');
    token = (await d.secret('Paste the agent token (it is not shown): '))?.trim() ?? null;
    if (token === null || token === '') return refuse(d, 'No token was entered.');
  }
  if (!TOKEN_SHAPE.test(token)) return refuse(d, 'That does not look like a token (printable characters, 8 to 512 of them).');

  const checked = await checkAgentToken({ gatewayUrl: a.gatewayUrl, token, own: ownIdentity });
  if (!checked.ok) return refuse(d, checked.reason);

  // With no login of our own to compare against, the tenant cannot be checked here: a person says it is theirs.
  if (ownIdentity === null) {
    const q = `This token belongs to ${visible(checked.identity.email)} in "${visible(checked.identity.tenantName)}" (${visible(checked.identity.tenantId)}). Align could not check that against your own login. Is that right?`;
    if (!d.interactive || !(await d.confirm(q))) return refuse(d, 'The tenant was not confirmed, so the token was not saved. Log in with align login first, and Align checks it for you.');
  }

  let tokenRef: Credential['tokenRef'];
  if (a.envCfg.authToken && typeof own !== 'string') {
    const found = await findOwnAgentToken({ gatewayUrl: a.gatewayUrl, ownToken: a.envCfg.authToken, name: tokenName });
    if (found.kind === 'found') {
      tokenRef = { tokenId: found.row.id, tokenName };
      const concern = capabilityConcern(found.row);
      if (concern) {
        d.out(`\nThis token is wider than reading only: ${concern}. Align needs only read.`);
        if (!d.interactive || !(await d.confirm('Use it anyway?'))) return refuse(d, 'The token was not saved. Make a new one with only "Read decisions and run checks".');
      }
    } else {
      d.out(`\nCould not check what this token may do: ${WHY_UNCHECKED[found.kind]}. Settings, API tokens shows it.`);
    }
  }

  d.config.saveTeamDestination(a.dest, {
    gatewayUrl: a.gatewayUrl,
    appUrl: resolveAppUrl(a.envCfg),
    authToken: token,
    tenantId: checked.identity.tenantId,
    orgNameClaimed: checked.identity.tenantName,
  }, d.now());
  return { visibleCount: checked.visibleCount, tenantName: checked.identity.tenantName, ...(tokenRef ? { tokenRef } : {}) };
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

/** Whether this agent's `align` entry is the one this command wrote: it runs `align mcp --env <destination>`. */
function entryIsOurs(target: EditorTarget, dest: string): boolean {
  const raw = readOrNull(target.configPath);
  if (raw === null) return false;
  if (target.format === 'codex') return raw.includes(`"${dest}"`);
  try {
    const servers = Object.values(JSON.parse(raw) as Record<string, unknown>).filter((v): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v));
    return servers.some((s) => 'align' in s && JSON.stringify(s['align']).includes(`"${dest}"`));
  } catch {
    return false;
  }
}

/** Take back exactly what `connect agents` did, for this destination. Safe to run twice. */
export async function runUndoAgents(d: ConnectAgentsDeps, opts: UndoOptions): Promise<number> {
  if (d.wrapped) return refuse(d, 'align connect agents --undo has to be run by you, in your own terminal, not from inside an agent.');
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
  for (const name of record.clients) {
    const target = all.find((t) => t.name === name);
    if (!target) continue;
    try {
      if (!entryIsOurs(target, dest)) d.out(`${name}: its Align entry no longer points at "${dest}", so it was left alone.`);
      else if (removeMcpConfig(target)) d.out(`${name}: removed the Align entry${target.hooks ? ' and hook' : ''} from ${[target.configPath, target.hooks?.path].filter(Boolean).join(' and ')}`);
      else d.out(`${name}: no Align entry to remove.`);
    } catch (e) {
      d.out(`${name}: not changed (${visible(String((e as Error).message).slice(0, 200))}).`);
    }
  }

  d.config.clear(dest as EnvName);
  d.config.clearAgentConnect(dest);
  d.out(`Removed the saved agent token for "${dest}" from this machine.`);

  // The server still holds the token until it is revoked. The person's own login (never the agent's) does that.
  let ownToken: string | null = null;
  try { ownToken = d.config.getEnvironment(record.env as EnvName).authToken; } catch { ownToken = null; }
  const id = opts.revoke ?? record.tokenId;
  if (ownToken && id) {
    const label = record.tokenName && id === record.tokenId ? `"${record.tokenName}" (${id})` : id;
    if (opts.yes === true || (d.interactive && await d.confirm(`Also revoke the agent token ${label} on ${record.gatewayUrl}?`))) {
      const r = await revokeOwnToken({ gatewayUrl: record.gatewayUrl, ownToken, id });
      d.out(r.ok ? `Revoked ${label} on ${record.gatewayUrl}.` : r.reason === 'not_found' ? `${label} is already gone from ${record.gatewayUrl}.` : `Could not revoke it (${r.reason}). Do it in Settings, API tokens.`);
      return 0;
    }
  }
  d.out(`The token is still valid on ${record.gatewayUrl} until you revoke it: Settings, API tokens${record.tokenName ? `, the one named "${record.tokenName}"` : ''}${ownToken ? `, or: align connect agents --undo${envPart(opts)} --revoke ${id ?? '<token id>'}` : ''}.`);
  return 0;
}

const envPart = (o: { env: EnvName }): string => (o.env === 'prod' ? '' : ` --env ${o.env}`);

/** Revoke one token id with the person's own login, when no undo record is left to say which server. */
async function revokeOnly(d: ConnectAgentsDeps, env: EnvName, id: string, yes: boolean): Promise<number> {
  const cfg = d.config.getEnvironment(env);
  if (!cfg.authToken) return refuse(d, `You are not logged in to ${env}, so there is no login to revoke with. Revoke it in Settings, API tokens.`);
  if (!yes && !(d.interactive && await d.confirm(`Revoke token ${id} on ${cfg.gatewayUrl}?`))) {
    d.out('Not revoked.');
    return 0;
  }
  const r = await revokeOwnToken({ gatewayUrl: cfg.gatewayUrl, ownToken: cfg.authToken, id });
  d.out(r.ok ? `Revoked ${id}.` : r.reason === 'not_found' ? `${id} is already gone.` : `Could not revoke it (${r.reason}). Do it in Settings, API tokens.`);
  return r.ok || r.reason === 'not_found' ? 0 : 1;
}
