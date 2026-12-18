import type { HookToolInput } from '../hook-payload.js';
import { type BlameOpts, type CouldNotLook, findLineWriters, isWriterTitle } from '../blame-attribution.js';

/**
 * `decided_at` is when the source says the decision was MADE (a commit's own date); `created_at` is
 * the minute this CLI imported it. The hook shows `decided_at`, and falls back to `created_at`
 * only as a marked "imported" date, because an ingest minute is not a decision date.
 */
export type RelatedDecision = { id: string; title: string; summary?: string; url?: string; decided_at?: string; created_at?: string; status?: 'superseded'; successor?: { id: string; title: string }; partly_replaced_by?: Array<{ id: string; title: string }>; later_on_topic?: Array<{ id: string }>; similarity?: number; found_by?: string };

type DecisionLookup = { decisionsBySourceRefs?: (shas: string[], prUrls: string[]) => RelatedDecision[] };

/**
 * The decisions that wrote the lines this edit replaces: `git blame` the lines, then a keyed lookup
 * of the blamed commits and PRs in the graph. Local mode only (the cloud client has no such lookup yet,
 * so it is skipped). Fail-open: any problem returns [] and the hook behaves as it did before.
 */
export async function decisionsThatWroteTheseLines(
  client: unknown,
  input: HookToolInput | undefined,
  cwd: string,
  opts?: Pick<BlameOpts, 'paths' | 'timeoutMs'>,
): Promise<RelatedDecision[]> {
  return (await lineWriterCheck(client, input, cwd, opts)).wrote;
}

/** The decisions that wrote the lines, and whether blame could not look at all (a timeout or a git failure). */
export async function lineWriterCheck(
  client: unknown,
  input: HookToolInput | undefined,
  cwd: string,
  opts?: Pick<BlameOpts, 'paths' | 'timeoutMs'>,
): Promise<{ wrote: RelatedDecision[]; couldNotLook: CouldNotLook['couldNotLook'] | null }> {
  try {
    const lookup = (client as DecisionLookup).decisionsBySourceRefs;
    if (typeof lookup !== 'function') return { wrote: [], couldNotLook: null };
    const writers = opts ? await findLineWriters(input, cwd, opts) : await findLineWriters(input, cwd);
    if (!writers) return { wrote: [], couldNotLook: null };
    if (!('commitShas' in writers)) return { wrote: [], couldNotLook: writers.couldNotLook };
    return {
      wrote: lookup.call(client, writers.commitShas, writers.prUrls).filter((d) => isWriterTitle(d.title)).slice(0, 5),
      couldNotLook: writers.couldNotLook ?? null,
    };
  } catch {
    return { wrote: [], couldNotLook: null };
  }
}

// The proposed change from a PreToolUse payload: Write sends the full content, Edit a
// new_string, MultiEdit (single- or multi-file) a list of edits or full-file writes.
export function proposedChangeText(input?: HookToolInput): string {
  if (!input) return '';
  if (typeof input.content === 'string') return input.content;
  if (Array.isArray(input.edits)) return input.edits.map((e) => e.new_string ?? e.content ?? '').join('\n');
  if (typeof input.new_string === 'string') return input.new_string;
  return '';
}
