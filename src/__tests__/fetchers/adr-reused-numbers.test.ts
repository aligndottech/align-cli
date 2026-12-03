import { describe, expect, it } from 'vitest';
import { reusedAdrNumbers } from '../../lib/fetchers/adr-dir-discovery.js';

/**
 * Which file names count as two ADRs sharing a number. Test List:
 *  R1 a real clash still warns: 0009-a.md + ADR-009-b.md
 *  D1-D4 a name that starts with a year and a month or day is dated, not number 2026:
 *        2026-09-x, 2026.09.24-x, 2026_09_24-x, 2026-9-4-x (each also with the ADR- prefix)
 *  V1 a version-style name (1.0-launch, 1.1-api) is not ADR number 1
 *  S1 one record in two languages (0005-use-x.md + 0005-use-x.ja.md) is one record
 *  S2 one record in two formats (0005-use-x.md + 0005-use-x.adoc) is one record
 *  T1 a template (0000-template.md) beside a real 0000-*.md is not a clash
 */
describe('reusedAdrNumbers', () => {
  it('R1 a real clash still warns, across the 0009 and ADR-009 spellings', () => {
    expect(reusedAdrNumbers(['docs/adr/0009-a.md', 'docs/adr/ADR-009-b.md'])).toEqual([
      'ADR number 9 is used twice in docs/adr: 0009-a.md and ADR-009-b.md',
    ]);
  });

  it('D1 a year and a month is a date, not number 2026', () => {
    expect(reusedAdrNumbers(['docs/adr/2026-09-queue.md', 'docs/adr/2026-10-cache.md'])).toEqual([]);
  });

  it('D2 a dotted date is a date', () => {
    expect(reusedAdrNumbers(['docs/adr/2026.09.24-a.md', 'docs/adr/2026.09.25-b.md'])).toEqual([]);
  });

  it('D3 an underscored date is a date', () => {
    expect(reusedAdrNumbers(['docs/adr/2026_09_24-a.md', 'docs/adr/2026_09_25-b.md'])).toEqual([]);
  });

  it('D4 an unpadded date is a date, with or without the ADR- prefix', () => {
    expect(reusedAdrNumbers(['docs/adr/2026-9-4-a.md', 'docs/adr/2026-9-5-b.md'])).toEqual([]);
    expect(reusedAdrNumbers(['docs/adr/ADR-2026-9-4-a.md', 'docs/adr/ADR-2026-9-5-b.md'])).toEqual([]);
  });

  it('V1 a version-style name is not an ADR number', () => {
    expect(reusedAdrNumbers(['docs/adr/1.0-launch.md', 'docs/adr/1.1-api.md'])).toEqual([]);
  });

  it('S1 one record in two languages is one record', () => {
    expect(reusedAdrNumbers(['docs/adr/0005-use-x.md', 'docs/adr/0005-use-x.ja.md'])).toEqual([]);
  });

  it('S2 one record in two formats is one record', () => {
    expect(reusedAdrNumbers(['docs/adr/0005-use-x.md', 'docs/adr/0005-use-x.adoc'])).toEqual([]);
  });

  it('S1+S2 a translation still clashes with a different record of the same number', () => {
    expect(reusedAdrNumbers(['docs/adr/0005-use-x.md', 'docs/adr/0005-use-x.ja.md', 'docs/adr/0005-use-y.md'])).toEqual([
      'ADR number 5 is used twice in docs/adr: 0005-use-x.md and 0005-use-y.md',
    ]);
  });

  it('T1 a template beside a real record of the same number is not a clash', () => {
    expect(reusedAdrNumbers(['docs/adr/0000-template.md', 'docs/adr/0000-use-adrs.md'])).toEqual([]);
    expect(reusedAdrNumbers(['docs/adr/0-template.md', 'docs/adr/0000-record-decisions.md'])).toEqual([]);
  });

  it('T1 an ADR that is ABOUT templates is still a record, and still clashes', () => {
    expect(reusedAdrNumbers(['docs/adr/0007-templates-for-emails.md', 'docs/adr/0007-cache.md'])).toEqual([
      'ADR number 7 is used twice in docs/adr: 0007-cache.md and 0007-templates-for-emails.md',
    ]);
  });
});
