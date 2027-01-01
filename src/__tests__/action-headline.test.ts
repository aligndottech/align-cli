/** The GitHub action's job summary must not call an Ask or a Not checked reply "no conflicts". */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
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
  it('says Not checked when nothing was judged', () => {
    const out = headline(JSON.stringify({ status: 'aligned', adjudicated: false, message: 'Guidance is never judged.' }));
    expect(out).toBe('Not checked: Guidance is never judged.');
  });
  it('says Ask, and still not a pass, for a non-verdict that carries a rule to ask about', () => {
    const out = headline(JSON.stringify({ status: 'unknown', possible_clash: [{ decision_id: 'r-1' }] }));
    expect(out).toContain('Ask: a rule may be broken');
    expect(out).toContain('This is not a pass.');
    expect(out).not.toContain('does not fail the check');
  });
  it('keeps the line for a plain non-verdict', () => {
    expect(headline(JSON.stringify({ status: 'unknown' }))).toBe('Could not complete the check. This is not a pass.');
  });

  // An unreadable result must not become a clean line.
  it('does not claim a clean result it cannot read', () => {
    expect(headline('not json')).toBe('The result could not be read. This is not a pass.');
  });
});

/** The summary step of action.yml itself, run by bash, so the routing to headline.mjs is tested and not only the script. */
describe('action.yml job summary', () => {
  const dir = dirname(SCRIPT);
  const yml = readFileSync(join(dir, 'action.yml'), 'utf8');
  const block = /case "\$STATUS" in[\s\S]*?\n +esac/.exec(yml)?.[0];
  if (!block) throw new Error('FATAL: action.yml has no summary case block');

  const summary = (status: string, result: object): string => spawnSync('bash', ['-c', block.replaceAll('${{ github.action_path }}', dir)], {
    encoding: 'utf8', env: { ...process.env, STATUS: status, OUT: JSON.stringify(result) },
  }).stdout.trim();

  it('says Ask in the headline of a non-verdict that carries a rule to ask about', () => {
    expect(summary('unknown', { status: 'unknown', possible_clash: [{ decision_id: 'r-1' }] })).toContain('Ask: a rule may be broken');
  });
  it('says Ask for an aligned one too, and keeps the conflict line', () => {
    expect(summary('aligned', { status: 'aligned', possible_clash: [{ decision_id: 'r-1' }] })).toContain('Ask: a rule may be broken');
    expect(summary('conflicting', { status: 'conflicting' })).toContain('Conflicts with one or more recorded decisions.');
  });
});
