import { createHash } from 'node:crypto';
import type { AgentConnectRecord } from '../config.js';
import { validateDestinationName } from '../destination-name.js';

/**
 * A destination `align connect agents` made holds an AGENT token, and every agent wired to it runs on that token.
 * The kind check happens once, at connect time, so what keeps a person's own token out afterwards is a fingerprint
 * of the token connect saved. Later code compares what the destination holds now against it.
 *
 * SHA-256 of a long random token is not a way back to the token, and the record sits in the same 0600 file as
 * the token itself.
 */
export function tokenFingerprint(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

type Records = { getAgentConnect(name: string): AgentConnectRecord | null };

const BUILTIN_ENVS = ['local', 'preview', 'prod'];
const trimSlash = (u: string): string => u.replace(/\/+$/, '');

/**
 * `record.env` comes from a config file a person can edit, and these refusals are meant to be pasted into a shell. A value that is
 * neither a builtin nor a valid destination name is left out of the command rather than printed, so the text stays safe to paste
 * and still says what to do.
 */
export function agentsCommand(record: AgentConnectRecord, name: string, undo: boolean): string {
  const safeEnv = BUILTIN_ENVS.includes(record.env) || validateDestinationName(record.env) === null;
  const verb = `align connect agents${undo ? ' --undo' : ''}`;
  if (!safeEnv) return `${verb} (add --env and --name for this destination)`;
  return `${verb} --env ${record.env}${name === `${record.env}-agent` ? '' : ` --name ${name}`}`;
}

/**
 * Does this destination hold something other than what connect saved? Two things are vouched for: the token (by fingerprint) and the
 * gateway it goes to (by URL). A hand edit of `gatewayUrl` would send the agent token to another host, and the URL is on every record,
 * including ones from before fingerprints existed.
 *
 * A record with no fingerprint cannot say anything about the token: that is the one place this check cannot see, and the next
 * `align connect agents` run on the name re-checks the saved token and writes the fingerprint. A destination with no token at all
 * is not swapped either: nothing is there to leak. (A named destination ignores ALIGN_TOKEN, so the shell cannot put a token there.)
 */
export function agentDestinationChange(config: Records, name: string, held: { authToken?: string | null; gatewayUrl?: string | null }): 'token' | 'gateway' | null {
  const record = config.getAgentConnect(name);
  if (record === null || !held.authToken) return null;
  if (record.tokenSha256 !== undefined && tokenFingerprint(held.authToken) !== record.tokenSha256) return 'token';
  if (held.gatewayUrl && trimSlash(held.gatewayUrl) !== trimSlash(record.gatewayUrl)) return 'gateway';
  return null;
}

export function agentTokenSwapped(config: Records, name: string, heldToken: string | null | undefined, heldGatewayUrl?: string | null): boolean {
  return agentDestinationChange(config, name, { authToken: heldToken, gatewayUrl: heldGatewayUrl }) !== null;
}

/** Why `align join` will not use this name, or null. Any agent record refuses, replace or not. */
export function joinRefusalForAgentName(config: Records, name: string): string | null {
  const record = config.getAgentConnect(name);
  if (record === null) return null;
  return `"${name}" holds the agent token that align connect agents saved. Joining under that name would put your own token there, and every agent wired to it would then act as you. Run: ${agentsCommand(record, name, true)}, or choose another name with --name <name>.`;
}

/** Why a login, a token save or a logout will not touch this name, or null. The one text for `align login`, setup's inline login and `align logout`. */
export function loginRefusalForAgentName(config: Records, name: string, action: 'login' | 'logout' = 'login'): string | null {
  const record = config.getAgentConnect(name);
  if (record === null) return null;
  const what = action === 'login'
    ? 'A login would replace it with yours, and every agent wired to it would then act as you.'
    : 'Logging out would leave every agent wired to it with no token.';
  return `"${name}" holds the agent token that align connect agents saved. ${what} Nothing was changed. Run: ${agentsCommand(record, name, true)}`;
}

/** Why `align mcp` will not start on this destination, or null. */
export function mcpRefusalForSwappedToken(config: Records, name: string, heldToken: string | null | undefined, heldGatewayUrl?: string | null): string | null {
  const record = config.getAgentConnect(name);
  if (record === null || !heldToken) return null;
  // No fingerprint means a record from before they were kept: it cannot say whether this is the agent token, so the agents are not
  // started on it. Connecting again checks the token with the server and writes the fingerprint.
  if (record.tokenSha256 === undefined) return `"${name}" was made by align connect agents before it kept a fingerprint of the agent token, so Align cannot tell this token from a person's (no fingerprint). Nothing was started. Run: ${agentsCommand(record, name, false)}`;
  const change = agentDestinationChange(config, name, { authToken: heldToken, gatewayUrl: heldGatewayUrl });
  if (change === null) return null;
  if (change === 'gateway') return `"${name}" was made for agents by align connect agents, but its gateway is no longer the one that was saved then (a hand edit of the config). The agent token would go to another server. Nothing was started. Run: ${agentsCommand(record, name, true)}`;
  return `"${name}" was made for agents by align connect agents, but the token it holds now is not the one that was saved then (align join --replace, or a hand edit of the config). An agent would run as whoever that token belongs to. Nothing was started. Run: ${agentsCommand(record, name, true)}`;
}
