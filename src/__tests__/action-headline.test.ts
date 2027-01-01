/** The GitHub action's job summary must not call an Ask or a Not checked reply "no conflicts". */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '../../.github/actions/align-check/headline.mjs');
if (!existsSync(SCRIPT)) throw new Error(`FATAL: ${SCRIPT} is missing`);

const headline = (stdin: string): string => spawnSync(process.execPath, [SCRIPT], { input: stdin, encoding: 'utf8' }).stdout.trim();
const CLEAN = 'No conflicts with recorded decisions.';

describe('headline.mjs (the summary line for an aligned result)', () => {
  it('keeps the clean line for a clean result', () => {
    expect(headline(JSON.stringify({ status: 'aligned', possible_clash: [] }))).toBe(CLEAN);
  });
  it('says Ask when a rule may be broken', () => {
    const out = headline(JSON.stringify({ status: 'aligned', possible_clash: [{ decision_id: 'r-1' }] }));
    expect(out).toContain('Ask: a rule may be broken');
    expect(out).not.toContain(CLEAN);
  });
  it('says a refused Ask must not be done', () => {
    const out = headline(JSON.stringify({ status: 'aligned', possible_clash: [{ decision_id: 'r-1' }], ownerVerdict: { verdict: 'still_holds' } }));
    expect(out).toContain('Do not do this.');
  });
  it('says Not checked for a set-value match', () => {
    const out = headline(JSON.stringify({ status: 'aligned', deterministic: true }));
    expect(out).toContain('Not checked: a set value matched.');
    expect(out).not.toContain(CLEAN);
  });
  // An unreadable result must not become a clean line.
  it('does not claim a clean result it cannot read', () => {
    expect(headline('not json')).toBe('The result could not be read. This is not a pass.');
  });
});
