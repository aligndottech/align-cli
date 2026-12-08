import type { EditorTarget } from '../mcp-setup.js';
import type { ClientPreview } from './preview.js';

/** The words a person reads. Kept apart from the flow so each claim here is one assertion in a test. */

/**
 * What Align does inside this agent, said without overclaiming. A pre-edit hook is advisory: it puts a
 * conflict in front of the model (docs/agent-hooks.md) and blocks only on an opt-in. An agent with no
 * hook API gets the MCP server and nothing else, so nothing checks its edits unless it asks.
 */
export function capabilityLine(target: Pick<EditorTarget, 'hooks'>): string {
  return target.hooks
    ? 'Adds the Align MCP server and two hooks. A pre-edit hook tells the agent about a conflicting decision before it edits; it does not stop an edit unless you opt in to blocking. A session-start hook loads this repo\'s decisions file.'
    : 'Adds the Align MCP server only. This agent has no edit hook here, so nothing checks its edits: Align answers when the agent asks.';
}

/**
 * The name the person is asked to give the token: the machine, plus a few letters that are new on every run. The
 * server gives the CLI no way to tie a pasted secret to its row, so the name is the only handle, and a name that
 * repeats would let an old token's row stand in for the new one (its capabilities judged, its id revoked later).
 */
export function tokenNameFor(host: string, suffix: string): string {
  const slug = host.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  return `align-agent-${slug || 'machine'}-${suffix}`;
}

export function tokenInstructions(a: { appUrl: string; appUrlGuessed: boolean; gatewayUrl: string; tokenName: string }): string {
  return [
    `Align needs an agent token for ${a.gatewayUrl}. Your own login is never put in an agent's config.`,
    'Align cannot make this token for you from here: the server lets only a browser sign-in create one. It takes a minute:',
    `  1. Open ${a.appUrl.replace(/\/+$/, '')}/settings?tab=api-tokens${a.appUrlGuessed ? ' (a guess from the server address: if it is not your web app, open Settings, API tokens there)' : ''}`,
    `  2. Name it exactly: ${a.tokenName}`,
    '  3. Tick "This token is for an agent".',
    '  4. Under "What may it do?" leave only "Read decisions and run checks". Pick no spaces unless this agent needs them.',
    '  5. Generate the token and copy it. The page shows it once.',
    'Paste it below (or run this again with it in ALIGN_AGENT_TOKEN). It is stored in this CLI\'s credential file, mode 0600, and nowhere else.',
    'Agent tokens made by hand have no expiry. To end this one: align connect agents --undo, or Settings, API tokens. For one that expires instead: align connect agents --undo, then run this again without --paste.',
  ].join('\n');
}

/** The exact steps for an agent Align cannot, or was not allowed to, write: the file and what goes in it. */
export function manualBlock(target: EditorTarget, preview: ClientPreview, destination: string, setup: string): string {
  if (!preview.ok) return `${target.name}: could not build the entry (${preview.reason}).`;
  const lines = [`${target.name}`];
  for (const file of preview.files) {
    if (file.after === null) continue;
    lines.push(`  In ${file.path} ${file.before === null ? '(create it)' : '(merge into it; keep everything else)'}:`);
    lines.push(...file.after.trimEnd().split('\n').map((l) => `    ${l}`));
  }
  lines.push(`  The entry runs \`align mcp --env ${destination}\`, so that destination has to exist: run \`${setup}\` to create it.`);
  lines.push(`  ${capabilityLine(target)}`);
  return lines.join('\n');
}
