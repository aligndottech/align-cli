/**
 * Which written rules a change is judged against (rule-subject.ts, check-rules.ts).
 *
 * Test List:
 * 1. a rule that shares a name with the changed lines or a touched path is matched; one that shares none is not
 * 2. context lines of the diff do not count; changed lines and paths do
 * 3. an ADR's Context section does not count, its Decision section and title do; a rule with no Decision section counts whole
 * 4. words every ADR or change carries (Status, import, src) match nothing
 * 5. rarer shared terms rank first; ties go to the higher dense score, then the title
 * 6. pickRules: word matches up to the cap; the rest sharing two terms are overflow, one term weak
 * 8. the diff parser: a path with spaces stays whole, a deletion keeps its old path, `@@` outside a diff is not a hunk
 * 9. ruleBody: Decision Outcome not Decision Drivers, sub-headings kept, a fenced `#` line kept, an empty section falls back
 * 10. a tie on score, dense and title goes to the id
 * 7. pickRules: a similarity pick needs RULE_DENSE_FLOOR (0.20 in, 0.19 out), at most RULE_DENSE_EXTRAS, and never counts as overflow
 */
import { describe, expect, it } from 'vitest';
import { changedLines, diffSubject, matchRules, ruleBody, ruleStatement, touchedPaths } from '../lib/rule-subject.js';
import { pickRules, RULE_DENSE_EXTRAS, RULE_DENSE_FLOOR } from '../lib/check-rules.js';

const diff = (path: string, added: string[], context: string[] = []) => [
  `diff --git a/${path} b/${path}`,
  `--- a/${path}`,
  `+++ b/${path}`,
  '@@ -1,2 +1,3 @@',
  ...context.map(l => ` ${l}`),
  ...added.map(l => `+${l}`),
].join('\n');

const rule = (id: string, title: string, summary: string) => ({ id, title, summary });

describe('matchRules: shared names', () => {
  const controller = rule('a', 'No database access from controllers', 'Controllers never run a query on the pool.');
  const money = rule('b', 'Money is integer cents', 'Amounts are stored as integer cents.');

  it('a rule sharing a changed line name is matched, one sharing none is not', () => {
    const d = diff('src/orders/OrderController.ts', ["const { rows } = await pool.query('SELECT 1');"]);
    const m = matchRules(d, [controller, money]);
    expect(m.map(x => x.rule.id)).toEqual(['a']);
    expect(m[0]!.shared).toEqual(expect.arrayContaining(['controller', 'pool', 'query']));
  });

  it('a touched path alone matches', () => {
    const d = diff('src/web/UserController.ts', ['return 1;']);
    expect(matchRules(d, [controller, money]).map(x => x.rule.id)).toEqual(['a']);
  });

  it('context lines do not count', () => {
    const d = diff('src/a.ts', ['return 1;'], ['const total = amountCents;']);
    expect(matchRules(d, [money])).toEqual([]);
    const changed = diff('src/a.ts', ['const total = amountCents;']);
    expect(matchRules(changed, [money]).map(x => x.rule.id)).toEqual(['b']);
  });

  it("an ADR's Context section does not count; its Decision section and title do", () => {
    const adr = rule('c', '0007. Retries', '# 0007. Retries\n\n## Status\n\nAccepted\n\n## Context\n\nThe controller retried forever.\n\n## Decision\n\nOutbound calls retry three times.\n');
    expect(ruleStatement(adr.title, adr.summary)).not.toContain('controller');
    expect(matchRules(diff('src/x.ts', ['controller.go()']), [adr])).toEqual([]);
    expect(matchRules(diff('src/x.ts', ['retry(3)']), [adr]).map(x => x.rule.id)).toEqual(['c']);
  });

  it('a rule with no Decision section counts whole', () => {
    expect(ruleStatement('T', 'Use the shared logger everywhere.')).toBe('T\nUse the shared logger everywhere.');
  });

  it('words every ADR or change carries match nothing', () => {
    const adr = rule('d', 'Status page', '## Status\n\nAccepted\n\n## Decision\n\nImport from src only.');
    const subject = diffSubject(diff('src/index.ts', ["import { status } from './x.js';"]));
    for (const w of ['import', 'status', 'src', 'index', 'ts']) expect(subject.has(w)).toBe(false);
    expect(matchRules(diff('src/index.ts', ["import { status } from './x.js';"]), [adr])).toEqual([]);
  });
});

describe('matchRules: order', () => {
  it('a rarer shared term outranks a common one; a tie goes to the higher dense score, then the title', () => {
    const common = rule('1', 'Order ids', 'Every order has an id.');
    const alsoCommon = rule('2', 'Order totals', 'Every order has a total.');
    const rare = rule('3', 'Order events', 'Order events go on the bus.');
    const d = diff('src/a.ts', ['bus.send(order)']);
    expect(matchRules(d, [common, alsoCommon, rare]).map(x => x.rule.id)).toEqual(['3', '1', '2']);
    const dense = (r: { id: string }) => (r.id === '2' ? 0.5 : 0);
    expect(matchRules(d, [common, alsoCommon, rare], dense).map(x => x.rule.id)).toEqual(['3', '2', '1']);
  });
});

describe('matchRules: rarity, not count', () => {
  it('one rare shared term outranks one common shared term, whatever the titles say', () => {
    const a = rule('a', 'Alpha order', 'Orders have ids.');
    const b = rule('b', 'Beta order', 'Orders have totals.');
    const z = rule('z', 'Zulu bus', 'The bus carries events.');
    expect(matchRules(diff('src/a.ts', ['bus.send(order)']), [a, b, z]).map(x => x.rule.id)).toEqual(['z', 'a', 'b']);
  });
});

describe('pickRules: the cap and the similarity extras', () => {
  const many = Array.from({ length: 5 }, (_, i) => rule(`w${i}`, `Controller rule ${i}`, 'Controllers stay thin.'));
  const d = diff('src/OrderController.ts', ['return ok;']);

  it('word matches up to the cap; the rest sharing ONE term are weak, not overflow', () => {
    const p = pickRules(d, many, () => 0, 3);
    expect(p.picked.map(x => x.by)).toEqual(['words', 'words', 'words']);
    expect(p).toMatchObject({ overflow: 0, weak: 2 });
    expect(pickRules(d, many, () => 0, 5)).toMatchObject({ overflow: 0, weak: 0 });
  });

  it('the rest sharing two terms are overflow', () => {
    const strong = Array.from({ length: 5 }, (_, i) => rule(`p${i}`, `Controller rule ${i}`, 'Controllers never touch the pool.'));
    const dd = diff('src/OrderController.ts', ['pool.query(sql)']);
    expect(pickRules(dd, strong, () => 0, 3)).toMatchObject({ overflow: 2, weak: 0 });
  });

  it('a similarity pick needs the floor, is capped, and is never overflow', () => {
    const unrelated = [0.3, 0.25, RULE_DENSE_FLOOR, RULE_DENSE_FLOOR - 0.01].map((s, i) => ({ ...rule(`s${i}`, `Logging ${i}`, 'Use pino.'), s }));
    const p = pickRules(d, [...many.slice(0, 1), ...unrelated], (r) => (r as { s?: number }).s ?? 0, 15);
    expect(p.picked.filter(x => x.by === 'similarity').map(x => x.rule.id)).toEqual(['s0', 's1'].slice(0, RULE_DENSE_EXTRAS));
    expect(p.overflow).toBe(0);
    const onlyFloor = pickRules(d, [unrelated[2]!, unrelated[3]!], (r) => (r as { s: number }).s, 15);
    expect(onlyFloor.picked.map(x => x.rule.id)).toEqual(['s2']);
  });

  it('no room left under the cap means no similarity pick', () => {
    const p = pickRules(d, [...many, { ...rule('s', 'Logging', 'Use pino.') }], (r) => (r.id === 's' ? 0.9 : 0), 5);
    expect(p.picked.map(x => x.rule.id)).not.toContain('s');
  });
});

describe('the diff parser', () => {
  it('a path with spaces stays whole, and its headers are not changed lines', () => {
    const d = [
      'diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1 +1 @@', '+one()',
      'diff --git a/my file.ts b/my file.ts', '--- a/my file.ts', '+++ b/my file.ts', '@@ -1 +1 @@ class X', '-two()', '+three()',
    ].join('\n');
    expect(changedLines(d)).toEqual([
      { path: 'a.ts', where: '', sign: '+', text: 'one()' },
      { path: 'my file.ts', where: 'class X', sign: '-', text: 'two()' },
      { path: 'my file.ts', where: 'class X', sign: '+', text: 'three()' },
    ]);
    expect(touchedPaths(d)).toEqual(['a.ts', 'my file.ts']);
  });

  it('a deletion keeps its old path; a quoted path is unquoted', () => {
    const d = ['diff --git a/gone.ts b/gone.ts', 'deleted file mode 100644', '--- a/gone.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-bye()',
      'diff --git "a/q\\"x.ts" "b/q\\"x.ts"', '--- "a/q\\"x.ts"', '+++ "b/q\\"x.ts"', '@@ -1 +1 @@', '+hi()'].join('\n');
    expect(changedLines(d).map(l => l.path)).toEqual(['gone.ts', 'q"x.ts']);
  });

  it('a removed line that reads like a header inside a hunk is a changed line', () => {
    const d = ['diff --git a/a.md b/a.md', '--- a/a.md', '+++ b/a.md', '@@ -1,2 +1 @@', '--- a rule line', '++++ banner'].join('\n');
    expect(changedLines(d).map(l => `${l.sign}${l.text}`)).toEqual(['--- a rule line', '++++ banner']);
  });

  it('text that is not a diff has no changed lines, even with an @@ line in it', () => {
    expect(changedLines('@@ razor block @@\n- a bullet\n+ another')).toEqual([]);
  });
});

describe('ruleBody', () => {
  it('reads Decision Outcome, not Decision Drivers', () => {
    const madr = '# Use X\n\n## Context\n\nc\n\n## Decision Drivers\n\n* need speed\n\n## Considered Options\n\n* X\n\n## Decision Outcome\n\nChosen option: use X.\n\n## Links\n\nl';
    expect(ruleBody(madr)).toBe('Chosen option: use X.');
  });

  it('keeps sub-headings and a fenced # line inside the section, and stops at the next same-level heading', () => {
    const adr = '## Decision\n\nUse X.\n\n### Rationale\n\nfast\n\n```sh\n# install\nnpm i x\n```\n\nafter\n\n## Consequences\n\nnone';
    expect(ruleBody(adr)).toBe('Use X.\n\n### Rationale\n\nfast\n\n```sh\n# install\nnpm i x\n```\n\nafter');
  });

  it('an empty Decision section falls back to the whole body', () => {
    const adr = '## Decision\n## Consequences\nx';
    expect(ruleBody(adr)).toBe(adr);
  });
});

describe('matchRules: a full tie', () => {
  it('goes to the id, whatever order the rules arrive in', () => {
    const a = { id: 'a', title: 'Pool', summary: 'pool' };
    const b = { id: 'b', title: 'Pool', summary: 'pool' };
    const d = diff('src/x.ts', ['pool.end()']);
    expect(matchRules(d, [b, a]).map(m => m.rule.id)).toEqual(['a', 'b']);
    expect(matchRules(d, [a, b]).map(m => m.rule.id)).toEqual(['a', 'b']);
  });
});
