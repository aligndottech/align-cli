import { stripBom } from '../bom.js';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse as parseToml } from 'smol-toml';
import type { createConfigStore, EnvName } from '../config.js';
import { validateDestinationName } from '../destination-name.js';
import { assertTransport, describeHost, isAlignHost, TransportError } from '../destination-trust.js';
import { resolveAppUrl } from '../env-resolver.js';
import { claudeBlockedByProjectFile, claudeWindowsStep } from '../claude-windows.js';
import { detectEditors, type EditorTarget, jsonTopKey, removeMcpConfig, writeMcpConfig } from '../mcp-setup.js';
import { visible } from '../share/visible.js';
import { removeUserHooks } from '../user-hooks.js';
import type { AgentConnectRecord } from '../config.js';
import { agentDestinationChange, tokenFingerprint } from './agent-destination.js';
import { capabilityConcern, checkAgentToken, findOwnAgentToken, revokeOwnToken, verifyBounded } from './agent-token.js';
import { AGENT_TOKEN_DEFAULT_DAYS, expiryProblem, type HandoffRequest, type HandoffResult } from './agent-handoff.js';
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
  config: Pick<ConfigStore, 'getEnvironment' | 'getHeldEnvironment' | 'hasTeamDestination' | 'saveTeamDestination' | 'clear' | 'getAgentConnect' | 'setAgentConnect' | 'clearAgentConnect'>;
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
  /** How long the server gets to answer the checks. Default 15 s. */
  deadlineMs?: number;
  /** A few letters that are new on every run, for the token's name. Default: random. */
  suffix?(): string;
  /** Makes the agent token through the browser. Absent, or --paste, and the person makes it by hand and pastes it. */
  handoff?(a: HandoffRequest): Promise<HandoffResult | { error: string }>;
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
  /** Days the agent token lives, 1 to 90 (default 30). Used by the browser handoff only. */
  days?: number;
  /** Skip the browser handoff: make the token by hand in Settings and paste it. */
  paste?: boolean;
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
    for (const t of detectEditors(() => true)) d.out(`${manualBlock(t, previewClient(t, dest, { emptyBefore: true }), dest, setupCommand(opts))}\n`);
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
    for (const t of detectEditors(() => true)) d.out(`${manualBlock(t, previewClient(t, dest, { emptyBefore: true }), dest, setupCommand(opts))}\n`);
    if (opts.dryRun) return 0;
    if (existing !== null) {
      // The destination exists already, so nothing is saved. But a record from before fingerprints is refused by align mcp until connect
      // has re-checked the saved token with the server and written the fingerprint, and this is the path a machine with no detected agent
      // takes: it must not return before that (a person's token under the name is refused here too).
      const again = await ensureCredential(d, { dest, env: opts.env, ...(opts.name ? { name: opts.name } : {}), ...(opts.days !== undefined ? { days: opts.days } : {}), ...(opts.paste ? { paste: true } : {}), gatewayUrl, envCfg, existing: true });
      if (typeof again === 'number') return again;
      if (existing.tokenSha256 !== again.tokenSha256) d.config.setAgentConnect(dest, { ...existing, tokenSha256: again.tokenSha256 });
      return 0;
    }
    if (!(await d.confirm('Save the agent token now, so those entries work once you add them?'))) return 0;
    const made = await ensureCredential(d, { dest, env: opts.env, ...(opts.name ? { name: opts.name } : {}), ...(opts.days !== undefined ? { days: opts.days } : {}), ...(opts.paste ? { paste: true } : {}), gatewayUrl, envCfg, existing: false });
    return typeof made === 'number' ? made : 0;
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
      d.out(`  Cannot change it: ${visible(preview.reason)}\n${manualBlock(target, previewClient(target, dest, { emptyBefore: true }), dest, setupCommand(opts))}`);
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
  if (todo.length === 0 && existing === null) {
    const what = manual.length > 0 ? 'so the entries above work once you add them' : 'so the agents that already carry the entry work';
    if (!(await d.confirm(`Save the agent token now, ${what}?`))) return refuse(d, 'No agent was connected.');
  }

  // 3. The credential. Checked BEFORE any agent file is written.
  const cred = await ensureCredential(d, { dest, env: opts.env, ...(opts.name ? { name: opts.name } : {}), ...(opts.days !== undefined ? { days: opts.days } : {}), ...(opts.paste ? { paste: true } : {}), gatewayUrl, envCfg, existing: existing !== null });
  if (typeof cred === 'number') return cred;

  // The record exists BEFORE the first agent file is written: a login guard and an undo that start from a file already pointing at
  // the destination must find it, even if this process stops half way. Replaced below with the final list.
  const keepRef = cred.fresh ? (cred.tokenRef ?? {}) : (cred.tokenRef ?? (existing?.tokenId ? { tokenId: existing.tokenId, ...(existing.tokenName ? { tokenName: existing.tokenName } : {}) } : {}));
  const record = (clients: string[], paths: NonNullable<AgentConnectRecord['paths']>) => d.config.setAgentConnect(dest, {
    env: opts.env,
    gatewayUrl,
    clients,
    ...keepRef,
    tokenSha256: cred.tokenSha256,
    paths,
    connectedAt: (existing && !cred.fresh && clients.length === existing.clients.length ? existing.connectedAt : d.now().toISOString()),
  });
  const pathsOf = (t: EditorTarget): { config: string; hooks?: string } => ({ config: t.configPath, ...(t.hooks ? { hooks: t.hooks.path } : {}) });
  const knownPaths: NonNullable<AgentConnectRecord['paths']> = { ...(existing?.paths ?? {}) };
  if (existing === null || cred.fresh) record(existing?.clients ?? [], knownPaths);

  // 4. Write, each file only if it is still what was shown.
  const written: string[] = [];
  const partial: string[] = [];
  for (const { target, files } of approved) {
    const linked = files.find((f) => pathIsLinked(f.path));
    if (linked) {
      d.out(`${target.name}: ${linked.path} is, or sits inside, a symbolic link now, so it was left alone.`);
      continue;
    }
    const drifted = files.find((f) => !holds(f.path, f.before));
    if (drifted) {
      d.out(`${target.name}: ${drifted.path} changed since it was shown, so it was left alone. Run the command again.`);
      continue;
    }
    try {
      writeMcpConfig(target, dest);
    } catch (e) {
      d.out(`${target.name}: not written (${visible(String((e as Error).message).slice(0, 200))}).`);
      // The MCP file is written before the hook file. If only the first landed, the agent already points at this destination, so undo must know.
      if (entryState(target, dest) === 'ours') {
        partial.push(target.name);
        knownPaths[target.name] = pathsOf(target);
        d.out(`${target.name}: its MCP entry was written and its hook was not. Undo takes the entry back out.`);
      }
      continue;
    }
    const mismatch = files.find((f) => !holds(f.path, f.after));
    if (mismatch) d.out(`${target.name}: written, but ${mismatch.path} does not match what was shown. Check it.`);
    else { written.push(target.name); knownPaths[target.name] = pathsOf(target); }
  }

  // An idempotent re-run (nothing written, record already there) leaves the record, and its date, as it was.
  if (written.length > 0 || partial.length > 0 || existing === null || cred.fresh || existing.tokenSha256 !== cred.tokenSha256) {
    record([...new Set([...(existing?.clients ?? []), ...written, ...partial])], knownPaths);
  }

  d.out(`\nVerified: a read-only search with the agent token returned ${cred.visibleCount} decision${cred.visibleCount === 1 ? '' : 's'} visible to it (${cred.tenantName}).`);
  for (const name of [...connected, ...written]) {
    // On Windows this folder's .mcp.json can outrank the entry just written, and Claude Code cannot start it (#764).
    if (name === 'Claude Code' && claudeBlockedByProjectFile()) d.out(`  ${name}: added to your user config. ${claudeWindowsStep(dest as EnvName)}`);
    else d.out(`  ${name}: connected`);
  }
  for (const name of manual) d.out(`  ${name}: NOT connected: add the entry shown above by hand`);
  if (written.length > 0) d.out(`Restart ${written.join(', ')} to pick it up.`);
  d.out(`Undo: align connect agents --undo${envPart(opts)}${opts.name ? ` --name ${opts.name}` : ''}`);
  return written.length === approved.length && manual.length === 0 ? 0 : 1;
}

/** The command that makes the destination a printed entry names, with the same env and name this run was given. */
function setupCommand(o: { env: EnvName; name?: string }): string {
  return `align connect agents --env ${o.env}${o.name ? ` --name ${o.name}` : ''}`;
}

interface Credential { /** A token saved by this run, not one reused from an earlier run. */ fresh?: boolean; /** Fingerprint of the agent token the destination holds, for the record. */ tokenSha256: string; visibleCount: number; tenantName: string; tokenRef?: { tokenId?: string; tokenName?: string } }

const WHY_UNCHECKED = {
  none: 'no agent token with that name is on your account',
  ambiguous: 'more than one agent token has that name',
  unavailable: 'your token list could not be read',
  nologin: 'you are not logged in, so Align cannot look it up',
} as const;

/** The agent token for this destination, saved only after it passed every check. A number is an exit code. */
async function ensureCredential(
  d: ConnectAgentsDeps,
  a: { dest: string; env: EnvName; name?: string; gatewayUrl: string; envCfg: ReturnType<ConnectAgentsDeps['config']['getEnvironment']>; existing: boolean; days?: number; paste?: boolean },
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
    const savedEnv = d.config.getHeldEnvironment(a.dest as EnvName);
    // A saved destination that names another server is not this one's token: it would be sent to the wrong place, and shown as verified.
    if (savedEnv.gatewayUrl.replace(/\/+$/, '') !== a.gatewayUrl) {
      return refuse(d, `"${a.dest}" is saved for ${visible(savedEnv.gatewayUrl)}, not ${a.gatewayUrl}. Run align connect agents --undo${envPart({ env: a.env })}${a.name ? ` --name ${a.name}` : ''}, then connect again.`);
    }
    // The record vouches for one token and one gateway. If the file now says otherwise (a hand edit), the held token is not sent anywhere:
    // checking it here would hand it to whichever server the edit named, and re-fingerprint it as the agent's.
    const changed = agentDestinationChange(d.config, a.dest, savedEnv);
    if (changed !== null) {
      return refuse(d, `"${a.dest}" no longer holds ${changed === 'gateway' ? 'the gateway' : 'the token'} that align connect agents saved, so nothing was sent. Run align connect agents --undo${envPart({ env: a.env })}${a.name ? ` --name ${a.name}` : ''}, then connect again.`);
    }
    const saved = savedEnv.authToken;
    if (saved) {
      const again = await checkAgentToken({ gatewayUrl: a.gatewayUrl, token: saved, own: ownIdentity });
      if (again.ok) return { tokenSha256: tokenFingerprint(saved), visibleCount: again.visibleCount, tenantName: visible(again.identity.tenantName).slice(0, NAME_MAX) };
      return refuse(d, `The agent token saved for "${a.dest}" no longer works: ${again.reason} Run align connect agents --undo, then connect again.`);
    }
  }

  const tokenName = tokenNameFor(d.host, (d.suffix ?? (() => randomBytes(2).toString('hex')))());
  const fromEnv = d.env['ALIGN_AGENT_TOKEN'];
  let token = fromEnv && fromEnv.trim() !== '' ? fromEnv.trim() : null;
  // Someone who already holds the token (ALIGN_AGENT_TOKEN) does not need the steps to make one.
  // A token the browser made exists on the server before any check here runs, so every refusal after that revokes it (with the
  // person's own login, by the id the page sent) or names it for the person to revoke. Never a live token left behind in silence.
  let fromBrowser: HandoffResult | null = null;
  const refuseMade = async (why: string): Promise<number> => {
    let tail = `Revoke "${tokenName}" in Settings, API tokens.`;
    if (fromBrowser?.tokenId && a.envCfg.authToken) {
      const r = await revokeOwnToken({ gatewayUrl: a.gatewayUrl, ownToken: a.envCfg.authToken, id: fromBrowser.tokenId });
      tail = r.ok ? 'The token the browser made was revoked.' : `It could not be revoked (${r.reason}). Revoke "${tokenName}" in Settings, API tokens.`;
    }
    return refuse(d, `${why} ${tail}`);
  };
  // The browser makes the token, with an expiry. Any failure falls back to the by-hand steps below, never to a silent skip.
  if (token === null && d.handoff && a.paste !== true) {
    const days = a.days ?? AGENT_TOKEN_DEFAULT_DAYS;
    d.out(`\nAlign will open your browser so you can confirm a read-only agent token that expires in ${days} days.`);
    const got = await d.handoff({ env: a.envCfg, name: tokenName, days, say: (l) => d.out(l) });
    if ('error' in got) {
      d.out(`\nThe browser step did not finish: ${got.error}. Falling back to making the token by hand.`);
    } else {
      const bad = expiryProblem(got.expiresAt, days, d.now());
      fromBrowser = got;
      if (bad !== null) return refuseMade(`${bad} The token was not saved.`);
      token = got.token;
    }
  }
  if (token === null) {
    d.out(`\n${tokenInstructions({ appUrl: resolveAppUrl(a.envCfg), appUrlGuessed: !(a.envCfg.kind === 'team' && a.envCfg.appUrl), gatewayUrl: a.gatewayUrl, tokenName })}`);
    token = (await d.secret('Paste the agent token (it is not shown): '))?.trim() ?? null;
    if (token === null || token === '') return refuse(d, 'No token was entered.');
  }
  if (!TOKEN_SHAPE.test(token)) {
    const why = 'That does not look like a token (printable characters, 8 to 512 of them).';
    return fromBrowser !== null ? refuseMade(why) : refuse(d, why);
  }

  const checked = await checkAgentToken({ gatewayUrl: a.gatewayUrl, token, own: ownIdentity });
  if (!checked.ok) return fromBrowser !== null ? refuseMade(checked.reason) : refuse(d, checked.reason);
  const tenantName = visible(checked.identity.tenantName).slice(0, NAME_MAX);

  // With no login of our own to compare against, the tenant cannot be checked here: a person says it is theirs.
  if (ownIdentity === null) {
    const q = `This token belongs to ${visible(checked.identity.email)} in "${tenantName}" (${visible(checked.identity.tenantId)}). Align could not check that against your own login. Is that right?`;
    if (!(await d.confirm(q))) {
      const why = 'The tenant was not confirmed, so the token was not saved. Log in with align login first, and Align checks it for you.';
      return fromBrowser !== null ? refuseMade(why) : refuse(d, why);
    }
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
      // The server's own row, not the page's word: the expiry the browser step reported is checked against it.
      if (fromBrowser !== null) {
        const rowBad = expiryProblem(found.row.expires_at, a.days ?? AGENT_TOKEN_DEFAULT_DAYS, d.now());
        if (rowBad !== null) return refuseMade(`The server's own record of the token disagrees with the browser step: ${rowBad} The token was not saved.`);
      }
      const concern = capabilityConcern(found.row);
      if (concern) {
        d.out(`\nThis token is wider than reading only: ${concern}. Align needs only read.`);
        if (!(await d.confirm('Use it anyway?'))) {
          const why2 = 'The token was not saved. Make a new one with only "Read decisions and run checks".';
          return fromBrowser !== null ? refuseMade(why2) : refuse(d, why2);
        }
      }
    } else {
      why = found.kind;
    }
  }
  if (why !== null && fromBrowser !== null) {
    // The page asked for read only, but this process did not see the token's capabilities. Say so, and let the person decide.
    if (fromBrowser.tokenId !== null) tokenRef = { tokenId: fromBrowser.tokenId, tokenName };
    d.out(`\nCould not check what this token may do: ${WHY_UNCHECKED[why]}. The browser page asked for read only.`);
    if (!(await d.confirm('Keep the token anyway?'))) return refuseMade('The token was not saved.');
  } else if (why !== null) {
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
  return { fresh: true, tokenSha256: tokenFingerprint(token), visibleCount: checked.visibleCount, tenantName, ...(tokenRef ? { tokenRef } : {}) };
}

/** Does the file hold exactly this text (null: not there)? A file that cannot be read holds nothing we can vouch for. */
function holds(file: string, want: string | null): boolean {
  try { return readOrNull(file) === want; } catch { return false; }
}

/** null only for a file that is not there. Any other failure (permissions, a directory) throws, so it is never read as "absent". */
function readOrNull(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as { code?: string }).code === 'ENOENT') return null;
    throw e;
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

/**
 * Does this entry run `align mcp --env <destination>`? The argument list must END with exactly those three, so a different program that
 * merely takes `--env <destination>` somewhere is not ours. The command may be `align` or the Windows `cmd /c align` wrapper.
 */
function runsDestination(entry: unknown, dest: string): boolean {
  if (typeof entry !== 'object' || entry === null) return false;
  const e = entry as Record<string, unknown>;
  const argv: unknown[] = Array.isArray(e['command']) ? (e['command'] as unknown[]) : [e['command'], ...(Array.isArray(e['args']) ? (e['args'] as unknown[]) : [])];
  const n = argv.length;
  if (n < 4 || argv[n - 3] !== 'mcp' || argv[n - 2] !== '--env' || argv[n - 1] !== dest) return false;
  return argv.slice(0, n - 3).some((x) => x === 'align');
}

/** What this agent's `align` entry is, as the file stands now. `unreadable` is a file that cannot be parsed, never "not ours". */
function entryState(target: EditorTarget, dest: string): EntryState {
  try {
    const raw = readOrNull(target.configPath);
    if (raw === null) return 'absent';
    const entry = target.format === 'codex'
      ? (parseToml(raw) as { mcp_servers?: Record<string, unknown> }).mcp_servers?.['align']
      : ((JSON.parse(stripBom(raw)) as Record<string, Record<string, unknown> | undefined>)[jsonTopKey(target.format)])?.['align'];
    if (entry === undefined) return 'absent';
    return runsDestination(entry, dest) ? 'ours' : 'foreign';
  } catch {
    return 'unreadable';
  }
}

// Always names the env: a person whose default env is another one would otherwise undo the wrong destination.
/**
 * May the hook file be taken out for this destination? Every Align hook command in it must name exactly this destination. A hook the person
 * re-pointed (`prod-agent-extra`) or a destination shared with another connection keeps the file as it is. null: no Align hook there.
 */
function hooksOnlyForDest(file: string, dest: string): boolean | null {
  const text = readOrNull(file);
  if (text === null) return null;
  const cmds = [...text.matchAll(/align check --advisory --format \w+(?: --env ([^\s"]+))?/g)];
  if (cmds.length === 0) return null;
  return cmds.every((m) => m[1] === dest);
}

// o.env can come from a record in a hand-editable file: only a builtin or a valid destination name is printed.
const envPart = (o: { env: EnvName | string }): string => (['local', 'preview', 'prod'].includes(o.env) || validateDestinationName(o.env) === null ? ` --env ${o.env}` : '');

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
    const base = all.find((t) => t.name === name);
    if (!base) continue;
    // The paths written at connect time win over today's: an XDG variable or a moved home must not send undo to a different file.
    const saved = record.paths?.[name];
    const target: EditorTarget = saved
      ? { ...base, configPath: saved.config, ...(base.hooks ? { hooks: { ...base.hooks, path: saved.hooks ?? base.hooks.path } } : {}) }
      : base;
    try {
      const state = entryState(target, dest);
      const hookState = target.hooks ? hooksOnlyForDest(target.hooks.path, dest) : null;
      if (state === 'unreadable') {
        unfinished++;
        d.out(`${name}: ${target.configPath} cannot be read as ${target.format === 'codex' ? 'TOML' : 'JSON'}, so its Align entry was not removed. Fix the file or delete the "align" entry by hand, then run this again.`);
      } else if (state === 'ours') {
        // The shared remover takes a whole Align hook group out whatever it names. Only let it if every Align hook here names this destination.
        const { hooks: _drop, ...noHooks } = target;
        const withHook: EditorTarget = target.hooks && hookState === false ? noHooks : target;
        removeMcpConfig(withHook);
        // The remover's yes/no also counts a hook it took out, and leaves a Codex table whose marker line was deleted by hand. Look again.
        if (entryState(target, dest) === 'ours') {
          unfinished++;
          d.out(`${name}: its Align entry in ${target.configPath} is still there (it is not inside Align's markers, so it could not be removed safely). Delete the "align" entry by hand, then run this again.`);
        } else {
          d.out(`${name}: removed the Align entry${withHook.hooks ? ' and hook' : ''} from ${[target.configPath, withHook.hooks?.path].filter(Boolean).join(' and ')}`);
          if (target.hooks && hookState === false) d.out(`${name}: ${target.hooks.path} was left as it is: it holds an Align hook that names another destination.`);
        }
      } else {
        d.out(state === 'foreign' ? `${name}: its Align entry no longer points at "${dest}", so it was left alone.` : `${name}: no Align entry to remove.`);
        // The hook is a separate file that names the destination too. It goes only when every Align hook in it names this one.
        if (target.hooks && hookState === true && removeUserHooks(target.hooks)) {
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

  const heldNow = (() => { try { return d.config.getHeldEnvironment(dest as EnvName); } catch { return null; } })();
  // The destination was made for an agent token. If it holds another token now (align join --replace, a hand edit), that token is
  // somebody's own login: it is never cleared or probed here. The agent wiring is already out, so only the record goes, and the
  // name is the person's again.
  const change = agentDestinationChange(d.config, dest, { authToken: heldNow?.authToken, gatewayUrl: heldNow?.gatewayUrl });
  if (change !== null) {
    // The wiring is out, but an agent entry undo did not know about (one added by hand, or an agent connect left alone) may still name
    // this destination. The record is what makes align mcp refuse the name, so it stays until the person has dealt with the token.
    d.config.setAgentConnect(dest, { ...record, clients: [] });
    d.out(`\n"${dest}" ${change === 'gateway' ? 'now points at a different gateway from the one connect agents saved, so its token was left' : 'holds a different token from the one connect agents saved, so it was left'} as it is on this machine. Delete or rename that destination in your Align config file yourself, then run this again: the record stays so that no agent can start on that token meanwhile. The agent token itself is still valid on ${visible(record.gatewayUrl)} until you revoke it: Settings, API tokens${record.tokenName ? `, the one named "${visible(record.tokenName)}"` : ''}.`);
    return 1;
  }
  const savedToken = heldNow?.authToken ?? null;
  const clearLocal = () => {
    d.config.clear(dest as EnvName);
    d.config.clearAgentConnect(dest);
    d.out(`Removed the saved agent token for "${dest}" from this machine.`);
  };

  // The server still holds the token until it is revoked. The person's own login (never the agent's) does that.
  let ownToken: string | null = null;
  try {
    const ownEnv = d.config.getEnvironment(record.env as EnvName);
    // The login is sent only to the server this record was made for. An env that points somewhere else now (ALIGN_GATEWAY_URL) gets nothing.
    ownToken = ownEnv.gatewayUrl.replace(/\/+$/, '') === record.gatewayUrl ? ownEnv.authToken : null;
  } catch { ownToken = null; }
  const id = opts.revoke ?? record.tokenId;
  const undoCmd = `align connect agents --undo${envPart(record)}${opts.name ? ` --name ${opts.name}` : ''}`;
  if (ownToken && id) {
    const label = record.tokenName && id === record.tokenId ? `"${visible(record.tokenName)}" (${id})` : id;
    if (opts.yes === true || await d.confirm(`Also revoke the agent token ${label} on ${record.gatewayUrl}?`)) {
      const r = await revokeOwnToken({ gatewayUrl: record.gatewayUrl, ownToken, id });
      d.out(r.ok ? `Revoked ${label} on ${record.gatewayUrl}.` : r.reason === 'not_found' ? `${label} is already gone from ${record.gatewayUrl}.` : `Could not revoke it (${r.reason}). Do it in Settings, API tokens.`);
      if (!r.ok && r.reason !== 'not_found') {
        d.out(`The saved token is kept on this machine. Run this again, or revoke it in Settings, API tokens.`);
        return 1;
      }
      // The row was matched by name, which is not an identity. Ask the server whether the token that is saved here still works BEFORE it is
      // dropped locally: if it does, or the answer is unknown, the row was another token's and this machine still holds the live one.
      if (savedToken) {
        const probe = await verifyBounded(record.gatewayUrl, savedToken, d.deadlineMs);
        if (typeof probe !== 'string') {
          d.out(`The token saved on this machine still works, so that row was not it. It is kept here so you can retry. Revoke it in Settings, API tokens${record.tokenName ? `: the one you made for this run, not "${visible(record.tokenName)}"` : ''}.`);
          return 1;
        }
        if (/did not answer|Cannot reach/i.test(probe)) {
          d.out(`Could not tell whether the saved token still works (${visible(probe.slice(0, 120))}). It is kept here: run ${undoCmd} again to check, or revoke it in Settings, API tokens.`);
          return 1;
        }
      }
      clearLocal();
      return 0;
    }
  }
  clearLocal();
  d.out(`The token is still valid on ${record.gatewayUrl} until you revoke it: Settings, API tokens${record.tokenName ? `, the one named "${visible(record.tokenName)}"` : ''}${ownToken ? `, or: ${undoCmd} --revoke ${id ?? '<token id>'}` : ''}.`);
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
