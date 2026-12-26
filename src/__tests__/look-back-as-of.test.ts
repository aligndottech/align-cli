/**
 * `align look-back`: a merged PR is judged only against decisions that existed when it merged.
 * A decision from later reaching the judge is a false accusation, so every way one could is pinned here.
 */
import { describe, expect, it } from 'vitest';
import { decisionsAsOf, type PastDecision, type PastPr, undatedCount } from '../lib/look-back/as-of-decisions.js';

const pr = (number: number, mergedAt: string, commitShas: string[] = []): PastPr => ({
  number, title: `PR ${number}`, url: `https://github.com/acme/shop/pull/${number}`, mergedAt, commitShas,
});
const decision = (id: string, decidedAt: string | null, over: Partial<PastDecision> = {}): PastDecision => ({
  id, title: `Decision ${id}`, summary: `Summary ${id}`, sourceUrl: `https://acme.atlassian.net/browse/A-${id}`,
  platform: 'jira', repo: null, decidedAt, deciderKind: 'human', ratifiedAt: null, ...over,
});
const sha = (c: string) => c.repeat(40);

const TARGET = pr(10, '2026-03-10T12:00:00Z');

function idsFor(decisions: PastDecision[], over: Partial<Parameters<typeof decisionsAsOf>[1]> = {}, target = TARGET) {
  return decisionsAsOf(target, { decisions, prs: [target], supersessions: [], landed: new Map(), ...over }).map((d) => d.id);
}

describe('only decisions dated before the merge', () => {
  it('keeps an earlier decision and drops a later one', () => {
    expect(idsFor([decision('1', '2026-03-10T11:59:59Z'), decision('2', '2026-03-10T12:00:01Z')])).toEqual(['1']);
  });

  it('drops a decision made at the very instant of the merge', () => {
    expect(idsFor([decision('1', '2026-03-10T12:00:00Z')])).toEqual([]);
  });

  it('drops a decision with no date: the import time is not a stand-in', () => {
    expect(idsFor([decision('1', null)])).toEqual([]);
  });

  it('drops a date it cannot read', () => {
    expect(idsFor([decision('1', 'last spring')])).toEqual([]);
  });

  it('drops a date-only decision from the merge day, and keeps one from the day before', () => {
    // Stored as midnight UTC, so the time of day is unknown: it may have been decided after the merge.
    expect(idsFor([decision('1', '2026-03-10T00:00:00.000Z'), decision('2', '2026-03-09T00:00:00.000Z')])).toEqual(['2']);
  });

  it('compares instants, not strings, across offsets', () => {
    // 13:00+02:00 is 11:00Z, before the 12:00Z merge. 11:30-02:00 is 13:30Z, after it.
    expect(idsFor([decision('1', '2026-03-10T13:00:00+02:00'), decision('2', '2026-03-10T11:30:00-02:00')])).toEqual(['1']);
  });
});

describe('a decision taken from a pull request is dated when it merged, not when it was opened', () => {
  const fromPr = (n: number) => decision(`pr${n}`, '2026-01-01T09:00:00Z', {
    sourceUrl: `https://github.com/acme/shop/pull/${n}`, platform: 'github', repo: 'github.com/acme/shop',
  });

  it('drops the PR opened before and merged after', () => {
    const later = pr(20, '2026-04-01T00:00:01Z');
    expect(idsFor([fromPr(20)], { prs: [TARGET, later] })).toEqual([]);
  });

  it('keeps the PR that had merged by then', () => {
    const earlier = pr(5, '2026-02-01T00:00:01Z');
    expect(idsFor([fromPr(5)], { prs: [TARGET, earlier] })).toEqual(['pr5']);
  });

  it('never judges a PR against its own description, whatever the URL case or fragment', () => {
    const own = decision('own', '2026-01-01T09:00:00Z', { sourceUrl: 'https://github.com/Acme/Shop/pull/10#discussion_r1', platform: 'github' });
    expect(idsFor([own])).toEqual([]);
  });

  it('uses the looked-up merge date for a PR outside the list', () => {
    const merged = new Map([['https://github.com/acme/shop/pull/2', '2026-01-15T10:00:00Z']]);
    expect(idsFor([fromPr(2)], { landed: merged })).toEqual(['pr2']);
  });

  it('drops a PR that never merged, or whose merge date is unknown', () => {
    const merged = new Map([['https://github.com/acme/shop/pull/3', null]]);
    expect(idsFor([fromPr(3), fromPr(4)], { landed: merged })).toEqual([]);
  });

  it('dates a commit by the merge of the PR that carried it', () => {
    const commit = (id: string, s: string) => decision(id, '2026-01-01T09:00:00Z', {
      sourceUrl: `https://github.com/acme/shop/commit/${s}`, platform: 'git',
    });
    const later = pr(30, '2026-05-01T08:00:00Z', [sha('a')]);
    const earlier = pr(6, '2026-02-02T08:00:00Z', [sha('b')]);
    const own = pr(10, TARGET.mergedAt, [sha('c')]);
    const got = idsFor([commit('later', sha('a')), commit('earlier', sha('b')), commit('own', sha('c'))], { prs: [own, later, earlier] }, own);
    expect(got).toEqual(['earlier']);
  });

  it('dates a commit outside the listed PRs by when it reached the default branch, not when it was written', () => {
    // A rebase merge rewrites the sha, so the commit is in no PR's list.
    const c = decision('c', '2026-01-01T09:00:00Z', { sourceUrl: `https://github.com/acme/shop/commit/${sha('d')}`, platform: 'git' });
    expect(idsFor([c], { landed: new Map([[`commit:${sha('d')}`, '2026-04-01T00:00:00Z']]) })).toEqual([]);
    expect(idsFor([c], { landed: new Map([[`commit:${sha('d')}`, '2026-02-01T00:00:00Z']]) })).toEqual(['c']);
  });

  it('drops a commit that cannot be shown to be on the default branch', () => {
    const c = decision('c', '2026-01-01T09:00:00Z', { sourceUrl: `git://commit/${sha('e')}`, platform: 'git' });
    expect(idsFor([c])).toEqual([]);
  });

  it('dates a repo document by when its file reached the default branch', () => {
    const url = 'https://github.com/acme/shop/blob/main/docs/adr/7.md';
    const adr = decision('adr', '2026-03-01T00:00:01Z', { sourceUrl: url, platform: 'docs' });
    expect(idsFor([adr], { landed: new Map([[`doc:${url}`, '2026-03-20T00:00:00Z']]) })).toEqual([]);
    expect(idsFor([adr], { landed: new Map([[`doc:${url}`, '2026-03-02T00:00:00Z']]) })).toEqual(['adr']);
    expect(idsFor([adr])).toEqual([]);
  });

  it('drops one section of a document: when the file arrived says nothing about when the section was added', () => {
    const url = 'https://github.com/acme/shop/blob/main/DECISIONS.md';
    const entry = decision('entry', '2026-01-01T00:00:01Z', { sourceUrl: `${url}#queues`, platform: 'docs' });
    expect(idsFor([entry], { landed: new Map([[`doc:${url}`, '2025-01-01T00:00:00Z']]) })).toEqual([]);
  });

  it.each([
    ['a document of a repo with no remote', 'git://blob/scope/main/docs/adr/7.md', 'docs'],
    ['a document on another host', 'https://gitlab.com/acme/shop/-/blob/main/docs/adr/7.md', 'docs'],
    ['a merge request', 'https://gitlab.com/acme/shop/-/merge_requests/4', 'gitlab'],
    ['a pull request on another host', 'https://git.example.com/acme/shop/pull/4', 'github'],
    ['a commit with a short name', 'https://github.com/acme/shop/commit/abc1234', 'git'],
    ['a document with no link', null, 'docs'],
  ])('drops %s: its written date is not the day it reached the default branch', (_name, sourceUrl, platform) => {
    const d = decision('d', '2026-01-01T00:00:01Z', { sourceUrl, platform });
    expect(idsFor([d])).toEqual([]);
    expect(undatedCount({ decisions: [d, decision('1', '2026-01-01T09:00:00Z')], prs: [TARGET], supersessions: [], landed: new Map() })).toBe(1);
  });

  it('dates a GitHub issue by its own date: it was never on a branch', () => {
    expect(idsFor([decision('i', '2026-01-01T09:00:00Z', { sourceUrl: 'https://github.com/acme/shop/issues/4', platform: 'github' })])).toEqual(['i']);
  });

  it('reports the date it used', () => {
    const earlier = pr(5, '2026-02-01T00:00:01Z');
    const [d] = decisionsAsOf(TARGET, { decisions: [fromPr(5)], prs: [TARGET, earlier], supersessions: [], landed: new Map() });
    expect(d!.at).toBe('2026-02-01T00:00:01Z');
  });
});

describe('a decision as it stood at the merge', () => {
  const old = decision('old', '2026-01-01T09:00:00Z');
  const link = [{ sourceId: 'new', targetId: 'old' }];

  it('drops one already replaced', () => {
    expect(idsFor([old, decision('new', '2026-02-01T09:00:00Z')], { supersessions: link })).toEqual(['new']);
  });

  it('keeps one replaced only afterwards', () => {
    expect(idsFor([old, decision('new', '2026-06-01T09:00:00Z')], { supersessions: link })).toEqual(['old']);
  });

  it('dates a replacement that is not itself a candidate, such as one from another repo', () => {
    const far = decision('new', '2026-06-01T09:00:00Z');
    expect(idsFor([old], { supersessions: link, superseders: [far] })).toEqual(['old']);
    expect(idsFor([old], { supersessions: link, superseders: [decision('new', '2026-02-01T09:00:00Z')] })).toEqual([]);
  });

  it('ignores a link from a decision that is not there', () => {
    expect(idsFor([old], { supersessions: link })).toEqual(['old']);
  });

  it('drops one replaced by a PR whose merge could not be read', () => {
    const by = decision('new', '2026-02-01T09:00:00Z', { sourceUrl: 'https://github.com/acme/other/pull/3', platform: 'github' });
    expect(idsFor([old, by], { supersessions: link })).toEqual([]);
  });

  it('drops one replaced by a commit that may have reached the default branch before the merge', () => {
    // Known to be there by April, written in February: nobody can say which side of the March merge it was on.
    const by = decision('new', '2026-02-01T09:00:00Z', { sourceUrl: `https://github.com/acme/shop/commit/${sha('d')}`, platform: 'git' });
    const landed = new Map([[`commit:${sha('d')}`, '2026-04-01T00:00:00Z']]);
    expect(idsFor([old, by], { supersessions: link, landed })).toEqual([]);
    const after = { ...by, decidedAt: '2026-03-20T09:00:00Z' };
    expect(idsFor([old, after], { supersessions: link, landed })).toEqual(['old']);
  });

  it('drops one replaced some time on the day of the merge', () => {
    expect(idsFor([old, decision('new', '2026-03-10')], { supersessions: link })).toEqual([]);
    expect(idsFor([old, decision('new', '2026-03-11')], { supersessions: link })).toEqual(['old']);
  });

  it('drops one replaced on an unknown date', () => {
    expect(idsFor([old, decision('new', null)], { supersessions: link })).toEqual([]);
  });

  it('is not replaced by a proposal that never merged', () => {
    const proposal = decision('new', '2026-02-01T09:00:00Z', { sourceUrl: 'https://github.com/acme/shop/pull/3', platform: 'github' });
    const got = idsFor([old, proposal], { supersessions: link, landed: new Map([['https://github.com/acme/shop/pull/3', null]]) });
    expect(got).toEqual(['old']);
  });

  it('keeps one an agent made only if a person ratified it', () => {
    const claim = decision('1', '2026-01-01T09:00:00Z', { deciderKind: 'agent' });
    const ratified = decision('2', '2026-01-01T09:00:00Z', { deciderKind: 'agent', ratifiedAt: '2026-01-02T09:00:00Z' });
    expect(idsFor([claim, ratified])).toEqual(['2']);
  });

  it('counts an agent claim from its ratification, not from when the agent said it', () => {
    const claim = (ratifiedAt: string) => decision('c', '2026-01-05T09:00:00Z', { deciderKind: 'agent', ratifiedAt });
    expect(idsFor([claim('2026-04-10T09:00:00Z')])).toEqual([]);
    const [kept] = decisionsAsOf(TARGET, { decisions: [claim('2026-02-10T09:00:00Z')], prs: [TARGET], supersessions: [], landed: new Map() });
    expect(kept!.at).toBe('2026-02-10T09:00:00Z');
  });

  it('counts what a person decided from its own date, even if it was marked as ratified later', () => {
    expect(idsFor([decision('h', '2026-01-05T09:00:00Z', { ratifiedAt: '2026-04-10T09:00:00Z' })])).toEqual(['h']);
  });

  it('drops a draft document', () => {
    const url = 'https://github.com/acme/shop/blob/main/docs/adr/7.md';
    const doc = (summary: string) => decision('1', '2026-01-01T09:00:00Z', { platform: 'docs', sourceUrl: url, summary });
    const landed = new Map([[`doc:${url}`, '2026-01-02T00:00:00Z']]);
    expect(idsFor([doc('Status: Draft\n\nUse queues.')], { landed })).toEqual([]);
    expect(idsFor([doc('Status: Accepted\n\nUse queues.')], { landed })).toEqual(['1']);
  });

  it('counts a decision imported twice once', () => {
    const a = decision('1', '2026-01-01T09:00:00Z', { title: 'Use Postgres', summary: 'Use Postgres only.' });
    const b = decision('2', '2026-02-01T09:00:00Z', { title: 'Use  Postgres', summary: 'use postgres only.' });
    expect(idsFor([b, a])).toEqual(['1']);
  });
});
