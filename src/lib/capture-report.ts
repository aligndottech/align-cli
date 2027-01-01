/**
 * What an import fetched, and what it could not reach.
 *
 * A thin connector looks like a thin tool. `align setup --local` produced 39 Slack
 * decisions on 2026-09-02 and nothing said why; the number this prints is the number the
 * user was about to ask about, and printing it costs nothing - no model call, no extra
 * request, only the counts the fetch already had in its hands.
 *
 * Pure: a sort and a string builder over plain numbers and strings, no I/O and no chalk,
 * so it is unit-testable without a graph or a terminal (the found-summary.ts shape).
 *
 * It never states a REASON it did not measure. "30 of up to 50 requested" is derived and
 * true; "Zoom caps a page at 30" is a fact owned by the fetcher, and duplicating it here
 * would be a second writer of it (code-style.md). A skip line arrives from whoever
 * measured it and is printed verbatim.
 */
import { INCOMPLETE_SKIP_KINDS } from '@aligndottech/connector-core';
import type { CaptureFetchResult, CaptureSkip } from './fetchers/capture.js';

export interface CaptureSource {
  label: string;
  /** What one item IS here: 'threads', 'commits', 'pages'. A count with no noun is a
   *  number nobody can check. */
  unit: string;
  /** The same noun for a count of one. */
  one?: string;
  fetched: number;
  /** Source objects examined before any filter (CaptureFetchReport.scanned), when the
   *  caller has it. Optional so an older or hand-built CaptureSource still renders
   *  exactly as before: the clarifier below is additive, never required. */
  scanned?: number;
  /** What the caller asked for, when it asked for anything. */
  requested?: number;
  skips: CaptureSkip[];
  /** L3: the window this read covered, as the report prints it ("the last 6 months", from
   *  windowLabel). Present only for a windowed read; its presence is what switches the line
   *  to the "imported N ... from W" form, so a source without one prints exactly as before. */
  window?: string;
  /** L3: the SDK's `complete`. Anything but `false` reads as a complete windowed read. */
  complete?: boolean;
  /** L3: the oldest `updated_at` the read reached, named on an incomplete line. */
  oldestReached?: string;
  /** L3: what the gateway STORED, and how many batches failed. Absent means unknown, and the
   *  line then falls back to `fetched`. "Imported" is never claimed for more than was stored. */
  stored?: number;
  failedBatches?: number;
  /** L3: whose items a team-scope read covered, printed as one line under the source. */
  scopeNote?: string;
  /** See CaptureFetchReport: print `scopeNote` as written. */
  noteStandsAlone?: boolean;
  /** Things the read noticed and did not act on (two ADRs sharing a number), one line each, after the skips. */
  warnings?: string[];
  /** L3: GitHub items still without their discussion, of `discussionTotal` that could have had it. */
  discussionPending?: number;
  discussionTotal?: number;
}

/**
 * L3: the line for a windowed read. Complete: what was imported and over which window.
 * Incomplete: the date actually reached and the skip that stopped it (Decision 5), so a thin
 * result is never mistaken for a quiet six months. The reason is the fetcher's own words
 * (verbatim, never a raw URL: the SDK redacts them and this adds nothing back).
 */
function storedNote(s: CaptureSource): { count: string; failed: string } {
  const stored = s.stored ?? s.fetched;
  const n = s.failedBatches ?? 0;
  return {
    count: stored < s.fetched || n > 0 ? `${stored} of ${s.fetched}` : String(s.fetched),
    failed: n > 0 ? ` (${n === 1 ? 'a batch' : `${n} batches`} failed)` : '',
  };
}

/** "1 commit", "2 commits". A partial count ("1 of 2") is about the many, so it stays plural. */
function noun(s: CaptureSource, count: string): string {
  return count === '1' ? (s.one ?? s.unit) : s.unit;
}

function windowedLine(s: CaptureSource, window: string): string {
  const { count, failed } = storedNote(s);
  const head = `${s.label}: imported ${count} ${noun(s, count)}${failed}`;
  // Said as a count, and promising nothing: the items the request budget did not reach stay thin
  // until `align sync` finishes them. Until the background refresh exists (L6) the person runs it.
  const tail = s.discussionPending !== undefined && s.discussionPending > 0 && s.discussionTotal !== undefined
    ? `; discussion fetched for ${s.discussionTotal - s.discussionPending} of ${s.discussionTotal}, the rest stay thin until align sync reads them (run it now)`
    : '';
  if (s.complete !== false) return `${head} from ${window}${tail}`;
  const cut = s.skips.find((k) => k.kind !== undefined && (INCOMPLETE_SKIP_KINDS as ReadonlySet<string>).has(k.kind));
  const refused = s.fetched === 0 ? s.skips.find((k) => k.kind === 'shape') : undefined;
  const atCeiling = s.requested !== undefined && Math.max(s.fetched, s.scanned ?? 0) >= s.requested;
  const reason = (cut ?? refused)?.detail
    ?? (atCeiling ? `stopped at the ceiling of ${s.requested}` : 'the read did not reach the end of the window');
  const reached = s.oldestReached !== undefined ? `back to ${s.oldestReached.slice(0, 10)}` : 'read stopped early';
  return `${head}, ${reached} (not ${window}): ${reason}${tail}`;
}

export function renderCaptureReport(sources: CaptureSource[]): string {
  // Never a bare header over nothing.
  if (sources.length === 0) return '';

  // setup.ts fetches connectors concurrently, so the order sources ARRIVE is a race. Sort
  // by count, then by label - compared by code unit, not localeCompare, so the tie-break
  // is the same on every machine (latent-vs-deterministic.md).
  const ordered = [...sources].sort(
    (a, b) => b.fetched - a.fetched || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0),
  );

  const lines = ['  Capture report'];
  for (const s of ordered) {
    // Said only when fewer came back than were asked for: a full result is not a
    // shortfall, and a clause printed every time stops being read.
    // A source that scanned more than it kept and explains the difference in skip lines
    // names its denominator instead, so "124 kept of 500 scanned" sits beside skips of 189 and 187
    // and the three add up. The ceiling is named only when the scan actually reached it.
    const keptOfScanned = s.window === undefined && s.fetched > 0 && s.skips.length > 0 && s.scanned !== undefined && s.scanned > s.fetched
      // Only when the skip lines account for every dropped item: otherwise "kept of N" would be a claim nothing measured.
      && s.skips.reduce((n, k) => n + k.count, 0) === s.scanned - s.fetched;
    const shortfall = keptOfScanned
      ? ` kept of ${s.scanned} scanned${s.requested !== undefined && s.scanned! >= s.requested ? ` (stopped at the limit of ${s.requested})` : ''}`
      : s.requested !== undefined && s.fetched < s.requested
        ? ` of up to ${s.requested} requested`
        : '';
    // A zero-item source with no skip line is otherwise silent about whether
    // anything was even looked at - "Found 0 items" reads the same for an empty account
    // as for a token that could not see anything. Say what was measured (never a REASON
    // the fetcher did not measure - code-style.md, "never a second writer of it"): zero
    // scanned is a different claim from N scanned and none kept, so they get different
    // words. Skip lines already explain a zero when the fetcher has a reason; this only
    // fires when nothing else on the line already says why.
    // Copilot review, PR #272: state the measured NUMBER, not just the word "nothing" -
    // words alone can read as an inferred diagnosis (an empty account) when the only fact
    // in hand is the count.
    let scannedNote = '';
    if (s.fetched === 0 && s.skips.length === 0 && s.scanned !== undefined) {
      scannedNote = s.scanned === 0
        ? ' (0 scanned)'
        : ` (0 kept of ${s.scanned} scanned)`;
    }
    const stored = storedNote(s);
    lines.push(`    ${s.window !== undefined ? windowedLine(s, s.window) : `${s.label}: ${stored.count} ${noun(s, stored.count)}${stored.failed}${shortfall}${scannedNote}`}`);
    if (s.scopeNote !== undefined) lines.push(`      ${s.noteStandsAlone ? '' : 'reads '}${s.scopeNote}`);
    for (const skip of s.skips) lines.push(`      ${skip.count} ${skip.detail}`);
    for (const w of s.warnings ?? []) lines.push(`      warning: ${w}`);
  }
  return lines.join('\n');
}

/** The report line's inputs, from one wrapper result. `fetched` is what came BACK, not
 *  what was scanned: the user is counting decisions in their graph, not API rows. */
export function toCaptureSource(
  source: { label: string; unit: string; one?: string },
  result: CaptureFetchResult,
  window?: string,
  imported?: { stored?: number; failedBatches?: number },
): CaptureSource {
  return {
    label: source.label,
    unit: source.unit,
    ...(source.one !== undefined ? { one: source.one } : {}),
    fetched: result.items.length,
    scanned: result.report.scanned,
    ...(result.report.requested !== undefined ? { requested: result.report.requested } : {}),
    skips: result.report.skips,
    ...(window !== undefined ? { window } : {}),
    ...(imported?.stored !== undefined ? { stored: imported.stored } : {}),
    ...(imported?.failedBatches !== undefined ? { failedBatches: imported.failedBatches } : {}),
    ...(result.report.complete !== undefined ? { complete: result.report.complete } : {}),
    ...(result.report.oldestReached !== undefined ? { oldestReached: result.report.oldestReached } : {}),
    ...(result.report.discussionPending !== undefined ? { discussionPending: result.report.discussionPending } : {}),
    ...(result.report.scopeNote !== undefined ? { scopeNote: result.report.scopeNote } : {}),
    ...(result.report.noteStandsAlone ? { noteStandsAlone: true } : {}),
    ...(result.report.warnings !== undefined && result.report.warnings.length > 0 ? { warnings: result.report.warnings } : {}),
    ...(result.report.discussionTotal !== undefined ? { discussionTotal: result.report.discussionTotal } : {}),
  };
}

/**
 * Accumulates sources across the concurrent imports one `align setup` runs, so the report
 * prints once at the end instead of interleaved between spinners. Explicitly passed,
 * never a module-level singleton: a hidden global is untestable and would leak between
 * two commands in one process.
 */
export function createCaptureCollector(): { add(source: CaptureSource): CaptureSource; render(): string } {
  const sources: CaptureSource[] = [];
  return {
    /** Returns the same object, so the import that follows can fill in what it stored (L3). */
    add(source: CaptureSource): CaptureSource {
      sources.push(source);
      return source;
    },
    render(): string {
      return renderCaptureReport(sources);
    },
  };
}
