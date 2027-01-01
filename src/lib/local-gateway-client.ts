import { blameCandidates, type BlameVia } from './blame-candidates.js';
import { createLocalDb, type DecisionRow, identifyingSourceUrl, type LinkRow, normaliseDecidedAt } from './local-db.js';
import { deriveDeciderKind } from './decider-kind.js';
import { datesOf, provenanceOf } from './local-provenance.js';
import { currentRepoIdentity, repoFromSourceUrl } from './repo-identity.js';
import { createConfigStore } from './config.js';
import { hasImportedHead } from './import-head.js';
import { restrictFrom, type ScopeRestrict, scopeUnitOf, unitVisible } from './scope-unit.js';
import { cosineSimilarity, EMBEDDING_MODEL_ID, getEmbedding } from './local-embeddings.js';
import { conflictSeverity, statusForConflicts } from './conflict-severity.js';
import { classifyCandidates } from './local-candidate-classify.js';
import { promptCutNote } from './prompt-cut-note.js';
import { noProviderHintInline, RECOMMENDED_OLLAMA_PULL } from './local-llm.js';
import { repositoryOf } from './decision-links.js';
import { localCitationFor } from './commit-cite.js';
import { extractRefs, refIdentityFor } from './decision-refs.js';
import { contentWordQuery } from './search-query.js';
import { rerankByTitle } from './search-rerank.js';
import { reciprocalRankFusion } from './hybrid-rank.js';
import { expandedTerms } from './query-expand.js';
import { linkPass } from './local-link-pass.js';
import { dateOf, laterOnTopic } from './local-later-on-topic.js';
import { orderTiesNewestFirst } from './local-tie-order.js';
import { dropMergeCarriers, mergeAddsNothing } from './local-merge-dedupe.js';
import type { TimelineRow, TopicTimelineResult } from './mcp-timeline-tools.js';
import { redactSecrets } from './share/secret-scan.js';
import { noteRedacted } from './redaction-notice.js';
import { LOCAL_CONFLICTS_NOTE } from './local-conflicts-note.js';
import { maxScorePerDecision } from './edit-intent-line.js';
import { changedLinesOf } from './diff-changed-lines.js';
import { pickRules } from './check-rules.js';
import { docStanding } from './doc-status.js';
import { changedLineTexts } from './rule-subject.js';
import { judgeRules, type RuleVerdict } from './rule-judge.js';
import { namedDecisions, noConflictMessage, withJudge } from './judge-caveat.js';

/** How many of the five places an adjudicated check gives to the best rows for the changed lines alone. */
const CHANGED_LINES_PLACES = 2;
import { EmbeddingMatrix, MATRIX_MAX_ROWS, type Ranker } from './similarity/embedding-matrix.js';
import { syncImportedCoChangeRule } from './co-change-store.js';
import { captureFieldsForUrl, type IngestOptions, type IngestResult, type IngestSession, ingestStep, type LocalBatchItem, type LocalBatchOptions } from './local-ingest.js';
// Type-only import (erased at runtime, so no cycle with gateway-client.ts): the
// local client returns the SAME shapes as the cloud client, so the CLI commands
// (ask/search/check) work identically in local mode.
import type { AlignmentResult, SearchResults } from './gateway-client.js';
import type { CheckDepth } from './check-depth.js';
import { annotatePairs, anyJudgements, reviewConflicts } from './curation/guardrail.js';
import { defaultJudge } from './curation/judge.js';
import { bannerFor, checkNotes, emptyCheck, offeredFiles, splitRetrieved } from './curation/check-marks.js';
import { notADecisionMarks } from './curation/judgements-db.js';
import { contextKeyFor, filesFromDiff } from './curation/mark.js';
import { affectsGlobs, globMatches, isCatchAll } from './adr-affects.js';
import { collapseBySource } from './collapse-by-source.js';
import { dirname, join, relative, resolve } from 'node:path';
import { existsSync } from 'node:fs';

/** The most ADRs an `affects:` match pins ahead of retrieval, so a file several ADRs govern still shows what retrieval found. */
const MAX_GOVERNING = 2;

import {
  DRIFT_THRESHOLD, LEXICAL_MIN_DENSE, RELATED_FLOOR, RELATED_TOP_K, RELATES_THRESHOLD, RERANK_POOL_FACTOR, RERANK_POOL_MIN,
  RETRIEVAL_RELATES_THRESHOLD, SEARCH_THRESHOLD, SIMILARITY_THRESHOLD,
} from './local-thresholds.js';

// Total time from the start of a retrieval check by which the second (intent) query must have answered.
const INTENT_DEADLINE_MS = 2000;

export {
  DRIFT_THRESHOLD, RELATED_FLOOR, RELATED_TOP_K, RELATES_THRESHOLD, RERANK_POOL_FACTOR, RERANK_POOL_MIN,
  RETRIEVAL_RELATES_THRESHOLD, SEARCH_THRESHOLD, SIMILARITY_THRESHOLD,
};
export { CAPTURE_CLASSIFY_TOP_K } from './local-ingest.js';

/** Writers found with blame that join the judge's candidates; the search candidates (up to 5) are on top of these. */
const MAX_BLAME_CANDIDATES = 4;

type CheckOpts = { depth?: CheckDepth; title?: string; intent?: string; paths?: string[]; onProgress?: (done: number, total: number) => void };

export function createLocalGatewayClient(
  dbPath: string,
  clientOpts: {
    cwd?: string;
    matrixMaxRows?: number;
    judgeId?: string;
    scopeConfig?: Pick<ReturnType<typeof createConfigStore>, 'getConnectorScope'> &
      Partial<Pick<ReturnType<typeof createConfigStore>, 'hasRepoConnectorScope'>>;
  } = {},
) {
  const db = createLocalDb(dbPath);

  // Memoized: every retrieval call in one command invocation (a single `align ask`, one
  // MCP tool call) runs in the same repo, so resolving it once per process is correct and
  // saves N redundant `git remote`/`git rev-parse` subprocess calls. `undefined` is "not
  // resolved yet" - distinct from the real result `null` ("not in a git repo"), which a
  // plain `??`-based cache could not tell apart from "never checked".
  let cachedCurrentRepo: string | null | undefined;
  async function getCurrentRepo(): Promise<string | null> {
    if (cachedCurrentRepo === undefined) {
      cachedCurrentRepo = await currentRepoIdentity(clientOpts);
    }
    return cachedCurrentRepo;
  }

  /** LM: whose marks apply. Resolved only when the file holds any judgement, so a graph nobody marked never touches config. */
  let cachedJudgeId: string | undefined;
  async function activeJudge(): Promise<string | undefined> {
    if (!anyJudgements(dbPath)) return undefined;
    cachedJudgeId ??= clientOpts.judgeId ?? (await defaultJudge()).judgeId;
    return cachedJudgeId;
  }

  /**
   * Resolves a `--repo <name>` argument against what actually exists, so a user can type
   * the short repo name ("align-cli") or "owner/repo" instead of memorising the full
   * `host/owner/repo` identity. Falls through to the literal argument on no match - an
   * honest empty result (via includeUnattributed's OR, or a genuine "nothing found") beats
   * silently guessing at a typo, and this is a convenience over a security boundary.
   */
  function resolveRepoArg(arg: string): string {
    const known = db.listRepos();
    if (known.includes(arg)) return arg;
    const lower = arg.toLowerCase();
    const matches = known.filter((r) => r === lower || r.endsWith(`/${lower}`) || r.split('/').pop() === lower);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(`"${arg}" matches more than one repo in your graph: ${matches.join(', ')}. Use the full name to disambiguate.`);
    }
    return arg;
  }

  /**
   * The actual scoping rule, in one place so every retrieval caller (CLI command,
   * MCP tool) gets it uniformly rather than re-implementing it: `all` drops the filter
   * entirely; an explicit `repo` scopes to it (resolved against what is actually in the
   * graph); naming neither defaults to the CURRENT repo when one exists, and to unscoped
   * outside a git repo (nothing to scope to).
   *
   * `effectiveRepo` is what a caller shows the user ("answering from X") - null means
   * "showed everything", which is itself worth saying, not just silence.
   */
  async function resolveScope(
    scope?: { repo?: string; all?: boolean },
  ): Promise<{ dbFilter: { repo?: string; includeUnattributed?: boolean; scopeRestrict?: ScopeRestrict }; effectiveRepo: string | null }> {
    if (scope?.all) return { dbFilter: {}, effectiveRepo: null };
    if (scope?.repo !== undefined) {
      const repo = resolveRepoArg(scope.repo);
      return { dbFilter: { repo, includeUnattributed: true, ...restrictionFor(repo) }, effectiveRepo: repo };
    }
    const current = await getCurrentRepo();
    if (current === null) return { dbFilter: {}, effectiveRepo: null };
    return { dbFilter: { repo: current, includeUnattributed: true, ...restrictionFor(current) }, effectiveRepo: current };
  }

  /**
   * What the repo's own chosen scope per connector lets it see (scope-unit.ts). Read from the config store each call: a choice
   * made while a long-lived process (the MCP server) is running must apply to the next query. A config that cannot be read
   * restricts nothing, the fail direction. Empty is omitted, so an unrestricted repo carries no extra filter.
   */
  function restrictionFor(repo: string): { scopeRestrict?: ScopeRestrict } {
    let restrict: ScopeRestrict;
    try {
      const config = (clientOpts.scopeConfig ??= createConfigStore());
      restrict = restrictFrom((source) => config.getConnectorScope('local', source, repo));
    } catch {
      return {};
    }
    return Object.keys(restrict).length ? { scopeRestrict: restrict } : {};
  }

  function hasActiveRepoScope(repo: string): boolean {
    try {
      const config = (clientOpts.scopeConfig ??= createConfigStore());
      return typeof config.hasRepoConnectorScope === 'function' ? config.hasRepoConnectorScope('local', repo) : false;
    } catch {
      return false;
    }
  }

  async function findSimilar(
    embedding: Float32Array,
    topK: number,
    threshold = 0.0,
    excludeId?: string,
    // Undefined (the default) is UNSCOPED - relationship linking (ingestOne) wants
    // candidates across every repo, so it must never pass one. Retrieval callers
    // (searchDecisions, checkAlignment) pass the resolved dbFilter from resolveScope.
    // Scoping HERE rather than after ranking is what keeps `topK` honest: filtering
    // post-rank could silently return fewer than topK whenever some of the best global
    // matches fall outside the scope.
    scopeFilter?: { repo?: string; includeUnattributed?: boolean; createdBefore?: string; scopeRestrict?: ScopeRestrict },
  ): Promise<Array<{ decisionId: string; score: number }>> {
    // Unconditional, not opt-in. `embedding` is always current-model (getEmbedding's
    // one production path), so a stored vector tagged with a DIFFERENT model would produce a
    // plausible, meaningless cosine score rather than an error - excluded here rather than
    // trusted, the same "degrade honestly" rule checkDrift below applies to a single decision.
    return rankBySimilarity(embedding, db.getAllEmbeddings({ ...scopeFilter, model: EMBEDDING_MODEL_ID }), topK, threshold, excludeId);
  }

  function rankBySimilarity(
    embedding: Float32Array,
    stored: Array<{ decisionId: string; embedding: Float32Array }>,
    topK: number,
    threshold: number,
    excludeId?: string,
  ): Array<{ decisionId: string; score: number }> {
    return stored
      .filter(e => e.decisionId !== excludeId)
      .map(e => ({ decisionId: e.decisionId, score: cosineSimilarity(embedding, e.embedding) }))
      .filter(e => e.score >= threshold)
      // Id tiebreaker so equal-similarity candidates slice deterministically.
      // Code-unit tiebreak, not localeCompare: collation varies by machine locale,
      // and which equal-scored candidate makes the slice must not.
      .sort((a, b) => b.score - a.score || (a.decisionId < b.decisionId ? -1 : a.decisionId > b.decisionId ? 1 : 0))
      .slice(0, topK);
  }

  // Shared ingest path: insert, embed (title + summary), link similar decisions.
  // Used by both captureDecision (single, may parse a URL) and ingestBatch.
  // Says "similar", not "conflicts": an embedding cannot tell agreement from opposition,
  // and calling this conflict detection is the mistake this threshold exists to avoid (see SIMILARITY_THRESHOLD).
  /**
   * The capture-time typed edges, shaped for the wire the SAME way the cloud
   * gateway spells them (align-stack: `successor`/`conflicts_with`, as
   * `{ id, title, source_url, relation }`) - so `withDecisionRelationContract` in
   * decision-relations.ts needs no local-specific branch to carry them to an agent.
   */
  /**
   * Copilot #320: `DecisionRow.createdAt` is written only by SQLite's own
   * `datetime('now')` default - 'YYYY-MM-DD HH:MM:SS', a space, no offset - while
   * `createdBefore` is validated as an ISO-8601 instant with a 'T' and an offset/Z. On any
   * date the two share, ' ' (0x20) sorts before 'T' (0x54) regardless of the actual clock
   * time, so a plain string compare calls every decision captured LATER on the cutoff's own
   * calendar day "before" it. `getAllEmbeddings`/`listLinks` push the equivalent SQL
   * comparison through `julianday(...)`, which parses both formats correctly; this is the
   * same fix for the two JS-side comparisons below, which read an already-fetched
   * `DecisionRow` rather than issuing SQL.
   */
  function isBeforeCutoff(storedCreatedAt: string, cutoff: string): boolean {
    const normalised = storedCreatedAt.includes('T') ? storedCreatedAt : `${storedCreatedAt.replace(' ', 'T')}Z`;
    return new Date(normalised).getTime() < new Date(cutoff).getTime();
  }

  /**
   * `createdBefore`, when given, bounds an as-of query - mirroring the cloud's
   * `attachSupersessionSuccessors`/`attachConflictCounterparts` (align-stack#2447). BOTH
   * halves of an edge are bounded separately, because they can differ: the edge itself may
   * have been recorded after the cutoff even though both decisions it joins predate it (a
   * relation nobody had recorded yet is not one the as-of answer may use), and the OTHER
   * decision may itself postdate the cutoff even though the edge and this decision do not
   * (a decision that did not exist yet cannot be reported as this one's conflict/successor).
   *
   * Iterates every candidate rather than stopping at the first found (Copilot #320): with
   * more than one supersession edge, `links.find(...)` returning the one whose successor
   * postdates the cutoff used to end the search there, hiding an EARLIER, genuinely valid
   * successor. Supersession candidates are tried most-recent-edge-first, matching the
   * cloud's `ORDER BY dl.created_at DESC` - the first one whose OWN counterpart also
   * predates the cutoff wins.
   */
  function relationFieldsFor(decisionId: string, createdBefore?: string, restrict?: ScopeRestrict): {
    status?: 'superseded' | 'conflicted';
    successor?: { id: string; title: string; source_url?: string; relation: string };
    conflicts_with?: { id: string; title: string; source_url?: string; relation: string };
  } {
    const links: LinkRow[] = db.listLinks({ decisionId, createdBefore });

    // Conflict is symmetric: either end of the edge reports it, pointing at the other end.
    const conflictCandidates = links.filter(l => l.relation === 'contradicts' || l.relation === 'conflicts_with');
    for (const conflict of conflictCandidates) {
      const otherId = conflict.sourceId === decisionId ? conflict.targetId : conflict.sourceId;
      const row = db.getDecisionById(otherId);
      if (row && unitVisible(row.scopeUnit, restrict) && (createdBefore === undefined || isBeforeCutoff(row.createdAt, createdBefore))) {
        return {
          status: 'conflicted',
          conflicts_with: {
            id: row.id,
            title: row.title,
            ...(row.sourceUrl ? { source_url: row.sourceUrl } : {}),
            relation: conflict.relation,
          },
        };
      }
    }

    // Asymmetric, deliberately: THIS decision must be the TARGET (the superseded one),
    // not the source - or a decision would report itself replaced by something it superseded.
    const supersessionCandidates = links
      .filter(l => (l.relation === 'supersedes' || l.relation === 'partially_supersedes') && l.targetId === decisionId)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    for (const supersession of supersessionCandidates) {
      const row = db.getDecisionById(supersession.sourceId);
      if (row && unitVisible(row.scopeUnit, restrict) && (createdBefore === undefined || isBeforeCutoff(row.createdAt, createdBefore))) {
        return {
          status: 'superseded',
          successor: {
            id: row.id,
            title: row.title,
            ...(row.sourceUrl ? { source_url: row.sourceUrl } : {}),
            relation: supersession.relation,
          },
        };
      }
    }
    return {};
  }

  function laterOnTopicFor(
    row: NonNullable<ReturnType<typeof db.getDecisionById>>,
    vectors: Map<string, Float32Array>,
    { dbFilter, createdBefore, hidden }: { dbFilter: { repo?: string; includeUnattributed?: boolean; scopeRestrict?: ScopeRestrict }; createdBefore: string | undefined; hidden: Map<string, unknown> },
  ) {
      const own = vectors.get(row.id);
      const neighbours = own ? [...vectors].filter(([id]) => id !== row.id).map(([id, v]) => ({ decisionId: id, score: cosineSimilarity(own, v) })) : [];
      return laterOnTopic({
        hit: row, neighbours, threshold: RELATES_THRESHOLD,
        rankOfHitIn: (id) => {
          const theirs = vectors.get(id);
          if (!theirs || !own) return Number.POSITIVE_INFINITY;
          const toHit = cosineSimilarity(theirs, own);
          let closer = 0;
          for (const [other, v] of vectors) if (other !== id && other !== row.id && cosineSimilarity(theirs, v) > toHit) closer++;
          return closer + 1;
        },
        linksOfHit: db.listLinks({ decisionId: row.id, createdBefore }),
        rowById: (id) => {
          const r = hidden.has(id) ? null : db.getDecisionById(id);
          if (!r || (createdBefore !== undefined && !isBeforeCutoff(r.createdAt, createdBefore))) return null;
          // A typed edge can cross repos; the search's scope still holds for what it reveals.
          if (dbFilter.repo !== undefined && r.repo !== dbFilter.repo && !(r.repo === null && dbFilter.includeUnattributed)) return null;
          if (!unitVisible(r.scopeUnit, dbFilter.scopeRestrict)) return null;
          return r;
        },
      });
    }

  /**
   * The order the edit hook cuts its five from: the dense rank of the rows it admitted, fused by rank
   * (hybrid-rank.ts) with a keyword rank of the same rows. An edit is code, and a dense embedding of code
   * blurs the identifiers that a commit message names exactly. Measured on 2,519 held-out edits from three
   * repositories, each labelled with the earlier decisions `git blame` names for the lines it replaced:
   * recall@5 0.383 with the dense five, 0.493 fused; MRR 0.355 against 0.472.
   *
   * It only reorders. Every row in the result cleared the caller's dense floor, so nothing the dense pass
   * rejected is shown, and an edit with no admitted row is still answered with nothing. The keyword rank is
   * read from the index as stored (`searchStored`): the hook has a deadline and must not build an index
   * inside it. The whole stored ranking is read, not its top few, because the admitted rows belong to one
   * repository and the best keyword rows of a graph that holds several may all belong to the others. With
   * no stored index, or no shared term, the dense order comes back as it was.
   */
  function fusedWithStoredKeywords(text: string, admitted: Array<{ decisionId: string; score: number }>, extra: number): Array<{ decisionId: string; score: number }> {
    const pool = Math.max(5 * RERANK_POOL_FACTOR, RERANK_POOL_MIN) + extra;
    const score = new Map(admitted.map(r => [r.decisionId, r.score]));
    let keyword: string[] = [];
    try {
      keyword = db.lexicalStore().searchStored(expandedTerms(text), Number.MAX_SAFE_INTEGER)
        .filter(r => score.has(r.id)).slice(0, pool).map(r => r.id);
    } catch { /* dense only */ }
    if (!keyword.length) return admitted;
    return reciprocalRankFusion([{ ids: admitted.map(r => r.decisionId), weight: 1 }, { ids: keyword, weight: 1 }])
      .map(id => ({ decisionId: id, score: score.get(id)! }));
  }

  function repoRelativePath(file: string): string {
    const abs = resolve(clientOpts.cwd ?? process.cwd(), file);
    let root = dirname(abs);
    while (!existsSync(join(root, '.git')) && dirname(root) !== root) root = dirname(root);
    if (!existsSync(join(root, '.git'))) root = clientOpts.cwd ?? process.cwd();
    return relative(root, abs);
  }

  /**
   * The doc rows whose front matter `affects:` globs cover any file an edit touches, with the dense score each already
   * had (0 when similarity did not retrieve it at all: it is shown because the file matches, not because the text does).
   * The globs are written repo-relative, so each path is matched relative to the repo root found from the file itself,
   * not to the working folder (a hook run from a subfolder). A catch-all glob (`**`) pins nothing, and at most
   * MAX_GOVERNING ADRs are pinned, so retrieval hits still show (#768 review). Docs only, filtered in SQL.
   */
  function governingDocs(
    file: string | undefined,
    paths: string[] | undefined,
    filter: Parameters<typeof db.listDecisions>[0],
    dense: Array<{ decisionId: string; score: number }>,
  ): Array<{ decisionId: string; score: number }> {
    const candidates = paths?.length ? paths : (file ? [file] : []);
    const rels = [...new Set(candidates.filter(Boolean).map(repoRelativePath))];
    if (!rels.length) return [];
    const score = new Map(dense.map(r => [r.decisionId, r.score]));
    const seen = new Set<string>();
    const matched: Array<{ decisionId: string; score: number }> = [];
    for (const r of db.listDecisions({ ...filter, platform: 'docs' })) {
      if (matched.length >= MAX_GOVERNING) break;
      if (seen.has(r.id)) continue;
      const globs = affectsGlobs(r.summary).filter(g => !isCatchAll(g));
      if (globs.some(g => rels.some(rel => globMatches(g, rel)))) {
        seen.add(r.id);
        matched.push({ decisionId: r.id, score: score.get(r.id) ?? 0 });
      }
    }
    return matched;
  }

  /**
   * The search behind searchDecisions and getTopicTimeline. `withLater` computes later_on_topic,
   * which costs one cosine per stored decision per hit; the timeline drops the field, so it skips it.
   */
  async function searchLocal(
    query: string,
    limit = 10,
    createdBefore: string | undefined,
    scope: { repo?: string; all?: boolean } | undefined,
    withLater: boolean,
  ): Promise<SearchResults> {

    const { dbFilter, effectiveRepo } = await resolveScope(scope);
    const boundedFilter = { ...dbFilter, createdBefore };
    const embedding = await getEmbedding(query);
    // LM: decisions this person marked not-a-decision are skipped, so ask for that many extra.
    const judge = await activeJudge();
    const hidden = judge ? notADecisionMarks(dbPath, judge) : new Map();
    const dropNotes: string[] = [];
    // The dense order alone buried the commit that answers "why was X removed"
    // under commits that merely repeat X, so retrieve a wider pool and let titles reorder it
    // BEFORE the cut. The score each row reports stays its dense similarity.
    const poolSize = Math.max(limit * RERANK_POOL_FACTOR, RERANK_POOL_MIN) + hidden.size;
    // The dense ranking and a lexical (BM25) ranking of git commits and docs sections, fused by rank. The dense
    // order alone lost a commit that names a rare identifier ("find-my-way") or states its reason in
    // words the title lacks to commits that merely sound like the question. A graph with no git or docs rows,
    // or a query with no lexical hit, fuses an empty list, which leaves the dense-plus-title order as it was.
    const hybrid = async (text: string, vec: Float32Array) => {
      const all = orderTiesNewestFirst(
        await findSimilar(vec, Number.MAX_SAFE_INTEGER, 0, undefined, boundedFilter),
        (id) => { const r = db.getDecisionById(id); return r ? dateOf(r)?.ms : undefined; },
      );
      const denseScore = new Map(all.map(r => [r.decisionId, r.score]));
      const dense = all.filter(r => r.score >= SEARCH_THRESHOLD).slice(0, poolSize);
      const denseOrder = rerankByTitle(text, dense, r => r.score, r => db.getDecisionById(r.decisionId)?.title ?? '');
      // Scope and date bounds come from the dense pass (`all` is already filtered), so a lexical id
      // outside them has no dense score and is dropped. If the index cannot be read or written the
      // search degrades to the dense order rather than failing.
      // A lexical row is admitted only beside a real dense hit. With no row over the search floor the
      // answer is empty, as it always was, and the reduced-query retry below still gets its turn.
      let lexical: string[] = [];
      if (dense.length) try {
        lexical = db.lexicalStore().search(expandedTerms(text), poolSize * 4)
          .filter(r => (denseScore.get(r.id) ?? -1) >= LEXICAL_MIN_DENSE).slice(0, poolSize).map(r => r.id);
      } catch { /* dense only */ }
      const fused = reciprocalRankFusion([{ ids: denseOrder.map(r => r.decisionId), weight: 1 }, { ids: lexical, weight: 1 }]);
      // A merge row's twin in the graph is used only if it is in `denseScore`, which is already scope- and date-bounded.
      const twinInGraph = (merge: DecisionRow) => db.getPlainTwins(merge.title, merge.repo ?? null, merge.id)
        .find(t => !hidden.has(t.id) && denseScore.has(t.id) && mergeAddsNothing(merge.title, merge.summary, t.summary));
      const split = splitRetrieved(dropMergeCarriers(fused, (id) => db.getDecisionById(id), hidden, twinInGraph).map(id => ({ decisionId: id, score: denseScore.get(id)! })), hidden, limit, (id) => db.getDecisionById(id)?.title, 'answer');
      dropNotes.splice(0, dropNotes.length, ...split.notes);
      return split.kept;
    };
    let similar = await hybrid(query, embedding);
    // A natural-language question embeds less densely than its subject does, so on a
    // small graph it can miss a decision that its own content words hit. Retry once,
    // only on an empty result, mirroring the gateway's own keyword-to-semantic
    // fallback (align-stack#1706). The raw query still goes first, so that guarantee holds
    // and a query that already matched costs exactly one embedding.
    if (!similar.length) {
      const reduced = contentWordQuery(query);
      if (reduced) {
        similar = await hybrid(reduced, await getEmbedding(reduced));
      }
    }
    // later_on_topic, the local half of the cloud field: for each hit, the LATER decisions on its
    // topic. Without it an old rule a newer commit refuted came back first with nothing saying a newer
    // one exists. Neighbours share the search's scope and as-of bound, and skip rows this
    // person marked not-a-decision.
    const vectors = withLater && similar.length ? new Map(db.getAllEmbeddings({ ...boundedFilter, model: EMBEDDING_MODEL_ID })
      .filter(e => !hidden.has(e.decisionId)).map(e => [e.decisionId, e.embedding])) : new Map<string, Float32Array>();
    const laterFor = (row: NonNullable<ReturnType<typeof db.getDecisionById>>) => laterOnTopicFor(row, vectors, { dbFilter, createdBefore, hidden });
    // Order is the fused relevance rank (dense + title + lexical), the one documented rule; each
    // row's `similarity` is its dense cosine and need not descend. Re-sorting by cosine would undo
    // the fusion that lets an exact-identifier commit beat higher-cosine mentions (see the
    // local-search-hybrid and rerank tests). Rows with an EQUAL dense score go newest first, then by
    // id (local-tie-order.ts), so a tie never depends on import order or on a random uuid.
    const results = similar
      .map(s => {
        const row = db.getDecisionById(s.decisionId);
        if (!row) return null;
        const later = withLater ? laterFor(row) : [];
        // source_url and platform were read from SQLite here and then discarded, so
        // nothing downstream could say which repository a decision came from. The
        // hosted connector has derived both since #1441; this is that parity.
        const repository = repositoryOf(row.sourceUrl);
        const cite = localCitationFor(row.sourceUrl);
        return {
          id: row.id,
          title: row.title,
          summary: row.summary,
          ...relationFieldsFor(row.id, createdBefore, dbFilter.scopeRestrict),
          similarity: s.score,
          created_at: row.createdAt,
          ...(later.length ? { later_on_topic: later } : {}),
          ...(row.decidedAt ? { decided_at: row.decidedAt } : {}),
          platform: row.platform,
          ...(row.sourceUrl ? { source_url: row.sourceUrl } : {}),
          ...(repository ? { repository } : {}),
          ...(cite ? { cite } : {}),
          // No decision_url: a local-embedded decision lives only in this machine's
          // SQLite file, so any Align URL built for it would 404 wherever it pointed.
          // Absent beats fabricated - a wrong link looks clickable.
          // What this decision cites, so `align ask` can name a gap.
          external_references: db.getRefs(row.id),
          ...provenanceOf(row),
        };
      })
      .filter((d): d is NonNullable<typeof d> => d !== null);
    return { results, count: results.length, strategy: 'semantic', scope: effectiveRepo, ...(dropNotes.length ? { notes: dropNotes } : {}) };
  }

  /** What ranks a new item against the graph. Normally the in-memory matrix of every stored
   *  embedding, read from SQLite on first use and kept for the run (`session`) so N items read
   *  the table once. A kept matrix is trusted only while nothing under it moved: rowSetEpoch
   *  (this connection deleted or replaced rows, whichever code path did it) and dataVersion
   *  (ANOTHER connection committed) must both match what it was built at, else it is rebuilt.
   *  Above the row cap there is no matrix and each item streams the table, as before.
   *  Model-filtered exactly as findSimilar is: a stale-model vector must not be scored. */
  function rankerFor(session: IngestSession): Ranker {
    const epoch = db.rowSetEpoch();
    const dataVersion = db.dataVersion();
    if (session.matrix === undefined || session.epoch !== epoch || session.dataVersion !== dataVersion) {
      session.matrix = undefined;
      if (db.countEmbeddings() > (clientOpts.matrixMaxRows ?? MATRIX_MAX_ROWS)) {
        return { topK: (q, k, o) => findSimilar(q, k, o?.threshold ?? 0, o?.excludeId) };
      }
      session.matrix = EmbeddingMatrix.fromRows(db.getAllEmbeddings({ model: EMBEDDING_MODEL_ID }));
      session.epoch = epoch;
      session.dataVersion = dataVersion;
    }
    return session.matrix;
  }

  async function ingestOne(
    rawInput: string,
    platform: string,
    opts: IngestOptions = {},
    session: IngestSession = {},
  ): Promise<IngestResult> {
    // Secrets go first, before anything reads the text: the title is cut from it, refs are
    // extracted from it and the embedding is built from it. Each match becomes the pattern's
    // placeholder (<GITHUB_TOKEN>, <PRIVATE_KEY>); the raw value never reaches the graph. Redacted
    // before the 80-character cut, so a secret straddling the cut cannot leave half of itself behind.
    const body = redactSecrets(rawInput);
    const input = body.text;
    const titleOverride = opts.titleOverride === undefined ? undefined : redactSecrets(opts.titleOverride);
    const urlOverride = opts.sourceUrlOverride == null ? undefined : redactSecrets(opts.sourceUrlOverride);
    const redacted = body.count + (titleOverride?.count ?? 0) + (urlOverride?.count ?? 0);
    noteRedacted(redacted);
    let title = input.slice(0, 80);
    let summary = input;
    let sourceUrl: string | null = urlOverride?.text ?? null;
    let capturedAsUrl = false;
    if (opts.sourceUrlOverride === undefined) {
      try {
        const url = new URL(input);
        sourceUrl = url.href;
        ({ title, summary } = captureFieldsForUrl(url));
        capturedAsUrl = true;
      } catch { /* plain text - use as-is */ }
    }
    if (titleOverride?.text) title = titleOverride.text.slice(0, 80);
    // L2: a capture of a URL whose item a connector already imported adds nothing to it.
    const heldRow = capturedAsUrl ? db.noteCaptureOfHeldItem(sourceUrl!) : null;
    if (heldRow) return { id: heldRow.id, title: heldRow.title, summary: heldRow.summary, sourceUrl: heldRow.sourceUrl, platform: heldRow.platform, related: [], created: false, changed: false, redacted };

    // What the text points at, stored beside the decision. When the whole
    // input IS the URL being captured, there is nothing to point at - and comparing
    // the extracted ref against the WHATWG-normalized href leaks on every
    // normalization delta (default-port stripping, scheme case), so the URL-capture
    // branch skips extraction outright rather than filtering (review finding,
    // 2026-09-01). Batch ingest still filters the decision's own source_url so a
    // raw_text that quotes its own address is not a self-reference.
    const refs = capturedAsUrl ? [] : extractRefs(input).filter(r => r.ref !== sourceUrl);

    // Which repo this decision belongs to. A hosted code URL (any platform, not
    // just 'git' - a GitHub PR captured by hand is still code) names its own repo directly.
    // Only a git or docs item with NO hosted remote (a self-hosted GHES, a repo never
    // pushed) falls back to the CURRENT repo - that fallback is deliberately narrow: a
    // Jira ticket or Slack thread imported from inside a repo is not that repo's, and
    // widening the fallback to every platform would misattribute them.
    const repo = repoFromSourceUrl(sourceUrl)
      ?? (opts.repo !== undefined ? opts.repo : platform === 'git' || platform === 'docs' ? await getCurrentRepo() : null);
    // The part of a connector it came from (a Jira project, a Linear team, a Confluence space), so a repo that chose other parts does not see it.
    const scopeUnit = scopeUnitOf(platform, sourceUrl);

    // BEFORE the upsert: insertDecision returns the surviving id whether it inserted or
    // refreshed, so this is the only moment the difference is visible. Without it a
    // re-import reports every decision as imported while the graph does not move, which
    // reads as having imported twice.
    //
    // A Slack thread arriving under a real title replaces the tombstone-titled row
    // an older fetcher may have written for the same source_url (see local-db.ts). Removed
    // BEFORE the lookup: L2 finds a Slack thread by its source_key, which the tombstone shares.
    //
    // One normalisation, used by both folds: the tombstone delete and insertDecision's own fold
    // already trim, and a raw url here made the two disagree about which twin they were looking at.
    const identity = identifyingSourceUrl(sourceUrl);
    if (platform === 'slack') db.deleteSlackTombstoneTwin(identity);
    if (opts.keyed) db.foldPendingTwin(identity, title, platform, true);
    const existingId = db.findIdBySource(sourceUrl, title, platform, opts.keyed);
    // L3: an items-first arrival over a complete row merges onto the stored discussion; the row stays complete.
    let pending = opts.detailPending;
    if (opts.keyed && existingId !== null) {
      const kept = db.keepProtectedText(existingId, title, summary, opts.detailPending);
      ({ title, summary } = kept);
      if (kept.keptDiscussion) pending = false;
    }
    const created = existingId === null;
    // The source's own date, normalised once. An unparseable date drops the FIELD,
    // never the item: the summary is the thing the user came for.
    const decidedAt = normaliseDecidedAt(opts.createdAt);

    // L1/L2: connector imports (classify:false) only - capture re-ranks every time. Only the
    // missing steps run (Decision 30): nothing for a finished row, the link pass alone for a
    // row whose ingest died after storing its embedding. Refs stay current and citations INTO
    // the row resolve either way: both are local and cheap.
    if (opts.classify === false && existingId !== null) {
      db.fillScopeUnit(existingId, scopeUnit); // a row stored before units existed gets its unit on the next read of it
      const step = ingestStep(db.getDecisionById(existingId), { title, summary, platform, repo, decidedAt },
        db.getEmbeddingModel(existingId), EMBEDDING_MODEL_ID, db.getEnrichedAt(existingId));
      const stored = step === 'full' ? null : db.getEmbedding(existingId);
      if (stored !== null) {
        db.replaceRefs(existingId, refs);
        db.resolveRefs(existingId, refIdentityFor(platform, sourceUrl), refs);
        db.linkPartialSupersessions(existingId);
        const related = step === 'relink' ? await linkPass(db, rankerFor(session), existingId, stored, title, summary, opts.classify) : [];
        if (step === 'relink') db.markEnriched(existingId);
        return { id: existingId, title, summary, sourceUrl, platform, related, created: false, changed: false, redacted };
      }
    }
    // Embed title + summary so URL captures (whose summary is just "Captured
    // from <host>") still carry the path-derived title's semantic content. Embedded BEFORE the
    // row is rewritten: a failed embed then leaves the row (and its enriched_at) as it was,
    // rather than new text beside the old text's vector.
    const embedText = title === summary ? summary : `${title}. ${summary}`;
    const embedding = await getEmbedding(embedText);
    // Origin, from the platform - the same rule the cloud applies on insert.
    const deciderKind = deriveDeciderKind(platform);
    const id = db.insertDecision({ title, summary, sourceUrl, platform, repo, decidedAt, dateSource: decidedAt ? opts.dateSource : undefined, deciderKind, keyed: opts.keyed, detailPending: pending, scopeUnit });
    db.replaceRefs(id, refs);
    // The payoff: if some earlier decision already cited THIS one (a git commit
    // citing a Jira key before Jira was ever connected), resolve that gap into a real
    // link now that the cited item has arrived. Harmless no-op for platforms with no
    // citable identity (refIdentityFor returns [] for a plain git/slack/cli capture).
    db.resolveRefs(id, refIdentityFor(platform, sourceUrl), refs);
    db.linkPartialSupersessions(id);
    const epochBefore = db.rowSetEpoch();
    db.setEmbedding(id, embedding, EMBEDDING_MODEL_ID);
    // This run's own write: the matrix learns it by append, so the bump setEmbedding makes when
    // it REPLACES a vector is not a graph that moved under the copy. But only a matrix that was
    // current before the write may absorb it; one the insert's own fold already outdated is
    // left alone and rebuilt by rankerFor.
    if (session.matrix !== undefined && session.epoch === epochBefore) {
      session.matrix.add(id, embedding);
      session.epoch = db.rowSetEpoch();
    }
    const candidates = await linkPass(db, rankerFor(session), id, embedding, title, summary, opts.classify);
    // L2, Decision 30: the LAST write. Only now is the ingest done.
    db.markEnriched(id);
    return { id, title, summary, sourceUrl, platform, related: candidates, created, changed: true, redacted };
  }

  const client = {
    /** Release the underlying SQLite handle (required on Windows before deleting the file). */
    close() {
      db.close();
    },

    async whoami() {
      return { email: 'local', tenantId: 'local', mode: 'local-embedded' };
    },

    async captureDecision(input: string, platform = 'cli') {
      const r = await ingestOne(input, platform);
      // provenanceOf needs the stored row, not ingestOne's return shape (which has
      // no ratifiedAt/ratifiedBy) - a fresh capture is always unratified, but reading it back
      // rather than asserting it keeps this one writer honest if that ever stops being true.
      const row = db.getDecisionById(r.id);
      return {
        id: r.id, title: r.title, summary: r.summary, sourceUrl: r.sourceUrl, platform: r.platform,
        related: r.related.map(c => c.decisionId),
        ...(row ? provenanceOf(row) : {}),
        // How many secrets were replaced with placeholders before the write (absent when none):
        // MCP align_capture hands this to the agent, which is the only place its person sees it.
        ...(r.redacted > 0 ? { secretsRedacted: r.redacted } : {}),
      };
    },

    async ingestBatch(items: LocalBatchItem[], opts: LocalBatchOptions = {}) {
      const session: IngestSession = {};
      // A connector import (classify: false) can be re-run, so it trades the per-commit sync for
      // speed (see withRelaxedSync). A capture a person made by hand keeps the default.
      const run = <T>(fn: () => Promise<T>) => (opts.classify === false ? db.withRelaxedSync(fn) : fn());
      const snapshots = await run(async () => {
        const out = [];
        let refreshLexical = false;
        for (const item of items) {
          const r = await ingestOne(item.raw_text, item.platform ?? 'cli', {
            titleOverride: item.title,
            sourceUrlOverride: item.source_url ?? null,
            createdAt: item.created_at, dateSource: item.date_source,
            classify: opts.classify, keyed: opts.keyed, detailPending: item.detail_pending,
          }, session);
          if (r.changed && (r.platform === 'git' || r.platform === 'docs')) refreshLexical = true;
          // A docs section is the whole source of its rule, so every docs item re-syncs it, with or
          // without one: the absence of the field is how a README that dropped the rule says so.
          // Stamped with the repo the import runs in (the docs fetcher reads only that one), which
          // is what `align check` compares. Not the decision's own repo, which a blob URL now names:
          // the rule has always been stamped from where the import ran, and NULL on a rule means "every
          // repo", so with no repo to stamp the rule is neither stored nor removed: one already stored
          // from inside the repo stays.
          // A failure to write it (a lock, an in-memory graph) warns and leaves the import running:
          // the decision is already stored, and one missing rule must not cost every later item.
          if ((item.platform ?? 'cli') === 'docs') {
            const repo = await getCurrentRepo();
            if (repo !== null) {
              try {
                syncImportedCoChangeRule(dbPath, r.id, repo, item.co_change_rule);
              } catch (e) {
                console.warn(`Could not store the co-change rule from "${r.title}": ${(e as Error).message}`);
              }
            }
          }
          out.push({
            id: r.id,
            created: r.created,
            changed: r.changed,
            title: r.title,
            summary: r.summary,
            analysis: {
              relatedDecisions: r.related.map(c => ({
                id: c.decisionId,
                title: db.getDecisionById(c.decisionId)?.title ?? '',
                // Must match the relation actually written above, or this is a second writer
                // of the same fact that can drift from it.
                relationship: 'relates',
                confidence: c.score,
              })),
            },
          });
        }
        if (refreshLexical) {
          try {
            db.lexicalStore().refresh();
          } catch {
            // Decisions are already committed; a lexical failure or lock timeout must not fail the import.
          }
        }
        return out;
      });
      return { snapshots };
    },

    /**
     * L5, Decision 30: finish ingests that never finished (`enriched_at` NULL: every row after the
     * v7 upgrade, or one that died between its embedding and its link pass). Runs only the
     * missing step, the way ingestOne does for a connector re-ingest: a row that already holds a
     * current-model embedding gets the link pass alone (no embed call); one that does not is
     * re-ingested from its own stored text. A row with no URL and no embedding cannot be
     * re-ingested without inserting a twin, so it is counted and left. Never classifies.
     */
    async relinkUnfinished(rows: Array<{ id: string; keyed: boolean; pending?: boolean }>): Promise<{ linked: number; embedded: number; skipped: number }> {
      const session: IngestSession = {};
      const out = { linked: 0, embedded: 0, skipped: 0 };
      for (const { id, keyed, pending } of rows) {
        const row = db.getDecisionById(id);
        if (!row) continue;
        const stored = db.getEmbeddingModel(id) === EMBEDDING_MODEL_ID ? db.getEmbedding(id) : null;
        if (stored !== null) {
          await linkPass(db, rankerFor(session), id, stored, row.title, row.summary, false);
          db.markEnriched(id);
          out.linked += 1;
        } else if (row.sourceUrl === null) {
          out.skipped += 1;
        } else {
          await ingestOne(row.summary, row.platform, { titleOverride: row.title, sourceUrlOverride: row.sourceUrl, createdAt: row.decidedAt ?? undefined, classify: false, keyed, repo: row.repo,
            // The stored flag, passed through: a re-ingest that says nothing resets a row still waiting for its discussion.
            detailPending: pending === true }, session);
          out.embedded += 1;
        }
      }
      return out;
    },

    /**
     * The confirm-each session importer's one write path. Ingests exactly like
     * ingestBatch does above (same ingestOne, so platform 'agent-session' derives
     * decider_kind 'agent' for free via deriveDeciderKind - see decider-kind.ts) then stamps
     * confirmed_by/confirmed_at via local-db.ts's markConfirmed, the column the provenance work reserved
     * for this. Not exposed through ingestBatch/captureDecision: those exist for every other
     * platform and stay untouched; this is a new, narrow path with its own name so a caller
     * cannot reach it by accident with the wrong platform string.
     */
    async confirmSessionDecision(
      item: { source_url: string; raw_text: string; title: string; created_at?: string },
      confirmedBy: string,
    ): Promise<{ id: string; title: string; confirmedBy: string; confirmedAt: string }> {
      const r = await ingestOne(item.raw_text, 'agent-session', {
        titleOverride: item.title,
        sourceUrlOverride: item.source_url,
        createdAt: item.created_at,
      });
      const stamp = db.markConfirmed(r.id, confirmedBy);
      // ingestOne just inserted this exact row, so a missing id here would mean insertDecision
      // itself is broken - not a real caller-facing case, but fail loudly rather than return
      // a stamp that lies about who confirmed what.
      if (!stamp) throw new Error(`markConfirmed found no row for the decision it just inserted (${r.id})`);
      return { id: r.id, title: r.title, confirmedBy, confirmedAt: stamp.confirmedAt };
    },

    /**
     * One decision by id, for `align decisions show`.
     *
     * `decisions` was left off the preferLocalEmbedded redirect that ask, search and import
     * have, so the obvious command for "show me my graph" resolved to an unauthenticated
     * cloud default and 401'd for a no-account user. The redirect could not be added while
     * this method was missing: `show` would have failed with `client.getDecision is not a
     * function`, which is worse than the 401 it replaced.
     *
     * A missing id THROWS rather than returning null: the renderer reads `d.id` straight
     * away, so null would surface as "Cannot read properties of null", which is the raw
     * stack trace the CLI's fatal handler exists to avoid.
     *
     * `ai` and `spaces` are cloud-side enrichment and simply absent here. The renderer
     * already guards both with optional chaining, so there is nothing to fake.
     */
    async getDecision(id: string) {
      const row = db.getDecisionById(id);
      if (!row) {
        throw new Error(`No decision ${id} in your local graph. \`align decisions list\` shows what is there.`);
      }
      return {
        id: row.id,
        title: row.title,
        summary: row.summary,
        platform: row.platform,
        source_url: row.sourceUrl,
        created_at: row.createdAt,
        ...(row.decidedAt ? { decided_at: row.decidedAt } : {}),
        ...provenanceOf(row),
        external_references: db.getRefs(row.id),
        spaces: [] as unknown[],
      };
    },

    // `align context sync --env local` lists the graph without a query.
    // The db reads newest-first; the renderer re-sorts deterministically, so the
    // order here only decides WHICH rows survive the limit (newest do).
    //
    // `repo`/`all` mirror searchDecisions' scope resolution - naming neither
    // defaults to the current repo (+ unattributed rows) when one exists.
    async listDecisions(
      params: { limit?: number; repo?: string; all?: boolean; unratified?: boolean; status?: string; platform?: string } = {},
    ) {
      const limit = params.limit ?? 200;
      const { dbFilter } = await resolveScope({ repo: params.repo, all: params.all });
      // The human queue - agent-decided rows no human has ratified.
      const filter = params.unratified ? { ...dbFilter, unratified: true } : dbFilter;
      const shape = (row: DecisionRow) => {
        const cite = localCitationFor(row.sourceUrl);
        return {
          id: row.id,
          title: row.title,
          summary: row.summary,
          platform: row.platform,
          created_at: row.createdAt,
          // Absent when the source did not say, so a consumer sees the shape it
          // saw before (the field's meaning is on the type in gateway-client.ts).
          ...(row.decidedAt ? { decided_at: row.decidedAt } : {}),
          ...(row.sourceUrl ? { source_url: row.sourceUrl } : {}),
          ...(cite ? { cite } : {}),
          ...provenanceOf(row),
          ...relationFieldsFor(row.id, undefined, filter.scopeRestrict),
        };
      };
      // Both filters run before the limit, so a match past the limit is still returned: `status: 'active'`
      // excludes superseded rows rather than truncating before they are even checked - `align context sync`
      // relies on this to stop leaking superseded decisions into .align/decisions.md. Each shaped row reads
      // its links, so the loop stops once the limit is met. A negative or non-numeric limit keeps the
      // meaning slice gives it (count from the end, or nothing), which needs every row.
      const rows: Array<ReturnType<typeof shape>> = [];
      for (const row of db.listDecisions(filter)) {
        if (limit >= 0 && rows.length >= limit) break;
        if (params.platform !== undefined && row.platform !== params.platform) continue;
        const d = shape(row);
        if (params.status === undefined || (params.status === 'active' ? d.status !== 'superseded' : d.status === params.status)) rows.push(d);
      }
      return rows.slice(0, limit);
    },

    /**
     * The human act, local half. The TTY guard that makes it a HUMAN act lives in
     * the command (`align ratify`), the way the cloud's 403 lives in its use case: this
     * method trusts its caller's `ratifiedBy` and enforces nothing about who is calling.
     * `commands/ratify.ts` is the only caller allowed to reach this - any future caller
     * (a new MCP tool, a script) that calls it directly inherits none of the human-only
     * guarantee, so route a new caller through the command, not around it.
     * First ratification stands (markRatified is guarded by `ratified_at IS NULL`), and
     * only a real write records an audit row.
     */
    async ratifyDecision(id: string, opts: { ratifiedBy: string }) {
      const resolvedId = db.resolveDecisionId(id);
      if (!resolvedId) {
        throw new Error(`No decision ${id} in your local graph. \`align decisions list\` shows what is there.`);
      }
      // Attempt the write FIRST rather than reading the row to decide what to do - a
      // pre-write read is a snapshot that can go stale between the read and the guarded
      // UPDATE below (two `align ratify` processes racing the same on-disk file). Reading
      // ONLY on the failure path, after the write has already been attempted, means the
      // "already ratified" response reflects whatever committed by the time OUR write was
      // evaluated - never an earlier moment (Copilot review, #253).
      const stamp = db.markRatified(resolvedId, opts.ratifiedBy);
      if (stamp) {
        db.insertAudit({ decisionId: resolvedId, action: 'ratified', actor: opts.ratifiedBy });
        return { alreadyRatified: false, ratifiedBy: opts.ratifiedBy, ratifiedAt: stamp.ratifiedAt };
      }
      // The guarded write matched no row: either the id does not exist, or it is already
      // ratified. A fresh read tells the two apart and, in the ratified case, is the
      // CURRENT stamp rather than a value read before this call started.
      const row = db.getDecisionById(resolvedId);
      if (!row) {
        throw new Error(`No decision ${id} in your local graph. \`align decisions list\` shows what is there.`);
      }
      return { alreadyRatified: true, ratifiedBy: row.ratifiedBy, ratifiedAt: row.ratifiedAt };
    },

    /**
     * `createdBefore`, when given, bounds this query to what the local graph knew
     * as of that instant - the same guarantee `validateCreatedBeforeFlag` now offers instead
     * of refusing local-embedded mode outright. `resolveScope`'s `dbFilter` handles repo
     * scoping; `createdBefore` rides alongside it into `findSimilar` (which excludes any
     * candidate decision whose own `created_at` is at or after the cutoff, via
     * `getAllEmbeddings`) and into `relationFieldsFor` (which separately bounds the LINK and
     * the counterpart decision - see its own doc comment for why both are needed).
     */
    async searchDecisions(
      query: string,
      limit = 10,
      createdBefore?: string,
      scope?: { repo?: string; all?: boolean },
    ): Promise<SearchResults> {
      return searchLocal(query, limit, createdBefore, scope, true);
    },

    /**
     * The topic timeline, served from the local graph: the same retrieval as search,
     * re-ordered oldest first by each row's own date, so a rule and the commit that later corrected
     * it read in the order they happened. The cloud's story fields (why, still_open, disagreements)
     * are left ABSENT, not empty: the local graph does not hold them, and the renderer treats absent
     * as "could not look" rather than "looked and found none".
     */
    async getTopicTimeline(topic: string, limit = 50, createdBefore?: string, scope?: { repo?: string; all?: boolean }): Promise<TopicTimelineResult> {
      // Scoped exactly as align_ask is (the current repo by default), so the two tools agree.
      const { results } = await searchLocal(topic, limit, createdBefore, scope, false);
      const dated = results.map(r => {
        const row = db.getDecisionById(r.id)!;
        return { r, row, d: dateOf(row) };
      });
      dated.sort((a, b) => (a.d?.ms ?? 0) - (b.d?.ms ?? 0) || (a.r.id < b.r.id ? -1 : a.r.id > b.r.id ? 1 : 0));
      const decisions: TimelineRow[] = dated.map(({ r, row, d }) => ({
        id: r.id, title: r.title, summary: r.summary, platform: row.platform,
        ...(r.status ? { status: r.status } : {}),
        created_at: row.createdAt,
        ...(r.decided_at ? { decided_at: r.decided_at } : {}),
        ...(d ? { date_basis: d.basis } : {}),
        ...(r.source_url ? { source_url: r.source_url } : {}),
      }));
      const platforms = [...new Set(decisions.map(d => d.platform).filter((p): p is string => !!p))];
      return {
        topic, count: decisions.length, decisions, platforms, spans_platforms: platforms.length > 1,
        superseded_count: decisions.filter(d => d.status === 'superseded').length,
        retrieval: { semantic: true, lexical: true },
      };
    },

    /**
     * Decisions whose source is a commit or PR that `git blame` named as the writer of the lines an
     * edit changes (blame-attribution.ts). A keyed lookup on `source_url`: no embedding, no model.
     */
    decisionsBySourceRefs(commitShas: string[], prUrls: string[]): Array<{ id: string; title: string; summary: string; url?: string; decided_at?: string; created_at?: string }> {
      return db.findBySourceRefs(commitShas, prUrls).map((r) => ({ id: r.id, title: r.title, summary: r.summary, ...(r.sourceUrl ? { url: r.sourceUrl } : {}), ...datesOf(r) }));
    },

    /**
     * Whether the current git repository has ever been added to this local graph: at least one
     * decision stamped for it, a recorded git import head, or an active per-repo connector scope.
     * Used by the edit hook so an unimported repository exits before loading ONNX embeddings or
     * surfacing unrelated unattributed (`repo IS NULL`) rows.
     */
    async hasRepoContext(opts: { commonGitDir?: string | null; importHeadsStore?: string } = {}): Promise<boolean> {
      const repo = await getCurrentRepo();
      if (repo === null) return false;
      const workDir = clientOpts.cwd ?? process.cwd();
      if (existsSync(join(workDir, '.align'))) return true;
      if (db.hasDecisionsForRepo(repo)) return true;
      if (await hasImportedHead(workDir, { key: opts.commonGitDir, store: opts.importHeadsStore })) return true;
      if (hasActiveRepoScope(repo)) return true;
      return false;
    },

    async checkAlignment(
      diff: string,
      context?: string,
      // 'exhaustive' deliberately collapses into 'full' here: local mode has no gateway
      // similarity cost gate to skip adjudication - so there is nothing extra to pay for.
      // The member is accepted so one CheckDepth union serves both
      // clients (review: the previous two-member spelling drifted behind the
      // createGatewayClient cast, invisible to tsc).
      opts: CheckOpts = {},
    ): Promise<AlignmentResult> {
      // Stage 1: embeddings find candidate related decisions (free, local).
      //
      // One floor for every caller, the measured retrieval floor (local-thresholds.ts). It was split: the edit hook used 0.30
      // and `align check` 0.45, so a decision the hook named at 0.30-0.45 never reached `check --ci`, which exited 0 on the
      // same change. The corpus (relatedness-calibration.test.ts) puts 0.45 at 3 of 8 related pairs and 0.30 at 7 of 8, both
      // with no false positive. Adjudication still pays a provider call per candidate, and the cap of five bounds it.
      const threshold = RETRIEVAL_RELATES_THRESHOLD;
      const startedAt = Date.now();
      const embedding = await getEmbedding(diff);
      const judge = await activeJudge();
      const hidden = judge ? notADecisionMarks(dbPath, judge) : new Map();
      // Scoped like search: this repo's decisions and the unattributed ones (Jira, Slack, docs), and
      // everything outside a git repo. Unscoped, the edit hook named other repos' decisions on every
      // edit as soon as one graph held two repos. The blame candidates below are not scoped: git
      // names them as the writers of this repo's own lines.
      const { dbFilter } = await resolveScope();
      // Every question below (the diff, its changed lines or the intent, and later_on_topic) ranks the same stored vectors,
      // so they are read once for this check and never kept past it: a decision stored after this call is seen by the next.
      let scoped: Array<{ decisionId: string; embedding: Float32Array }> | undefined;
      const inScope = () => (scoped ??= db.getAllEmbeddings({ ...dbFilter, model: EMBEDDING_MODEL_ID }));
      // The edit hook's five are chosen from every row over its floor by the dense rank fused with the stored
      // keyword rank. An adjudicated check keeps the dense five: each of its candidates costs a provider call
      // and can move an exit code, and that order was not measured.
      // An adjudicated check also asks about the changed lines alone (below), so its first question is read in full
      // rather than cut to five first.
      const changed = opts.depth === 'related' ? '' : changedLinesOf(diff);
      const asksChanged = changed !== '' && changed !== diff.trim();
      const window = 5 + hidden.size;
      const topK = opts.depth === 'related' || asksChanged ? Number.MAX_SAFE_INTEGER : window;
      let found = rankBySimilarity(embedding, inScope(), topK, threshold);
      let changedEmbedding: Float32Array | undefined;
      if (asksChanged) {
        // The whole diff is mostly the file's name and the lines around the change, so it sits next to every commit that
        // touched the file: on a real repo a decision stating the rule the edit reverses ranked 40th of 66 by the diff and
        // 1st by the changed lines, and the five went to same-file commits. So the changed lines' best two rows (a
        // looser question than the diff, so no more than two) take the last places of the five, and the rest keep the
        // dense order and scores they had. A question that adds nothing new leaves the five exactly as they were, and
        // the cut stays five, so the provider calls do not grow.
        changedEmbedding = await getEmbedding(changed);
        const second = rankBySimilarity(changedEmbedding, inScope(), topK, threshold);
        const seen = new Set(found.filter(r => !hidden.has(r.decisionId)).slice(0, 5).map(r => r.decisionId));
        const extras = second.filter(r => !hidden.has(r.decisionId)).slice(0, CHANGED_LINES_PLACES).filter(r => !seen.has(r.decisionId));
        if (extras.length) {
          // The dense rows that keep their place, in dense order with any hidden row ranked among them (so a dropped mark
          // is counted exactly as before), then the extras. Visible rows are the kept five minus the places given away.
          let visible = 0;
          const keep = found.findIndex(r => !hidden.has(r.decisionId) && ++visible === 5 - extras.length);
          found = [...(keep === -1 ? found : found.slice(0, keep + 1)), ...extras]; // fewer than five dense rows: all of them stay
        } else {
          found = found.slice(0, window);
        }
      }
      if (opts.depth === 'related' && opts.intent) {
        // The second question is a bonus. If it throws or is slow, the first question's rows still go out: the
        // hook's whole answer is abandoned at its 2.5s retrieval cap, so this budget sits inside that.
        const intent = opts.intent;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const second = await Promise.race([
            (async () => rankBySimilarity(await getEmbedding(intent), inScope(), topK, threshold))(),
            new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, INTENT_DEADLINE_MS - (Date.now() - startedAt))); }),
          ]);
          if (second) found = maxScorePerDecision(found, second);
        } catch {
          // keep the first query's results
        } finally {
          clearTimeout(timer);
        }
      }
      // The edit hook (depth 'related') only: an ADR whose `affects:` globs cover the edited file goes first (a file
      // match is a fact, not a guess), and one ADR's history folds into its row before the five are cut, so a single
      // ADR and the commits that wrote it cannot fill the places (Minerva's field notes on 0.78.0). The adjudicated
      // check keeps its measured dense five: each candidate there costs a provider call and can move an exit code.
      const governing = opts.depth === 'related' ? governingDocs(context, opts.paths, dbFilter, found) : [];
      const governingIds = new Set(governing.map(g => g.decisionId));
      const retrieved = splitRetrieved(
        opts.depth === 'related'
          ? collapseBySource([...governing, ...fusedWithStoredKeywords(diff, found, hidden.size).filter(r => !governingIds.has(r.decisionId))], (id) => db.getDecisionById(id) ?? undefined)
          : found,
        hidden, 5, (id) => db.getDecisionById(id)?.title);
      const similar = retrieved.kept;
      const searched = similar
        .map(s => {
          const row = db.getDecisionById(s.decisionId);
          return row ? { ...row, score: s.score } : null;
        })
        .filter((d): d is NonNullable<typeof d> => d !== null);
      // The decisions that wrote the code this change touches (blame-candidates.ts), found before the judge so
      // it sees them. Not for the edit hook (depth 'related'), which names writers itself. They are only
      // candidates: provenance never makes a conflict, the classifier below still decides.
      const blamed = opts.depth === 'related' ? [] : (await blameCandidates(diff, clientOpts.cwd ?? process.cwd(), db)).slice(0, MAX_BLAME_CANDIDATES);
      const searchScore = new Map(searched.map(c => [c.id, c.score]));
      const blamedIds = new Set(blamed.map(b => b.row.id));
      type Found = typeof searched[number] & { via: BlameVia | 'search' };
      const allCandidates: Found[] = [
        ...blamed.map((b): Found => ({ ...b.row, score: searchScore.get(b.row.id) ?? 0, via: b.via })),
        ...searched.filter(c => !blamedIds.has(c.id)).map((c): Found => ({ ...c, via: 'search' })),
      ];
      // The written rules (ADRs, rules-file sections) this change could break, found by the names they share with
      // its paths and changed lines (check-rules.ts): similarity alone left every rule-breaking change in the recall
      // fixture under the floor. Judged by the rule judge (rule-judge.ts), so they leave the relationship judge's set.
      // Only for a diff: the edit gate sends a file's proposed text, which has no changed lines for the judge to quote.
      const rulePick = opts.depth === 'related' || !changedLineTexts(diff).length ? { picked: [], overflow: 0, weak: 0 } : (() => {
        const vectors = new Map(inScope().map(e => [e.decisionId, e.embedding]));
        const dense = (r: { id: string }) => {
          const v = vectors.get(r.id);
          return v ? Math.max(cosineSimilarity(embedding, v), changedEmbedding ? cosineSimilarity(changedEmbedding, v) : -1) : 0;
        };
        // A rejected, retired or draft document governs nothing (doc-status.ts), the same rule `align up` applies to the file.
        const rules = db.listDecisions({ ...dbFilter, platform: 'docs' }).filter(r => !hidden.has(r.id) && !db.isSuperseded(r.id) && docStanding(r.platform, r.summary, r.sourceUrl) === 'standing');
        return pickRules(diff, rules, dense);
      })();
      const ruleIds = new Set(rulePick.picked.map(p => p.rule.id));
      const candidates = allCandidates.filter(c => !ruleIds.has(c.id));

      if (!candidates.length && !rulePick.picked.length) {
        return emptyCheck(retrieved);
      }

      // `depth:'related'` means retrieval only, and honouring it matters more here than in the
      // cloud client. The editor hook asks for it to fit a <=10s budget (check.ts), but in
      // local mode Stage 2 is also the only EGRESS in the pipeline: it posts the proposed
      // content plus a stored decision to the user's own LLM provider, once per candidate, on
      // every agent Write/Edit. This signature took two arguments, so the option was silently
      // dropped and adjudication ran anyway - up to 5 provider calls per keystroke-level event,
      // whose results the hook then abandoned at its 2.5s race.
      //
      // Matched as an allowlist-of-one rather than `!== 'full'`, which would be the safer
      // polarity for an egress guard, because the two callers that MUST adjudicate
      // (`align check` and `--ci`, check.ts) pass no depth at all. Inverting it would silence
      // them. The cost of this direction: a future caller misspelling the value adjudicates,
      // so keep `depth` typed as the union at every call site rather than widening it.
      // The same later_on_topic rule as search, so the edit hook can say a decision has a newer one.
      // The vectors this check's own retrieval read above, mapped once and only when a candidate is shown.
      let checkVectors: Map<string, Float32Array> | undefined;
      const laterOf = (id: string) => {
        const row = db.getDecisionById(id);
        checkVectors ??= new Map(inScope()
          .filter(e => !hidden.has(e.decisionId)).map(e => [e.decisionId, e.embedding]));
        const later = row ? laterOnTopicFor(row, checkVectors, { dbFilter, createdBefore: undefined, hidden }) : [];
        return later.length ? { later_on_topic: later } : {};
      };
      if (opts.depth === 'related') {
        // A decision that replaces ONE rule in a retrieved row (an ADR saying "Supersedes the REST rule in
        // CLAUDE.md") is named on that row and listed beside it even when retrieval did not return it, so
        // the old rule is never shown alone. Added past the retrieval cap of 5, at most one per such row.
        const shown = new Set(candidates.map(c => c.id));
        // Visible under this check's own scope (repo and connector unit), like any row it returns; a tag never names
        // a decision the search could not show, nor one marked not-a-decision or itself replaced. The newest decision
        // left after those filters is the one named and listed; none left means no tag.
        const inScope = (r: NonNullable<ReturnType<typeof db.getDecisionById>>) => unitVisible(r.scopeUnit, dbFilter.scopeRestrict)
          && (dbFilter.repo === undefined || r.repo === dbFilter.repo || (r.repo === null && !!dbFilter.includeUnattributed));
        const partial = new Map(candidates.map(c => [c.id, db.partialSupersessors(c.id).filter(r => inScope(r) && !hidden.has(r.id) && !db.isSuperseded(r.id)).slice(0, 1)] as const));
        const replacers = [...partial.values()].flat().filter(r => !shown.has(r.id) && shown.add(r.id));
        return {
          status: 'retrieved',
          confidence: Math.max(...candidates.map(c => c.score)),
          relevant_decisions: [...candidates.map(c => ({
            id: c.id,
            title: c.title,
            summary: c.summary,
            similarity: c.score,
            url: c.sourceUrl ?? undefined,
            ...(governingIds.has(c.id) ? { found_by: 'affects' as const } : {}),
            ...datesOf(c),
            ...provenanceOf(c),
            ...laterOf(c.id),
            ...(partial.get(c.id)!.length ? { partly_replaced_by: partial.get(c.id)!.map(r => ({ id: r.id, title: r.title })) } : {}),
          })), ...replacers.map(r => ({
            id: r.id, title: r.title, summary: r.summary, similarity: 0, url: r.sourceUrl ?? undefined, ...datesOf(r), ...provenanceOf(r),
          }))],
          conflicts: [],
          ...(retrieved.notes.length ? { notes: [...bannerFor(retrieved.agentApplied), ...retrieved.notes] } : {}),
          message: `Found ${candidates.length} related decision(s) - retrieval only, not adjudicated.`,
        };
      }

      // Stage 2: type each candidate against the proposed change (LLM, user's key,
      // lazy - only the few candidates we surface here). Degrades to untyped.
      // The caller's title when it gave one: `align check --title` exists because adjudicating
      // on a bare diff means judging a file header and a few `+` lines. Accepting the option in
      // the signature and then classifying against a placeholder is the dropped-`depth` defect
      // one field over.
      // The classifier's own buildUserPrompt is now budget-derived (local-relationship-
      // classifier.ts), so capping the subject at a literal here would be a second writer of the
      // same fact, at a number unrelated to any window. Send the diff uncut.
      const subject = { title: opts.title ?? 'Proposed change', summary: diff, decidedAt: null, platform: 'cli' };
      // ALIGN_DETECTOR (local-candidate-classify.ts): v0 types each candidate in turn, v1 types the set in one call.
      const { result: [ruleJudged, classified], judge: answeredBy } = await withJudge(async () => [
        await judgeRules(diff, subject.title, rulePick.picked.map(p => ({ title: p.rule.title, text: p.text })), { onProgress: opts.onProgress }),
        await classifyCandidates(subject, candidates.map(c => ({
          id: c.id, title: c.title, summary: c.summary, similarity: c.score, platform: c.platform, decidedAt: c.decidedAt,
          status: db.isSuperseded(c.id) ? 'superseded' : null,
        })), 'candidate-first'), // the classifier asks how B relates to A: recorded decision A, proposed change B
      ] as const);
      const { outcomes, cuts, unattributed: setUnattributed = 0 } = classified;
      const unattributed = setUnattributed + ruleJudged.unattributed;
      const typed = [];
      for (const [i, p] of rulePick.picked.entries()) {
        const v: RuleVerdict = ruleJudged.verdicts[i] ?? { kind: 'missing' };
        const c = p.rule;
        typed.push({
          id: c.id,
          title: c.title,
          summary: c.summary,
          url: c.sourceUrl ?? undefined,
          provenance: provenanceOf(c),
          dates: datesOf(c),
          relationship: v.kind === 'violates' ? 'conflicts_with' : 'relates',
          confidence: v.kind === 'violates' ? v.confidence : 0,
          typed: v.kind === 'violates' || v.kind === 'complies' || v.kind === 'not_applicable',
          found_by: p.by === 'words' ? 'rule-words' : 'rule-similarity',
          failureReason: v.kind === 'failed' ? v.reason : undefined,
          // Answered and unusable, not answered, or not read whole: the judge did not clear this rule.
          discarded: v.kind === 'discarded' || v.kind === 'missing' || v.kind === 'cut' || v.kind === 'no_change',
          failure: v.kind === 'failed' ? v.failure : undefined,
          reason: v.kind === 'violates' ? `${v.reason ?? 'Breaks a written rule'} (changed line: ${v.line})` : v.kind === 'complies' || v.kind === 'not_applicable' ? v.reason : undefined,
          evidence: undefined,
          decisionText: `${c.title}\n${c.summary}`,
          similarity: 0,
        });
      }
      for (const [i, c] of candidates.entries()) {
        const outcome = outcomes[i]!;
        const rel = outcome.ok ? outcome.relationship : null;
        typed.push({
          id: c.id,
          title: c.title,
          summary: c.summary,
          url: c.sourceUrl ?? undefined,
          provenance: provenanceOf(c),
          dates: datesOf(c),
          relationship: rel?.type ?? 'relates', // canonical (was 'relates_to')
          confidence: rel?.confidence ?? c.score,
          typed: rel !== null,
          found_by: c.via,
          failureReason: outcome.ok ? undefined : outcome.reason,
          discarded: !outcome.ok && outcome.discarded === true,
          // The diagnosis travels WITH the candidate it describes, so the hint below
          // names the model that failed on this one rather than whatever a module
          // getter happened to hold by the time the loop finished.
          failure: outcome.ok ? undefined : outcome.failure,
          reason: rel?.reason,
          evidence: rel?.evidence,
          decisionText: `${c.title}\n${c.summary}`,
          similarity: c.score,
        });
      }

      // LM: a decision a person said was replaced is named as replaced, with its successor.
      const replacedBy = (id: string) => {
        const r = relationFieldsFor(id, undefined, dbFilter.scopeRestrict);
        return r.status === 'superseded' ? { status: r.status, successor: r.successor } : {};
      };
      const relevant_decisions = typed.map(t => ({ id: t.id, title: t.title, summary: t.summary, similarity: t.similarity, url: t.url, found_by: t.found_by, ...t.dates, ...t.provenance, ...replacedBy(t.id), ...laterOf(t.id) }));
      // In a check the subject is a proposed change, so "supersedes" means the change and a recorded
      // decision replace each other on one subject: a reversal. It used to fall through to aligned,
      // so undoing a decision (MAX_REVIEW_DAYS 365 -> 3650 against the commit that set 365) passed
      // with no word of the reversal. A person decides a reversal; the check never waves it through.
      const reverses = (t: { relationship: string }) => t.relationship === 'supersedes';
      const rawConflicts = typed
        .filter(t => t.relationship === 'conflicts_with' || t.relationship === 'contradicts' || reverses(t))
        .map(t => ({
          decision_id: t.id,
          title: t.title,
          summary: t.summary,
          url: t.url,
          found_by: t.found_by,
          ...t.provenance,
          reason: reverses(t)
            ? `Reverses a recorded decision: ${t.reason ?? 'this change replaces it'}`
            : t.reason ?? 'Conflicts with an existing decision in your local graph',
          severity: conflictSeverity(t.confidence, { decisionText: t.decisionText, changeText: diff, evidence: t.evidence }),
          basis: 'model' as const, // a model's verdict is a question for the owner, never a refusal
        }));
      // LM: this person's false-alarm marks hide a hit for exactly this set of files, or annotate it.
      const files = filesFromDiff(diff);
      const reviewed = judge ? reviewConflicts(dbPath, judge, rawConflicts, contextKeyFor(files), files) : { conflicts: rawConflicts, notes: [] as string[], agentApplied: [] as string[] };
      const conflicts = reviewed.conflicts;
      // LM: say what a mark changed - a decision left out, a decision a person declared replaced.
      const cutNote = promptCutNote(cuts, candidates.map(c => c.title));
      const rulesCut = ruleJudged.verdicts.filter(v => v.kind === 'cut').length;
      const ruleNotes = [
        ...(rulesCut ? [`${rulesCut} written rule(s) did not fit the model's window whole and were not judged.`] : []),
        ...(rulePick.overflow ? [`${rulePick.overflow} more written rule(s) name what this change touches and were not judged (a check judges ${rulePick.picked.length}).`] : []),
        ...(rulePick.weak ? [`${rulePick.weak} more written rule(s) share only one word with this change and were not judged.`] : []),
      ];
      const allNotes = [...checkNotes(dbPath, judge, retrieved, relevant_decisions, reviewed, files), ...(cutNote ? [cutNote] : []), ...ruleNotes];
      const notes = allNotes.length ? { notes: allNotes } : {};

      // A candidate we retrieved but could not classify is exactly the case
      // where we do not know - it could be the conflict. Reporting `aligned` there is
      // a fail-open, and an agent reads `aligned` as permission to proceed. A conflict
      // that may REFUSE still wins: it is strictly more actionable than "unknown". A model's
      // `question` does not refuse, so it must not hide an unchecked candidate (CI would exit 0
      // over a decision nobody checked): that check is incomplete, and falls through to `unknown`.
      const unclassified = typed.find(t => !t.typed && !t.discarded);
      // The judge DID answer for these, and the contract refused the entry (an `incompatible`
      // without its evidence quotes) or it named no candidate. Dropped silently, that answer read
      // exactly like "nothing conflicts", so it is counted and kept out of `aligned` like an unchecked one.
      const unverified = typed.filter(t => t.discarded).length + unattributed;
      const confidence = Math.max(...typed.map(t => t.confidence));
      const status = conflicts.length ? statusForConflicts(conflicts) : undefined;
      // A prompt the judge read only part of is incomplete too: a rule stated late may not have been seen.
      const truncated = cutNote !== null;

      if (status && !(status === 'question' && (unclassified || truncated || unverified || rulePick.overflow))) {
        return {
          status,
          confidence,
          relevant_decisions,
          conflicts,
          ...notes,
          ...(offeredFiles(files) ? { checked_files: files } : {}),
          message: status === 'question'
            ? `This change may conflict with ${conflicts.length} existing decision(s) in your local graph. A model's verdict is a question for the owner, not a refusal.`
            : `This change conflicts with ${conflicts.length} existing decision(s) in your local graph - review before proceeding.`,
        };
      }

      if (unclassified) {
        // An unvetted local model gets its own remedy. The no_llm_key hint below
        // says "or run a local Ollama", which is nonsense to someone already running one.
        // The third rung. A recorded chain stop names the model that failed,
        // and this is the surface agents gate on - it used to fall through to an empty
        // hint, discarding the diagnosis one frame above where it was recorded.
        const failure = unclassified.failure;
        const hint = unclassified.failureReason === 'unvetted_local_model'
          ? ` Ollama is running, but no recognised model is installed: \`ollama pull ${RECOMMENDED_OLLAMA_PULL}\`, or set ALIGN_OLLAMA_MODEL to name your own.`
          : unclassified.failureReason === 'no_llm_key'
            ? noProviderHintInline('these can be classified')
            : failure?.kind === 'provider_stopped'
              ? ` ${failure.model} (${failure.provider}) returned an unusable response (${failure.detail}), and no weaker model was asked in its place.`
              : '';
        return {
          status: 'unknown',
          reason: unclassified.failureReason,
          confidence: 0,
          relevant_decisions,
          conflicts: [],
          ...notes,
          message:
            `Could not check ${relevant_decisions.length} related decision(s) - the relationship classifier did not run. ` +
            `This is NOT a pass: treat it as unchecked and review these decisions before proceeding.${hint}`,
        };
      }

      if (unverified) {
        return {
          status: 'unknown',
          reason: 'classifier_unparseable',
          confidence: 0,
          relevant_decisions,
          conflicts: [],
          ...notes,
          message: `Could not verify ${unverified} of the judge's answer item(s) about ${relevant_decisions.length} related decision(s): ` +
            `it gave a verdict Align could not read (such as a conflict without its evidence quotes), so the item was set aside, not counted as "no conflict".${
              conflicts.length ? ` It also flagged ${conflicts.length} decision(s): ${namedDecisions(conflicts)}.` : ''} ` +
            'This is NOT a pass: treat it as unchecked and review these decisions before proceeding.',
        };
      }

      if (status === 'question' && truncated) {
        return {
          status: 'unknown',
          reason: 'classifier_error',
          confidence: 0,
          relevant_decisions,
          conflicts: [],
          ...notes,
          message: `A model flagged ${conflicts.length} decision(s): ${namedDecisions(conflicts)}. It read only part of the text, so this change was not fully checked. ` +
            `This is NOT a pass: treat it as unchecked and review these decisions before proceeding. ${cutNote}`,
        };
      }

      if (rulePick.overflow) {
        return {
          status: 'unknown',
          reason: 'rules_not_checked',
          confidence: 0,
          relevant_decisions,
          conflicts: [],
          ...notes,
          message: `${rulePick.overflow} more written rule(s) name what this change touches than one check judges, so they were not judged.${
            conflicts.length ? ` A model also flagged ${conflicts.length} decision(s): ${namedDecisions(conflicts)}.` : ''} ` +
            'This is NOT a pass: split the change, or check it against those rules with --decisions-file.',
        };
      }

      return {
        status: 'aligned',
        // No confidence: the retrieval and relationship scores say nothing about how sure "no conflict" is.
        confidence: 0,
        relevant_decisions,
        conflicts,
        ...notes,
        ...(answeredBy ? { judge: answeredBy } : {}),
        message: noConflictMessage(answeredBy, `${relevant_decisions.length} related decision(s)`, rawConflicts.length - conflicts.length),
      };
    },

    // `_createdBefore` matches the cloud signature. A local drift check is a pure read and stores
    // no row, so the cutoff has nothing to suppress here.
    async checkDrift(decisionId: string, content: string, _sourceType?: string, _createdBefore?: string) {
      const resolvedId = db.resolveDecisionId(decisionId);
      if (!resolvedId) return { decisionId, score: null, drifted: null, note: 'Decision not found or not yet embedded.' };
      const decisionEmbedding = db.getEmbedding(resolvedId);
      if (!decisionEmbedding) return { decisionId: resolvedId, score: null, drifted: null, note: 'Decision not found or not yet embedded.' };
      // A stored vector tagged with a DIFFERENT model is not comparable to a
      // freshly-embedded one - same length, incompatible space, and cosineSimilarity's
      // length check cannot see that. A null/untagged model (a row from before tagging
      // existed, that the migration somehow missed) is not treated as a mismatch: it is
      // the same "unknown, so compare anyway" default the rest of this file uses for
      // absent provenance, and it is what the older tests for this path assume.
      const storedModel = db.getEmbeddingModel(resolvedId);
      if (storedModel !== null && storedModel !== EMBEDDING_MODEL_ID) {
        return {
          decisionId: resolvedId, score: null, drifted: null,
          // Names both models (Copilot review, #273): the old one names what has to be
          // re-run, the current one lets a user confirm re-import actually landed rather
          // than guessing whether the graph moved on since this note was printed.
          note: `This decision was embedded with ${storedModel}, not the current model (${EMBEDDING_MODEL_ID}). Re-import it (or run \`align local reset\` and re-import everything) before comparing.`,
        };
      }
      const contentEmbedding = await getEmbedding(content);
      const score = cosineSimilarity(decisionEmbedding, contentEmbedding);
      return { decisionId: resolvedId, score, drifted: score < DRIFT_THRESHOLD };
    },

    async getImpact(decisionId: string) {
      const resolvedId = db.resolveDecisionId(decisionId) ?? decisionId;
      const allLinks = db.listLinks({ decisionId: resolvedId });
      const upstream = allLinks.filter(l => l.targetId === resolvedId);
      const downstream = allLinks.filter(l => l.sourceId === resolvedId);
      return { upstream, downstream };
    },

    async getConflicts() {
      // Same tool name as the cloud client, so the same vocabulary: conflict_count is the
      // whole-set total (the local store is fully in hand, so it is simply the length).
      // contradicts is included because the local classifier genuinely emits it and the
      // cloud query has always asked for both relations.
      const links = [
        ...db.listLinks({ relation: 'conflicts_with' }),
        ...db.listLinks({ relation: 'contradicts' }),
      ];
      const judge = await activeJudge();
      // The note keeps an agent from reporting unconfirmed model labels as found conflicts.
      return { links: judge ? annotatePairs(dbPath, judge, links) : links, conflict_count: links.length, ...(links.length > 0 ? { note: LOCAL_CONFLICTS_NOTE } : {}) };
    },
  };
  return client;
}

export type LocalGatewayClient = ReturnType<typeof createLocalGatewayClient>;
