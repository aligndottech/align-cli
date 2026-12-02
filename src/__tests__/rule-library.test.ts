/**
 * `align rule library` and `align rule add --from-library <id>`: the person rules that ship in the free CLI.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type RuleCommandDeps, runRuleAdd, runRuleLibrary } from '../commands/rule.js';
import { packagedPersonEntries, type PersonEntry, personEntryDefects } from '../lib/rule-library.js';
import { DatabaseSync } from 'node:sqlite';

const entry = (id: string, over: Partial<PersonEntry> = {}): PersonEntry => ({
  id, version: 1, statement: `Rule text for ${id}.`, rationale: `Why ${id}.`, layers: ['person'], functions: ['engineering'],
  enforcement: 'judged', needs: {}, ...over,
});
const ENTRIES = [entry('ask-before-deleting-files'), entry('keep-diffs-small')];

let dir: string;
let dbPath: string;
let out: string[];
let err: string[];
const deps = (): RuleCommandDeps => ({
  out: (l) => out.push(l), err: (l) => err.push(l), graphPath: () => dbPath, repo: async () => 'github.com/acme/a', entries: () => ENTRIES,
});
const titles = (): string[] => {
  const db = new DatabaseSync(dbPath);
  try { return (db.prepare('SELECT title FROM decisions ORDER BY title').all() as Array<{ title: string }>).map((r) => r.title); } finally { db.close(); }
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'align-rule-lib-'));
  dbPath = path.join(dir, 'local.db');
  out = []; err = [];
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('align rule library', () => {
  it('lists every person rule with its id and its text', async () => {
    expect(await runRuleLibrary(deps())).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('ask-before-deleting-files');
    expect(text).toContain('Rule text for ask-before-deleting-files.');
    expect(text).toContain('keep-diffs-small');
  });

  it('says so when the release carries none', async () => {
    expect(await runRuleLibrary({ ...deps(), entries: () => [] })).toBe(0);
    expect(out.join('\n')).toMatch(/no person rules/i);
  });
});

describe('align rule add --from-library', () => {
  it('records the entry as a decision in the local graph', async () => {
    expect(await runRuleAdd(undefined, { fromLibrary: 'keep-diffs-small' }, deps())).toBe(0);
    expect(titles()).toEqual(['Rule text for keep-diffs-small.']);
    expect(out.join('\n')).toMatch(/recorded/i);
  });

  it('records a second, different entry beside the first', async () => {
    await runRuleAdd(undefined, { fromLibrary: 'keep-diffs-small' }, deps());
    await runRuleAdd(undefined, { fromLibrary: 'ask-before-deleting-files' }, deps());
    expect(titles()).toHaveLength(2);
  });

  it('recording the same entry twice says it already exists and adds nothing', async () => {
    await runRuleAdd(undefined, { fromLibrary: 'keep-diffs-small' }, deps());
    out = [];
    expect(await runRuleAdd(undefined, { fromLibrary: 'keep-diffs-small' }, deps())).toBe(0);
    expect(out.join('\n')).toMatch(/already/i);
    expect(titles()).toHaveLength(1);
  });

  it('a changed statement in a later release does not add a second decision, and leaves the first alone', async () => {
    await runRuleAdd(undefined, { fromLibrary: 'keep-diffs-small' }, deps());
    const reworded = { ...deps(), entries: () => [entry('keep-diffs-small', { statement: 'Reworded.' })] };
    out = [];
    expect(await runRuleAdd(undefined, { fromLibrary: 'keep-diffs-small' }, reworded)).toBe(0);
    expect(out.join('\n')).toMatch(/already/i);
    expect(titles()).toEqual(['Rule text for keep-diffs-small.']);
  });

  it('stores the rationale as the summary and no repo, so the rule applies everywhere', async () => {
    await runRuleAdd(undefined, { fromLibrary: 'keep-diffs-small' }, deps());
    const db = new DatabaseSync(dbPath);
    try {
      expect(db.prepare('SELECT summary, repo, platform FROM decisions').get()).toMatchObject({ summary: 'Why keep-diffs-small.', repo: null, platform: 'cli' });
    } finally { db.close(); }
  });

  it('combined with a title or a co-change flag it refuses, and records nothing', async () => {
    expect(await runRuleAdd('T', { fromLibrary: 'keep-diffs-small' }, deps())).toBe(2);
    expect(await runRuleAdd(undefined, { fromLibrary: 'keep-diffs-small', when: ['a/**'] }, deps())).toBe(2);
    expect(err.join('\n')).toMatch(/--from-library/);
    expect(fs.existsSync(dbPath)).toBe(false);
  });

  it('an unknown id exits 1 naming the id and points at the list, and records nothing', async () => {
    expect(await runRuleAdd(undefined, { fromLibrary: 'nope' }, deps())).toBe(1);
    expect(err.join('\n')).toMatch(/nope/);
    expect(err.join('\n')).toMatch(/align rule library/);
    expect(fs.existsSync(dbPath)).toBe(false);
  });

  it('with no local graph it says how to make one', async () => {
    expect(await runRuleAdd(undefined, { fromLibrary: 'keep-diffs-small' }, { ...deps(), graphPath: () => undefined })).toBe(1);
    expect(err.join('\n')).toMatch(/align local start/);
  });
});

describe('personEntryDefects', () => {
  it('passes a good entry', () => expect(personEntryDefects(entry('keep-diffs-small'))).toEqual([]));

  it('names each defect (positive control: the check can fail)', () => {
    expect(personEntryDefects(entry('Bad_Id'))).toContain('id_not_kebab');
    expect(personEntryDefects(entry('a', { version: 0 }))).toContain('version');
    expect(personEntryDefects(entry('a', { layers: ['company'] }))).toContain('not_person_layer');
    expect(personEntryDefects(entry('a', { layers: ['company', 'person'] }))).not.toContain('not_person_layer');
    expect(personEntryDefects(entry('a', { needs: { upstreams: ['linear'] } }))).toContain('needs_a_connected_tool');
    expect(personEntryDefects(entry('a', { needs: { setup: 'private_scopes' } }))).toContain('needs_a_connected_tool');
    expect(personEntryDefects(entry('a', { enforcement: 'bound' as never }))).toContain('enforcement');
    expect(personEntryDefects(entry('a', { statement: 'A \u2014 B.' }))).toContain('em_dash');
    expect(personEntryDefects(entry('a', { rationale: 'This ensures safety.' }))).toContain('compliance_claim');
  });
});

describe('the packaged person entries', () => {
  const entries = packagedPersonEntries();

  it('have no defects and unique ids', () => {
    for (const e of entries) expect(personEntryDefects(e), e.id).toEqual([]);
    expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
  });
});
