import type { EnvironmentConfig } from './config.js';
import { LOCAL_DEFAULT_GATEWAY_URL } from './config.js';
import { notSetUpMessage } from './not-set-up.js';
import { createLocalGatewayClient } from './local-gateway-client.js';
import type { TopicTimelineResult } from './mcp-timeline-tools.js';
import type { DecisionRelation } from './decision-relations.js';
import type { Judge } from './judge-caveat.js';
import type { StarterRuleOffer } from './inline-rules.js';
import pkg from '../../package.json' with { type: 'json' };

/** Page size for GET /import/suggestions: the gateway's cap (it returns 50 when none is sent). */
const SUGGESTION_PAGE_SIZE = 100;

/**
 * Identify the CLI to the gateway on every call.
 *
 * Without this the CLI is anonymous - a request from `align` carries exactly the same
 * identifying headers as one from the web app, so cloud-mode CLI usage is only visible as
 * generic tenant activity and CLI retention cannot be counted at all.
 *
 * Read from package.json rather than a literal so a release cannot ship a stale version
 * string, which would make the number wrong in the one direction nobody would notice.
 */
/**
 * One path segment for an id, safe against dot-segment normalisation.
 *
 * ENCODING IS NOT ENOUGH, and that is the whole reason this function exists rather than a
 * bare `encodeURIComponent` call. Three measurements, in order:
 *
 *   `/snapshots/${id}`                     with id `../auth/me` -> pathname `/auth/me`
 *   `/snapshots/${encodeURIComponent(id)}` with id `..`         -> pathname `/`
 *   `/snapshots/${'%2E%2E'}`               (dots encoded too)   -> pathname `/`
 *
 * The first was #296's defect and the second was the residual half Copilot caught on #298
 * (inline at :494). The third is why its suggested "path-segment encoder that prevents
 * dot-segment normalization" does not exist: the WHATWG URL spec DECODES `%2e` when it tests a
 * segment for single-dot and double-dot, so no escaping can hide a dot segment from it.
 *
 * So the only safe answer is to REFUSE. A decision id, a check-event id and a snapshot id are
 * opaque identifiers - never `.`, never `..` - so nothing legitimate is being rejected, and
 * failing loudly here beats sending a request whose path resolves somewhere the caller never
 * named while their PAT rides along.
 *
 * WHICH LINE IS THE CONTROL: the `encodeURIComponent` return, not the decode above it. A guard
 * with no decode at all refuses the same set, because `encodeURIComponent` emits `%` only as
 * `%25`, so `%2e`, `.%2e` and `%2e%2e` are unreachable from its output and only a literal `.`
 * or `..` can still produce a dot segment (measured over 68,064 constructions: 0 escapes either
 * way). The decode buys STRICTNESS - `%2e%2e` is refused loudly instead of being sent safely as
 * `%252e%252e` - and one pass is the right depth, since `%252e%252e` decodes to `%2e%2e`, which
 * the URL parser keeps literal. Stated because the previous wording credited the decode with
 * the safety, and a comment that names the wrong control is what gets deleted first.
 *
 * Verified at the real boundary, not only through `new URL()`. Against live prod:
 *   GET /health                     -> 200   (control: reachable, unauthenticated)
 *   GET /snapshots/../../health     -> 200   <- the raw traversal REACHES another route
 *   GET /snapshots/..%2F..%2Fhealth -> 401   (%2F and %2f alike: the proxy keeps it literal)
 */
export function encodePathSegment(value: string): string {
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // A malformed escape is not a dot segment; let it through to be encoded and 404.
  }
  // An EMPTY or whitespace-only segment is refused, and the reason is NOT that `/snapshots/`
  // reaches the collection - measured against the gateway's pinned fastify 5.12.1, it does not:
  //   GET /snapshots  -> 200 LIST
  //   GET /snapshots/ -> 200 GET /snapshots/:id with id ""   <- find-my-way matches an empty param
  // So an empty id stays on the member route and fails at the lookup instead. The refusal is
  // still right, for the contract rather than the routing: this function promises the segment
  // cannot change the endpoint, and a value that addresses no member is not an id. Not reachable
  // through an MCP tool anyway, since dispatchTool refuses an empty required argument first.
  if (decoded === '.' || decoded === '..' || decoded.trim() === '') {
    throw new GatewayError(
      `Refusing to request a path built from the id ${JSON.stringify(value)}: a "." or ".." ` +
        'segment is resolved away by URL normalisation and an empty one addresses the ' +
        'collection, so the request would reach a different endpoint than the one named. ' +
        'Pass a real decision id.',
      0,
    );
  }
  try {
    return encodeURIComponent(value);
  } catch (err) {
    // A lone surrogate makes encodeURIComponent throw URIError. Nothing is sent either way, so
    // this is legibility, not safety: the template is evaluated before `request()` is entered,
    // so the raw URIError escapes past its catch and reads as a crash rather than a rejected id.
    throw new GatewayError(
      `Refusing to request a path built from the id ${JSON.stringify(value)}: it is not valid ` +
        `text for a URL (${err instanceof Error ? err.message : String(err)}). Pass a real decision id.`,
      0,
    );
  }
}

export const CLIENT_IDENTITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'x-align-client': 'cli',
  'x-align-client-version': pkg.version,
  'User-Agent': `@aligndottech/cli/${pkg.version}`,
});

/**
 * What getConflicts returns. `conflict_count` is the gateway's exact whole-set
 * total (`pagination.total_count`, computed without any cursor), so it stays honest however
 * many links the page holds; `showing` and `message` appear only when the rendered list is
 * smaller than that total. Declared here, not re-typed in tests - the MCP tool serialises
 * this object straight into an agent's context.
 */
export interface ConflictsResult {
  links: unknown[];
  pagination?: Record<string, unknown>;
  conflict_count: number;
  showing?: number;
  message?: string;
  /** Local graph only: how to read the labels (local-conflicts-note.ts). */
  note?: string;
}

export interface ConnectorInfo {
  key: string;
  name: string;
  status: 'active' | 'inactive' | 'error';
  configured: boolean;
  description?: string;
}

export interface ConnectorHealth {
  status: 'healthy' | 'unhealthy' | 'unknown';
  connector: string;
}

export interface CapturedDecision {
  id: string;
  title: string;
  summary: string;
  platform: string;
  status?: string;
  /**
   * Where it was decided. The /snapshots wire has always carried this
   * (gateway listSnapshots selects it); the type just never declared it,
   * so nothing downstream could cite a decision.
   */
  source_url?: string | null;
  /** The minute the row was imported (local) or captured (cloud). */
  created_at?: string;
  /** When the decision was MADE, from the source's own timestamp. Absent, never
   *  null, when the source did not say. The local client returns it whenever the row has
   *  one; the cloud gateway stores it from ingest (this client renames the item's
   *  created_at to decided_at on the wire) and returns it where its routes select it. */
  decided_at?: string;
  /** Who decided, and whether a human has stood behind it. Present on every local
   *  payload; the cloud returns them where its routes select them (the provenance
   *  view, and `/snapshots` once it is widened). 'unknown' is a row captured before
   *  decider tracking. Ratification is not restricted to agent-decided rows - `align
   *  ratify` accepts any local id - so `ratified` can be true on a human row too; it is
   *  only *shown* for an agent claim, because deciderLabel returns null unless
   *  decider_kind is 'agent'. */
  decider_kind?: 'human' | 'agent' | 'unknown';
  ratified?: boolean;
  ratified_at?: string | null;
  ratified_by?: string | null;
  ai?: {
    risks?: string[];
    actions?: Array<{ text: string }>;
    decisions?: string[];
  };
}

export interface SearchResults {
  results: Array<{
    id: string; title: string; summary: string;
    // Optional: local-embedded has no typed supersession data to back a status claim, so it
    // omits the field rather than asserting one. The cloud gateway
    // still returns a real value here.
    status?: string;
    similarity?: number; author?: DecisionAuthor | null; created_at?: string;
    // The source's own date, beside created_at and never instead of it - two
    // fields, two meanings. Local search always carries it when the row has one; cloud
    // search has selected it (align-stack snapshotSearch.ts).
    decided_at?: string;
    // Attribution an agent needs to CITE a decision rather than just repeat its
    // title: which repository it came from, how a human writes it (align-cli#76),
    // and the URL it was decided at. Optional because a decision from Slack or a
    // meeting has no repository, and omitting beats emitting an empty string.
    platform?: string; source_url?: string; repository?: string; cite?: string;
    // The same provenance CapturedDecision carries, so an agent citing a search
    // hit can say whether it is a ratified rule or an unratified claim.
    decider_kind?: 'human' | 'agent' | 'unknown'; ratified?: boolean; ratified_at?: string | null; ratified_by?: string | null;
    // Present only in cloud mode, where a hosted UI can actually serve it.
    decision_url?: string;
    // Local-only (decision_refs lives in the local SQLite graph, not the
    // hosted gateway yet) - what this decision's text points at, so `align ask` can
    // name a gap on the decision it just returned.
    external_references?: Array<{ ref: string; platform: string }>;
    // Relation context the CLOUD gateway attaches to a non-active hit: what REPLACED this
    // (align-stack) and what CONTESTS it. Both are absent on an active
    // decision, and absent in local-embedded mode - not because the local graph cannot HOLD a
    // typed edge (it can; the relabel is a one-time repair, not a rule on insert) but
    // because local search never reads `decision_links` at all. Absent, never null: a null
    // reads as "checked, and there is none", which is a claim nobody made. Declared here
    // so the fields are part of this client's contract rather than surviving on the strength of
    // serializeMcpResult happening to be a denylist. See lib/decision-relations.ts.
    successor?: DecisionRelation;
    conflicts_with?: DecisionRelation;
    // Up to 3 LATER decisions on this row's topic, on any status. Cloud and local both send it
    // (local: local-later-on-topic.ts, dated by decided_at). An entry with no `relation` was
    // never linked - "newer and similar", not "replaced this".
    later_on_topic?: DecisionRelation[];
  }>;
  count: number;
  strategy: 'semantic' | 'keyword';
  /**
   * Which repo local mode scoped this search to, or null if it searched
   * everything (outside a git repo, or `--all`). Absent in cloud mode, which has no
   * repo dimension - a caller distinguishes "unscoped" (null) from "not applicable"
   * (undefined) when deciding whether to print "answering from X".
   */
  scope?: string | null;
  /** LM, local only: decisions a person's marks kept out of this answer, with who marked each and when. */
  notes?: string[];
}

/**
 * Why an alignment check could not reach a verdict.
 *
 * The `brain_*` codes come from the cloud gateway (`/alignment/check`), the rest
 * from the local embedded client. Both are listed because this one type describes
 * both clients' responses, and an agent branching on `reason` sees either.
 *
 * This spells the local half twice, here and as `ClassifierFailureReason`. That drift
 * cannot ship silently: `local-gateway-client.ts` assigns one to the other, so adding a
 * classifier reason without adding it here fails `tsc`, which is how it was found.
 */
export type UnknownReason =
  | 'brain_timeout'
  | 'brain_error'
  | 'brain_degraded'
  | 'no_llm_key'
  | 'classifier_error'
  | 'classifier_unparseable'
  | 'unvetted_local_model'
  /** Local check: more written rules named what the change touches than one check judges (check-rules.ts). */
  | 'rules_not_checked';

export interface AlignmentResult {
  /**
   * `unknown` means the check did NOT run - it is not a pass. Anything that cannot
   * produce a verdict (no LLM key, a classifier that timed out, unparseable output)
   * lands here rather than in `aligned`, so a consumer that branches on `status`
   * cannot mistake "could not check" for "checked, no conflict".
   */
  // 'retrieved' = related decisions only, NOT adjudicated (gateway #1415, depth:'related').
  // 'question' = the only conflicts are a model's verdict (basis 'model'). Exit 0, never a refusal: a question for the
  // decision's owner. 'conflicting' is kept for a result that refuses, so a reader that stops on it stops only on a real refusal.
  status: 'aligned' | 'conflicting' | 'question' | 'no-context' | 'unknown' | 'retrieved';
  /** Which model answered, when this CLI asked it itself (local graph, --decisions-file). A hosted gateway sends none. */
  judge?: Judge;
  /** Populated only when `status` is `unknown`. */
  reason?: UnknownReason;
  /**
   * WHICH KIND of unknown, and therefore what remedies it.
   *
   * 'unavailable' - the check could not run, and a re-run can heal it.
   * 'non_verdict' - the judge ran and abstained. A re-run returns the same answer forever,
   *   so only a person can move it.
   *
   * Optional because an older gateway does not send it, and a consumer must treat its
   * absence as "cannot tell" rather than as either class.
   */
  reason_class?: 'unavailable' | 'non_verdict';
  /**
   * The persisted event id behind this result - present on conflicting verdicts and
   * stable non-verdicts, absent on aligned/no-context and on outages, so its absence is
   * what stops a person signing off an outage. `align adjudicate` takes it (the gateway
   * refuses adjudication of anything but a non-verdict); for a conflict it is what
   * rating and the PR-outcome join key on.
   */
  check_event_id?: string;
  /**
   * A named person's answer for this exact content, if one already exists.
   *
   * The nested keys are camelCase while every other wire type in this file is snake_case,
   * which looks like a mistake and is not. `request()` returns `res.json()` untransformed,
   * so these have to match the gateway byte for byte, and its repository maps the row there:
   * `adjudicatedBy: row.adjudicated_by` (align-stack, PostgresCheckAdjudicationRepository's
   * toRecord). The outer key is snake_case because the ROUTE spells it, and the inner ones
   * are camelCase because a use case does - two writers, one payload. Verified against the
   * merged gateway rather than assumed; change either side and both move.
   */
  prior_adjudication?: {
    verdict: 'accepted' | 'conflicting';
    adjudicatedBy: string;
    adjudicatedAt: string;
    checkEventId: string;
  };
  confidence: number;
  relevant_decisions: Array<{
    id: string; title: string; summary: string; similarity: number; url?: string;
    /** The link that opens this decision in Align; the gateway sends it when it knows its app URL. */
    decision_url?: string;
    /** When the source says it was decided (ISO-8601), and the minute it was imported. Local mode today. */
    decided_at?: string; created_at?: string;
    // Local mode always; cloud once it labels check output.
    decider_kind?: 'human' | 'agent' | 'unknown'; ratified?: boolean; ratified_at?: string | null; ratified_by?: string | null;
    /** LM, local only: a decision a person marked as replaced, with the one that replaces it. */
    status?: 'superseded'; successor?: { id: string; title: string; source_url?: string; relation: string };
    /** Local only: decisions that replace ONE rule in this row (not the whole row, which is why `status` stays unset). */
    partly_replaced_by?: Array<{ id: string; title: string }>;
  }>;
  /**
   * Confirmed rules this change may break that nothing stops: a model's view, or a rule that needs its owner's yes
   * (`approval`). An Ask, whatever `status` says. `title` is null for a rule this caller cannot see.
   */
  possible_clash?: Array<{ decision_id: string; title: string | null; owner: string | null; approval?: true }>;
  /** How many confirmed rules were judged. */
  rules_checked?: number;
  /** False when nothing was judged (only guidance was near): an `aligned` result is then no pass. */
  adjudicated?: boolean;
  /** A program matched a set value and no model judged: on an `aligned` result, no other rule was checked. */
  deterministic?: boolean;
  /** An owner's answer for this exact action. Only `allow_once` and `not_a_conflict` are a yes. */
  ownerVerdict?: { verdict?: string } | null;
  conflicts?: Array<{
    decision_id: string;
    title: string;
    summary?: string;
    url?: string;
    /** The link that opens this decision in Align. */
    decision_url?: string;
    reason: string;
    reasons?: string[];
    severity: 'warning' | 'critical';
    /** LM, local only: this person marked this decision a false alarm once, for another set of files. */
    note?: string;
    /**
     * what found this conflict. 'model' is a model's verdict, which never refuses: it is a question for the
     * decision's owner. 'program' is a deterministic rule (a secret shape, a co-change rule). Absent means a gateway that
     * already decided (it only returns program-found refusals) or one that predates the field, and refuses as before.
     */
    basis?: 'model' | 'program';
  }>;
  /** LM, local only: what this person's marks did to the result (a hit hidden, a hit annotated). */
  notes?: string[];
  /** LM, local only: the files a CONFLICTING check covered, so a verdict can be recorded for exactly that set. */
  checked_files?: string[];
  message: string;
}

export interface WhoAmI {
  user: { id: string; email: string; role: string };
  tenant: { id: string; name: string };
  /** ISO timestamp, or null for a token with no expiry or a cookie session. Absent on a gateway that predates the field. */
  expires_at?: string | null;
}

export interface ImportJob {
  id: string;
  connector_key: string;
  status: string;
  progress: { items_processed: number; suggestions_created: number };
  created_at: string;
}

export interface ScanRun {
  id: string;
  status: string;
  connectors: string[];
  progress: { jobs_total: number; jobs_completed: number; total_suggestions: number };
  created_at: string;
}

export interface Suggestion {
  id: string;
  suggested_title: string;
  confidence: number;
  status: string;
}

export interface Space {
  id: string;
  name: string;
  slug: string;
  space_type: string;
}

export interface DecisionLink {
  id: string;
  relation: string;
  from_decision: { id: string; title: string };
  to_decision: { id: string; title: string };
  confidence: number;
  /** How the link was written: "ai" for a classifier, anything else for a person. Absent on an older gateway. */
  detection_method?: string;
}

export interface DriftItem {
  decision_id: string;
  title: string;
  drift_severity: string;
  drift_summary: string;
  checked_at: string;
}

// "Who to talk to" author and the ingest item shape are the single
// source of truth in @aligndottech/connector-core - imported + re-exported here
// so the rest of the CLI keeps importing them from this module.
import type { FetcherItem as BatchIngestItem, DecisionAuthor } from '@aligndottech/connector-core';
import type { CheckDepth } from './check-depth.js';
export type { DecisionAuthor, BatchIngestItem };

export interface BatchIngestResult {
  snapshots: Array<{
    id: string;
    title: string;
    summary: string;
    analysis?: {
      relatedDecisions: Array<{
        id: string;
        title: string;
        relationship: string;
        confidence: number;
      }>;
    };
  }>;
}

import { visible as visibleText } from './share/visible.js';
export type { BatchResponse as ShareBatchResponse } from './share/wire.js';
import type { BatchResponse as ShareBatchResponse } from './share/wire.js';
import { toBatchDecisions } from './share/payload.js';
import { shareRequestMethods } from './share/requests-client.js';

/** Read a JSON body of at most `max` bytes: a hostile or broken gateway cannot make this process hold an unbounded answer. */
async function readJsonCapped(res: Response, max: number): Promise<unknown> {
  const reader = res.body?.getReader();
  if (!reader) return JSON.parse('null');
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => undefined); throw new GatewayError(`The gateway's answer was larger than ${max} bytes, so it was not read.`, 0); }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export type GlossaryStatus = 'proposed' | 'confirmed' | 'rejected';

/** One row of the gateway's alias glossary (glossaryAlias.ts GlossaryAlias, camelCase on the wire). */
export interface GlossaryAlias {
  id: string;
  alias: string;
  canonical: string;
  status: GlossaryStatus;
  source: 'human' | 'agent' | 'bootstrap' | null;
  createdAt: string;
  approvedBy: string | null;
  approvedAt: string | null;
  rejectedBy: string | null;
  rejectedAt: string | null;
}

/** POST /glossary/bootstrap (bootstrapGlossary.ts BootstrapReport). */
export interface GlossaryBootstrapReport {
  candidates: number;
  proposed: number;
  alreadyKnown: number;
  overProposalCap: number;
  signalRowsOmitted: { scopes: number; teams: number; repoMappings: number };
}

/** A refusal the gateway explained: its error code, its own words, and when a limit lifts. */
export interface GatewayRefusal { code: string; message: string; retryAfter: string | null }

export class GatewayError extends Error {
  constructor(message: string, public readonly statusCode: number, public readonly refusal?: GatewayRefusal) {
    super(message);
    this.name = 'GatewayError';
  }
}

function buildHttpGatewayClient(env: EnvironmentConfig, signal?: AbortSignal) {
  const { gatewayUrl, authToken, tenantId } = env;

  /**
   * `hasBody` decides whether we claim to be sending JSON.
   *
   * Setting `Content-Type: application/json` on a request with NO body makes Fastify reject
   * it with FST_ERR_CTP_EMPTY_JSON_BODY -> 400, before the route handler runs. That broke
   * `align ratify` against the cloud for every id, including valid ones, and the 400 was
   * unattributable: the ratify handler itself can only return 403, 404 or 409.
   *
   * Fixed here rather than at the call site so a future bodyless method cannot reintroduce
   * it. `ratifyDecision` was the only mutating method with no body; every other POST sends
   * one and is unaffected, which the positive control in gateway-client-empty-body.test.ts
   * pins.
   */
  function buildHeaders(hasBody: boolean): Record<string, string> {
    const h: Record<string, string> = {};
    if (hasBody) h['Content-Type'] = 'application/json';
    if (authToken) h['Authorization'] = `Bearer ${authToken}`;
    if (tenantId) h['x-tenant-id'] = tenantId;
    return h;
  }

  /**
   * Refuse a tenant that nothing authenticates, before the request goes out.
   *
   * `ALIGN_TENANT_ID` and `ALIGN_TOKEN` are read independently (`config.ts`), so a tenant
   * with no token is representable. No CLI flow produces it - `login-flow.ts` sets the token
   * first and the tenant only after `/me` succeeds - so it is reachable only by exporting
   * the one variable without the other.
   *
   * Against a gated route that config is a bare 401 explaining nothing. Against an ungated
   * one it is worse: the gateway honours `x-tenant-id` when there is no auth context, so it
   * serves a tenant the caller was never authorised for. Twelve such routes are still
   * ungated, so this is live rather than theoretical.
   *
   * `demo` mode is deliberately exempt. Addressing a local gateway by tenant header with no
   * bearer is precisely what demo mode is for, and an existing test pins it. `local-embedded`
   * never reaches this client at all.
   *
   * Thrown BEFORE request()'s try block on purpose: inside it, the catch rewrites every
   * non-GatewayError into "Cannot reach gateway", which is the opposite of legible.
   */
  function assertAuthenticatedIdentity(): void {
    if (env.mode !== 'auth' || !tenantId || authToken) return;
    throw new Error(
      `A tenant is configured (${tenantId}) but no token is, so this request cannot be authenticated. ` +
      'Run `align login` for this environment. If ALIGN_TENANT_ID is set in your shell, ' +
      'either unset it or set ALIGN_TOKEN alongside it.',
    );
  }

  /**
   * `demo` mode is `local`'s only non-`auth` default (nothing in this CLI sets it
   * deliberately any more - `local-embedded` is what `align setup --local` configures), so
   * a `local` env still carrying it, with the untouched default URL and no token or tenant
   * ever saved, means local mode was never set up here - not "a gateway that happens to be
   * down". A stale or foreign config (e.g. XDG_CONFIG_HOME pointing at a machine that never
   * ran local-embedded setup in this context) resolves to exactly this shape.
   *
   * `gatewayUrl === LOCAL_DEFAULT_GATEWAY_URL` is part of the check on purpose: a self-hosted
   * demo-mode user who pointed ALIGN_GATEWAY_URL somewhere real is left alone, and so is one
   * who saved a token or tenant against it (localEnv in gateway-client.test.ts is exactly that
   * case) - "Cannot reach gateway" stays the honest message for a real, currently-unreachable
   * self-hosted gateway. Thrown before the dial for the same reason
   * assertAuthenticatedIdentity is: inside request()'s try block, the catch rewrites every
   * non-GatewayError into "Cannot reach gateway", which is the opposite of legible here.
   */
  function assertLocalModeConfigured(): void {
    if (env.mode !== 'demo' || authToken || tenantId || gatewayUrl !== LOCAL_DEFAULT_GATEWAY_URL) return;
    throw new Error(
      'Local mode is not set up here. Run `align --local` to create a local decision graph, ' +
      'or pass --env preview / --env prod to use a cloud environment instead.',
    );
  }

  /**
   * A built-in cloud env (prod, preview) at its own default URL with no token
   * means this machine was never set up, which a bare "Gateway returned 401 ... unauthorized"
   * did not say. Thrown before the dial, like the two checks above. A SAVED token the gateway
   * rejects is not this case and still reports the 401. A self-hosted
   * URL (ALIGN_GATEWAY_URL) is left alone: there, no token may be a real request. A tenant with no token is
   * refused by assertAuthenticatedIdentity first. The env is named from the URL, so an ALIGN_GATEWAY_URL
   * pointing a built-in env at the other built-in's URL gets that URL's hint (refusal is still correct).
   */
  function assertSetUp(): void {
    const message = notSetUpMessage(env, gatewayUrl);
    if (message) throw new Error(message);
  }

  async function request<T>(path: string, options: Parameters<typeof fetch>[1] & { maxBytes?: number } = {}): Promise<T> {
    assertAuthenticatedIdentity();
    assertLocalModeConfigured();
    assertSetUp();
    const { maxBytes, ...fetchOptions } = options;
    try {
      const res = await fetch(`${gatewayUrl}${path}`, {
        ...(signal ? { signal } : {}),
        ...fetchOptions,
        // Identity is applied LAST so a caller passing its own `headers` cannot drop it. Every
        // other header stays caller-overridable, as before.
        headers: {
          ...buildHeaders(fetchOptions.body !== undefined && fetchOptions.body !== null),
          ...(fetchOptions.headers as Record<string, string> ?? {}),
          ...CLIENT_IDENTITY_HEADERS,
        },
      });
      if (!res.ok) {
        let detail = '';
        let expired = false;
        let refusal: GatewayRefusal | undefined;
        try {
          const body = await res.json() as any;
          detail = visibleText(String(body?.detail || body?.error || ''));
          // The gateway's 401 text for a dead token is "Invalid or expired ... token". It
          // gives the same text for an unknown token, so say "no longer valid" too. Revoked,
          // deactivated and missing-credential 401s carry other text and keep the generic message.
          expired = res.status === 401 && /\bexpired\b/i.test(String(body?.message ?? ''));
          if (typeof body?.message === 'string') {
            refusal = {
              code: visibleText(String(body.error ?? '')),
              message: visibleText(body.message),
              retryAfter: typeof body.retry_after === 'string' ? visibleText(body.retry_after) : null,
            };
          }
        } catch (_) { /* non-JSON error body */ }
        if (expired) throw new GatewayError('Your login has expired or is no longer valid. Run: align login', 401);
        throw new GatewayError(
          detail ? `Gateway returned ${res.status} for ${path}: ${detail}` : `Gateway returned ${res.status} for ${path}`,
          res.status,
          refusal,
        );
      }
      return (maxBytes === undefined ? res.json() : readJsonCapped(res, maxBytes)) as Promise<T>;
    } catch (err) {
      if (err instanceof GatewayError) throw err;
      throw new GatewayError(`Cannot reach gateway at ${gatewayUrl}`, 0);
    }
  }

  return {
    async whoami(): Promise<WhoAmI> {
      return request<WhoAmI>('/auth/me');
    },

    // GET /integrations returns { all: ConnectorConfig[], enabled: string[] }
    // Merge into a flat ConnectorInfo[] with status derived from the enabled list
    async listConnectors(): Promise<ConnectorInfo[]> {
      const data = await request<{ all: Array<{ key: string; name: string; description?: string }>; enabled: string[] }>('/integrations');
      const enabledSet = new Set(data.enabled);
      return data.all.map(c => ({
        key: c.key,
        name: c.name,
        description: c.description,
        status: enabledSet.has(c.key) ? 'active' : 'inactive',
        configured: enabledSet.has(c.key),
      }));
    },

    // GET /integrations/:key/health returns { ok: boolean }
    async getConnectorHealth(key: string): Promise<ConnectorHealth> {
      try {
        const data = await request<{ ok: boolean }>(`/integrations/${key}/health`);
        return { status: data.ok ? 'healthy' : 'unhealthy', connector: key };
      } catch {
        return { status: 'unhealthy', connector: key };
      }
    },

    // POST /integrations/:key/enable returns { auth_url }
    async startOAuth(key: string): Promise<{ authUrl: string }> {
      const data = await request<{ auth_url: string }>(`/integrations/${key}/enable`, { method: 'POST', body: '{}' });
      return { authUrl: data.auth_url };
    },

    // GET /oauth/cli-start/:key?port=PORT&nonce=NONCE - authenticated, returns browser OAuth URL for CLI flow
    async startCliOAuth(key: string, port: number, nonce: string): Promise<{ authUrl: string }> {
      const data = await request<{ auth_url: string }>(`/oauth/cli-start/${key}?port=${port}&nonce=${nonce}`);
      return { authUrl: data.auth_url };
    },

    async disableConnector(key: string): Promise<void> {
      await request(`/integrations/${key}/disable`, { method: 'POST', body: '{}' });
    },

    // URL capture only — gateway's registry.resolveUrl() handles detection from the URL
    // Raw text capture is not supported by POST /ingest (no cli:// pattern in registry)
    async captureDecision(input: string, platform: string): Promise<CapturedDecision> {
      return request<CapturedDecision>('/ingest', {
        method: 'POST',
        body: JSON.stringify({ source_url: input, platform }),
      });
    },

    // `scope` is accepted so callers (ask, search) can pass the same four arguments
    // regardless of which client resolveEnv handed back - see the file-top comment on
    // "local mode returns the SAME shapes as the cloud client". The cloud gateway has no
    // repo dimension, so this is silently ignored HERE - the
    // command layer is what warns when a user asks for repo scoping in cloud mode,
    // because only it knows whether the user actually typed the flag.
    //
    // `createdBefore` is a NEW, explicitly named third parameter, not a reuse of
    // `_scope` (a different concept - repo scoping vs a time bound) shifted to the fourth
    // slot. Every call site passing a positional `scope` argument had to move it from
    // third to fourth (mcp.ts's dispatchTool, why.ts x3, search.ts) - tsc catches a caller
    // that still sends it third as a type error, since a scope object is not a string.
    async searchDecisions(
      q: string,
      limit = 10,
      createdBefore?: string,
      _scope?: { repo?: string; all?: boolean },
    ): Promise<SearchResults> {
      return request<SearchResults>('/decisions/smart-search', {
        method: 'POST',
        body: JSON.stringify({ q, limit, ...(createdBefore ? { created_before: createdBefore } : {}) }),
      });
    },

    async listDecisions(params: Record<string, string | number | boolean> = {}): Promise<CapturedDecision[]> {
      const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)] as [string, string]));
      return request<CapturedDecision[]>(`/snapshots?${qs}`);
    },

    /** The tenant's starter rules and which it accepted (GET /starter-rules). Cloud only. */
    async getStarterRules(): Promise<{ templates: StarterRuleOffer[] }> {
      return request<{ templates: StarterRuleOffer[] }>('/starter-rules');
    },

    /**
     * SECURITY (Copilot review, #296).
     *
     * `encodeURIComponent` on the segment, matching ratifyDecision and adjudicateCheck in this
     * file and the new getDecisionTimeline. It was the one id-in-path method here that
     * interpolated raw, which was survivable while every caller passed an id the USER had
     * typed - and the timeline tools routed an AGENT-CONTROLLED `decision_id` into it through the
     * rationale tool. `../auth/me` is not an invalid id, it is a different GET endpoint: URL
     * parsing resolves the dot segments before the request leaves, so the caller's PAT is
     * attached to a request for a route they did not name. Measured: the built URL's pathname
     * was `/auth/me`.
     *
     * Encoded at the HTTP boundary and nowhere else, so the LOCAL client keeps the raw id for
     * its database lookup (local-gateway-client.ts getDecision) - encoding there would break a
     * legitimate id containing a reserved character.
     */
    async getDecision(id: string): Promise<CapturedDecision & { external_references: unknown[]; spaces: unknown[] }> {
      return request(`/snapshots/${encodePathSegment(id)}`);
    },

    // `depth: 'related'` returns the same embedding retrieval this endpoint already does and
    // skips the ~11s LLM adjudication (gateway #1415). The editor hook uses it because every
    // host budget is <=10s; `align check` and the PR bot keep the default 'full'.
    // `depth: 'exhaustive'` is the other end: the gateway's similarity cost gate
    // does not skip adjudication, for callers whose failure policy makes `unknown` fatal.
    // Requires a gateway that knows the member - an older one rejects the VALUE with a 400
    // (unknown keys it strips, unknown enum values it refuses), so ship the gateway first.
    /**
     * Answer a check that reached the judge and declined to rule.
     *
     * The gateway refuses a caller it can identify as an agent, so this is a human's act by
     * construction rather than by convention. It also refuses an event that is not a
     * non-verdict, which is why there is no verdict vocabulary for "could not check" here:
     * an outage is not something a person can sign off.
     */
    /**
     * The human act, cloud half - the route, which refuses a service
     * account (403) so an agent cannot ratify its own premise. `opts` is accepted for
     * signature parity with the local client and ignored: the cloud attributes the act to
     * the logged-in user, never to a name the caller supplies.
     */
    async ratifyDecision(
      id: string,
      _opts?: { ratifiedBy: string },
    ): Promise<{ alreadyRatified: boolean; ratifiedBy: string | null; ratifiedAt: string | null }> {
      const res = await request<{ already_ratified: boolean; ratified_by: string | null; ratified_at: string | null }>(
        `/decisions/${encodePathSegment(id)}/ratify`,
        { method: 'POST' },
      );
      return { alreadyRatified: res.already_ratified, ratifiedBy: res.ratified_by, ratifiedAt: res.ratified_at };
    },

    /**
     * The org alias glossary (gateway routes/glossary/glossaryRoutes.ts). Cloud only;
     * the local client has none, so the local-mode proxy answers these with its cloud-only error.
     * Read and propose only: confirm and reject are a person's act in the web app (/settings/glossary),
     * so this client has no call for them.
     * `omitted` is how many rows the gateway's list cap left out.
     */
    async listGlossaryAliases(status?: GlossaryStatus): Promise<{ aliases: GlossaryAlias[]; omitted: number }> {
      const query = new URLSearchParams(status ? { status } : {}).toString();
      return request(['/glossary/aliases', query].filter(Boolean).join('?'));
    },

    /** Propose aliases from signals the gateway already holds. Writes `proposed` rows only. */
    async bootstrapGlossary(): Promise<GlossaryBootstrapReport> {
      return request('/glossary/bootstrap', { method: 'POST', body: '{}' });
    },

    async adjudicateCheck(
      eventId: string,
      verdict: 'accepted' | 'conflicting',
      note?: string,
    ): Promise<{
      verdict: 'accepted' | 'conflicting';
      adjudicatedBy: string;
      alreadyAdjudicated: boolean;
    }> {
      return request(`/alignment/checks/${encodePathSegment(eventId)}/adjudicate`, {
        method: 'POST',
        body: JSON.stringify({ verdict, ...(note ? { note } : {}) }),
      });
    },

    async checkAlignment(
      diff: string,
      context?: string,
      opts: {
        depth?: CheckDepth;
        title?: string;
        /** Local retrieval only: a second query for the edit hook. The cloud gateway never receives it. */
        intent?: string;
        /** Local retrieval only: target paths for a multi-file edit so affects: globs match every file. Never sent. */
        paths?: string[];
        /**
         * Who is running the check ('github-actions' from the align-check action)
         * and what it is checking ('github:acme/repo#12', the PR HEAD sha). Sent as a
         * header + two body fields, CHECK-SCOPED on purpose: a client-wide platform claim
         * would also relabel `align adjudicate`, which the gateway refuses from agents.
         * All optional; absent means absent, so a caller outside CI changes nothing.
         */
        platform?: string;
        subjectKey?: string;
        headSha?: string;
        /**
         * `align mcp --created-before`. The gateway bounds candidate retrieval by it,
         * so the judge's verdict is reached over the graph as it stood - a client-side filter
         * afterwards cannot undo a verdict that already saw post-cutoff decisions.
         */
        createdBefore?: string;
        /** Local check only: told after each judge call how many written rules have been judged. Never sent. */
        onProgress?: (done: number, total: number) => void;
      } = {},
    ): Promise<AlignmentResult> {
      return request<AlignmentResult>('/alignment/check', {
        method: 'POST',
        ...(opts.platform ? { headers: { 'x-align-platform': opts.platform } } : {}),
        body: JSON.stringify({
          action_type: 'pull_request',
          content: diff.slice(0, 8000),
          context: context?.slice(0, 1000),
          ...(opts.depth ? { depth: opts.depth } : {}),
          // The decision being proposed, in words. Without it the gateway adjudicates on
          // `Proposed: <first 200 chars of the diff>`, which for a diff is a file header and a
          // few `+` lines (align-stack#1652).
          //
          // Spread rather than `title: opts.title`, because the gateway's schema rejects an
          // empty string and an older gateway strips the key it does not know - so an absent
          // title has to mean absent, not present-and-empty. Sliced to 300 to match that
          // schema's max: a longer title is a 400, and truncating here beats failing the check.
          ...(opts.title ? { title: opts.title.slice(0, 300) } : {}),
          // Labels only, never keys (the gateway matches adjudications on a digest of the
          // content it was sent) - what makes a gate verdict joinable to its PR outcome.
          ...(opts.subjectKey ? { subject_key: opts.subjectKey } : {}),
          ...(opts.headSha ? { head_sha: opts.headSha } : {}),
          ...(opts.createdBefore ? { created_before: opts.createdBefore } : {}),
        }),
      });
    },

    async resolveConflict(params: {
      decision_id: string;
      resolution_type: 'honored' | 'overridden' | 'context_changed';
      resolution_note?: string;
      context?: string;
    }): Promise<{ recorded: boolean }> {
      return request<{ recorded: boolean }>('/alignment/conflicts/resolve', {
        method: 'POST',
        body: JSON.stringify(params),
      });
    },

    /**
     * With `createdBefore` the gateway still returns the verdict but stores no
     * decision_drift_checks row, so a frozen run leaves nothing behind. No cutoff, no key.
     */
    async checkDrift(
      decisionId: string,
      content: string,
      sourceType = 'manual_input',
      createdBefore?: string,
    ): Promise<unknown> {
      return request(`/decisions/${encodePathSegment(decisionId)}/drift-check`, {
        method: 'POST',
        body: JSON.stringify({
          source_type: sourceType,
          content,
          ...(createdBefore ? { created_before: createdBefore } : {}),
        }),
      });
    },

    /**
     * `createdBefore` bounds the traversal itself on the gateway. An edge recorded after
     * the cutoff between two older decisions carries no timestamp in this response, so only the
     * server can leave it out.
     */
    async getImpact(decisionId: string, createdBefore?: string): Promise<unknown> {
      const asOf = createdBefore ? `?created_before=${encodeURIComponent(createdBefore)}` : '';
      return request(`/decisions/${encodePathSegment(decisionId)}/impact${asOf}`);
    },

    /**
     * Everything the team decided about a TOPIC, in time order, across tools.
     *
     * `authMiddleware` only, so this PAT already reaches it - there is nothing new to
     * configure. The gateway fetches a brain embedding with `.catch(() => null)`, so a dead
     * brain costs RECALL rather than the request, and the response says which halves ran in
     * `retrieval: { lexical, semantic }`. That flag is the whole reason a degraded answer is
     * distinguishable from a complete one: a quietly shorter list reads exactly like a full
     * one, which is why shapeTopicTimeline turns `semantic: false` into a PARTIAL notice.
     *
     * Distinct from getDecisionTimeline, which is ONE decision's change history. The default
     * limit lives HERE and not in the dispatch arm, so there is one writer of it (the hosted
     * connector's client defaults the same way).
     */
    async getTopicTimeline(topic: string, limit = 50, createdBefore?: string): Promise<TopicTimelineResult> {
      // Bounded server-side so the limit is spent on rows that existed at the cutoff.
      return request<TopicTimelineResult>('/decisions/topic-timeline', {
        method: 'POST',
        body: JSON.stringify({ topic, limit, ...(createdBefore ? { created_before: createdBefore } : {}) }),
      });
    },

    /** ONE decision's change history - GET /decisions/:id/history, authMiddleware only. */
    async getDecisionTimeline(decisionId: string): Promise<unknown> {
      return request(`/decisions/${encodePathSegment(decisionId)}/history`);
    },

    /**
     * `createdBefore` rides the endpoint's legacy TIMESTAMP cursor, which bounds the
     * data query to `dl.created_at < cursor` server-side - the one as-of bound this route has.
     * Any cursor makes the gateway skip its count query, so every count field comes back null
     * and the total below falls back to the page; the MCP layer (lib/as-of.ts) recounts from
     * the delivered links and never reports a gateway count under a cutoff.
     */
    async getConflicts(opts: { createdBefore?: string } = {}): Promise<ConflictsResult> {
      // One 50-row fetch was served to agents as the complete conflict set, with
      // nothing marking a tenant past 50 links as partial. The honest total costs nothing
      // extra: the gateway computes pagination.total_count over the WHOLE matching set on
      // every paginated call (its count query deliberately excludes the cursor), so a
      // single page at the old width already carries the exact number. Fetching wider
      // would buy a WORSE count - a client-side tally capped by however many pages get
      // walked - plus a second round trip on the agent hot path, which is why this is
      // deliberately not a cursor-following port of mcp-align's getAllDecisionLinkPages
      // (that client filters fetched rows locally, so it needs them; this one does not).
      // unresolved_only (decided once with mcp-align): this tool reports ACTIVE
      // conflicts, so resolved links are excluded - and the gateway applies the same
      // predicate to its count query, so total_count and the links describe one population.
      const data = await request<{
        links?: unknown[];
        pagination?: Record<string, unknown> & { total_count?: number | null };
      }>(
        `/decision-links?relation=conflicts_with,contradicts&unresolved_only=true&paginated=true&limit=50${
          opts.createdBefore ? `&cursor=${encodeURIComponent(opts.createdBefore)}` : ''
        }`,
      );
      if (!Array.isArray(data?.links)) {
        // A shape this client does not understand must fail loudly. Degrading to an empty
        // list reads as an affirmative "no conflicts" to the agent consuming this.
        throw new Error(
          'unexpected /decision-links response shape: expected { links: [...] } - is the gateway older than cursor pagination?',
        );
      }
      const links = data.links;
      const total =
        typeof data.pagination?.total_count === 'number' ? data.pagination.total_count : links.length;
      return {
        links,
        // The page's own envelope, verbatim: has_more/next_cursor genuinely describe the
        // returned links, so a consumer that pages on from here skips nothing.
        ...(data.pagination ? { pagination: data.pagination } : {}),
        conflict_count: total,
        ...(total > links.length
          ? {
              showing: links.length,
              message: `Showing the first ${links.length} of ${total} conflict links.`,
            }
          : {}),
      };
    },

    // Value-moment signals (all authMiddleware-only, free-CLI reachable).
    async getStats(): Promise<{ snapshots?: number }> {
      return request('/stats');
    },
    async getConflictImpact(days = 30): Promise<{ total?: number; precision?: number | null }> {
      return request(`/alignment/impact?days=${days}`);
    },
    async getLinkCounts(): Promise<{ conflicts_count?: number; duplicates_count?: number; supersessions_count?: number; relates_count?: number }> {
      const data = await request<{ pagination?: Record<string, number> }>('/decision-links?paginated=true&limit=1');
      return data.pagination ?? {};
    },
    async getReuseRate(days = 30): Promise<{ referenced: number; rediscovered: number; rate: number | null }> {
      return request(`/decisions/reuse-rate?days=${days}`);
    },
    async getHealth(): Promise<{ compositeScore?: { overall?: number; grade?: string } }> {
      return request('/decision-health');
    },

    async bulkStartImport(
      connectors: string[],
      config?: Record<string, unknown>,
    ): Promise<{ scan_run_id: string; jobs: Array<{ id: string; connector_key: string }> }> {
      return request('/import/jobs/bulk-start', {
        method: 'POST',
        body: JSON.stringify({ connectors, config: config ?? {} }),
      });
    },

    async startImportJob(connector: string, config: Record<string, unknown>): Promise<{ id: string }> {
      const job = await request<{ id: string }>('/import/jobs', {
        method: 'POST',
        body: JSON.stringify({ connector_key: connector, config }),
      });
      await request(`/import/jobs/${job.id}/start`, { method: 'POST', body: '{}' });
      return job;
    },

    async getScanRun(scanRunId: string): Promise<{ status: string; progress: { jobs_total: number; jobs_completed: number; total_suggestions: number } }> {
      return request(`/import/scan-runs/${scanRunId}`);
    },

    // Gateway GET /import/jobs only supports limit/offset — filter client-side
    async listImportJobs(filters?: { status?: string; connector?: string }): Promise<ImportJob[]> {
      const jobs = await request<ImportJob[]>('/import/jobs');
      if (!filters) return jobs;
      return jobs.filter(j =>
        (!filters.status || j.status === filters.status) &&
        (!filters.connector || j.connector_key === filters.connector),
      );
    },

    // GET /import/scan-runs returns { scan_runs: ScanRun[] }
    async listScanRuns(): Promise<ScanRun[]> {
      const data = await request<{ scan_runs: ScanRun[] }>('/import/scan-runs');
      return data.scan_runs;
    },

    // GET /import/suggestions returns { suggestions, counts } - uses job_id not import_job_id.
    // With no limit the gateway returns 50 rows (cap 100), so a single call silently
    // dropped the rest of a big scan. Page with limit=100&offset=N until a short page.
    async listSuggestions(jobId?: string, status = 'pending'): Promise<Suggestion[]> {
      const all: Suggestion[] = [];
      for (let offset = 0; ; offset += SUGGESTION_PAGE_SIZE) {
        const params = new URLSearchParams({ status, limit: String(SUGGESTION_PAGE_SIZE), offset: String(offset) });
        if (jobId) params.set('job_id', jobId);
        const data = await request<{ suggestions: Suggestion[] }>(`/import/suggestions?${params}`);
        all.push(...data.suggestions);
        if (data.suggestions.length < SUGGESTION_PAGE_SIZE) return all;
      }
    },

    async bulkApproveSuggestions(
      ids: string[],
    ): Promise<{ created_decisions: number; async?: false } | { async: true; job_id: string; stream_url?: string }> {
      if (ids.length <= 100) {
        return request<{ created_decisions: number }>('/import/suggestions/bulk', {
          method: 'POST',
          body: JSON.stringify({ action: 'approve', suggestion_ids: ids }),
        });
      }
      // >100 suggestions go through async job — no immediate created_decisions count
      const jobData = await request<{ job_id: string; stream_url?: string }>('/import/suggestions/bulk-async', {
        method: 'POST',
        body: JSON.stringify({ action: 'approve', suggestion_ids: ids }),
      });
      return { async: true, job_id: jobData.job_id, stream_url: jobData.stream_url };
    },

    async listSpaces(): Promise<Space[]> {
      return request('/spaces');
    },

    async listDecisionLinks(
      filters?: { relation?: string; decision_id?: string },
    ): Promise<{ links: DecisionLink[]; total_count: number }> {
      // The legacy non-paginated branch hard-caps at 100 rows server-side and
      // returns a bare array - no envelope, so the caller could not even say "showing
      // first 100". The paginated branch keeps the same page size and carries total_count
      // over the whole matching set (computed cursor-free), so the listing can be honest.
      const qs = new URLSearchParams({ paginated: 'true', limit: '100' });
      if (filters?.relation) qs.set('relation', filters.relation);
      if (filters?.decision_id) qs.set('decision_id', filters.decision_id);
      const data = await request<{
        links?: DecisionLink[];
        pagination?: { total_count?: number | null };
      }>(`/decision-links?${qs.toString()}`);
      if (!Array.isArray(data?.links)) {
        // Same rule as getConflicts: a shape this client does not understand must fail
        // loudly, not render as an empty (or silently partial) listing.
        throw new Error(
          'unexpected /decision-links response shape: expected { links: [...] } - is the gateway older than cursor pagination?',
        );
      }
      const links = data.links;
      const total_count =
        typeof data.pagination?.total_count === 'number' ? data.pagination.total_count : links.length;
      return { links, total_count };
    },

    async getDriftSummary(): Promise<DriftItem[]> {
      return request('/drift-summary');
    },

    /** `classify` is the local client's option (see local-gateway-client.ts ingestOne); the cloud
     *  gateway decides enrichment itself, so it is accepted here and never sent. */
    async ingestBatch(items: BatchIngestItem[], opts?: { deferEnrichment?: boolean; classify?: boolean; keyed?: boolean }): Promise<BatchIngestResult> {
      // The fetchers carry the source's own date as `created_at`; the gateway's
      // BatchIngestSchema (align-stack ingestRoutes.ts) takes it as `decided_at`
      // and strips unknown keys, so sent under the wrong name it silently vanishes. One
      // rename at the wire, and a cloud row gets the same date a local row does.
      // Typed locally: connector-core 0.5.0's FetcherItem has no created_at (0.6.0's does),
      // and this must compile against both.
      const decisions = (items as Array<BatchIngestItem & { created_at?: string; date_source?: string }>).map(({ created_at, date_source: _local, ...rest }) => ({
        ...rest,
        ...(created_at ? { decided_at: created_at } : {}),
      }));
      // defer_enrichment: the gateway inserts snapshots with raw titles
      // and runs synthesis + relationship analysis in the background, returning
      // immediately. Older gateways ignore the unknown field (Zod strips it).
      return request<BatchIngestResult>('/ingest/batch', {
        method: 'POST',
        body: JSON.stringify({ decisions, ...(opts?.deferEnrichment ? { defer_enrichment: true } : {}) }),
      });
    },

    /**
     * L9: send SHARES (items carrying `client_key` and `judgements`) and return the gateway's answer
     * whole. Not `ingestBatch`: that method's callers read one snapshot per item, and a share's answer
     * is `snapshots` (written, tagged with `request_index`) plus `matched`, `skipped`, `refused`,
     * `match_ambiguous` and `judgements`. share/wire.ts reads it. Items go verbatim except the one
     * rename `created_at` -> `decided_at` ingestBatch also makes.
     */
    async shareBatch(items: Array<Record<string, unknown> & { created_at?: string }>): Promise<ShareBatchResponse> {
      return request<ShareBatchResponse>('/ingest/batch', { method: 'POST', redirect: 'error', body: JSON.stringify({ decisions: toBatchDecisions(items) }) });
    },

    // Browser approval. The routes and their parsing live in share/requests-client.ts.
    ...shareRequestMethods(request),

    /** L9: retract a share (the existing archive route; it is the only undo the server has). */
    async archiveDecision(id: string): Promise<void> {
      await request(`/decisions/${encodePathSegment(id)}/archive`, { method: 'POST', redirect: 'error', body: '{}' });
    },

    /**
     * Archive or restore AS AN AGENT TOOL. The header tells the gateway a model is calling, so the history says so
     * and the agent's limits apply; `mcp-align` is the one value it accepts. Only the MCP tools use this. A command
     * a person types (`align share --retract`) uses archiveDecision above, which sends no header.
     */
    async agentArchive(id: string, action: 'archive' | 'restore'): Promise<{ decision?: { title?: string; status?: string }; flagged_for_review?: number }> {
      return request(`/decisions/${encodePathSegment(id)}/${action}`, { method: 'POST', redirect: 'error', body: '{}', headers: { 'x-align-agent-tool': 'mcp-align' } });
    },

    getStreamUrl(jobId: string): string {
      return `${gatewayUrl}/import/jobs/${jobId}/stream`;
    },
  };
}

/** `signal` ends every request this client still has open. */
export function createGatewayClient(env: EnvironmentConfig, signal?: AbortSignal): ReturnType<typeof buildHttpGatewayClient> {
  if (env.mode === 'local-embedded') {
    const local = createLocalGatewayClient(env.localDbPath ?? ':memory:');
    // Local mode implements the MCP-tool subset (capture, search, alignment, drift,
    // impact, conflicts). Any other method is cloud-only - surface a clear message
    // instead of an opaque "x is not a function" TypeError if a command reaches it.
    return new Proxy(local, {
      get(target, prop, receiver) {
        if (prop in target || typeof prop !== 'string' || prop === 'then') {
          return Reflect.get(target, prop, receiver);
        }
        return () => {
          throw new Error(
            `'${prop}' is not available in local mode. Local mode supports the MCP tools ` +
            `(capture, search, alignment, drift, impact, conflicts). ` +
            `Use a cloud environment (e.g. --env preview or --env prod) for this command.`,
          );
        };
      },
    }) as unknown as ReturnType<typeof buildHttpGatewayClient>;
  }
  return buildHttpGatewayClient(env, signal);
}
