import { mcpRefusalForSwappedToken } from '../lib/agent-connect/agent-destination.js';
import { resolveEnv } from '../lib/resolve-env.js';
import { resolveMcpEnvironment } from '../lib/mcp-env.js';
import type { Command } from 'commander';
import pkg from '../../package.json' with { type: 'json' };
const { version } = pkg;
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import * as p from '@clack/prompts';
import chalk from 'chalk';
import { createConfigStore, type EnvironmentConfig, type EnvName } from '../lib/config.js';
import { createGatewayClient } from '../lib/gateway-client.js';
import { alignEntryTargetsElsewhere, alignServerEntry, detectEditors, removeMcpConfig, writeMcpConfig } from '../lib/mcp-setup.js';
import { offerToolCallChecksFor, removeToolCallChecks } from './tool-call-offer.js';
import { codexHookTrustNotice, editedHookNotice } from '../lib/user-hooks.js';
import { commandIntro } from '../lib/brand.js';
import { type AgentUse, mcpVerdictClass, recordAgentUse } from '../lib/agent-use-telemetry.js';
import { withCheckWord } from '../lib/check-word.js';
import { recordStarUseVia } from '../lib/star-use.js';
import { recordFunnelStage } from '../lib/usage-telemetry.js';
import { inviteNudgeLine } from '../lib/invite-prompt.js';
import { renderMcpInstructions } from '../lib/mcp-instructions.shared.js';
import { BACKFILL_TOOL, BACKFILL_TOOL_SCHEMA, runBackfill } from '../lib/mcp-backfill.js';
import { runScopeTool, SCOPE_TOOL, SCOPE_TOOL_SCHEMA } from '../lib/mcp-scope.js';
import { runSyncTool, SYNC_TOOL, SYNC_TOOL_SCHEMA } from '../lib/mcp-sync.js';
import { runShareTool, SHARE_STATUS_TOOL, SHARE_TOOL, SHARE_TOOL_SCHEMA, type ShareToolContext } from '../lib/mcp/share-tool.js';
import { runStale } from '../lib/stale-run.js';
import { runShareStatusTool, SHARE_STATUS_TOOL_SCHEMA } from '../lib/mcp/share-status-tool.js';
import { ARCHIVE_TOOL, ARCHIVE_TOOL_SCHEMA, offersArchiveTools, RESTORE_TOOL, RESTORE_TOOL_SCHEMA, runArchiveTool } from '../lib/mcp/archive-tool.js';
import { MARK_TOOL, MARK_TOOL_SCHEMA, type MarkToolContext, runMarkTool } from '../lib/mcp/mark-tool.js';
import { BACKLOG_TOOL, BACKLOG_TOOL_SCHEMA, type BacklogToolContext, runBacklogTool } from '../lib/mcp/backlog-tool.js';
import { agentIdFrom } from '../lib/mcp/tool-rules.js';
import { appendChatTrace } from '../lib/llm-trace.js';
import { withDecisionRelationContract } from '../lib/decision-relations.js';
import { withReasons } from '../lib/reason-extract.js';
import { withoutUnopenableSources } from '../lib/decision-links.js';
import {
  createAsOfGuard,
  filterAlignmentAsOf,
  filterConflictsAsOf,
  filterDecisionTimelineAsOf,
  filterImpactAsOf,
  filterTopicTimelineAsOf,
  notInGraphAsOf,
} from '../lib/as-of.js';
import {
  DECISION_RATIONALE_TOOL,
  DECISION_TIMELINE_TOOL,
  shapeDecisionRationale,
  shapeTopicTimeline,
  STORY_GATE,
  TOPIC_TIMELINE_TOOL,
} from '../lib/mcp-timeline-tools.js';
import { boundMcpResult } from '../lib/mcp-payload-cap.js';

// Server-level instructions: surfaced to the agent so it reaches for Align
// proactively - without the user prompting - the moment this MCP server is connected.
//
// ONE text with the hosted server: the shared body lives in
// mcp-instructions.shared.ts, byte-identical to align-stack's copy and pinned by
// mcp-instructions-parity.test.ts. This server only supplies its names for the shared
// tokens, plus the per-server lines for tools whose NAME differs between the two servers.
// Every tool it exposes is one the hosted server also has; the remaining hosted-only tools
// (check_proposed_action, rate_conflict, coach) are appended on that side.
//
// The first per-server line here exists because this server exposes the topic timeline,
// so it carries the hosted guidance sentence rendered with ITS name for the tool. That line
// is CLOUD ONLY (see instructionsFor) because local mode has no implementation for it. The
// graph-identity suffix is also added per environment by instructionsFor, and the whole
// rendered text stays under the ~2KB Claude Code truncates server instructions to
// (mcp-graph-identity.test.ts).
export const ALIGN_MCP_INSTRUCTIONS = renderMcpInstructions(
  { check_alignment: 'align_check_alignment', search: 'align_ask' },
  [],
);

/**
 * F2 (Copilot, #296 inline at mcp.ts:52): the topic-timeline guidance is CLOUD ONLY.
 *
 * The first port put this line in the shared base, which `instructionsFor` serves to BOTH
 * modes, when local mode had no `getTopicTimeline` and the line was a guaranteed-fail instruction.
 * Local mode now serves the tool (mcp-timeline-trio-local.test.ts), but the line stays cloud-only:
 * the local instructions have no bytes left under the 2048 budget, and the tool's own description
 * is what a local agent reads.
 *
 * It stays a per-server line rather than moving into mcp-instructions.shared.ts because the
 * two servers spell this tool differently (`get_topic_timeline` hosted,
 * `align_get_topic_timeline` here), so it cannot live in a text with one spelling. align-stack
 * keeps its own copy in HOSTED_ONLY_LINES for the same reason, which is why the byte-identical
 * parity test is unaffected on both sides.
 */
const CLOUD_ONLY_LINES = [
  `- For "the story on X" or "how did we end up here", call ${TOPIC_TIMELINE_TOOL} - it returns the whole supersession chain in one call.`,
];

/**
 * L3: lines about tools only the LOCAL server serves, appended in local mode alone. A line naming
 * a tool the cloud server cannot serve would be a guaranteed-fail instruction (see above).
 */
const LOCAL_ONLY_LINES = [
  // ONE line for both tools: the 2048-byte budget below is spent to within a byte by the shared lines and the
  // graph identity, which are mirrored byte for byte in align-stack and cannot be cut here. The detail lives in
  // each tool's own description.
  `- For a graph that looks stale, or older history from sources the user connected, call ${SYNC_TOOL} (status, run) or ${BACKFILL_TOOL}. Neither takes a token; each returns the align connect command for the user.`,
];

/**
 * Which decision graph THIS server reads, appended to the base instructions.
 *
 * Three Align MCP servers are commonly connected at once - align-prod, align-preview, and this
 * CLI - with near-identical tool names, and none of them said which graph it answers from. An
 * agent choosing between them had no basis to choose, so it took align_ask because the
 * instructions named it first, and answered a question about the hosted product from a laptop
 * SQLite file holding four seeded demo decisions.
 *
 * Naming the source is what lets the model pick correctly, instead of the human remembering to
 * disconnect a server before every session.
 */
function graphIdentity(env: EnvironmentConfig): string {
  if (env.mode === 'local-embedded') {
    return (
      '\n\nTHIS SERVER READS THE LOCAL DECISION GRAPH stored on this machine, not a hosted Align ' +
      'tenant. It holds only what has been captured or imported locally. If another Align server ' +
      'is connected, prefer it for questions about a team or a product, and use this one for what ' +
      'is on this machine.'
    );
  }
  // Naming the host matters when prod and preview are both connected: they hold different
  // graphs and answer the same question differently.
  return `\n\nThis server reads the hosted Align graph at ${env.gatewayUrl}.`;
}

/**
 * Server instructions for the environment actually being served.
 *
 * Budget: re-derive rather than trusting a number written here. mcp-graph-identity.test.ts
 * pins both modes under 2048, and local is the binding case because its graph-identity suffix
 * is the longest.
 */
export function instructionsFor(env: EnvironmentConfig): string {
  const base =
    env.mode === 'local-embedded'
      ? renderMcpInstructions({ check_alignment: 'align_check_alignment', search: 'align_ask' }, LOCAL_ONLY_LINES)
      : renderMcpInstructions(
          { check_alignment: 'align_check_alignment', search: 'align_ask' },
          CLOUD_ONLY_LINES,
        );
  return base + graphIdentity(env);
}

/**
 * Tools omitted from tools/list in the mode that cannot run them.
 *
 * - Local-only tools omitted in cloud mode: align_mark, align_share, align_share_status.
 * - Cloud-only tools omitted in local-embedded mode: align_get_decision_timeline (its local
 *   client has no getDecisionTimeline implementation, so the Proxy stub always throws).
 *
 * - Archive and restore omitted unless the server holds a person's API token and is not frozen
 *   (archive-tool.ts).
 *
 * dispatchTool still routes every tool in TOOL_SCHEMAS so a direct tools/call on a hidden
 * tool returns the mode's honest error rather than "Unknown tool".
 */
const LOCAL_ONLY_HIDDEN_IN_CLOUD = new Set<string>([MARK_TOOL, SHARE_TOOL, SHARE_STATUS_TOOL]);
const CLOUD_ONLY_TOOLS = new Set<string>([DECISION_TIMELINE_TOOL]);
const TOPIC_TIMELINE_DISAMBIGUATION = ` Not to be confused with ${DECISION_TIMELINE_TOOL}, which is the change history of ONE decision.`;

/**
 * Tool schemas filtered to the tools supported in `env.mode`, with retrieval descriptions
 * marked with the graph they search.
 *
 * Only the two that READ the graph get the graph-identity suffix. A client picks a tool by its
 * description, and capture/check tools are unambiguous - editing them would be churn that makes
 * a future diff harder to read for no gain in disambiguation.
 */
export function toolSchemasFor(env: EnvironmentConfig, createdBefore?: string): typeof TOOL_SCHEMAS {
  const archives = offersArchiveTools(env, createdBefore);
  const local = env.mode === 'local-embedded';
  // Local-embedded search reports a decision as superseded only when a
  // supersedes link exists (one a person recorded with `align mark ... replaces`, or a typed
  // link); most decisions have none. Rather than staying silent about that gap, tell the agent
  // what to do instead: when two results cover the
  // same topic, the newer decided_at/created_at is the one more likely to still hold.
  const suffix = local
    ? ' Searches the LOCAL decision graph on this machine, not a hosted Align tenant. ' +
      'This local graph shows a decision as superseded only when a supersedes link exists (a person ' +
      'recorded one with align mark, or a typed link); most decisions have no status, so if two ' +
      'results cover the same topic, prefer the one with the most recent decided_at or ' +
      'created_at. That is a heuristic, not a verified status.'
    : ` Searches the hosted Align graph at ${env.gatewayUrl}.`;
  return TOOL_SCHEMAS.filter((tool) =>
    local ? !CLOUD_ONLY_TOOLS.has(tool.name) : !LOCAL_ONLY_HIDDEN_IN_CLOUD.has(tool.name),
  )
    .filter((tool) => archives || (tool.name !== ARCHIVE_TOOL && tool.name !== RESTORE_TOOL)).map((tool) => {
    if (tool.name === 'align_ask' || tool.name === 'align_search') {
      return { ...tool, description: tool.description + suffix };
    }
    // In local mode align_get_decision_timeline is omitted from tools/list, so drop the
    // cross-reference to it from align_get_topic_timeline's description.
    if (local && tool.name === TOPIC_TIMELINE_TOOL) {
      return { ...tool, description: tool.description.replace(TOPIC_TIMELINE_DISAMBIGUATION, '') };
    }
    return tool;
  });
}

// Heavy internal fields that bloat the model's context without helping it reason.
// MCP responses go straight into the agent's context window, so we omit these and
// serialize compactly (no pretty-print whitespace) - see "MCP context cost".
const OMIT_RESULT_KEYS = new Set(['embedding', 'embeddings', 'vector', 'decision_json', 'raw_text']);

export function serializeMcpResult(result: unknown): string {
  // withoutUnopenableSources first: it reads decision_json (the model's source claim) before the replacer omits it.
  return JSON.stringify(withoutUnopenableSources(result), (key, value) => (OMIT_RESULT_KEYS.has(key) ? undefined : value));
}

// The MCP CallTool router: maps an agent's tool call to the gateway client. Exported
// and pure so the routing - argument extraction, the align_capture URL->platform
// classifier, the local-mode raw-text rule, and the unknown-tool guard - is testable
// without standing up an MCP server. Returns the raw result; the caller serializes it.
export async function dispatchTool(
  name: string,
  args: Record<string, unknown> | undefined,
  client: ReturnType<typeof createGatewayClient>,
  env: EnvironmentConfig,
  createdBefore?: string,
  toolCtx?: MarkToolContext & Pick<ShareToolContext, 'share'> & BacklogToolContext,
): Promise<unknown> {
  // A required argument that never arrived used to reach the implementation and fail
  // from wherever the undefined landed: a missing `diff` surfaced as the tokenizer's
  // `text may not be null or undefined`, raised to the agent as JSON-RPC -32603. That
  // names nothing it passed and nothing it could pass instead. The required set is read
  // from TOOL_SCHEMAS - the same declaration tools/list hands the agent - so there is one
  // writer of what a tool needs rather than a second copy that can drift from it.
  const schema = TOOL_SCHEMAS.find((t) => t.name === name) as
    | { inputSchema?: { required?: readonly string[] } }
    | undefined;
  const missing = (schema?.inputSchema?.required ?? []).filter((key) => {
    const value = args?.[key];
    return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
  });
  if (missing.length) {
    const names = missing.map((k) => `"${k}"`).join(' and ');
    throw new Error(
      `${name} requires ${names}. Call it again with ${missing.length > 1 ? 'those arguments' : 'that argument'} ` +
      'set to a non-empty value.',
    );
  }

  // A frozen run must never write a decision into the graph, or the next frozen run
  // (or the live graph) would see a decision the run invented. align_capture is the one tool
  // that does. Scoped to decisions on purpose: align_check_drift and align_check_alignment stay
  // available, and both send the cutoff so the gateway records no check event or drift row for
  // them.
  if (createdBefore && (name === 'align_capture' || name === BACKFILL_TOOL || name === MARK_TOOL || name === SHARE_TOOL || name === SHARE_STATUS_TOOL || (name === SYNC_TOOL && args?.['action'] === 'run'))) {
    throw new Error(
      name === 'align_capture'
        ? `align_capture adds a decision to the graph, and this server is frozen as of ${createdBefore}, ` +
          'so it never captures. Restart align mcp without --created-before to capture.'
        : `${name} imports into the graph, and this server is frozen as of ${createdBefore}, ` +
          `so it never backfills. Restart align mcp without --created-before to use ${name}.`,
    );
  }

  // A frozen run is an audit: it must not write to the person's tracker, and planning is the first half of that.
  if (createdBefore && name === BACKLOG_TOOL) {
    throw new Error(`${BACKLOG_TOOL} creates issues in the user's tracker, and this server is frozen as of ${createdBefore}, so it never does. Restart align mcp without --created-before to use it.`);
  }

  // L4: a scope change decides what the NEXT sync imports, so a frozen run refuses it (viewing stays available).
  if (createdBefore && name === SCOPE_TOOL && args?.['action'] === 'set') {
    throw new Error(`${SCOPE_TOOL} changes what the graph imports, and this server is frozen as of ${createdBefore}, so it never changes scope. Restart align mcp without --created-before to use it.`);
  }

  // Every READ tool honours the as-of cutoff, not just the three built on
  // searchDecisions. Only smart-search and the decision-links cursor bound it server-side;
  // the rest are filtered by lib/as-of.ts, which says what that cannot cover. With no cutoff
  // the guard is never built, so every arm below calls and returns exactly what it did before.
  const asOf = createdBefore
    ? createAsOfGuard(createdBefore, (id) => client.getDecision(id))
    : undefined;

  const rawResult = await dispatchToolRaw(name, args, client, env, createdBefore, asOf, toolCtx);
  return boundMcpResult(name, rawResult);
}

async function dispatchToolRaw(
  name: string,
  args: Record<string, unknown> | undefined,
  client: ReturnType<typeof createGatewayClient>,
  env: EnvironmentConfig,
  createdBefore: string | undefined,
  asOf: ReturnType<typeof createAsOfGuard> | undefined,
  toolCtx?: MarkToolContext & Pick<ShareToolContext, 'share'> & BacklogToolContext,
): Promise<unknown> {
  switch (name) {
    // ONE arm for both names. align_search is the alias of align_ask: they were two
    // entries for the same gateway call with two dispatch arms that had already drifted
    // (align_search passed no limit, align_ask defaulted to 8). The question is passed
    // through unchanged so the gateway's smart-search strategy selector can route it to
    // semantic search; align_search's `query` is the same text under the old name.
    // The relation context the gateway attaches to a non-active hit
    // (`successor`, `conflicts_with`) reaches the agent through this arm. It already did -
    // serializeMcpResult is a denylist, so an unrecognised field passes through - and what
    // withDecisionRelationContract adds is that a NULL never does. `"conflicts_with":null`
    // tells an agent no conflict exists, which is a different claim from "not provided".
    // See lib/decision-relations.ts for the whole reasoning and what it deliberately leaves alone.
    case 'align_search':
    case 'align_ask':
      return withReasons(withDecisionRelationContract(await client.searchDecisions(
        (args?.['question'] ?? args?.['query']) as string,
        (args?.['limit'] as number | undefined) ?? 8,
        createdBefore,
      )), { sha: true });
    case 'align_capture': {
      const input = args?.['input'] as string;
      let platform = 'cli';
      try {
        const url = new URL(input);
        platform = 'web';
        if (/slack\.com/.test(url.hostname)) platform = 'slack';
        else if (/atlassian\.net\/browse/.test(input)) platform = 'jira';
        else if (/atlassian\.net\/wiki/.test(input)) platform = 'confluence';
        else if (/github\.com/.test(url.hostname)) platform = 'github';
        else if (/linear\.app/.test(url.hostname)) platform = 'linear';
      } catch {
        if (env.mode !== 'local-embedded') {
          throw new Error('align_capture requires a URL. Raw text capture is not supported in cloud mode.');
        }
        // Local mode: accept plain text directly (platform stays 'cli').
      }
      return client.captureDecision(input, platform);
    }
    // L3: never classifies and never takes a credential; the child it starts is `align connect`.
    case BACKFILL_TOOL:
      return runBackfill(args, env);
    // L5: never classifies and never takes a credential; `run` starts `align sync --background`.
    case SYNC_TOOL:
      return runSyncTool(args, env);
    // L4: never takes a credential; `set` goes through the same setScope as `align connect --scope`.
    case SCOPE_TOOL:
      // The agent id is the MCP client's own `clientInfo.name`, mapped onto the closed registry list (LM's rule), never free text.
      return runScopeTool(args, env, undefined, { agent: agentIdFrom(toolCtx?.clientInfo) });
    // LM: records the USER's judgement on this machine only; attributed to the calling agent, never takes a credential.
    case MARK_TOOL:
      return runMarkTool(args, env, toolCtx);
    // L9: an agent can ASK for a share (a browser approval link, or an older one-time code); it never sends (share-tool.ts).
    case SHARE_TOOL:
      return runShareTool(args, env, toolCtx);
    // The user's own tracker, two steps: a plan that creates nothing, then a confirm that needs the plan's token (backlog-tool.ts).
    case BACKLOG_TOOL:
      return runBacklogTool(args, client, env, toolCtx);
    // Completes a request the gateway says the PERSON approved, once; otherwise read-only (share-status-tool.ts).
    case SHARE_STATUS_TOOL:
      return runShareStatusTool(args, env, toolCtx);
    case ARCHIVE_TOOL:
    case RESTORE_TOOL:
      return runArchiveTool(name, args, client, env, createdBefore);
    case 'align_stale_code':
      return (await runStale(env, env.mode === 'local-embedded' ? null : (client as never), { cwd: process.cwd(), includeAi: args?.['include_ai'] === true })).result;
    case 'align_check_alignment': {
      // The gateway bounds retrieval by the cutoff; the filter stays as a backstop for a
      // gateway that predates the parameter. No cutoff keeps the two-argument call.
      const result = asOf
        ? await client.checkAlignment(args?.['diff'] as string, args?.['context'] as string | undefined, {
            createdBefore: asOf.cutoff,
          })
        : await client.checkAlignment(args?.['diff'] as string, args?.['context'] as string | undefined);
      // The agent reads this reply, not a screen of ours, so it carries the word itself.
      return withCheckWord(asOf ? await filterAlignmentAsOf(result, asOf) : result);
    }
    case 'align_check_drift':
      // Drift against a decision that did not exist yet is not an as-of answer.
      if (asOf) await asOf.assertDecision(args?.['decision_id'] as string);
      // The cutoff tells the gateway not to store a drift-check row. No cutoff keeps
      // the three-argument call.
      return asOf
        ? client.checkDrift(
            args?.['decision_id'] as string,
            args?.['content'] as string,
            args?.['source_type'] as string | undefined,
            asOf.cutoff,
          )
        : client.checkDrift(args?.['decision_id'] as string, args?.['content'] as string, args?.['source_type'] as string | undefined);
    case 'align_get_impact': {
      if (asOf) await asOf.assertDecision(args?.['decision_id'] as string);
      const result = asOf
        ? await client.getImpact(args?.['decision_id'] as string, asOf.cutoff)
        : await client.getImpact(args?.['decision_id'] as string);
      return asOf ? filterImpactAsOf(result, asOf) : result;
    }
    case 'align_get_conflicts':
      // The cutoff bounds the link query server-side (the endpoint's timestamp cursor); the
      // filter then bounds both endpoints and recounts. No cutoff keeps the no-argument call.
      return asOf
        ? filterConflictsAsOf(await client.getConflicts({ createdBefore: asOf.cutoff }), asOf)
        : client.getConflicts();
    // Same shape, same agent, same contract - a row reaching an agent through this tool must not
    // say "no conflict exists" where the other two say nothing.
    case 'align_get_related_decisions':
      return withDecisionRelationContract(
        await client.searchDecisions(`${args?.['file_path'] as string} ${args?.['context'] ?? ''}`, 5, createdBefore),
      );
    /**
     * The gateway already returns the whole story structure; what this arm adds is
     * the projection and the RENDERING CONTRACT (mcp-timeline-tools.ts). Rows without the
     * contract give a customer the data and not the ability to tell a supersession from a
     * correction, which is the AlignBench split this port is measured on - so the shaping is
     * not optional polish, it is the deliverable.
     *
     * `limit` is passed through undefined when the agent omitted it: the default lives in the
     * client, so there is one writer of it.
     */
    case TOPIC_TIMELINE_TOOL: {
      const raw = asOf
        ? await client.getTopicTimeline(args?.['topic'] as string, args?.['limit'] as number | undefined, asOf.cutoff)
        : await client.getTopicTimeline(args?.['topic'] as string, args?.['limit'] as number | undefined);
      return shapeTopicTimeline(asOf ? filterTopicTimelineAsOf(raw, asOf) : raw, args?.['topic'] as string);
    }
    /**
     * Reuses getDecision - the hosted connector's getDecisionRationale is the same
     * `GET /snapshots/:id`, so a second client method would be two writers of one call. It
     * also means this tool WORKS IN LOCAL MODE for free: the local client implements
     * getDecision, so the local-mode Proxy passes it straight through instead of throwing
     * the cloud-only stub. The local row carries no decision_json, so the reasoning fields
     * are thinner there - honest degradation, not a failure.
     */
    case DECISION_RATIONALE_TOOL: {
      // F7: PROJECTED, not returned raw. serializeMcpResult strips `decision_json`, which is
      // where every field this tool promises lives - so the raw form answered with metadata
      // and silently dropped the rationale. The raw id goes to the client (local mode does a
      // database lookup with it); encoding is the HTTP boundary's job.
      const row = await client.getDecision(args?.['decision_id'] as string);
      const resolvedId = typeof row?.id === 'string' && row.id ? row.id : (args?.['decision_id'] as string);
      // The row carries its own created_at, so the as-of check needs no second lookup.
      if (asOf && !asOf.isBefore(row?.created_at)) throw notInGraphAsOf(resolvedId, asOf.cutoff);
      return shapeDecisionRationale(row as unknown as Record<string, unknown>, resolvedId);
    }
    case DECISION_TIMELINE_TOOL: {
      if (asOf) await asOf.assertDecision(args?.['decision_id'] as string);
      const result = await client.getDecisionTimeline(args?.['decision_id'] as string);
      return asOf ? filterDecisionTimelineAsOf(result, asOf) : result;
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/**
 * Did this tool call hand the agent a real answer from the graph? The three tools
 * an agent reaches for to GET something (ask, search, check) count; a non-empty conflicts
 * list or an impact graph does not - those are follow-ups, not the first useful decision.
 * A check whose status is `no-context` or `unknown` found nothing or could not run
 * (not a pass), so it is not useful either.
 */
export function isFirstUsefulToolResult(name: string, result: unknown): boolean {
  if (name === 'align_ask' || name === 'align_search') {
    const results = (result as { results?: unknown[] } | undefined)?.results;
    return Array.isArray(results) && results.length > 0;
  }
  if (name === 'align_check_alignment') {
    const { status, result: word, why } = (result ?? {}) as { status?: string; result?: string; why?: string };
    // An aligned reply re-labelled Ask or Not checked still handed over decisions.
    if (word === 'Ask' || why !== undefined) return true;
    return status === 'aligned' || status === 'conflicting' || status === 'question' || status === 'retrieved';
  }
  return false;
}

/**
 * The MCP CallTool handler `align mcp` installs, extracted so the funnel emission is
 * testable without standing up a Server (mcp-first-useful.test.ts). dispatchTool stays the
 * pure router; this is the one place a tool call has a side effect beyond its result.
 *
 * first_useful_decision fired only from a non-empty `align ask` at first, so an agent
 * asking through this server never counted - and the phases after that exist to
 * make the agent the usual asker. The once-per-install guard is recordFunnelStage's, shared
 * with `align ask`; fired without await so the tool response never waits on telemetry.
 */
export function createCallToolHandler(
  client: ReturnType<typeof createGatewayClient>,
  env: EnvironmentConfig,
  createdBefore?: string,
  ctx: { clientInfo?: () => MarkToolContext['clientInfo']; judge?: MarkToolContext['judge'] } = {},
): (request: { params: { name: string; arguments?: Record<string, unknown> } }) => Promise<{ content: Array<{ type: 'text'; text: string }> }> {
  // Per server process: once the star count can never change again, stop opening the config store for it on every call.
  let starSettled = false;
  return async (request) => {
    const { name, arguments: args } = request.params;
    // Read per call: clientInfo only exists once the client has initialized.
    const clientInfo = ctx.clientInfo?.();
    const startedAt = Date.now();
    let result: unknown;
    try {
      result = await dispatchTool(name, args, client, env, createdBefore, { clientInfo, judge: ctx.judge });
    } catch (err) {
      // The opt-in local call log (ALIGN_LLM_TRACE_FILE). A no-op when unset.
      appendChatTrace({
        kind: 'mcp_call', tool: name, args, client: clientInfo ?? null, ok: false,
        error: err instanceof Error ? err.message : String(err), durationMs: Date.now() - startedAt,
      });
      throw err;
    }
    if (isFirstUsefulToolResult(name, result)) {
      void recordFunnelStage(env, 'first_useful_decision', 'mcp');
    }
    // any successful tool call is use. Once a day per install, the once-a-day guard is recordFunnelStage's.
    void recordFunnelStage(env, 'agent_active', 'mcp');
    // One content-free event per tool call (class of the answer only), rate-limited per tool inside
    // recordAgentUse. Not awaited, like every other send here.
    const verdict = mcpVerdictClass(name, result);
    void recordAgentUse(env, { via: 'mcp', tool: name as AgentUse['tool'], verdict });
    // Local only, nothing sent: counts toward the one-time star ask a person sees at `align status` (star-use.ts).
    if (!starSettled) starSettled = recordStarUseVia(() => createConfigStore(), verdict) === 'settled';
    const text = serializeMcpResult(result);
    appendChatTrace({
      kind: 'mcp_call', tool: name, args, client: clientInfo ?? null, ok: true, result: text,
      durationMs: Date.now() - startedAt,
    });
    return { content: [{ type: 'text', text }] };
  };
}

/** Installs the ListTools handler on `server`: what this server offers for `env`. */
export function wireListTools(server: Server, env: EnvironmentConfig, createdBefore?: string): void {
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolSchemasFor(env, createdBefore) }));
}

/**
 * Installs the CallTool handler on `server`. The one place the MCP `initialize` request's
 * `clientInfo` is read, so a tool that attributes its writes to the calling agent (align_mark)
 * gets it from the protocol and not from anything the agent could type into an argument.
 */
export function wireCallTool(
  server: Server,
  client: ReturnType<typeof createGatewayClient>,
  env: EnvironmentConfig,
  createdBefore?: string,
  judge?: MarkToolContext['judge'],
): void {
  server.setRequestHandler(
    CallToolRequestSchema,
    createCallToolHandler(client, env, createdBefore, { clientInfo: () => server.getClientVersion(), judge }),
  );
}

// Order is the ranking an agent reads off tools/list, so the pre-flight check leads (prescription over retrieval; it moved here from fourth). The hosted server
// (align-stack mcpServer.ts) registers check_alignment first for the same reason.
/**
 * Tool annotations, mirroring connectors/mcp-align/src/mcpServer.ts's canonical vocabulary.
 * A client cannot tell `align_ask` from `align_capture`
 * without these, and the one consumer that most needs to - AlignBench's align arm, which
 * runs under the Claude Agent SDK with permissions bypassed and no MCP gating on
 * `allowedTools` - would otherwise have to hardcode which tools write. A hardcoded list
 * goes stale the first time a tool is added; an annotation travels with the tool.
 *
 * In mcp-align exactly four tools write: rate_conflict, check_drift, capture, connect.
 * This server exposes two of them (capture, check_drift); the rest are reads.
 */
const READS = { readOnlyHint: true, destructiveHint: false } as const;
const WRITES_ADDITIVE = { readOnlyHint: false, destructiveHint: false } as const;

export const TOOL_SCHEMAS = [
  {
    name: 'align_check_alignment',
    annotations: READS,
    description: 'BEFORE writing or changing significant code, call this with the proposed change to surface prior decisions across ALL the user\'s tools (Slack, Jira, GitHub, git) that it conflicts with or relates to. A "conflict" status means the change opposes a past decision - stop and confirm with the user before proceeding. An "unknown" status means the check could not run and is NOT a pass: the decisions it returns are unchecked, so stop and ask the human rather than treating it as clear. Pass a real unified diff when you have one, and name the files you intend to change: the decisions that wrote those lines are checked too (found_by: blame-lines or blame-file).',
    inputSchema: {
      type: 'object',
      properties: {
        diff: { type: 'string', description: 'Unified diff of the proposed change if you have one, else a description that names the files to change' },
        context: { type: 'string', description: 'Additional context (branch name, PR title)' },
      },
      required: ['diff'],
    },
  },
  {
    name: 'align_ask',
    annotations: READS,
    description: 'Ask a natural language question and get answers from the decision graph. Use this when the user asks "how", "what was decided about", or any question about past decisions. Each result carries `reason`: the stated reason extracted from the commit message, up to two sentences quoted as written. It may be null when the commit states no reason, and a null is not a claim that no reason exists. `sha` is the commit, when the result is one.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Natural language question about decisions (e.g. "do we use postgres", "how does auth work", "what was decided about caching")' },
        limit: { type: 'number', description: 'Max answers (default: 8)', default: 8 },
      },
      required: ['question'],
    },
  },
  {
    name: 'align_search',
    annotations: READS,
    description: 'Alias of align_ask: the same search of the decision graph, taking the text as `query`. Kept for callers that already use this name; prefer align_ask. Results carry the same `reason` (the stated reason extracted from the commit message, may be null) and `sha`.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query' },
        limit: { type: 'number', description: 'Max results (default: 8)', default: 8 },
      },
      required: ['query'],
    },
  },
  {
    name: 'align_capture',
    annotations: WRITES_ADDITIVE,
    description: 'Capture a decision from ANY tool - a Slack thread, Jira ticket, GitHub PR, Confluence/doc URL, or raw text. Call this whenever a decision gets made in conversation so the cross-tool decision graph stays current and relationships across tools can be detected.',
    inputSchema: {
      type: 'object',
      properties: {
        input: { type: 'string', description: 'URL or text content of the decision to capture' },
      },
      required: ['input'],
    },
  },
  {
    name: 'align_check_drift',
    annotations: WRITES_ADDITIVE,
    description: 'Check whether one piece of code, config or documentation still matches one decision you already have the id of (from align_search or align_ask). Use it to ask "has this file moved away from what we decided?". To check a proposed change against every decision, use align_check_alignment instead. Local mode returns `score` (embedding similarity, 0 to 1) and `drifted` (true when the score is below 0.5). Both are null, with a `note`, when the decision has no comparable embedding. A similarity score is a hint, not a verdict. On a team graph a model judges it instead: `result.drift_detected`, a severity and a recommended action, and the check is saved against the decision.',
    inputSchema: {
      type: 'object',
      properties: {
        decision_id: { type: 'string', description: 'ID of the decision to check against' },
        content: { type: 'string', description: 'Code or config content to compare' },
        source_type: { type: 'string', description: 'Type of content: code, config, documentation' },
      },
      required: ['decision_id', 'content'],
    },
  },
  {
    name: 'align_get_impact',
    annotations: READS,
    description: 'List the decisions linked to one decision, to see what rests on it before you change, reverse or retire it. Local mode returns `upstream` (links from other decisions to this one, such as a newer decision that supersedes it) and `downstream` (links from this one to others), one hop each, and every link names its relation. On a team graph it walks up to 5 hops and returns `dependencies` (what this decision is built on) and `impact` (what depends on it). For the full story of a topic, use align_get_topic_timeline.',
    inputSchema: {
      type: 'object',
      properties: {
        decision_id: { type: 'string', description: 'Decision ID to analyze' },
      },
      required: ['decision_id'],
    },
  },
  {
    name: 'align_get_conflicts',
    annotations: READS,
    description:
      'List conflicts and contradictions in the decision graph. conflict_count is the exact total; the links list holds one page, and a message says when there are more than it shows - never present the listed links as the complete set unless they match conflict_count.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'align_get_related_decisions',
    annotations: READS,
    description: 'BEFORE editing a file or module, call this to learn what was already decided about it across all the user\'s connected tools (not just code) - surfacing the cross-tool context an agent would otherwise miss. To answer a question about why something is the way it is, use align_ask instead.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'File path or module name' },
        context: { type: 'string', description: 'What you are about to change, in plain words. Decisions are found by meaning, so a bare path finds little.' },
      },
      required: ['file_path'],
    },
  },

  /**
   * The timeline trio, ported from the hosted server (mcp-align).
   *
   * APPENDED rather than ranked high on purpose. Order is the ranking an agent reads off
   * tools/list, and the existing eight encode the "prescription over retrieval"
   * decision with the pre-flight check leading. Re-ranking that is a separate product call;
   * the lever for routing an agent to the timeline tool is the instructions line above,
   * which names it for exactly the questions it answers.
   *
   * All three are READS, so the write set stays at two (mcp-tool-annotations.test.ts).
   *
   * Registered next to each other, and the descriptions do the disambiguating, because the
   * names are one word apart and an agent picks from descriptions alone.
   */
  {
    name: TOPIC_TIMELINE_TOOL,
    annotations: READS,
    // The full-render prose is GATED, not merely preceded by a compact sentence: this is the
    // one surface some clients act on alone, and a description that says compact-by-default
    // and then unconditionally prescribes the walk talks the default out of existence. The
    // gate phrase is shared with the per-result message via STORY_GATE so the two surfaces
    // cannot drift.
    description:
      `Everything the team ever decided about a TOPIC, in time order, across every connected tool. Use for "what is the story on X", "how did we end up here", or onboarding onto an unfamiliar area. Includes superseded and archived decisions, because the retired past is what explains why the current answer is current.${TOPIC_TIMELINE_DISAMBIGUATION} Answer compactly by default: the current standard first in one sentence, the contested line when decisions disagree, up to three pivotal dated steps, a one-line chain summary, and the sharpest open question the chain leaves open - then offer the rest. Only when the user ${STORY_GATE} or asks the follow-up, render the full timeline: walk the supersession chain oldest first - which decision replaced which, active vs superseded - with each step's why from ${DECISION_RATIONALE_TOOL}, keep each decision's source_url inline with that decision rather than in a trailing sources list, put the status beside the title, and close with the still-open risks, each naming which decision it came from. When the payload carries \`still_open\`, those are the decisions' own stated open questions - close on them.`,
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'The topic to trace, e.g. "connection pooling" or "authentication strategy"' },
        limit: { type: 'number', description: 'Max decisions to return (default 50, capped at 200)' },
      },
      required: ['topic'],
    },
  },
  {
    name: DECISION_RATIONALE_TOOL,
    annotations: READS,
    description: 'Retrieve the rationale, goals, risks, and context behind a specific decision, plus its acceptance criteria and actions when stored (often the concrete fix or command the decision prescribes). Use this when you need to understand WHY a decision was made - the reasoning, trade-offs, and constraints that led to it - or exactly what it requires.',
    inputSchema: {
      type: 'object',
      properties: {
        decision_id: { type: 'string', description: 'The decision ID to retrieve rationale for' },
      },
      required: ['decision_id'],
    },
  },
  {
    name: DECISION_TIMELINE_TOOL,
    annotations: READS,
    description: 'Get the chronological history of events for a decision - when it was created, when conflicts were detected, when it was acknowledged or resolved. Use to understand how a decision has evolved over time.',
    inputSchema: {
      type: 'object',
      properties: {
        decision_id: { type: 'string', description: 'The decision ID to get history for' },
      },
      required: ['decision_id'],
    },
  },
  // L3 and L5: appended, so the ranking an agent reads off tools/list (the check first) is unchanged.
  BACKFILL_TOOL_SCHEMA,
  SYNC_TOOL_SCHEMA,
  SCOPE_TOOL_SCHEMA,
  // LM: appended, so the ranking an agent reads off tools/list is unchanged.
  MARK_TOOL_SCHEMA,
  // L9: appended after align_mark.
  SHARE_TOOL_SCHEMA,
  // Appended after align_share.
  SHARE_STATUS_TOOL_SCHEMA,
  // Appended after align_share_status.
  BACKLOG_TOOL_SCHEMA,
  // Appended last: the pre-flight check keeps the lead.
  {
    name: 'align_stale_code',
    annotations: READS,
    description: 'List code in the current repository still built on a decision that a later decision replaced, with line counts and ranges per file. Only links a person confirmed, unless include_ai is true. Run it inside the repository; needs full git history.',
    inputSchema: {
      type: 'object',
      properties: { include_ai: { type: 'boolean', description: 'Also use AI-suggested supersedes links nobody confirmed (labelled in the result)' } },
    },
  },
  ARCHIVE_TOOL_SCHEMA,
  RESTORE_TOOL_SCHEMA,
];

/**
 * --created-before is a harness/audit-only bound (AlignBench's align arm
 * passes it so it cannot see decisions the graph captured after a corpus item's frozen
 * `asOf`), and every deployment mode - cloud, self-host, and true local-embedded - carries
 * the same as-of correctness guarantee. Fail closed at startup rather than silently
 * accepting a value that does nothing:
 *
 * - Anything that is not an offset-bearing ISO-8601 instant is rejected the same way the
 *   gateway's own `created_before` filter rejects it (services/gateway/src/routes/
 *   decisions/smartSearchFilters.ts) - a bare calendar date (the shape the benchmark
 *   corpus's `asOf` field itself carries) is refused rather than coerced, because the
 *   caller must decide the instant in UTC, not have Postgres (or, locally, a string
 *   comparison against SQLite's `created_at`) resolve a date-only literal against the
 *   session TimeZone.
 *
 * The local-embedded rejection that used to sit here is gone: "there is no cutoff
 * concept locally" described the implementation of the day, not a reason. The local graph
 * stores every decision and edge with a real `created_at`, so `createLocalGatewayClient`
 * now honours the bound the same way the cloud query does (see its `searchDecisions` and
 * `relationFieldsFor`) - a local-only user, the most privacy-sensitive path in the product,
 * no longer gets the weakest correctness guarantee.
 */
const OFFSET_ISO_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

// Copilot (#302, mcp.ts:514): the pattern above checks SHAPE, not that the digits form a
// real calendar instant - `Date.parse` silently rolls a non-existent day into the next
// month (`2026-02-31T00:00:00Z` -> 2026-03-03) instead of rejecting it, so a corrupted
// cutoff could pass the shape check and the fail-closed contract would be lying. This
// reconstructs the instant from its own matched components and rejects any value whose
// round trip does not land back on the digits the caller typed - which is what a bare
// `Date.parse` cannot distinguish from a value it silently normalised.
function isRealCalendarInstant(value: string, match: RegExpExecArray): boolean {
  const [, year, month, day, hour, minute, second] = match.map(Number) as unknown as number[];
  const asUtc = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (Number.isNaN(asUtc.getTime())) return false;
  return (
    asUtc.getUTCFullYear() === year &&
    asUtc.getUTCMonth() === month - 1 &&
    asUtc.getUTCDate() === day &&
    asUtc.getUTCHours() === hour &&
    asUtc.getUTCMinutes() === minute &&
    asUtc.getUTCSeconds() === second
  );
}

// `_env` stays in the signature for call-site compatibility (the one call site below, and
// every test, passes it) even though the format check no longer branches on the mode.
export function validateCreatedBeforeFlag(value: string, _env: EnvironmentConfig): void {
  const match = OFFSET_ISO_PATTERN.exec(value);
  // The offset's own range (e.g. +99:99) and an out-of-range hour/minute/second (25:00,
  // 00:61) are already rejected by Date.parse below - only the calendar-day case needs
  // the reconstruction above, since JS normalises it instead of erroring.
  if (!match || Number.isNaN(Date.parse(value)) || !isRealCalendarInstant(value, match)) {
    throw new Error(
      `--created-before must be an offset-bearing ISO-8601 timestamp, e.g. ` +
      `2026-08-11T00:00:00.000Z - a bare date is not enough, it must resolve to one real instant. Got: ${value}`,
    );
  }
}

export function registerMcpCommand(program: Command): void {
  program
    .command('mcp')
    .description('Run Align as an MCP server for any MCP-capable agent (Claude, Cursor, VS Code, Windsurf, Zed, Codex, Gemini, ...)')
    .option('--env <env>', 'Environment')
    .option('--setup', 'Interactively configure your MCP-capable agents to use Align as an MCP server')
    .option('--install', 'Configure agents - alias for --setup')
    .option('--remove', 'Remove Align from your agents\' MCP config, and the tool-call check with it')
    .option('--check-tool-calls', 'Ask Align before your agents write to tools such as Linear or Jira. Shows what is sent and asks first')
    .option('--approve', 'With --check-tool-calls: turn it on without a question (for a script)')
    .option('--created-before <iso>', 'Hide decisions captured at or after this ISO-8601 instant (benchmark/audit use)')
    // Rendered, not spelled: help text is copied by hand, and on Windows the bare
    // `align` is the align.cmd shim a client cannot spawn.
    .addHelpText('after', `
Claude Code config (~/.claude.json or workspace .mcp.json):
  {
    "mcpServers": {
      "align": ${JSON.stringify(alignServerEntry('mcpServers'))}
    }
  }
`)
    .action(async (opts: { env: EnvName; setup?: boolean; install?: boolean; remove?: boolean; checkToolCalls?: boolean; approve?: boolean; createdBefore?: string }) => {
      if (opts.remove) {
        await runMcpRemove();
        return;
      }
      if (opts.checkToolCalls) {
        p.intro(commandIntro('align mcp --check-tool-calls'));
        const env = resolveEnv(opts.env);
        const end = await offerToolCallChecksFor({ env, approve: opts.approve });
        p.outro(end.refused ?? end.said);
        if (end.refused !== null) process.exitCode = 1;
        return;
      }
      if (opts.setup || opts.install) {
        // A typed name is checked before it is written into an agent's config: `--env acmee` must not be stored as if it meant something.
        await runMcpSetup(opts.env === undefined ? undefined : resolveEnv(opts.env));
        return;
      }

      const config = createConfigStore();
      // Local mode serves every tool this server exposes, so a no-account user who ran
      // `align local start` is routed there rather than at an anonymous cloud gateway -
      // otherwise the agent's very first call 401s. A logged-in user is never redirected.
      // A machine with nothing set up serves the local graph too, not an anonymous cloud gateway.
      const { name: resolvedEnv, env: held } = resolveMcpEnvironment(opts.env, config);
      const env = config.getAgentConnect(resolvedEnv) === null ? held : { ...held, agentDestination: true };
      // A destination `align connect agents` made must still hold the agent token it saved. Anything else (a hand
      // edit, or a login that reached the name) would run the agents as a person. stderr only: stdout is the protocol channel.
      const swapped = mcpRefusalForSwappedToken(config, resolvedEnv, env.authToken, env.gatewayUrl);
      if (swapped !== null) {
        process.stderr.write(`${swapped}\n`);
        process.exit(1);
      }
      const client = createGatewayClient(env);

      // Fail closed BEFORE the server ever connects - a bound that silently does
      // nothing is worse than no bound.
      if (opts.createdBefore !== undefined) {
        validateCreatedBeforeFlag(opts.createdBefore, env);
      }

      const server = new Server(
        { name: 'align', version },
        { capabilities: { tools: {} }, instructions: instructionsFor(env) },
      );

      wireListTools(server, env, opts.createdBefore);
      wireCallTool(server, client, env, opts.createdBefore);

      // MCP protocol requires clean stdout; log startup to stderr
      // The cutoff is named in the banner whenever one is set, so a benchmark
      // run's own transcript records that the bound was active - a bound nobody can see in
      // the log is a bound nobody can audit afterwards.
      const createdBeforeSuffix =
        opts.createdBefore !== undefined ? `, created-before: ${opts.createdBefore}` : '';
      process.stderr.write(
        `align mcp server started (env: ${resolvedEnv}, gateway: ${env.gatewayUrl}${createdBeforeSuffix})\n`,
      );
      // A URL asks someone to go figure it out later; the invite command is
      // something they can act on right there. See invite-prompt.ts.
      process.stderr.write(`${inviteNudgeLine('value')}\n`);

      const transport = new StdioServerTransport();
      await server.connect(transport);
    });
}

/**
 * The undo for the automatic wiring setup does.
 *
 * Setup connects detected agents without asking, which is only defensible because the write
 * is additive and reversible. This is that reversibility, and it needs to be one command -
 * "delete the align key from each of these JSON files" is not an undo anyone will perform.
 *
 * No prompt: the user typed --remove. Asking them to confirm the thing they just asked for
 * is the ceremony this whole change is about removing.
 */
async function runMcpRemove(): Promise<void> {
  p.intro(commandIntro('align mcp --remove'));

  const toolCallHooks = removeToolCallChecks();
  const editors = detectEditors();
  if (!editors.length && toolCallHooks > 0) {
    p.outro('Done. Restart your agent.');
    return;
  }
  if (!editors.length) {
    p.log.info('No MCP agent detected on this machine, so there is nothing to remove here. Files align wrote into a project (.mcp.json, CLAUDE.md, AGENTS.md, hooks) are taken out by `align use --undo`.');
    p.outro('Done.');
    return;
  }

  let removed = 0;
  for (const target of editors) {
    try {
      if (removeMcpConfig(target)) {
        removed++;
        p.log.success(`${target.name}: align removed from ${[target.configPath, target.hooks?.path].filter(Boolean).join(' and ')}`);
      } else {
        // Said explicitly rather than silently skipped: "nothing happened" and "it was never
        // there" look identical otherwise, and only one of them is reassuring.
        p.log.info(`${target.name}: no align entry, nothing to remove`);
      }
    } catch (err) {
      p.log.warn(`${target.name}: ${(err as Error).message}`);
    }
  }

  p.outro(
    removed > 0
      ? `Removed from ${removed} agent${removed === 1 ? '' : 's'}. Restart your editor. ${chalk.dim('align mcp --setup')} puts it back.`
      : 'Nothing to remove.',
  );
}

async function runMcpSetup(env?: EnvName): Promise<void> {
  p.intro(commandIntro('align mcp --setup'));

  const editors = detectEditors();
  if (!editors.length) {
    // Rendered from alignServerEntry rather than hand-built. This branch used to
    // spell `"command": "align"` itself, which is the one thing a Windows client cannot
    // spawn - and this is the branch that hands the config to a HUMAN to paste, so a wrong
    // one here is copied by hand into the file we were not allowed to write.
    const entry = JSON.stringify(alignServerEntry('mcpServers', env === 'prod' ? undefined : env));
    p.log.warn(
      'No MCP agent detected automatically. Align works with any MCP-capable agent.\n' +
      'Add this config manually to your agent\'s MCP settings:\n\n' +
      `  { "mcpServers": { "align": ${entry} } }`,
    );
    p.outro('Done.');
    return;
  }

  p.log.info(`Detected ${editors.length} agent${editors.length > 1 ? 's' : ''}:`);
  for (const e of editors) p.log.info(`  ${e.name} - ${e.configPath}`);
  console.log('');

  const selected = await p.multiselect({
    message: 'Which agents should use Align as an MCP server?',
    options: editors.map(e => ({ value: e.name, label: e.name })),
    required: true,
  });
  if (p.isCancel(selected)) { p.cancel('Cancelled.'); process.exit(0); }

  for (const name of selected as string[]) {
    const target = editors.find(e => e.name === name)!;
    const spinner = p.spinner();
    spinner.start(`Configuring ${name}...`);
    try {
      // Explicit, so it overwrites by design - this is how a user SWITCHES an agent to the local
      // graph. Say so when it replaced an entry that pointed somewhere else.
      const replaces = env === 'local' && alignEntryTargetsElsewhere(target);
      let editedHook: string | undefined;
      const files = writeMcpConfig(target, env === 'prod' || !env ? undefined : env, undefined, (f) => { editedHook = f; });
      spinner.stop(`${name}: align added to MCP servers${target.hooks ? ', pre-edit check hooked' : ''} (${files.join(', ')})${replaces ? ' - replaced the existing align entry, which pointed at a non-local graph' : ''}`);
      if (editedHook) p.log.warn(editedHookNotice(editedHook));
      const trust = codexHookTrustNotice(target.hooks, files);
      if (trust) p.log.info(trust);
    } catch (err) {
      spinner.stop(`${name}: failed - ${(err as Error).message}`);
    }
  }

  await offerToolCallChecksFor({ env: resolveEnv(env), agents: selected as string[], quiet: true });

  const outroText = `${chalk.green('Done.\n\n')}Restart your editor, then ask:\n${chalk.dim('  "What has my team decided about authentication?"\n\n')}${chalk.dim(inviteNudgeLine('value'))}`;
  p.outro(outroText);
}
