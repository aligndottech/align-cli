import { createHash } from 'node:crypto';
import type { AgentConnectRecord } from '../config.js';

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

/**
 * Does this destination hold a different token from the one connect saved for agents?
 *
 * Only a record that carries a fingerprint can say so. A record made before fingerprints existed says
 * nothing, so it is "not swapped" here: that is the one place this check cannot see, and the next
 * `align connect agents` run on the name re-checks the saved token and writes the fingerprint.
 * A destination with no token at all is not swapped either: nothing is there to leak. (A named destination ignores ALIGN_TOKEN, so the shell cannot put a token there.)
 */
export function agentTokenSwapped(config: Records, name: string, heldToken: string | null | undefined): boolean {
  const record = config.getAgentConnect(name);
  if (record?.tokenSha256 === undefined || !heldToken) return false;
  return tokenFingerprint(heldToken) !== record.tokenSha256;
}

/** Why `align join` will not use this name, or null. Any agent record refuses, replace or not. */
export function joinRefusalForAgentName(config: Records, name: string): string | null {
  const record = config.getAgentConnect(name);
  if (record === null) return null;
  return `"${name}" holds the agent token that align connect agents saved. Joining under that name would put your own token there, and every agent wired to it would then act as you. Run: align connect agents --undo --env ${record.env}${name === `${record.env}-agent` ? '' : ` --name ${name}`}, or choose another name with --name <name>.`;
}

/** Why `align mcp` will not start on this destination, or null. */
export function mcpRefusalForSwappedToken(config: Records, name: string, heldToken: string | null | undefined): string | null {
  const record = config.getAgentConnect(name);
  if (record === null || !heldToken) return null;
  const redo = `align connect agents --env ${record.env}${name === `${record.env}-agent` ? '' : ` --name ${name}`}`;
  // No fingerprint means a record from before they were kept: it cannot say whether this is the agent token, so the agents are not
  // started on it. Connecting again checks the token with the server and writes the fingerprint.
  if (record.tokenSha256 === undefined) return `"${name}" was made by align connect agents before it kept a fingerprint of the agent token, so Align cannot tell this token from a person's (no fingerprint). Nothing was started. Run: ${redo}`;
  if (!agentTokenSwapped(config, name, heldToken)) return null;
  return `"${name}" was made for agents by align connect agents, but the token it holds now is not the one that was saved then (align join --replace, or a hand edit of the config). An agent would run as whoever that token belongs to. Nothing was started. Run: align connect agents --undo --env ${record.env}${name === `${record.env}-agent` ? '' : ` --name ${name}`}`;
}
