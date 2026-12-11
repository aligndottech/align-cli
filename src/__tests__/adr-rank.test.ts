/**
 * `align adr` on a large repo: a short ranked list of architectural decisions, not every commit with a body.
 *
 * Test list:
 *  1. recall: every planted architectural decision is listed by default (the filter never drops one)
 *  2. the default list is capped and says how many more there are and how to see them
 *  3. routine changes (enum migration, route removal, upgrade, rename, index, translation, flag removal) are left out
 *  4. a routine change whose body weighs an alternative or a trade-off stays (two examples)
 *  5. repeats collapse: a cherry-pick, a squash next to its original, a subject committed twice
 *  6. two different changes with similar subjects are not merged
 *  7. --all returns the full set, routine ones included and marked, with no "more" line
 *  8. every listed candidate carries a one-line reason
 *  9. a commit whose revert is in the history is not listed
 * 10. ranking is deterministic: the same rows in another order give the same list
 * 11. output is grouped by area
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { revertsIn, runAdr } from '../commands/adr.js';
import { rankAdrCandidates, revertedSubjects } from '../lib/adr-rank.js';
import { buildAdrHistoryRepo, GENUINE, importedRows } from './helpers/adr-history-fixture.js';

type Row = Awaited<ReturnType<typeof importedRows>>[number];
let repo: string;
let rows: Row[];
let commitCount: number;

beforeAll(async () => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'align-adr-rank-'));
  commitCount = buildAdrHistoryRepo(repo);
  rows = await importedRows(repo);
}, 60_000);
afterAll(() => { fs.rmSync(repo, { recursive: true, force: true }); });

async function listing(o: { all?: boolean; reverted?: ReadonlySet<string>; input?: Row[] } = {}): Promise<string[]> {
  const out: string[] = [];
  await runAdr((o.input ?? rows) as never, repo, { interactive: false, write: false, today: '2026-12-11', ask: async () => 'n', out: (l) => out.push(l), all: o.all, reverted: o.reverted });
  return out;
}
const titlesOf = (out: string[]) => out.filter((l) => l.startsWith('  - ')).map((l) => l.slice(4).replace(/\s{2}\(https?:\/\/\S+\)$/, ''));

const ROUTINE = [/status column to enum/i, /\/export route/i, /^use guzzle/i, /^rename /i, /add index on/i, /translations for/i, /feature flag/i];

describe('the fixture looks like the report', () => {
  it('a few hundred commits, and the importer keeps most of them', () => {
    expect(commitCount).toBeGreaterThanOrEqual(280);
    expect(rows.length).toBeGreaterThanOrEqual(240);
  });
});

describe('align adr on a large history', () => {
  it('lists every planted architectural decision by default (recall)', async () => {
    const titles = titlesOf(await listing());
    for (const g of GENUINE) expect(titles, g.subject).toContain(g.subject.slice(0, 80));
  });

  it('says how many routine changes it left out and how to see them', async () => {
    const out = (await listing()).join('\n');
    expect(out).toMatch(/210 routine changes left out\. Run `align adr --all` to list every one\./);
  });

  it('caps the default list at 20 and says how many more and how to see them', async () => {
    const many = Array.from({ length: 23 }, (_, i) => ({
      title: `Adopt option ${String.fromCharCode(97 + i)} for module ${i}`, platform: 'git', source_url: `https://github.com/o/r/commit/e${i}`,
      created_at: '2026-10-01T00:00:00Z', summary: `Adopt option ${String.fromCharCode(97 + i)} for module ${i}\n\nWe chose it over the old one because it is faster.\n\nAuthor: Dev\n\nDate: 2026-10-01T00:00:00Z`,
    }));
    const out = await listing({ input: many as never });
    expect(titlesOf(out)).toHaveLength(20);
    expect(out.join('\n')).toMatch(/^3 more\. Run `align adr --all` to list every one\.$/m);
    expect(titlesOf(await listing({ input: many as never, all: true }))).toHaveLength(23);
  });

  it('leaves out routine changes that state no alternative or trade-off', async () => {
    const titles = titlesOf(await listing());
    for (const re of ROUTINE) expect(titles.filter((t) => re.test(t)), String(re)).toEqual([]);
  });

  it('collapses repeats: one line per decision, however many commits carry it', async () => {
    const titles = titlesOf(await listing({ all: true }));
    const key = (t: string) => t.toLowerCase().replace(/\s*\(#\d+\)$/, '').replace(/\.$/, '');
    const keys = titles.map(key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(titles.filter((t) => /RabbitMQ/.test(t))).toHaveLength(1);
  });

  it('--all returns the full set, routine ones included, and no "more" line', async () => {
    const out = await listing({ all: true });
    const titles = titlesOf(out);
    // 210 routine + 10 genuine distinct changes; every repeat folded into one of them.
    expect(titles).toHaveLength(220);
    for (const re of ROUTINE) expect(titles.some((t) => re.test(t)), String(re)).toBe(true);
    expect(out.join('\n')).not.toMatch(/more, run/);
  });

  it('at a terminal, says what it left out before the first question', async () => {
    const out: string[] = [];
    await runAdr(rows as never, repo, { interactive: true, write: true, today: '2026-12-11', ask: async () => 'q', out: (l) => out.push(l) });
    const firstQuestion = out.findIndex((l) => /^\n\[1\/\d+\]/.test(l));
    const leftOut = out.findIndex((l) => /routine changes left out\. Run `align adr --all`/.test(l));
    expect(leftOut).toBeGreaterThanOrEqual(0);
    expect(leftOut).toBeLessThan(firstQuestion);
  });

  it('gives every listed candidate a one-line reason', async () => {
    const out = await listing();
    out.forEach((l, i) => { if (l.startsWith('  - ')) expect(out[i + 1]).toMatch(/^ {6}why: \S/); });
  });

  it('does not list a commit whose revert is in the history', async () => {
    const all = titlesOf(await listing({ all: true }));
    const target = all.find((t) => /status column to enum/.test(t))!;
    const after = titlesOf(await listing({ all: true, reverted: new Set([target]) }));
    expect(after).not.toContain(target);
    expect(after).toHaveLength(all.length - 1);
  });

  it('reads the reverted subjects from the repo history, and lists the full set less those', async () => {
    const reverted = await revertsIn(repo);
    expect(reverted.size).toBe(7);
    const out = await listing({ all: true, reverted });
    expect(titlesOf(out)).toHaveLength(220 - 7);
    expect(out[0]).toMatch(/8 reverted commits left out/);
  });

  it('gives the same list whatever order the rows arrive in', async () => {
    const reversed = [...rows].reverse();
    expect(await listing({ input: reversed })).toEqual(await listing());
  });

  it('groups the list by area', async () => {
    const out = await listing();
    const headers = out.filter((l) => /^\S/.test(l) && !/decision|more, run|Run `align adr/.test(l));
    expect(headers.length).toBeGreaterThanOrEqual(2);
    expect(new Set(headers).size).toBe(headers.length);
  });
});

const commit = (subject: string, body: string, files: string[], sha: string, date = '2026-10-01T00:00:00Z') => ({
  title: subject.slice(0, 80), platform: 'git', created_at: date, source_url: `https://github.com/o/r/commit/${sha}`,
  summary: `${subject}\n\n${body}\n\nAuthor: Dev\n\nDate: ${date}\n\nFiles changed:\n${files.join('\n')}`,
});

describe('rankAdrCandidates rules', () => {
  const root = () => fs.mkdtempSync(path.join(os.tmpdir(), 'align-adr-rules-'));

  it('keeps a routine change whose body weighs an alternative or a trade-off', () => {
    const r = rankAdrCandidates([
      commit('Migrate order status column to enum', 'We considered a lookup table but chose a native enum because the set of values is closed.', ['migrations/V1.php'], 'a1'),
      commit('Remove the /orders/export route, it is no longer used', 'The trade-off is that old bookmarks 404, which we accept because nothing calls it.', ['src/Orders/ExportController.php'], 'a2'),
      commit('Migrate invoice status column to enum', 'Use a native enum because the varchar column accepted values the code never handles.', ['migrations/V2.php'], 'a3'),
      // Routine by its files alone: every file is a migration.
      commit('feat: backfill order totals', 'Because the reports read the column and it was empty for old orders.', ['migrations/V3.php'], 'a4'),
    ], root(), {});
    expect(r.listed.map((c) => c.title).sort()).toEqual(['Migrate order status column to enum', 'Remove the /orders/export route, it is no longer used']);
    expect(r.routineLeftOut).toBe(2);
  });

  it('merges a squash and its original, and a subject that differs only by prefix, case or full stop', () => {
    const body = 'We decided to queue sends rather than send inline, so that a slow provider cannot block requests.';
    const r = rankAdrCandidates([
      commit('Queue notification sends', body, ['src/Notifications/Sender.php'], 'b1'),
      commit('Queue notification sends (#42)', body, ['src/Notifications/Sender.php'], 'b2'),
      commit('feat: queue notification sends.', body, ['src/Notifications/Sender.php'], 'b3'),
      commit('OPS-12: Queue notification sends', body, ['src/Notifications/Sender.php'], 'b4'),
      commit('[backend] Queue notification sends', body, ['src/Notifications/Sender.php'], 'b5'),
    ], root(), {});
    expect(r.listed).toHaveLength(1);
    expect(r.repeatsMerged).toBe(4);
  });

  it('merges a squash that touches more files than the original it repeats', () => {
    const body = 'We decided to queue sends rather than send inline, so that a slow provider cannot block requests.';
    const r = rankAdrCandidates([
      commit('Queue notification sends', body, ['src/Notifications/Sender.php'], 'b6'),
      commit('Queue notification sends (#42)', body, ['src/Notifications/Sender.php', 'src/Notifications/Queue.php'], 'b7'),
    ], root(), {});
    expect(r.listed).toHaveLength(1);
  });

  it('lists the newer of two equally weighted decisions first', () => {
    const body = 'We decided to queue sends rather than send inline, so that a slow provider cannot block requests.';
    const r = rankAdrCandidates([
      commit('Queue campaign sends', body, ['src/Campaigns/Sender.php'], 'a20', '2026-09-01T00:00:00Z'),
      commit('Queue webinar sends', body, ['src/Webinars/Sender.php'], 'z20', '2026-10-01T00:00:00Z'),
    ], root(), {});
    expect(r.listed.map((c) => c.title)).toEqual(['Queue webinar sends', 'Queue campaign sends']);
  });

  it('leaves out each routine class by its subject alone, and the folder-shaped ones by their files alone', () => {
    const r = rankAdrCandidates([
      commit('Use guzzle 7.9 in the webhook client', 'Because 7.8 is end of life and gets no fixes.', ['composer.json', 'src/Webhook/Client.php'], 'r1'),
      commit('feat: add Polish translations for the signup form', 'Because the form is shown to Polish accounts too.', ['templates/signup.html.twig'], 'r2'),
      commit('Apply code style fixes, the build must stay green', 'Because the style check blocks every merge.', ['src/Orders/Order.php'], 'r3'),
      commit('feat: pin the http client', 'Because the older release is end of life and gets no fixes.', ['composer.json', 'composer.lock'], 'r4'),
      commit('feat: localise the signup form', 'Because the form is shown to accounts in other countries.', ['translations/signup.cs.yaml'], 'r5'),
      // A version in the subject with only a lockfile changed beside code is still an upgrade.
      commit('Use mailer 3.2 in the newsletter sender', 'Because 3.1 is end of life and gets no fixes.', ['composer.lock', 'src/Newsletter/Sender.php'], 'r6'),
    ], root(), {});
    expect(r.listed.map((c) => c.title)).toEqual([]);
    expect(r.routineLeftOut).toBe(6);
  });

  it('keeps a structural change that also has a routine shape', () => {
    const cause = 'Because the old shape kept leaking into every caller of the module.';
    const subjects = [
      'feat: introduce a translation layer between legacy billing and the orders service',
      'feat: change the wire format to protobuf',
      'feat: rename the Order aggregate to Booking and extract a bounded context',
      'feat: remove the legacy REST endpoints, services now use the event bus',
      'feat: use a 2.0 retry multiplier for the queue consumer',
      'feat: replace ad-hoc scripts with a migration framework',
    ];
    const r = rankAdrCandidates(subjects.map((t, i) => commit(t, cause, [`src/M${i}/x.php`], `s${i}`)), root(), {});
    expect(r.listed.map((c) => c.title).sort()).toEqual(subjects.map((t) => t.slice(0, 80)).sort());
    expect(r.routineLeftOut).toBe(0);
  });

  it('merges two rows with the same subject when neither lists its files', () => {
    const body = 'We decided to queue sends rather than send inline, so that a slow provider cannot block requests.';
    const bare = (subject: string, sha: string) => ({ ...commit(subject, body, [], sha), summary: `${subject}\n\n${body}\n\nAuthor: Dev\n\nDate: 2026-10-01T00:00:00Z` });
    const r = rankAdrCandidates([bare('Queue notification sends', 'k1'), bare('Queue notification sends (#42)', 'k2')], root(), {});
    expect(r.listed).toHaveLength(1);
  });

  it('keeps one subject committed in two modules as two decisions', () => {
    const body = 'We decided on an outbox rather than retrying inline, so a retry can never run twice.';
    const r = rankAdrCandidates([
      commit('feat(billing): introduce an outbox for events', body, ['src/Billing/Outbox.php'], 'm1'),
      commit('feat(orders): introduce an outbox for events', body, ['src/Orders/Outbox.php'], 'm2'),
    ], root(), {});
    expect(r.listed).toHaveLength(2);
  });

  it('does not propose a repeat of a commit an existing ADR already links to', () => {
    const dir = root();
    fs.mkdirSync(path.join(dir, 'docs/adr'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docs/adr/0001-queue-sends.md'), '# 1. Queue sends\n\nDecided in https://github.com/o/r/commit/w1\n');
    const body = 'We decided to queue sends rather than send inline, so that a slow provider cannot block requests.';
    const r = rankAdrCandidates([
      commit('Queue notification sends', body, ['src/Notifications/Sender.php'], 'w1'),
      commit('Queue notification sends (#42)', body, ['src/Notifications/Sender.php', 'src/Notifications/Queue.php'], 'w2'),
      commit('Queue webinar reminders', body, ['src/Webinars/Reminder.php'], 'w3'),
    ], dir, {});
    expect(r.listed.map((c) => c.title)).toEqual(['Queue webinar reminders']);
    expect(r.coveredByAdr).toBe(1);
  });

  it('merges a near-identical subject touching the same files, and not one that shares the files but not the words', () => {
    const body = 'We picked Redis over database sessions because web nodes scale out.';
    const files = ['config/framework.yaml', 'src/Security/Sessions.php'];
    const near = rankAdrCandidates([
      commit('Move session storage from files to Redis', body, files, 'n1'),
      commit('Move the session storage from files to Redis', body, files, 'n2'),
    ], root(), {});
    expect(near.listed).toHaveLength(1);
    const apart = rankAdrCandidates([
      commit('Queue notification sends for campaigns', body, files, 'n3'),
      commit('Queue notification sends for webinars', body, files, 'n4'),
    ], root(), {});
    expect(apart.listed).toHaveLength(2);
  });

  it('does not merge two different changes with similar subjects', () => {
    const body = 'We decided to queue sends rather than send inline, so that a slow provider cannot block requests.';
    const r = rankAdrCandidates([
      commit('Queue notification sends for campaigns', body, ['src/Campaigns/Sender.php'], 'c1'),
      commit('Queue notification sends for webinars', body, ['src/Webinars/Sender.php'], 'c2'),
    ], root(), {});
    expect(r.listed).toHaveLength(2);
  });

  it('ranks a stated alternative above a bare cause, and a cross-area change with a new dependency above a local one', () => {
    const r = rankAdrCandidates([
      commit('feat: cache the contact list', 'Because the list was slow on large accounts.', ['src/Contacts/List.php'], 'd1'),
      commit('feat: cache segment counts', 'We chose Redis over an in-process cache because web nodes scale out.', ['src/Segments/Count.php'], 'd2'),
      commit('feat: cache report totals', 'We chose Redis over an in-process cache because web nodes scale out.', ['composer.json', 'src/Reports/Totals.php', 'src/Shared/Cache.php', 'config/cache.yaml'], 'd3'),
    ], root(), {});
    expect(r.listed.map((c) => c.title)).toEqual(['feat: cache report totals', 'feat: cache segment counts', 'feat: cache the contact list']);
    expect(r.listed[0]!.why.join('; ')).toMatch(/alternative/);
    expect(r.listed[0]!.why.join('; ')).toMatch(/composer\.json/);
  });

  // Each signal on its own: two commits alike except for it, the one without it linked so it would sort first on a tie.
  const pairs: Array<[string, ReturnType<typeof commit>, ReturnType<typeof commit>, RegExp]> = [
    ['an alternative', commit('feat: b cache', 'We chose Redis over memcached because it is already deployed.', ['src/A/x.php'], 'z1'), commit('feat: a cache', 'Because it is already deployed and we need it.', ['src/A/x.php'], 'a2'), /alternative/],
    ['a cause', commit('Always tidy b', 'Because the old output confused readers of the page.', ['src/A/x.php'], 'z3'), commit('Always tidy a', 'The old output confused readers of the page for a while.', ['src/A/x.php'], 'a4'), /cause/],
    ['an architectural subject', commit('feat: b introduce a queue', 'We decided on it for throughput reasons overall.', ['src/A/x.php'], 'z5'), commit('feat: a add a counter', 'We decided on it for throughput reasons overall.', ['src/A/x.php'], 'a6'), /architectural/],
    ['a dependency manifest', commit('feat: b counter', 'We decided on it for throughput reasons overall.', ['src/A/x.php', 'package.json'], 'z7'), commit('feat: a counter', 'We decided on it for throughput reasons overall.', ['src/A/x.php'], 'a8'), /package\.json/],
    ['three areas', commit('feat: b counter', 'We decided on it for throughput reasons overall.', ['src/A/x.php', 'src/B/x.php', 'src/C/x.php'], 'z9'), commit('feat: a counter', 'We decided on it for throughput reasons overall.', ['src/A/x.php', 'src/A/y.php', 'src/A/z.php'], 'a10'), /3 areas/],
    ['two areas', commit('feat: b counter', 'We decided on it for throughput reasons overall.', ['src/A/x.php', 'src/B/x.php'], 'z11'), commit('feat: a counter', 'We decided on it for throughput reasons overall.', ['src/A/x.php', 'src/A/y.php'], 'a12'), /2 areas/],
    ['a large change', commit('feat: b counter', 'We decided on it for throughput reasons overall.', Array.from({ length: 8 }, (_, i) => `src/A/f${i}.php`), 'z13'), commit('feat: a counter', 'We decided on it for throughput reasons overall.', Array.from({ length: 7 }, (_, i) => `src/A/f${i}.php`), 'a14'), /8 files/],
  ];
  for (const [signal, withIt, without, label] of pairs) {
    it(`ranks a commit with ${signal} above the same commit without it`, () => {
      const r = rankAdrCandidates([without, withIt], root(), { all: true });
      expect(r.listed.map((c) => c.sourceUrl)).toEqual([withIt.source_url, without.source_url]);
      expect(r.listed[0]!.why.join('; ')).toMatch(label);
    });
  }

  it('files a change under the code it touches, not under its config or docs', () => {
    const r = rankAdrCandidates([commit('Adopt a bus', 'We chose it over polling because it scales.', ['config/a.yaml', 'docs/b.md', 'src/Orders/c.php'], 'q1')], root(), {});
    expect(r.listed[0]!.area).toBe('src/Orders');
  });

  it('applies the routine filter to commits only: a chat or ticket decision is never routine by its subject', () => {
    const r = rankAdrCandidates([{ title: 'Remove the legacy export route', platform: 'slack', summary: 'We agreed to remove it.', source_url: 'https://github.com/o/r/issues/9' }], root(), {});
    expect(r.listed).toHaveLength(1);
  });
});

describe('revertedSubjects', () => {
  it('reads the subject a revert commit names, and nothing from other commits', () => {
    expect([...revertedSubjects(['Revert "Adopt X as the bus"', 'Adopt Y', 'Revert "Revert "Use Z""'])]).toEqual(['Adopt X as the bus', 'Revert "Use Z"']);
  });

  it('treats a revert of a revert as landing the change again, and allows a squash suffix', () => {
    const got = revertedSubjects(['Revert "Use protobuf"', 'Revert "Revert "Use protobuf""', 'Revert "Adopt a bus" (#77)']);
    expect(got.has('Use protobuf')).toBe(false);
    expect(got.has('Adopt a bus')).toBe(true);
  });
});
