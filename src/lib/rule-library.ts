/**
 * The person rules that ship in the free CLI. The data is `src/data/person-entries.json`, generated from the
 * hosted product's rule library by a script over there, so the package never calls a server and a company, space
 * or team rule can never be in it. A person entry that needs a connected tool is left out of the file: the local
 * graph has no proxy to enforce one.
 *
 * Adding one records an ordinary decision in the local graph. There are no layers on a single machine, so it is
 * not the paid product's person-level row, just your own decision.
 */
import fs from 'node:fs';
import packaged from '../data/person-entries.json' with { type: 'json' };
import { DatabaseSync } from 'node:sqlite';
import { createLocalDb } from './local-db.js';

export interface PersonEntry {
  id: string;
  version: number;
  statement: string;
  rationale: string;
  layers: string[];
  functions: string[];
  enforcement: 'judged' | 'guidance';
  needs: { upstreams?: string[]; setup?: string };
}

export function packagedPersonEntries(): readonly PersonEntry[] {
  return packaged as unknown as PersonEntry[];
}

/** An opaque key, never a link. The id alone identifies the entry: once recorded, a later release with new wording does not add a second decision. */
export function librarySourceKey(id: string): string {
  return `align-rule://library/${id}`;
}

const BANNED = /\b(?:complian\w*|certified|ensur(?:e|es|ed|ing)|guarantee\w*|satisf(?:y|ies|ied|ying))\b/i;

/** What is wrong with a packaged entry, as stable codes. Empty means fine. The generated file is data, so it is checked on load by the tests. */
export function personEntryDefects(e: PersonEntry): string[] {
  const out: string[] = [];
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(e.id)) out.push('id_not_kebab');
  if (!Number.isInteger(e.version) || e.version < 1) out.push('version');
  if (!e.layers.includes('person')) out.push('not_person_layer');
  if ((e.needs.upstreams ?? []).length > 0 || e.needs.setup !== undefined) out.push('needs_a_connected_tool');
  if (e.enforcement !== 'judged' && e.enforcement !== 'guidance') out.push('enforcement');
  for (const text of [e.statement, e.rationale]) {
    if (text.includes('\u2014')) out.push('em_dash');
    if (BANNED.test(text)) out.push('compliance_claim');
  }
  return out;
}

/** Recorded once per id. A decision that is already in the graph is left exactly as it is, so an edit the person made is never overwritten by a re-run. */
export function addLibraryRule(dbPath: string, entry: PersonEntry): { decisionId: string; created: boolean } {
  const sourceUrl = librarySourceKey(entry.id);
  if (fs.existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath);
    try {
      const row = db.prepare('SELECT id FROM decisions WHERE source_url = ? ORDER BY rowid LIMIT 1').get(sourceUrl) as { id: string } | undefined;
      if (row) return { decisionId: row.id, created: false };
    } catch (e) {
      if (!/no such table/i.test((e as Error).message)) throw e;
    } finally {
      db.close();
    }
  }
  const store = createLocalDb(dbPath);
  try {
    const decisionId = store.insertDecision({ title: entry.statement, summary: entry.rationale, sourceUrl, platform: 'cli', repo: null, deciderKind: 'human' });
    return { decisionId, created: true };
  } finally {
    store.close();
  }
}
