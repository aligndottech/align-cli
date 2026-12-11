/**
 * Which decisions `align adr` proposes, and in what order. No model: every step is a rule you can read and re-run.
 *
 * On a large repo nearly every commit with a body states some reason, so "decision-shaped and no ADR" lists hundreds of
 * routine changes and their repeats. This narrows that to what an architecture board would read:
 *  1. repeats merge: a cherry-pick, a squash next to its original, a subject committed twice (normalised subject, or a
 *     near-identical subject touching the same files) are one candidate;
 *  2. a commit whose revert is in the history is not standing, so it is not proposed;
 *  3. a routine change (an enum or schema migration, a route removal, a dependency upgrade, a rename, a translation, a
 *     flag removal, formatting) is left out unless its text weighs an alternative or a trade-off;
 *  4. what is left is scored by signals that each print as a reason: an alternative or trade-off, a stated cause, an
 *     architectural subject, a dependency manifest touched, several areas touched, a large change;
 *  5. the best `cap` are listed, grouped by the area they touch most. `all` lists everything, routine changes included.
 */
import { type AdrCandidate, adrCandidates, type AdrRow } from './adr-writer.js';
import { decisionShapedRows } from './context-from-graph.js';
import { isDependencyBumpSubject, isRenovateBump } from './commit-shape.js';
import { MECHANICAL_PREFIX } from './decision-body.js';
import { stripImporterMetadata, stripTrailers } from './reason-extract.js';

export const DEFAULT_ADR_CAP = 20;
const CODE_PLATFORMS: ReadonlySet<string> = new Set(['git', 'github', 'gitlab']);

/** Words that weigh one option against another, or name what a choice costs. A cause alone ("because") is not one. */
const ALTERNATIVE = /\b(?:considered|evaluated|alternatives?|trade-?offs?|downsides?|at the cost of|rather than|instead of|chose|chosen|opted|decided|weighed|pros and cons)\b|\bpicked\b[^.!?]{0,40}\bover\b|\bover\b[^.!?]{0,40}\bbecause\b/i;
const CAUSE = /\b(?:because|so that|in order to|to avoid|to prevent|since)\b/i;
/** Nouns and verbs an architectural decision is written in. Read from the subject only: a body mentions a service in passing. */
const ARCHITECTURAL = /\b(?:architecture|services?|modules?|monolith|bus|queues?|broker|events?|aggregates?|domain|orm|database|storage|sessions?|cache|caching|framework|api|read model|projections?|outbox|protocol|primary keys?|tier|split|extract|introduce|adopt|replace|standardi[sz]e|version(?:ing)?)\b/i;
const MANIFEST = /(?:^|\/)(?:package\.json|composer\.json|go\.mod|Cargo\.toml|pyproject\.toml|requirements[\w.-]*\.txt|Gemfile|pom\.xml|build\.gradle(?:\.kts)?|[\w.-]+\.csproj)$/;
const LOCKFILE = /(?:^|\/)(?:package-lock\.json|composer\.lock|yarn\.lock|pnpm-lock\.yaml|go\.sum|Cargo\.lock|poetry\.lock|Gemfile\.lock|uv\.lock)$/;
/** Top-level folders that hold one area per subfolder (src/Orders, packages/api), so an area is two segments there. */
const CONTAINERS = new Set(['src', 'app', 'lib', 'packages', 'services', 'modules', 'apps', 'internal', 'pkg', 'cmd']);
const LARGE_CHANGE_FILES = 8;
/** Folders that configure, document or ship code rather than hold it. A change is filed under them only when it touches nothing else. */
const SUPPORT_AREAS = /^(?:config|conf|docs?|deploy|deployment|infra|migrations?|tests?|translations?|locales?|scripts|\.github)$/i;

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const inFolder = (re: RegExp) => (files: string[]) => files.length > 0 && files.every((f) => f.split('/').some((seg) => re.test(seg)));
/** Routine change classes: a subject shape, or every file in one kind of folder. Each name prints in `--all`. */
const ROUTINE: ReadonlyArray<{ name: string; subject?: RegExp; files?: (files: string[]) => boolean }> = [
  { name: 'schema migration', subject: /\benums?\b|\bmigrations?\b|\b(?:add|drop|remove|rename)\b.*\b(?:columns?|index(?:es)?|fields?)\b|\bindex(?:es)? on\b/i, files: inFolder(/^migrations?$/i) },
  { name: 'route removal', subject: /\b(?:remove[sd]?|delete[sd]?|drop(?:ped|s)?)\b.*\b(?:routes?|endpoints?|controllers?|actions?|pages?)\b/i },
  { name: 'dependency upgrade', subject: /\b(?:upgrade|bump|update|use)\b.*\bv?\d+\.\d+/i, files: (fs) => fs.length > 0 && fs.every((f) => MANIFEST.test(f) || LOCKFILE.test(f)) },
  { name: 'rename', subject: /\brenam(?:e|ed|es|ing)\b/i },
  { name: 'translation', subject: /\btranslat\w*|\bi18n\b|\bl10n\b|\btypos?\b|\bwording\b/i, files: inFolder(/^(?:translations?|locales?|i18n|lang)$/i) },
  { name: 'flag removal', subject: /\b(?:remove[sd]?|delete[sd]?|drop(?:ped|s)?|clean(?:ed)? ?up)\b.*\b(?:feature[ _-])?(?:flags?|toggles?)\b/i },
  { name: 'formatting', subject: /\b(?:lint|linting|format(?:ting)?|code style|cs ?fix)\b/i },
];

export interface RankedCandidate extends AdrCandidate { area: string; score: number; why: string[]; repeats: number; routine?: string }
export interface AdrRanking {
  listed: RankedCandidate[];
  /** Candidates past the cap that are not routine. */
  more: number;
  /** Routine candidates left out (0 with `all`). */
  routineLeftOut: number;
  repeatsMerged: number;
  reverted: number;
}

interface Parsed { subject: string; body: string; files: string[]; filesOmitted: number }

/** Subject, body without trailers or cherry-pick notes, and the files the importer listed. */
function parse(r: AdrRow): Parsed {
  const stored = (r.body ?? r.summary ?? '').replace(/\r\n?/g, '\n');
  const filesBlock = /\n\nFiles changed:\n([\s\S]*?)(?:\n\nURL:[^\n]*)?$/.exec(stored);
  const fileLines = filesBlock ? filesBlock[1]!.split('\n').map((l) => l.trim()).filter(Boolean) : [];
  const omitted = /^\+(\d+) more files?$/.exec(fileLines[fileLines.length - 1] ?? '');
  const files = omitted ? fileLines.slice(0, -1) : fileLines;
  const text = stripImporterMetadata(stored);
  const nl = text.indexOf('\n');
  const first = (nl < 0 ? text : text.slice(0, nl)).trim();
  const opens = first.length > 0 && first.startsWith(r.title.trim());
  const subject = opens ? first : r.title;
  const rest = opens ? (nl < 0 ? '' : text.slice(nl)) : text;
  const body = stripTrailers(rest, subject).trim();
  return { subject, body, files, filesOmitted: omitted ? Number(omitted[1]) : 0 };
}

/** The subject with what a repeat changes removed: a conventional prefix, an issue key, a PR number, case, punctuation. */
export function subjectKey(subject: string): string {
  return subject.toLowerCase()
    .replace(/^\s*(?:\[[^\]]*\]\s*)*/, '')
    .replace(/^[a-z]+(?:\([^)]*\))?!?:\s*/, '')
    .replace(/^(?:[a-z][a-z0-9]*-\d+|#\d+)[:\s]+/, '')
    .replace(/\s*\((?:#\d+|cherry[- ]pick[^)]*)\)\s*$/, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const tokens = (key: string): Set<string> => new Set(key.split(' ').filter(Boolean));
function jaccard(a: Set<string>, b: Set<string>): number {
  let shared = 0;
  for (const t of a) if (b.has(t)) shared += 1;
  return shared / (a.size + b.size - shared || 1);
}
/** Share of subject words two commits touching the same files must have in common to be one change. */
const NEAR_DUPLICATE = 0.85;
const sameFiles = (a: string[], b: string[]) => a.length === b.length && a.every((f) => b.includes(f));

/** The area a path belongs to: its first folder, or its first two under a container folder. Root files have none. */
function areaOf(file: string): string | null {
  const seg = file.split('/');
  if (seg.length < 2) return null;
  return CONTAINERS.has(seg[0]!) && seg.length > 2 ? `${seg[0]}/${seg[1]}` : seg[0]!;
}

function areasOf(files: string[]): string[] {
  const count = new Map<string, number>();
  for (const f of files) { const a = areaOf(f); if (a) count.set(a, (count.get(a) ?? 0) + 1); }
  // Code before support folders (config, docs, deploy ...), then most files, then name, so the main area is stable.
  const support = (a: string) => (SUPPORT_AREAS.test(a) ? 1 : 0);
  return [...count.entries()].sort((x, y) => support(x[0]) - support(y[0]) || y[1] - x[1] || cmp(x[0], y[0])).map(([a]) => a);
}

function routineClass(p: Parsed): string | undefined {
  return ROUTINE.find((c) => (c.subject?.test(p.subject) ?? false) || (c.files?.(p.files) ?? false))?.name;
}

/** Points and the reason each prints. Integer weights, so two runs can never order differently. */
function score(p: Parsed, areas: string[]): { score: number; why: string[] } {
  const why: string[] = [];
  let s = 0;
  const all = `${p.subject}\n${p.body}`;
  if (ALTERNATIVE.test(all)) { s += 3; why.push('weighs an alternative or a trade-off'); }
  else if (CAUSE.test(p.body)) { s += 1; why.push('states a cause'); }
  if (ARCHITECTURAL.test(p.subject)) { s += 2; why.push('architectural subject'); }
  const manifests = p.files.filter((f) => MANIFEST.test(f));
  if (manifests.length > 0) { s += 2; why.push(`changes dependencies (${manifests.join(', ')})`); }
  if (areas.length >= 3) { s += 2; why.push(`touches ${areas.length} areas`); }
  else if (areas.length === 2) { s += 1; why.push('touches 2 areas'); }
  const fileCount = p.files.length + p.filesOmitted;
  if (fileCount >= LARGE_CHANGE_FILES) { s += 1; why.push(`${fileCount} files`); }
  return { score: s, why };
}

const isCode = (r: AdrRow) => CODE_PLATFORMS.has(r.platform ?? '');

/** The subjects that `Revert "<subject>"` commits name, from a list of commit subjects. */
export function revertedSubjects(subjects: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const s of subjects) { const m = /^Revert "(.*)"$/.exec(s.trim()); if (m) out.add(m[1]!); }
  return out;
}


export function rankAdrCandidates(rows: AdrRow[], repoRoot: string, o: { all?: boolean; cap?: number; reverted?: ReadonlySet<string> }): AdrRanking {
  // The pool: what reads as a decision, plus any commit that weighs an alternative, which the subject test can miss.
  const shaped = new Set(decisionShapedRows(rows as never) as AdrRow[]);
  const pool = rows.filter((r) => {
    if (shaped.has(r)) return true;
    if (!isCode(r)) return false;
    const p = parse(r);
    return !MECHANICAL_PREFIX.test(p.subject) && !isRenovateBump(p.subject) && !isDependencyBumpSubject(p.subject) && ALTERNATIVE.test(p.body);
  });
  const reverted = o.reverted ?? new Set<string>();
  const revertedKeys = new Set([...reverted].map(subjectKey));
  let revertedCount = 0;
  const scored = adrCandidates(pool, repoRoot).flatMap((c) => {
    const r = c.row!;
    const p = parse(r);
    if (revertedKeys.has(subjectKey(p.subject))) { revertedCount += 1; return []; }
    const areas = areasOf(p.files);
    const { score: s, why } = score(p, areas);
    const routine = isCode(r) && !ALTERNATIVE.test(`${p.subject}\n${p.body}`) ? routineClass(p) : undefined;
    const ranked: RankedCandidate = { ...c, area: areas[0] ?? (p.files.length ? 'repo root' : 'other'), score: s, why, repeats: 0, ...(routine ? { routine } : {}) };
    return [{ ranked, key: subjectKey(p.subject), tokens: tokens(subjectKey(p.subject)), files: p.files }];
  });
  // Best first: score, then newest, then link, so the order never depends on how the rows arrived.
  scored.sort((a, b) => b.ranked.score - a.ranked.score || cmp(b.ranked.date ?? '', a.ranked.date ?? '') || cmp(a.ranked.sourceUrl ?? '', b.ranked.sourceUrl ?? ''));
  const kept: typeof scored = [];
  let repeatsMerged = 0;
  for (const s of scored) {
    const into = kept.find((k) => k.key === s.key || (jaccard(k.tokens, s.tokens) >= NEAR_DUPLICATE && sameFiles(k.files, s.files)));
    if (into) { into.ranked.repeats += 1; repeatsMerged += 1; } else kept.push(s);
  }
  const candidates = kept.map((k) => k.ranked);
  const notRoutine = candidates.filter((c) => !c.routine);
  const routineLeftOut = o.all ? 0 : candidates.length - notRoutine.length;
  const eligible = o.all ? candidates : notRoutine;
  const cap = o.all ? eligible.length : (o.cap ?? DEFAULT_ADR_CAP);
  return { listed: eligible.slice(0, cap), more: eligible.length - Math.min(cap, eligible.length), routineLeftOut, repeatsMerged, reverted: revertedCount };
}
