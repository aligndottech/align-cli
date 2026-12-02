/**
 * The person rules that ship in the free CLI. The data is `src/data/person-entries.json`, generated from the
 * hosted product's rule library by a script over there, so the package never calls a server and a company, space
 * or team rule can never be in it. A person entry that needs a connected tool is left out of the file: the local
 * graph has no proxy to enforce one.
 *
 * Adding one records an ordinary decision in the local graph. There are no layers on a single machine, so it is
 * not the paid product's person-level row, just your own decision.
 */
import packaged from '../data/person-entries.json' with { type: 'json' };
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

/** An opaque key, never a link. The id alone identifies the entry, so a wording change in a later release updates the same decision. */
export function librarySourceKey(id: string): string {
  return `align-rule://library/${id}`;
}

export function addLibraryRule(dbPath: string, entry: PersonEntry): { decisionId: string; created: boolean } {
  const store = createLocalDb(dbPath);
  try {
    const sourceUrl = librarySourceKey(entry.id);
    const existing = store.findIdBySource(sourceUrl, entry.statement);
    const decisionId = store.insertDecision({ title: entry.statement, summary: entry.rationale, sourceUrl, platform: 'cli', repo: null, deciderKind: 'human' });
    return { decisionId, created: existing === null };
  } finally {
    store.close();
  }
}
