/**
 * The MCP tools `align_archive_decision` and `align_restore_decision`: an agent takes a decision nobody
 * has confirmed out of use, or puts it back, for the person whose API token this server holds.
 *
 * The gateway decides what is allowed (which decisions, how many an hour, what may be restored); nothing
 * here judges that again. This module decides two things only: where the tools are offered, and that the
 * gateway being asked has those rules at all.
 */
import { randomUUID } from 'node:crypto';
import type { EnvironmentConfig } from '../config.js';
import { type createGatewayClient, GatewayError } from '../gateway-client.js';
import { jsonSchemaOf, strictInput, type StrictSpec } from './tool-rules.js';

export const ARCHIVE_TOOL = 'align_archive_decision';
export const RESTORE_TOOL = 'align_restore_decision';

/**
 * A person's own API token only: a shared secret or an OAuth session names nobody the gateway will archive for,
 * and the local graph has no archive. A frozen (--created-before) server never writes. A destination that
 * `align connect agents` made holds a read-only agent token, which the gateway denies both routes.
 */
export function offersArchiveTools(env: EnvironmentConfig, createdBefore?: string): boolean {
  return env.mode !== 'local-embedded' && !env.agentDestination && !createdBefore && (env.authToken?.startsWith('algt_') ?? false);
}

const specOf = (tool: string): StrictSpec => ({
  tool,
  required: ['decision_id'],
  properties: { decision_id: { type: 'string', description: 'The decision id (a UUID), as search results and align_get_conflicts give it', maxLength: 36 } },
});

export const ARCHIVE_TOOL_SCHEMA = {
  name: ARCHIVE_TOOL,
  annotations: { readOnlyHint: false, destructiveHint: true },
  description:
    'Take a decision nobody has confirmed out of use, on behalf of the person whose token this server holds. ' +
    'Use it when the user asks you to archive or clear up a captured note. It works on a decision that is live or in conflict, at most 50 an hour. ' +
    'Confirmed rules cannot be archived by an agent: the user does that in the Align web app. ' +
    `Archiving can be undone: ${RESTORE_TOOL} puts the decision back.`,
  inputSchema: jsonSchemaOf(specOf(ARCHIVE_TOOL)),
};

export const RESTORE_TOOL_SCHEMA = {
  name: RESTORE_TOOL,
  annotations: { readOnlyHint: false, destructiveHint: false },
  description:
    'Undo an archive: put an archived decision nobody has confirmed back as it was, on behalf of the person whose token this server holds. ' +
    'It brings back only what an agent archived for that person, with nothing done to it since. ' +
    'A confirmed rule is refused: the user does that in the Align web app.',
  inputSchema: jsonSchemaOf(specOf(RESTORE_TOOL)),
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** How a gateway with agent archiving starts its refusal to a token it cannot show owns a decision. */
const OWNERSHIP_REFUSAL = 'You cannot archive or restore this decision';

const unsupported = (): Error =>
  new Error(
    'This Align server did not confirm that it supports archiving by an agent, so nothing was changed. ' +
    'Ask the user to do it in the Align web app. If they host the server themselves, it may need an update.',
  );

type Client = ReturnType<typeof createGatewayClient>;

/**
 * A gateway without this feature does not refuse the request: it ignores the header and treats the call as
 * an ordinary one, with none of the agent limits.
 * So ask before writing, with a restore of an id that names no decision, which changes nothing anywhere.
 */
async function assertGatewayHasAgentArchive(client: Client): Promise<void> {
  try {
    await client.agentArchive(randomUUID(), 'restore');
  } catch (err) {
    if (!(err instanceof GatewayError)) throw err;
    if (err.refusal?.code === 'space_approver_required') {
      if (err.refusal.message.startsWith(OWNERSHIP_REFUSAL)) return;
      throw unsupported();
    }
    if (err.statusCode === 404) throw unsupported();
    throw err;
  }
  throw unsupported();
}

/** The gateway's own explanation, with what the agent should do next. Anything else passes through unchanged. */
function inPlainWords(err: unknown): unknown {
  if (!(err instanceof GatewayError) || !err.refusal) return err;
  const { code, message, retryAfter } = err.refusal;
  if (code === 'agent_archive_limit' && retryAfter) {
    return new Error(`${message} Do not retry before ${retryAfter}: tell the user when that is, or that they can do it signed in to the Align web app.`);
  }
  return err.statusCode === 403 ? new Error(`${message} Do not retry: ask the user to do it in the Align web app.`) : err;
}

export async function runArchiveTool(
  tool: typeof ARCHIVE_TOOL | typeof RESTORE_TOOL,
  args: Record<string, unknown> | undefined,
  client: Client,
  env: EnvironmentConfig,
  createdBefore?: string,
): Promise<unknown> {
  if (!offersArchiveTools(env, createdBefore)) {
    throw new Error(
      `${tool} is not available on this server: it needs a team Align graph and your own API token (align login), ` +
      'not a read-only agent destination or a --created-before server. ' +
      'Ask the user to do it in the Align web app.',
    );
  }
  const id = strictInput(specOf(tool), args)['decision_id'] as string;
  if (!UUID.test(id)) throw new Error(`${tool} "decision_id" must be a decision id (a UUID).`);
  const action = tool === ARCHIVE_TOOL ? 'archive' : 'restore';
  try {
    await assertGatewayHasAgentArchive(client);
    const { decision, flagged_for_review } = await client.agentArchive(id, action);
    return { id, title: decision?.title, status: decision?.status, flagged_for_review };
  } catch (err) {
    throw inPlainWords(err);
  }
}
