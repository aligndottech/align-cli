/**
 * One ADR could fill the edit hook's five places on its own: the ADR's row plus each commit that wrote or edited it
 * (Minerva's field notes on 0.78.0: "two ADRs each appeared four times"). Those commits are the ADR's history, not
 * separate decisions, so they fold into the ADR's row, which takes the best place any of them had.
 *
 * Folded only when it is certain: a commit whose every changed file is markdown and one of them is the file of a
 * retrieved doc row. A commit that also changed code is a decision about that code and stays. A commit whose file
 * list was cut short stays too: its "+N more files" line is not a markdown file, so the files it does not list are
 * never assumed to be docs. Doc rows are never merged with each other: two `##` sections of one rules file are two rules.
 */

interface SourceRow {
  platform: string;
  sourceUrl: string | null;
  summary: string;
}

/** The repo-relative file a doc row came from: the blob URL's path after the branch, without a section anchor. */
function docFile(url: string): string {
  const bare = url.replace(/[#~][^/]*$/, '');
  const blob = /\/blob\/[^/]+\/(.+)$/.exec(bare);
  return blob ? blob[1]! : bare;
}

/** The lines a commit row lists under "Files changed:" (a cut list keeps its "+N more files" line), or null. */
function commitFiles(summary: string): string[] | null {
  const m = /\n\nFiles changed:\n([\s\S]*?)(?:\n\n|$)/.exec(summary);
  return m ? m[1]!.split('\n').map((l) => l.trim()).filter(Boolean) : null;
}

const isMarkdown = (path: string): boolean => /\.(md|mdx|markdown|adoc)$/i.test(path);

export function collapseBySource<T extends { decisionId: string; score?: number }>(
  ranked: T[],
  rowOf: (id: string) => SourceRow | undefined,
): T[] {
  // file -> the best-ranked doc row for it
  const docFor = new Map<string, string>();
  for (const r of ranked) {
    const row = rowOf(r.decisionId);
    if (row?.platform !== 'docs' || !row.sourceUrl) continue;
    const file = docFile(row.sourceUrl);
    if (!docFor.has(file)) docFor.set(file, r.decisionId);
  }
  if (!docFor.size) return ranked;

  // A doc-only commit folds into the first retrieved doc row among the files it changed.
  const foldInto = (id: string): string | null => {
    const row = rowOf(id);
    if (row?.platform !== 'git') return null;
    const files = commitFiles(row.summary);
    if (!files?.length || !files.every(isMarkdown)) return null;
    for (const f of files) {
      const doc = docFor.get(f.replace(/^\.\//, ''));
      if (doc) return doc;
    }
    return null;
  };

  const out: T[] = [];
  const placed = new Map<string, number>();
  const byId = new Map(ranked.map((r) => [r.decisionId, r]));
  for (const r of ranked) {
    const target = foldInto(r.decisionId) ?? r.decisionId;
    if (placed.has(target)) continue;
    placed.set(target, out.length);
    // The group's representative is the doc row, at the place of the group's best member, with that member's score.
    const doc = byId.get(target)!;
    out.push(target === r.decisionId ? r : { ...doc, ...(r.score !== undefined ? { score: r.score } : {}) });
  }
  return out;
}
