/**
 * Wire-level text bounding for MCP tool responses.
 *
 * Local and hosted rows can hold entire commit bodies, ADRs, or ingested markdown files
 * (hundreds of kilobytes in one `summary`). Sending unbounded rows on one JSON-RPC line
 * blows an agent's context window and trips host output truncation, which slices raw JSON
 * mid-string and corrupts parsing.
 *
 * Rules:
 * - Bound string field values BEFORE JSON.stringify, never by slicing serialized JSON.
 * - Cut on UTF-16 code-point boundaries (never split a surrogate pair) and prefer newline
 *   or word boundaries when available.
 * - Never truncate silently: append an explicit notice with the omitted character count,
 *   and on multi-item list/check rows point to align_get_decision_rationale with the item's
 *   decision_id so the agent can fetch full text on demand.
 * - Leave values at or under the cap byte-for-byte unchanged, and never mutate inputs.
 */

/** Per-item summary cap for multi-row search, related, check, conflict, and impact tools. */
export const MAX_LIST_SUMMARY_CHARS = 1500;

/** Per-field safety ceiling for single-item detail lookups (align_get_decision_rationale). */
export const MAX_DETAIL_TEXT_CHARS = 20_000;

const RATIONALE_TOOL = 'align_get_decision_rationale';
const MAX_POINTER_ID_CHARS = 200;

/**
 * Clamp `limit` to a slice end index in `text` that never splits a UTF-16 surrogate pair.
 */
export function safeSliceEnd(text: string, limit: number): number {
  let end = Math.min(Math.max(0, limit), text.length);
  if (end === 0 || end >= text.length) return end;
  const prev = text.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) {
    const next = text.charCodeAt(end);
    if (next >= 0xdc00 && next <= 0xdfff) {
      end -= 1;
    }
  }
  return end;
}

/**
 * Bound `text` to at most `maxChars` UTF-16 code units with an explicit truncation notice.
 * Strings already at or under `maxChars` are returned unchanged.
 */
export function boundText(
  text: string,
  maxChars: number,
  opts: { decisionId?: string } = {},
): string {
  if (text.length <= maxChars) return text;

  const usableId =
    typeof opts.decisionId === 'string' &&
    opts.decisionId.length > 0 &&
    opts.decisionId.length <= MAX_POINTER_ID_CHARS &&
    !/[\r\n]/.test(opts.decisionId)
      ? opts.decisionId
      : undefined;

  const suffixFor = (omitted: number): string =>
    usableId !== undefined
      ? `... [truncated ${omitted} chars; call ${RATIONALE_TOOL} with decision_id ${JSON.stringify(usableId)} for full text]`
      : `... [truncated ${omitted} chars]`;

  // Upper bound on suffix length: omitted <= text.length, so its digit width cannot exceed text.length's.
  const prefixBudget = maxChars - suffixFor(text.length).length;
  if (prefixBudget <= 0) {
    return text.slice(0, safeSliceEnd(text, maxChars));
  }

  const hardEnd = safeSliceEnd(text, prefixBudget);
  let cut = hardEnd;
  if (hardEnd < text.length && !/\s/.test(text[hardEnd]!)) {
    const floor = Math.floor(hardEnd * 0.8);
    const nl = text.lastIndexOf('\n', hardEnd - 1);
    if (nl >= floor) {
      cut = nl;
    } else {
      for (let i = hardEnd - 1; i >= floor; i--) {
        if (/\s/.test(text[i]!)) {
          cut = i;
          break;
        }
      }
    }
  }

  const prefix = text.slice(0, safeSliceEnd(text, cut)).trimEnd();
  const omitted = text.length - prefix.length;
  return `${prefix}${suffixFor(omitted)}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function explicitDecisionIdOf(record: Record<string, unknown>): string | undefined {
  return typeof record['decision_id'] === 'string' && record['decision_id'].length > 0
    ? record['decision_id']
    : undefined;
}

function decisionIdOf(record: Record<string, unknown>, fallback?: string): string | undefined {
  const explicit = explicitDecisionIdOf(record);
  if (explicit !== undefined) return explicit;
  if (typeof record['id'] === 'string' && record['id'].length > 0) return record['id'];
  return fallback;
}

function boundRecordSummary(
  value: unknown,
  maxChars: number,
  opts: { nestedKeys?: readonly string[]; fallbackId?: string; skipSelfId?: boolean } = {},
): unknown {
  if (!isPlainRecord(value)) return value;
  const id = opts.skipSelfId ? (explicitDecisionIdOf(value) ?? opts.fallbackId) : decisionIdOf(value, opts.fallbackId);
  let copy: Record<string, unknown> | undefined;

  if (typeof value['summary'] === 'string' && value['summary'].length > maxChars) {
    const bounded = boundText(value['summary'], maxChars, { decisionId: id });
    if (bounded !== value['summary']) {
      copy = { ...value, summary: bounded };
    }
  }

  if (opts.nestedKeys) {
    for (const key of opts.nestedKeys) {
      if (!(key in value)) continue;
      const child = value[key];
      const nextChild = boundRecordSummary(child, maxChars);
      if (nextChild !== child) {
        copy ??= { ...value };
        copy[key] = nextChild;
      }
    }
  }

  return copy ?? value;
}

function boundArrayField(
  record: Record<string, unknown>,
  field: string,
  maxChars: number,
  opts: { nestedKeys?: readonly string[]; fallbackId?: string; skipSelfId?: boolean } = {},
): unknown[] | undefined {
  const arr = record[field];
  if (!Array.isArray(arr)) return undefined;
  let changed = false;
  const next = arr.map((item) => {
    const bounded = boundRecordSummary(item, maxChars, opts);
    if (bounded !== item) changed = true;
    return bounded;
  });
  return changed ? next : undefined;
}

function boundFields(
  result: unknown,
  arrayFields: readonly string[],
  maxChars: number,
  opts: { nestedKeys?: readonly string[]; includeTopLevel?: boolean; fallbackIdFromRoot?: boolean; skipSelfId?: boolean } = {},
): unknown {
  if (!isPlainRecord(result)) return result;
  const rootId = opts.fallbackIdFromRoot ? decisionIdOf(result) : undefined;
  let copy: Record<string, unknown> | undefined;

  if (opts.includeTopLevel && typeof result['summary'] === 'string' && result['summary'].length > maxChars) {
    const bounded = boundText(result['summary'], maxChars, { decisionId: decisionIdOf(result) });
    if (bounded !== result['summary']) {
      copy = { ...result, summary: bounded };
    }
  }

  for (const field of arrayFields) {
    const nextArr = boundArrayField(result, field, maxChars, {
      nestedKeys: opts.nestedKeys,
      fallbackId: rootId,
      skipSelfId: opts.skipSelfId,
    });
    if (nextArr !== undefined) {
      copy ??= { ...result };
      copy[field] = nextArr;
    }
  }

  return copy ?? result;
}

const LINK_DECISION_KEYS = [
  'from_decision',
  'to_decision',
  'source_decision',
  'target_decision',
  'decision_a',
  'decision_b',
  'decision',
] as const;

/**
 * Bound oversized text fields in an MCP tool result according to the tool's response shape.
 *
 * Runs AFTER reason extraction and as-of filtering so those passes see full stored text.
 * `align_get_topic_timeline` (280-char cap) and `align_get_decision_rationale` (20k-char cap)
 * bound inside their own shapers in mcp-timeline-tools.ts.
 */
export function boundMcpResult(toolName: string, result: unknown): unknown {
  switch (toolName) {
    case 'align_ask':
    case 'align_search':
    case 'align_get_related_decisions':
      return boundFields(result, ['results'], MAX_LIST_SUMMARY_CHARS);
    case 'align_check_alignment':
      return boundFields(result, ['relevant_decisions', 'conflicts'], MAX_LIST_SUMMARY_CHARS);
    case 'align_get_conflicts':
      return boundFields(result, ['links'], MAX_LIST_SUMMARY_CHARS, { nestedKeys: LINK_DECISION_KEYS, skipSelfId: true });
    case 'align_get_impact':
      return boundFields(result, ['upstream', 'downstream', 'dependencies', 'impact'], MAX_LIST_SUMMARY_CHARS, {
        nestedKeys: LINK_DECISION_KEYS,
      });
    case 'align_capture':
      return boundFields(result, [], MAX_LIST_SUMMARY_CHARS, { includeTopLevel: true });
    case 'align_get_decision_timeline':
      return boundFields(result, ['events', 'timeline', 'history'], MAX_LIST_SUMMARY_CHARS, {
        includeTopLevel: true,
        fallbackIdFromRoot: true,
        skipSelfId: true,
      });
    default:
      return result;
  }
}
