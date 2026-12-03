/**
 * `align ask <path>`: the decisions about a FILE. It used to send the path string to search, so the answer was
 * whatever happened to share words with the path (field notes from Valentino Stoll's agent Minerva, Dec 2026).
 *
 * Two halves, writers first:
 *  - the decisions that wrote the file, from git blame (writersOfFile in blame-candidates.ts, the same writer filter as the hook);
 *  - the decisions related to what the file says, by the content retrieval the edit hook uses, never a repeat.
 * Blame is the deterministic half, so a failed related search still answers with the writers.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writersOfFile } from './blame-candidates.js';
import type { SearchResults } from './gateway-client.js';
import type { LocalDb } from './local-db.js';

/** How much of the file the related search reads: its head, where imports and the main definitions sit. */
const CONTENT_CHARS = 2000;

type Hit = SearchResults['results'][number];
export interface FileDecisionDeps {
  db: Pick<LocalDb, 'findBySourceRefs'>;
  related: (text: string, context: string) => Promise<Array<{ id: string; title: string; summary: string; similarity: number; decided_at?: string; created_at?: string; url?: string }>>;
}

export async function decisionsForFile(file: string, cwd: string, deps: FileDecisionDeps, limit: number): Promise<SearchResults> {
  const abs = path.resolve(cwd, file);
  const writers = await writersOfFile(abs, cwd, deps.db);
  const out: Hit[] = writers.map(({ row }) => ({
    id: row.id,
    title: row.title,
    summary: row.summary,
    platform: row.platform,
    created_at: row.createdAt,
    ...(row.decidedAt ? { decided_at: row.decidedAt } : {}),
    ...(row.sourceUrl ? { source_url: row.sourceUrl } : {}),
  }));
  const seen = new Set(out.map((h) => h.id));
  try {
    const content = (await readFile(abs, 'utf8')).slice(0, CONTENT_CHARS);
    const rel = path.relative(cwd, abs) || path.basename(abs);
    for (const d of await deps.related(`${rel}\n${content}`, rel)) {
      if (seen.has(d.id)) continue;
      seen.add(d.id);
      out.push({
        id: d.id,
        title: d.title,
        summary: d.summary,
        similarity: d.similarity,
        ...(d.decided_at ? { decided_at: d.decided_at } : {}),
        ...(d.created_at ? { created_at: d.created_at } : {}),
        ...(d.url ? { source_url: d.url } : {}),
      });
    }
  } catch {
    // The writers stand on their own.
  }
  const results = out.slice(0, limit);
  return { results, count: results.length, strategy: 'semantic' };
}
