/**
 * Every upgrade line the CLI prints comes from src/lib/team-cta.ts, so moving the call to action
 * (sign-up opens, the booking page moves) is one edit. Two commands used to print their own
 * pricing link, which is a second writer of one fact.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOOK_CALL_URL } from '../lib/team-cta.js';

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel: string): string => readFileSync(join(here, '..', rel), 'utf8');
const readme = readFileSync(join(here, '..', '..', 'README.md'), 'utf8');

describe('one place for the upgrade line', () => {
  for (const file of ['commands/drift.ts', 'commands/links.ts']) {
    it(`${file} prints the shared line, not its own link`, () => {
      const text = src(file);
      expect(text).toContain('teamCtaLine');
      expect(text).not.toMatch(/align\.tech\/pricing/);
      expect(text).not.toMatch(/https:\/\/align\.tech\//);
    });
  }

  it('the README Teams section links the same booking URL the CLI prints', () => {
    const start = readme.indexOf('## Teams');
    const end = readme.indexOf('\n## ', start + 1);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const teams = readme.slice(start, end);
    expect(teams).toContain(BOOK_CALL_URL);
    expect(teams).not.toMatch(/align\.tech\/pricing/);
  });

  it('no source file other than team-cta prints a pricing link', () => {
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? (e.name === '__tests__' ? [] : walk(join(dir, e.name))) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
    const files = walk(join(here, '..'));
    expect(files.length).toBeGreaterThan(50);
    const offenders = files.filter((f) => !f.endsWith('team-cta.ts') && /align\.tech\/pricing/.test(readFileSync(f, 'utf8')));
    expect(offenders.map((f) => f.slice(f.indexOf('src/')))).toEqual([]);
  });
});
