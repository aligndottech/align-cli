import { stripLeadingHtmlComments } from './strip-leading-comments.js';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { execa } from 'execa';
import { buildBlobUrl, getCurrentBranch, getRemoteUrl, getRepoRoot } from '../git.js';
import { repoWebBase } from '../remote-url.js';
import { localBlobScope } from '../repo-identity.js';
import { adrDecisionDate, GIT_CONCURRENCY, isShallowRepo, mapLimit } from './adr-date.js';
import { ALIGN_NUDGE_END, ALIGN_NUDGE_START } from '../agent-rules.js';
import { ALIGN_IMPORT_LINE, isGeneratedDecisionsFile } from '../decisions-context.js';
import type { PersonalImportItem } from '../personal-import.js';
import type { CaptureFetchResult } from './capture.js';
import type { CoChangeRule } from '../co-change-rule.js';
import {
  CHANGELOG_FILES, CONTRIBUTING_FILES, type DocKind, inferCoChangeRule, isRuleSection, isVersionedReleaseHeading, README_FILES, sectionBody,
} from './docs-conventions.js';
import {
  ADR_MIN_RECORDS, discoverAdrDirs, type DiscoveredAdrDirs, gitignoreMatcherFromContent, hasRecordContent, isAdrNumberedRecord, isDiscoverableAdrDir,
  isRecordName, loadRootIgnore, reusedAdrNumbers,
} from './adr-dir-discovery.js';
import { discoveryCuts } from './adr-discovery-report.js';
import { createHash } from 'node:crypto';
import { type RuleList, splitRuleList } from './docs-rule-list.js';
import { hiddenMarkdownLines } from '../markdown-hidden.js';
import { entryDate, findDecisionLogFiles, isDecisionLogPath, readLogFile, splitDecisionLog } from './docs-decision-log.js';

/**
 * Read what the repo already wrote down, credential-free. Four sources:
 *
 *  - ADR directories, the common naming conventions. ADRs are decision-shaped by
 *    construction (title, status, context, decision) - highest precision, lowest
 *    ambiguity, so this is the source worth building the reader for first.
 *  - CLAUDE.md / AGENTS.md / tenets / architecture doc content the user wrote themselves, minus the block and
 *    import line Align itself put there (align-cli#116: Align owns `.align/`
 *    outright and must never re-ingest its own output - that is a feedback loop).
 *  - Decision log files (DECISIONS.md, a ledger), one item per entry (docs-decision-log.ts).
 *  - The rule-bearing sections of README.md, CONTRIBUTING.md and the changelog's policy
 *    sections (docs-conventions.ts). Never a changelog's release entries: those are history.
 *
 * All are filed under platform: 'docs', a value distinct from 'git'. a measurement of
 * a git-only import at 1,484 rows of "what changed and almost no why"; an ADR is exactly
 * the "why" a commit subject cannot carry, and collapsing the two under one platform
 * would destroy the only cheap way to select on that distinction later.
 *
 * NO RELATIONSHIP MACHINERY HERE. An ADR marked "Superseded by 0007-xyz.md" is a
 * supersession edge, but the code path that finds it is the SAME LLM relationship
 * analysis every other ingested item already goes through (POST /ingest/batch ->
 * brain synthesis) - so the whole job here is to not throw that status line away.
 * Nothing is parsed or interpreted beyond title/heading extraction.
 */

/** ADR directory conventions, checked in this order; EVERY one that exists is scanned -
 *  a repo can legitimately carry more than one (a migration between conventions, or
 *  doc/adr and docs/decisions covering different eras of the same project). */
export const ADR_DIR_CANDIDATES = [
  'docs/adr', 'doc/adr', 'docs/decisions', 'doc/decisions', 'adr',
  'docs/adrs', 'src/docs/adrs', 'src/docs/adr', 'docs/architecture/adr', 'docs/architecture/decisions', 'docs/architecture-decisions',
  // RFC folders: one decision per file, dated like an ADR.
  'docs/rfcs', 'docs/rfc', 'rfcs', 'rfc',
];

/** Root-level only, matching the two write-only surfaces it names. Nested
 *  per-package CLAUDE.md/AGENTS.md files are a real convention in this repo's own
 *  monorepo, but scoping to root for the first cut keeps the read side of the two
 *  files the CLI already knows how to write. */
const AGENT_RULES_FILES = [
  'CLAUDE.md', 'AGENTS.md',
  // Rule documents, read per `##` section like CLAUDE.md (they state rules to follow, not one decision).
  'tenets.md', 'TENETS.md', 'docs/tenets.md', 'docs/TENETS.md',
  'architecture.md', 'ARCHITECTURE.md', 'docs/architecture.md', 'docs/ARCHITECTURE.md',
  // code-conductor's committed team memory: one `##` section per checkpoint, holding decisions and conventions.
  '.claude/memory/project.md',
];

/** Files whose untitled opening is the tool's own boilerplate ("Shared team memory..."), never a decision. */
const NO_PREAMBLE = new Set(['.claude/memory/project.md']);

/** A section's text without HTML comments. A template section holding only `<!-- ... -->` is empty, not a decision. */
function withoutComments(body: string): string {
  return body.replace(/<!--[\s\S]*?-->/g, '').trim();
}

/** Below this many characters a chunk is a bare heading or a one-line pointer, not a
 *  decision - the prose equivalent of git.ts's isDecisionCommit length filter. */
const MIN_CHUNK_CHARS = 20;

export function humanizeFilename(file: string): string {
  return path
    .basename(file, path.extname(file))
    .replace(/^\d+[-_]?/, '') // ADR numeric prefixes: 0007-use-cockroachdb.md
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

function firstHeading(content: string): string | null {
  // `# Title` (Markdown) or `= Title` (AsciiDoc: a single `=`, never a `==` section).
  const m = content.match(/^(?:#|=)\s+(.+)$/m);
  return m ? m[1].trim() : null;
}

function slugify(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

type AdrFile = {
  relPath: string; content: string; discoveredDir?: string; /** The folder the user named that this file was read from. */ named?: string;
  /** Matched a configured ADR pattern. */ configured?: boolean;
};

async function readAdrDirs(
  repoRoot: string,
  dirs: readonly string[],
  seen: Set<string>,
  out: AdrFile[],
  unreadable: Set<string>,
  discovered = false,
  isIgnored: (rel: string, name: string) => boolean = () => false,
  /** Folders that qualified through ADR-numbered file names: only those files are read from them. */
  numberedOnly: ReadonlySet<string> = new Set(),
): Promise<void> {
  for (const dir of dirs) {
    let entries;
    try {
      const real = await realpath(path.join(repoRoot, dir));
      if (seen.has(real)) continue;
      seen.add(real);
      entries = await readdir(path.join(repoRoot, dir), { withFileTypes: true });
    } catch {
      continue; // convention not used in this repo - not an error
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (!entry.isFile() || !/\.(mdx?|adoc|asciidoc)$/i.test(entry.name)) continue;
      if (numberedOnly.has(dir) && !isAdrNumberedRecord(entry.name)) continue;
      const relPath = `${dir}/${entry.name}`;
      if (discovered && isIgnored(relPath, entry.name)) continue; // root .gitignore applies to discovered dirs only
      try {
        const content = await readFile(path.join(repoRoot, dir, entry.name), 'utf8');
        // `--out docs/decisions/x.md` lands here: Align's own output is not an ADR.
        if (isGeneratedDecisionsFile(content)) continue;
        out.push({ relPath, content, ...(discovered ? { discoveredDir: dir } : {}) });
      } catch {
        unreadable.add(relPath); // one unreadable file must not stop the import
      }
    }
  }
}

interface AdrRead {
  /** Candidate-list files first (sorted), then discovered dirs in rank order. NOT yet sliced to the limit. */
  files: AdrFile[];
  discoveredDirs: string[];
  omittedDirs: string[];
  unreadable: number;
  /** Everything discovery reported, for the cut lines (adr-discovery-report.ts). */
  discovery: DiscoveredAdrDirs;
  /** The folders the user named with --docs-path. */
  namedDirs: string[];
}

/**
 * The folders the user named, as paths relative to the repo's top-level folder. A name the user typed is checked and refused, never skipped: a typo
 * that quietly imports nothing reads as "no lessons in that folder". Each must be a folder that resolves (symlinks
 * included) to somewhere inside the repo, so a path cannot pull in files from elsewhere on the machine.
 */
async function resolveExtraDocsDirs(cwd: string, repoRoot: string, names: readonly string[]): Promise<string[]> {
  const realRoot = await realpath(repoRoot);
  const out: string[] = [];
  for (const name of names) {
    // A relative name is relative to where the command runs; the result is relative to the repo's top, which is what a blob url needs.
    const target = path.resolve(cwd, name);
    const leaves = (r: string): boolean => r === '' || r === '..' || r.startsWith(`..${path.sep}`) || path.isAbsolute(r);
    let rel = path.relative(repoRoot, target);
    if (leaves(rel)) {
      // The shell and git can spell one folder two ways: Windows' 8.3 short names (RUNNER~1 against runneradmin), or a symlinked
      // checkout. Both made a folder inside the repo read as outside it, and the option refused it. Compare resolved paths
      // before refusing; a folder that really is outside still resolves outside.
      try {
        rel = path.relative(realRoot, await realpath(target));
      } catch { /* a path that does not resolve cannot be inside: refused just below */ }
    }
    if (leaves(rel)) {
      throw new Error(`--docs-path ${name}: it must be a folder inside this repo.`);
    }
    let real: string;
    try {
      real = await realpath(path.join(repoRoot, rel));
    } catch {
      throw new Error(`--docs-path ${name}: not a folder in this repo.`);
    }
    if (real !== realRoot && !real.startsWith(`${realRoot}${path.sep}`)) {
      throw new Error(`--docs-path ${name}: it must be a folder inside this repo (it resolves outside it through a symlink).`);
    }
    if (!(await stat(real)).isDirectory()) throw new Error(`--docs-path ${name}: not a folder (it is a file).`);
    // readAdrDirs skips a folder it cannot read, which is right for a convention that is not used and wrong for one the user named.
    try {
      await readdir(real);
    } catch {
      throw new Error(`--docs-path ${name}: the folder cannot be read.`);
    }
    const posix = rel.split(path.sep).join('/');
    if (!out.includes(posix)) out.push(posix);
  }
  return out;
}

/** The git top-level of `cwd`, or `cwd` itself when it is not in a repo (or git names a folder that is not there). */
async function topLevelOf(cwd: string): Promise<string> {
  const top = await getRepoRoot({ cwd });
  try {
    if (top && path.isAbsolute(top) && (await stat(top)).isDirectory()) return top;
  } catch { /* fall through */ }
  return cwd;
}

async function readAdrFiles(repoRoot: string, extraDocsPaths: readonly string[] = [], adrPatterns: readonly string[] = []): Promise<AdrRead> {
  const candidates: AdrFile[] = [];
  const found: AdrFile[] = [];
  const unreadable = new Set<string>();
  const seen = new Set<string>(); // real paths already scanned: a symlinked dir must not import twice
  // The folders the user named are read first and kept ahead of everything else under the limit. Each file in one is a
  // record on its own, numbered or not, like an ADR.
  const top = extraDocsPaths.length > 0 ? await topLevelOf(repoRoot) : repoRoot;
  const named = await resolveExtraDocsDirs(repoRoot, top, extraDocsPaths);
  const namedFiles: AdrFile[] = [];
  for (const dir of named) {
    // One folder at a time, so each file carries the folder that contributed it (a parent and its child can both be named).
    const fromDir: AdrFile[] = [];
    await readAdrDirs(top, [dir], seen, fromDir, unreadable);
    for (const f of fromDir) { f.named = dir; namedFiles.push(f); }
  }
  namedFiles.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  await readAdrDirs(repoRoot, ADR_DIR_CANDIDATES, seen, candidates, unreadable);
  // Then any ADR-named directory elsewhere in the tree. `seen` keeps a dir from being read twice.
  const disc = await discoverAdrDirs(repoRoot, seen, unreadable, adrPatterns);
  await readAdrDirs(repoRoot, disc.dirs, seen, found, unreadable, true, await loadRootIgnore(repoRoot), new Set(disc.numberedOnly));
  // Files matching a configured pattern are records as they stand, like a --docs-path folder's, unless already read.
  const already = new Set([...namedFiles, ...candidates, ...found].map((f) => f.relPath));
  for (const relPath of disc.configuredFiles) {
    if (already.has(relPath)) continue;
    try {
      const content = await readFile(path.join(repoRoot, relPath), 'utf8');
      if (!isGeneratedDecisionsFile(content)) found.push({ relPath, content, configured: true });
    } catch (err) {
      // Tracked but deleted from the working tree: nothing on disk was skipped.
      if ((err as { code?: string }).code !== 'ENOENT') unreadable.add(relPath);
    }
  }
  // readdir order is not guaranteed sorted or stable across platforms, and it decides which
  // ADRs survive `limit` when there are more than it allows - sort so that choice is the same
  // on every run. Candidates keep their own order and always come before discovered files, so
  // a repo on the candidate list is unchanged by discovery; discovered files keep rank order.
  candidates.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return {
    files: [...namedFiles, ...candidates, ...found],
    discoveredDirs: disc.dirs,
    omittedDirs: disc.omitted,
    unreadable: unreadable.size,
    discovery: disc,
    namedDirs: named,
  };
}

const NO_ADRS_NOTE = 'no ADRs found: no usual ADR folder (docs/adr, adr, docs/decisions ...), no folder named adr, decisions or '
  + 'decision-records holding records, and no ADR-0001 style file names';

/** The scope note, built from what the import actually did: only discovered dirs that
 *  contributed items after the limit slice are named as read. */
function adrScopeNote(read: AdrRead, kept: readonly AdrFile[]): string | undefined {
  const contributed = new Set(kept.map((f) => f.discoveredDir).filter((d): d is string => d !== undefined));
  const readDirs = read.discoveredDirs.filter((d) => contributed.has(d));
  const cut = read.discoveredDirs.filter((d) => !contributed.has(d));
  const parts: string[] = [];
  if (read.namedDirs.length > 0) {
    const used = read.namedDirs.filter((d) => kept.some((f) => f.named === d));
    const unused = read.namedDirs.filter((d) => !used.includes(d));
    if (used.length > 0) parts.push(`folders you named: ${used.join(', ')}`);
    if (unused.length > 0) parts.push(`folders you named with no markdown files kept (empty, or cut by the limit): ${unused.join(', ')}`);
  }
  if (readDirs.length > 0) {
    parts.push(`ADRs from directories found by name: ${readDirs.join(', ')}${read.omittedDirs.length > 0 ? ` (${read.omittedDirs.length} more not read, cap ${read.discoveredDirs.length}: ${read.omittedDirs.join(', ')})` : ''}`);
  } else if (read.omittedDirs.length > 0) {
    parts.push(`${read.omittedDirs.length} ADR directories found by name not read, cap ${read.discoveredDirs.length}: ${read.omittedDirs.join(', ')}`);
  }
  if (cut.length > 0) parts.push(`found by name but cut by the limit: ${cut.join(', ')}`);
  const configured = kept.filter((f) => f.configured).length;
  if (configured > 0) parts.push(`${configured} file${configured === 1 ? '' : 's'} from your configured ADR patterns`);
  if (read.unreadable > 0) parts.push(`${read.unreadable} unreadable ADR file${read.unreadable === 1 ? '' : 's'} skipped`);
  parts.push(...discoveryCuts(read.discovery));
  if (read.files.length === 0 && parts.length === 0) parts.push(NO_ADRS_NOTE);
  return parts.length > 0 ? parts.join('; ') : undefined;
}

async function adrItem(repoRoot: string, useGit: boolean, relPath: string, content: string, remoteUrl: string | null, branch: string, localScope: string | null): Promise<PersonalImportItem> {
  const decided = await adrDecisionDate(repoRoot, relPath, content, useGit);
  // ADR rows only: in an agent-rules file a leading comment can be the instruction, so section rows keep theirs.
  const text = stripLeadingHtmlComments(content);
  return {
    source_url: buildBlobUrl(remoteUrl, branch, relPath, localScope),
    platform: 'docs',
    raw_text: text,
    title: firstHeading(text) ?? humanizeFilename(relPath),
    ...(decided ? { created_at: decided.date } : {}),
    // Only a git date is marked: it may be the day the ADRs were moved, not the day anyone decided.
    ...(decided?.source === 'first-commit' ? { date_source: 'first-commit' as const } : {}),
  };
}

/**
 * Strip Align's own managed nudge block (the exact marker pair `writeManagedNudge` in
 * agent-rules.ts uses) and the `.align/decisions.md` import line `appendImportLine` in
 * decisions-context.ts appends. Reuses both modules' exported constants rather than
 * re-spelling the marker text here, so a future change to either writer can't silently
 * desync from what this reader strips (code-style.md, two writers/readers of one fact).
 */
function stripAlignOwnedContent(content: string): string {
  let out = content;
  const start = out.indexOf(ALIGN_NUDGE_START);
  const end = out.indexOf(ALIGN_NUDGE_END);
  if (start !== -1 && end !== -1 && end > start) {
    out = out.slice(0, start) + out.slice(end + ALIGN_NUDGE_END.length);
  }
  out = out
    .split('\n')
    .filter((line) => line.trim() !== ALIGN_IMPORT_LINE)
    .join('\n');
  return out;
}

/** Split on H2 (`## `) boundaries. Content before the first H2 (an H1 title, an intro
 *  paragraph) is its own headingless section, so a file with no H2s still yields one
 *  chunk instead of zero.
 *  With `chapters`, a `#` heading after the first H2 starts a section too: it is the next chapter, not part of that H2.
 *  One inside a code fence or a comment is an example, not a heading. */
function splitIntoSections(content: string, o: { chapters?: boolean } = {}): Array<{ heading: string | null; body: string }> {
  const sections: Array<{ heading: string | null; lines: string[] }> = [{ heading: null, lines: [] }];
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const hidden = o.chapters ? hiddenMarkdownLines(lines) : [];
  for (const [i, line] of lines.entries()) {
    const chapter = o.chapters && sections.length > 1 && !hidden[i] ? line.match(/^#\s+(.+)$/) : null;
    const h = line.match(/^##\s+(.+)$/) ?? chapter;
    if (h) sections.push({ heading: h[1].trim(), lines: [] });
    else sections[sections.length - 1].lines.push(line);
  }
  return sections.map((s) => ({ heading: s.heading, body: s.lines.join('\n').trim() }));
}

/** One item per rule of a split list. `base` is the section's url, `heading` the section the rules were written under. */
function ruleRowItems(base: string, heading: string, list: RuleList): PersonalImportItem[] {
  // One decision per rule. The title is the rule as written (the privacy check for --out needs it verbatim in
  // the committed file); the section travels in the text as context.
  // The url is `<section anchor>~<rule key>`: slugify cannot emit `~`, so the parent anchor is recoverable exactly.
  // The key is the rule's slug plus a hash of its text. Stable: inserting, removing or reordering OTHER rules, and
  // adding a sibling that shares a prefix. Not stable: REWORDING the rule, which is a new rule (new row, the old
  // wording stays in the graph; the importer cannot tell a reword from a new rule).
  const items: PersonalImportItem[] = [];
  const seenKeys = new Map<string, number>();
  for (const rule of list.rules) {
    const slug = slugify(rule.text).slice(0, 60).replace(/-+$/, '');
    const hash = createHash('sha1').update(rule.text).digest('hex').slice(0, 8);
    const key = slug ? `${slug}-${hash}` : hash;
    const n = seenKeys.get(key) ?? 0;
    seenKeys.set(key, n + 1); // only an exact repeat of the same rule text needs a counter
    const prefix = rule.group ? `${heading}, ${rule.group}` : heading;
    items.push({
      source_url: `${base}~${key}${n > 0 ? `-${n + 1}` : ''}`,
      platform: 'docs',
      raw_text: `${rule.full}\n\nFrom the "${prefix}" section.`,
      title: rule.text,
    });
  }
  if (list.overflow.length > 0) {
    // Rules past the cap stay in the graph, and so checkable, as one row rather than vanishing. The trailing marker
    // makes it graph-only: its title is not in the committed file, so listing it in DECISIONS.md would make --out refuse.
    const title = `Further rules from the ${heading} section`;
    items.push({
      source_url: `${base}~further-rules`,
      platform: 'docs',
      raw_text: `${title}\n\n${list.overflow.map((t) => `- ${t}`).join('\n')}\n\nFrom the "${heading}" section. (further rules, graph only)`,
      title,
    });
  }
  return items;
}

/** The text before the section's first `###` subsection, and one section per subsection after it. */
function splitSubsections(body: string): { head: string; subsections: Array<{ heading: string; body: string }> } {
  const lines = body.split('\n');
  const hidden = hiddenMarkdownLines(lines);
  const starts = lines.flatMap((l, i) => (!hidden[i] && /^###\s+\S/.test(l) ? [i] : []));
  const subsections = starts.map((at, k) => ({
    heading: lines[at]!.replace(/^###\s+/, '').trim(),
    body: lines.slice(at + 1, starts[k + 1] ?? lines.length).join('\n').trim(),
  }));
  return { head: lines.slice(0, starts[0] ?? lines.length).join('\n').trim(), subsections };
}

function agentRulesItemsForFile(
  file: string,
  candidate: string,
  raw: string,
  remoteUrl: string | null,
  branch: string,
  localScope: string | null,
): { items: PersonalImportItem[]; droppedShort: number; droppedRelease: number; droppedRules: Array<{ section: string; count: number }> } {
  const items: PersonalImportItem[] = [];
  let droppedShort = 0;
  let droppedRelease = 0;
  const droppedRules: Array<{ section: string; count: number }> = [];
  const stripped = stripAlignOwnedContent(raw.replace(/\r\n?/g, '\n'));
  // Two `## Section` with the same text (a Database section under both a gateway and a
  // brain heading, say) would otherwise slugify to the same anchor and collide on
  // source_url, which is the dedup/identity key downstream - one of the two would be
  // silently dropped rather than imported.
  const seenSlugs = new Map<string, number>();
  for (const section of splitIntoSections(stripped)) {
    if (!section.heading && NO_PREAMBLE.has(candidate)) continue;
    if (section.heading && NO_PREAMBLE.has(candidate) && isVersionedReleaseHeading(section.heading)) {
      droppedRelease++;
      continue;
    }
    if (withoutComments(section.body).length < MIN_CHUNK_CHARS) {
      if (section.heading) droppedShort++;
      continue;
    }
    const title = section.heading ?? firstHeading(section.body) ?? humanizeFilename(file);
    let anchor = '';
    if (section.heading) {
      const slug = slugify(section.heading);
      const seen = seenSlugs.get(slug) ?? 0;
      seenSlugs.set(slug, seen + 1);
      anchor = `#${slug}${seen > 0 ? `-${seen + 1}` : ''}`;
    }
    const list = section.heading ? splitRuleList(withoutComments(section.body), section.heading) : null;
    if (list) {
      if (list.overflow.length > 0) droppedRules.push({ section: section.heading!, count: list.overflow.length });
      items.push(...ruleRowItems(`${buildBlobUrl(remoteUrl, branch, file, localScope)}${anchor}`, section.heading!, list));
      continue;
    }
    items.push({
      source_url: `${buildBlobUrl(remoteUrl, branch, file, localScope)}${anchor}`,
      platform: 'docs',
      raw_text: section.body,
      title,
    });
  }
  return { items, droppedShort, droppedRelease, droppedRules };
}

async function readAgentRulesItems(
  repoRoot: string,
  remoteUrl: string | null,
  branch: string,
  localScope: string | null,
): Promise<{ items: PersonalImportItem[]; droppedShort: number; droppedRelease: number; droppedRules: Array<{ section: string; count: number }> }> {
  const items: PersonalImportItem[] = [];
  // Headed sections the length floor dropped, so the capture report can name
  // them. The headingless preamble (an H1 line, an intro sentence) is not counted when it
  // is dropped: nobody wrote it as a section, so nobody will look for it in the graph.
  let droppedShort = 0;
  // Release batch notes in project.md: history, counted so the report can say they were left out.
  let droppedRelease = 0;
  // Rules past the per-section cap, so the capture report can name the section that lost them.
  const droppedRules: Array<{ section: string; count: number }> = [];
  const seenReal = new Set<string>(); // a case-insensitive filesystem answers tenets.md and TENETS.md with one file
  for (const candidate of AGENT_RULES_FILES) {
    let raw: string;
    let file = candidate;
    try {
      const real = await realpath(path.join(repoRoot, candidate));
      if (seenReal.has(real)) continue;
      seenReal.add(real);
      raw = await readFile(path.join(repoRoot, candidate), 'utf8');
      // On a case-insensitive filesystem `tenets.md` opens `TENETS.md`. Name the file as it is stored,
      // so the source_url (the identity key) is the same on every platform.
      const dir = path.posix.dirname(candidate);
      const entries = await readdir(path.join(repoRoot, dir));
      const base = path.posix.basename(candidate);
      const stored = entries.find((e) => e === base) ?? entries.find((e) => e.toLowerCase() === base.toLowerCase()) ?? base;
      file = dir === '.' ? stored : `${dir}/${stored}`;
    } catch {
      continue; // file not present in this repo - not an error
    }
    const parsed = agentRulesItemsForFile(file, candidate, raw, remoteUrl, branch, localScope);
    items.push(...parsed.items);
    droppedShort += parsed.droppedShort;
    droppedRelease += parsed.droppedRelease;
    droppedRules.push(...parsed.droppedRules);
  }
  return { items, droppedShort, droppedRelease, droppedRules };
}


const CONVENTION_SOURCES: Array<{ kind: DocKind; files: string[] }> = [
  { kind: 'readme', files: README_FILES },
  { kind: 'contributing', files: CONTRIBUTING_FILES },
  { kind: 'changelog', files: CHANGELOG_FILES },
];

/** An imported doc item, plus the structured co-change rule when its text states one. */
export type DocsItem = PersonalImportItem & {
  co_change_rule?: CoChangeRule;
  /** `source_url` names this entry alone, so the graph keys it there and an edited title updates the row. */
  url_is_identity?: boolean;
};

/**
 * Mark the items whose url is their identity: a whole file, or an anchor nothing else in this read shares. Repeated
 * headings are told apart by a counter (`#testing`, `#testing-2`) that follows their order, and a heading with no
 * Latin letters has an empty anchor, so neither says which entry it is. Those keep the (url, title) identity.
 */
function markUrlIdentity(items: DocsItem[]): DocsItem[] {
  const seen = new Map<string, number>();
  for (const i of items) seen.set(i.source_url, (seen.get(i.source_url) ?? 0) + 1);
  const positional = (url: string): boolean =>
    /#(?:-\d+)?$/.test(url) || seen.has(`${url}-2`) || (/-\d+$/.test(url) && seen.has(url.replace(/-\d+$/, '')));
  return items.map((i) => (seen.get(i.source_url) === 1 && !positional(i.source_url) ? { ...i, url_is_identity: true } : i));
}

async function conventionItemsForFile(
  repoRoot: string,
  kind: DocKind,
  file: string,
  raw: string,
  remoteUrl: string | null,
  branch: string,
  localScope: string | null,
): Promise<{ items: DocsItem[]; droppedNonRule: number; droppedShort: number }> {
  const items: DocsItem[] = [];
  let droppedNonRule = 0;
  let droppedShort = 0;
  const seenSlugs = new Map<string, number>();
  const urlFor = (heading: string): string => {
    const slug = slugify(heading);
    const seen = seenSlugs.get(slug) ?? 0;
    seenSlugs.set(slug, seen + 1);
    return `${buildBlobUrl(remoteUrl, branch, file, localScope)}#${slug}${seen > 0 ? `-${seen + 1}` : ''}`;
  };
  // A changelog cuts its bodies at `#` itself (sectionBody): what follows one there is a release, not a chapter.
  for (const section of splitIntoSections(stripAlignOwnedContent(raw), { chapters: kind !== 'changelog' })) {
    if (!section.heading) continue;
    const body = sectionBody(kind, section.body).replace(/\n+---+\s*$/, '').trim();
    if (!isRuleSection(kind, section.heading, body)) { droppedNonRule++; continue; }
    if (body.length < MIN_CHUNK_CHARS) { droppedShort++; continue; }
    const url = urlFor(section.heading);
    const rule = await inferCoChangeRule(body, repoRoot);
    // A list of rules is one row per rule, as in an agent rules file. The list may be the whole body, or sit above the
    // section's first `###` subsection; each subsection then keeps a row of its own, so its text stays in the graph.
    // A co-change rule belongs to the section as a whole, so that section stays one row.
    let list = rule || kind === 'changelog' ? null : splitRuleList(withoutComments(body), section.heading);
    let subsections: Array<{ heading: string; body: string }> = [];
    if (!list && !rule && kind !== 'changelog') {
      const parts = splitSubsections(body);
      list = parts.subsections.length > 0 ? splitRuleList(withoutComments(parts.head), section.heading) : null;
      if (list) subsections = parts.subsections;
    }
    if (!list) {
      items.push({ source_url: url, platform: 'docs', raw_text: body, title: section.heading, ...(rule ? { co_change_rule: rule } : {}) });
      continue;
    }
    items.push(...ruleRowItems(url, section.heading, list));
    for (const sub of subsections) {
      if (sub.body.length < MIN_CHUNK_CHARS) { droppedShort++; continue; }
      items.push({ source_url: urlFor(sub.heading), platform: 'docs', raw_text: sub.body, title: sub.heading });
    }
  }
  return { items, droppedNonRule, droppedShort };
}

/**
 * README / CONTRIBUTING / changelog: only the sections that state a rule (see
 * docs-conventions.ts). A headed section that does not is counted, so the capture report can
 * say how many were left out; the headingless preamble is not, as in readAgentRulesItems.
 */
async function readConventionItems(
  repoRoot: string,
  remoteUrl: string | null,
  branch: string,
  localScope: string | null,
): Promise<{ items: DocsItem[]; droppedNonRule: number; droppedShort: number }> {
  const items: DocsItem[] = [];
  let droppedNonRule = 0;
  let droppedShort = 0;
  const seenFiles = new Set<string>();
  for (const { kind, files } of CONVENTION_SOURCES) {
    for (const file of files) {
      // A case-insensitive filesystem answers CHANGELOG.md and changelog.md with one file.
      const key = file.toLowerCase();
      if (seenFiles.has(key)) continue;
      let raw: string;
      try {
        raw = await readFile(path.join(repoRoot, file), 'utf8');
      } catch {
        continue;
      }
      seenFiles.add(key);
      const parsed = await conventionItemsForFile(repoRoot, kind, file, raw, remoteUrl, branch, localScope);
      items.push(...parsed.items);
      droppedNonRule += parsed.droppedNonRule;
      droppedShort += parsed.droppedShort;
    }
  }
  return { items, droppedNonRule, droppedShort };
}

function decisionLogItemsForFile(
  file: string,
  content: string,
  remoteUrl: string | null,
  branch: string,
  localScope: string | null,
): DocsItem[] {
  // `align up --out DECISIONS.md` writes here; reading it back would import Align's own output.
  if (isGeneratedDecisionsFile(content)) return [];
  const items: DocsItem[] = [];
  const seen = new Map<string, number>();
  for (const entry of splitDecisionLog(content)) {
    const slug = slugify(entry.id ?? entry.heading ?? entry.title);
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    const created = entryDate(entry.text);
    items.push({
      source_url: `${buildBlobUrl(remoteUrl, branch, file, localScope)}#${slug}${n > 0 ? `-${n + 1}` : ''}`,
      platform: 'docs',
      raw_text: entry.text,
      title: entry.title,
      ...(created ? { created_at: created } : {}),
    });
  }
  return items;
}

/** Decision log files (docs-decision-log.ts): one item per entry, anchored on the entry's id so a
 *  re-import updates it. Status (retired, superseded) stays in raw_text: PersonalImportItem has no
 *  status field, and the ingest relationship analysis reads it from the text. */
async function readDecisionLogItems(repoRoot: string, remoteUrl: string | null, branch: string, localScope: string | null): Promise<DocsItem[]> {
  const items: DocsItem[] = [];
  for (const file of await findDecisionLogFiles(repoRoot)) {
    const content = await readLogFile(repoRoot, file);
    items.push(...decisionLogItemsForFile(file, content, remoteUrl, branch, localScope));
  }
  return items;
}

type DocsReadOpts = {
  limit: number; cwd?: string; extraDocsPaths?: readonly string[];
  /** Extra glob pathspecs (`align config adr-patterns`) whose doc files are read as ADRs. They need a git repo. */
  adrPatterns?: readonly string[];
};

async function readDocsItems(opts: DocsReadOpts): Promise<{
  items: DocsItem[];
  /** Every ADR file and every headed section seen, kept or dropped. */
  scanned: number;
  /** Whether the limit left something unread or unreturned. */
  capped: boolean;
  droppedShort: number;
  /** README/CONTRIBUTING/changelog sections that state no rule. */
  droppedNonRule: number;
  /** Which ADR directories were found by name outside the candidate list; absent when none. */
  discoveryNote?: string;
  /** ADR numbers used twice in one folder, read from every ADR file found (not only those kept). */
  warnings: string[];
  /** Rules past a section's cap, by section. */
  droppedRules: Array<{ section: string; count: number }>;
  /** One line per ADR discovery cut (a stopped walk, a depth limit, a folder cap, a skipped name). Empty when nothing was cut. */
  adrCuts: string[];
}> {
  const repoRoot = opts.cwd ?? process.cwd();
  const gitOpts = opts.cwd ? { cwd: opts.cwd } : undefined;
  const [remoteUrl, branch, adrRead] = await Promise.all([
    getRemoteUrl(gitOpts),
    getCurrentBranch(gitOpts).catch(() => 'main'),
    readAdrFiles(repoRoot, opts.extraDocsPaths, opts.adrPatterns),
  ]);
  const localScope = repoWebBase(remoteUrl) ? null : await localBlobScope(gitOpts);

  const adrFiles = adrRead.files;
  const keptAdrFiles = adrFiles.slice(0, opts.limit);
  const note = adrScopeNote(adrRead, keptAdrFiles);
  const discovery = note ? { discoveryNote: note } : {};
  const adrCuts = [
    ...discoveryCuts(adrRead.discovery),
    ...(adrRead.omittedDirs.length > 0 ? [`${adrRead.omittedDirs.length} ADR directories past the cap of ${adrRead.discoveredDirs.length} not read: ${adrRead.omittedDirs.join(', ')}`] : []),
    ...(adrRead.unreadable > 0 ? [`${adrRead.unreadable} unreadable ADR file${adrRead.unreadable === 1 ? '' : 's'} skipped`] : []),
  ];
  const warnings = reusedAdrNumbers(adrFiles.map((f) => f.relPath));
  // Once per import: a shallow clone's history says nothing true about when an ADR was added.
  const useGit = !(await isShallowRepo(repoRoot));
  const adrItems = await mapLimit(keptAdrFiles, GIT_CONCURRENCY, ({ relPath, content }) =>
    adrItem(repoRoot, useGit, relPath, content, remoteUrl, branch, localScope));

  // ADRs alone already fill the limit: reading and stripping CLAUDE.md/AGENTS.md would be
  // work whose result gets sliced away, so skip it rather than doing it and throwing it out.
  const remaining = opts.limit - adrItems.length;
  // Capped even at exact equality: the agent-rules files were never opened BECAUSE the
  // limit was already full, so something may have been left out and nobody counted it.
  if (remaining <= 0) return { items: markUrlIdentity(adrItems), scanned: adrFiles.length, capped: true, droppedShort: 0, droppedNonRule: 0, droppedRules: [], ...discovery, warnings, adrCuts };

  const { items: agentRulesItems, droppedShort, droppedRelease, droppedRules } = await readAgentRulesItems(repoRoot, remoteUrl, branch, localScope);
  const conventions = await readConventionItems(repoRoot, remoteUrl, branch, localScope);
  const logItems = await readDecisionLogItems(repoRoot, remoteUrl, branch, localScope);
  const candidates = adrFiles.length + agentRulesItems.length + conventions.items.length + logItems.length;
  return {
    // Marked before the cut: a shared url has to be seen even when the limit drops one of its entries.
    items: markUrlIdentity([...adrItems, ...agentRulesItems, ...conventions.items, ...logItems]).slice(0, opts.limit),
    scanned: candidates + droppedShort + conventions.droppedShort + conventions.droppedNonRule + droppedRelease,
    // Strictly more than the limit: everything was read, so the cap bound the read only
    // if the slice actually cut something.
    capped: candidates > opts.limit,
    droppedShort: droppedShort + conventions.droppedShort,
    droppedNonRule: conventions.droppedNonRule + droppedRelease,
    ...discovery,
    droppedRules,
    warnings,
    adrCuts,
  };
}

/**
 * The same read, plus its capture report. A local read has no page size to fall
 * off and no access to lack, so the one thing it drops is a headed section under the
 * length floor, and that is the one skip it reports. `scanned` is every ADR file and
 * headed section seen; the cap is echoed only when it bounded the read - "8 ADRs and
 * sections of up to 500 requested" on every run says nothing (the same rule as
 * gitCaptureReport). When it did bind, fetched equals the cap and the renderer prints no
 * clause: the user got what they asked for, and how many more exist is unknown when the
 * ADRs alone fill the limit, so no count is invented for it.
 */
export async function fetchDocsItems(opts: DocsReadOpts): Promise<CaptureFetchResult & {
  /** Every cut that left something unread, one line each, for `--strict` to fail on. Empty when the read was whole. */
  truncated: string[];
}> {
  const { items, scanned, capped, droppedShort, droppedNonRule, droppedRules, discoveryNote, warnings, adrCuts } = await readDocsItems(opts);
  return {
    items,
    truncated: [...adrCuts, ...(capped ? [`the limit of ${opts.limit} items cut the read`] : [])],
    report: {
      scanned,
      ...(capped ? { requested: opts.limit } : {}),
      ...(discoveryNote ? { scopeNote: discoveryNote } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      skips: [
        ...(droppedShort > 0
          ? [{ count: droppedShort, detail: `sections under ${MIN_CHUNK_CHARS} characters (a bare heading or a one-line pointer)` }]
          : []),
        ...droppedRules.map(({ section, count }) => ({ count, detail: `rules past the 30 kept from the "${section}" section` })),
        ...(droppedNonRule > 0
          ? [{ count: droppedNonRule, detail: 'README, CONTRIBUTING and changelog sections that state no rule (install steps, release entries)' }]
          : []),
      ],
    },
  };
}

const COMMIT_DOC_EXT = /\.(mdx?|markdown|adoc|asciidoc)$/i;
const COMMIT_GIT_PINNING_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX'];

function cleanGitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of COMMIT_GIT_PINNING_ENV) delete env[k];
  return env;
}

async function gitAtCommit(cwd: string, args: string[], stripFinalNewline = true): Promise<string | null> {
  try {
    const { stdout } = await execa('git', args, {
      cwd,
      timeout: 15_000,
      reject: true,
      stdin: 'ignore',
      env: cleanGitEnv(),
      extendEnv: false,
      stripFinalNewline,
    });
    return stdout;
  } catch {
    return null;
  }
}

/** Whether a repo-relative path is one of the fixed single-file doc sources (not a directory of ADRs or --docs-path). */
export function isKnownSingleDocPath(relPath: string): boolean {
  const posix = relPath.split('\\').join('/');
  const lower = posix.toLowerCase();
  if (AGENT_RULES_FILES.some((f) => f.toLowerCase() === lower)) return true;
  if (CONVENTION_SOURCES.some((s) => s.files.some((f) => f.toLowerCase() === lower))) return true;
  return isDecisionLogPath(posix);
}

export interface CommitDocsOpts {
  cwd: string;
  ref: string;
  /** Repo-relative paths changed in the refresh range. */
  paths: readonly string[];
  /** Custom or previously imported ADR/docs directories (POSIX relative paths). */
  extraDocsDirs?: ReadonlySet<string>;
  /** Exact repo-relative doc paths already present in the graph for this repository. */
  storedPaths?: ReadonlySet<string>;
  limit: number;
}

/**
 * Read only the changed doc files directly from a pinned commit (`ref`), never the working tree.
 * Avoids indexing uncommitted edits, avoids dropping changed docs past the 500-file working-tree cap,
 * preserves previously imported custom `--docs-path` files/folders, and reports `incomplete: true` on
 * any git read failure or cap overflow so the caller does not advance its checkpoint past missed docs.
 */
export async function fetchDocsItemsAtCommit(opts: CommitDocsOpts): Promise<{ items: DocsItem[]; incomplete: boolean }> {
  const candidates = [...new Set(opts.paths.map((p) => p.split('\\').join('/')).filter((p) => COMMIT_DOC_EXT.test(p)))].sort();
  if (!candidates.length) return { items: [], incomplete: false };

  // Confirm which changed paths actually exist as blobs at `ref` (deleted files are omitted cleanly).
  const listed = await gitAtCommit(opts.cwd, ['ls-tree', '-r', '-z', '--name-only', opts.ref, '--', ...candidates], false);
  if (listed === null) return { items: [], incomplete: true };
  const present = listed.split('\0').filter(Boolean).sort();
  if (!present.length) return { items: [], incomplete: false };

  const gitOpts = { cwd: opts.cwd };
  const [remoteUrl, branch, shallow, gitignoreRaw] = await Promise.all([
    getRemoteUrl(gitOpts),
    getCurrentBranch(gitOpts).catch(() => 'main'),
    isShallowRepo(opts.cwd),
    gitAtCommit(opts.cwd, ['show', `${opts.ref}:.gitignore`], false),
  ]);
  const localScope = repoWebBase(remoteUrl) ? null : await localBlobScope(gitOpts);
  const useGit = !shallow;
  const isIgnored = gitignoreMatcherFromContent(gitignoreRaw ?? '');

  const blobCache = new Map<string, string>();
  const readBlob = async (relPath: string): Promise<string | null> => {
    if (blobCache.has(relPath)) return blobCache.get(relPath)!;
    const raw = await gitAtCommit(opts.cwd, ['show', `${opts.ref}:${relPath}`], false);
    if (raw === null) return null;
    blobCache.set(relPath, raw);
    return raw;
  };

  // Cache whether a newly seen discoverable ADR directory qualifies at `ref` (>= ADR_MIN_RECORDS record files). A folder
  // that is not ADR-named qualifies through ADR-numbered records only, the same rule the import's discovery applies.
  const discoveredDirOk = new Map<string, boolean | 'error'>();
  const numberedOnlyDir = (dir: string): boolean => !isDiscoverableAdrDir(dir, isIgnored);
  const qualifiesDiscoveredDir = async (dir: string): Promise<boolean | 'error'> => {
    if (discoveredDirOk.has(dir)) return discoveredDirOk.get(dir)!;
    const numberedOnly = numberedOnlyDir(dir);
    if (!isDiscoverableAdrDir(dir, isIgnored, numberedOnly)) {
      discoveredDirOk.set(dir, false);
      return false;
    }
    const dirList = await gitAtCommit(opts.cwd, ['ls-tree', '-z', '--name-only', opts.ref, '--', `${dir}/`], false);
    if (dirList === null) {
      discoveredDirOk.set(dir, 'error');
      return 'error';
    }
    const entries = dirList.split('\0').filter(Boolean).sort();
    let records = 0;
    for (const child of entries) {
      if (records >= ADR_MIN_RECORDS) break;
      const base = path.posix.basename(child);
      if (!(numberedOnly ? isAdrNumberedRecord(base) : isRecordName(base)) || isIgnored(child, base)) continue;
      const content = await readBlob(child);
      if (content === null) {
        discoveredDirOk.set(dir, 'error');
        return 'error';
      }
      if (hasRecordContent(content)) records++;
    }
    const ok = records >= ADR_MIN_RECORDS;
    discoveredDirOk.set(dir, ok);
    return ok;
  };

  const candidateDirSet = new Set(ADR_DIR_CANDIDATES);
  const items: DocsItem[] = [];
  for (const relPath of present) {
    const lower = relPath.toLowerCase();
    const agentCandidate = AGENT_RULES_FILES.find((f) => f.toLowerCase() === lower);
    if (agentCandidate) {
      const raw = await readBlob(relPath);
      if (raw === null) return { items: [], incomplete: true };
      items.push(...agentRulesItemsForFile(relPath, agentCandidate, raw, remoteUrl, branch, localScope).items);
      continue;
    }
    const convSource = CONVENTION_SOURCES.find((s) => s.files.some((f) => f.toLowerCase() === lower));
    if (convSource) {
      const raw = await readBlob(relPath);
      if (raw === null) return { items: [], incomplete: true };
      items.push(...(await conventionItemsForFile(opts.cwd, convSource.kind, relPath, raw, remoteUrl, branch, localScope)).items);
      continue;
    }
    if (isDecisionLogPath(relPath)) {
      const raw = await readBlob(relPath);
      if (raw === null) return { items: [], incomplete: true };
      items.push(...decisionLogItemsForFile(relPath, raw, remoteUrl, branch, localScope));
      continue;
    }

    const dir = path.posix.dirname(relPath);
    const base = path.posix.basename(relPath);
    let asAdr = Boolean(opts.storedPaths?.has(relPath)) || (dir !== '.' && (Boolean(opts.extraDocsDirs?.has(dir)) || candidateDirSet.has(dir)));
    if (!asAdr && dir !== '.' && !isIgnored(relPath, base) && (!numberedOnlyDir(dir) || isAdrNumberedRecord(base))) {
      const disc = await qualifiesDiscoveredDir(dir);
      if (disc === 'error') return { items: [], incomplete: true };
      asAdr = disc;
    }
    if (!asAdr) continue;

    const raw = await readBlob(relPath);
    if (raw === null) return { items: [], incomplete: true };
    if (isGeneratedDecisionsFile(raw)) continue;
    items.push(await adrItem(opts.cwd, useGit, relPath, raw, remoteUrl, branch, localScope));
  }

  const marked = markUrlIdentity(items);
  if (marked.length > opts.limit) {
    return { items: marked.slice(0, opts.limit), incomplete: true };
  }
  return { items: marked, incomplete: false };
}
