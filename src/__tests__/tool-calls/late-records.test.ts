import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dropAll, dropUnsendable, hasLate, keepLate, lateSignIn, sendLate } from '../../lib/tool-calls/late-records.js';

const to = { gatewayUrl: 'https://gw.test', token: 'tok-secret' };
const request = (id: string) => ({ app: 'an-app', session_id: 's', tool_use_id: id, tool_name: 'save_issue', tool_input: { title: 'MARKER' }, server: { name: 'linear' } });
const DAY = 86_400_000;
let dir: string;
let signIn: string;
/** The sign-in is still saved. A test that signs out changes it. */
let signedIn: boolean;
const wanted = (): boolean => signedIn;
let clock: number;
beforeEach(() => {
  signedIn = true;
  clock = Date.now() - 1_000;
  dir = path.join(mkdtempSync(path.join(os.tmpdir(), 'align-late-')), 'x');
  signIn = path.join(dir, 'a'.repeat(16));
});
/** A millisecond apart, so the order is known. */
const keep = (id: string, at = new Date(clock++), who = signIn) => keepLate(who, request(id), at, wanted);
const files = () => readdirSync(dir).sort();
const idsIn = (d: string) => readdirSync(d).sort().map((f) => (JSON.parse(readFileSync(path.join(d, f), 'utf8')) as { tool_use_id: string }).tool_use_id);
const replying = (...statuses: number[]) => {
  let i = 0;
  return vi.fn(async () => new Response('{}', { status: statuses[Math.min(i++, statuses.length - 1)]! })) as unknown as typeof fetch;
};
const sentIds = (f: typeof fetch) => vi.mocked(f).mock.calls.map(([, init]) => (JSON.parse(String(init!.body)) as { tool_use_id: string }).tool_use_id);

describe('calls Align missed', () => {
  it('keeps the tool and the time, and never the arguments', () => {
    keep('1', new Date('2026-12-24T10:00:00Z'));
    const text = readFileSync(path.join(dir, files()[0]!), 'utf8');
    expect(JSON.parse(text)).toEqual({ app: 'an-app', session_id: 's', tool_use_id: '1', tool_name: 'save_issue', server: { name: 'linear' }, late: { called_at: '2026-12-24T10:00:00.000Z' } });
    expect(text).not.toContain('MARKER');
  });
  it.skipIf(process.platform === 'win32')('is readable by this user only', () => {
    keep('1');
    expect(statSync(path.join(dir, files()[0]!)).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });
  it('stops growing, and one sign-in does not use up the room of another', () => {
    for (let i = 0; i < 300; i++) keep(`${i}`);
    expect(files()).toHaveLength(250);
    keep('other', new Date(), path.join(dir, 'b'.repeat(16)));
    expect(files()).toHaveLength(251);
  });
  it('sends each once, oldest first, then has none left', async () => {
    keep('1'); keep('2');
    const f = replying(200);
    expect(await sendLate(signIn, to, { wanted, fetch: f })).toBe(2);
    expect(sentIds(f)).toEqual(['1', '2']);
    expect(hasLate(signIn)).toBe(false);
    expect(await sendLate(signIn, to, { wanted, fetch: f })).toBe(0);
    expect(files()).toEqual([]);
  });
  it('two senders at once send each note once', async () => {
    for (let i = 0; i < 20; i++) keep(`${i}`);
    const f = replying(200);
    await Promise.all([sendLate(signIn, to, { wanted, fetch: f }), sendLate(signIn, to, { wanted, fetch: f })]);
    expect(sentIds(f).sort()).toEqual(Array.from({ length: 20 }, (_, i) => `${i}`).sort());
  });
  it('a note made while a sender is at work is neither lost nor touched', async () => {
    keep('1');
    const f = vi.fn(async () => { keep('2'); return new Response('{}'); }) as unknown as typeof fetch;
    await sendLate(signIn, to, { wanted, fetch: f });
    expect(sentIds(f)).toEqual(['1']);
    expect(idsIn(dir)).toEqual(['2']);
  });
  it.each([[503], [401], [429]])('%i keeps what was not taken', async (status) => {
    for (const id of ['1', '2', '3']) keep(id);
    expect(await sendLate(signIn, to, { wanted, fetch: replying(200, status) })).toBe(1);
    const again = replying(200);
    await sendLate(signIn, to, { wanted, fetch: again });
    expect(sentIds(again)).toEqual(['2', '3']);
  });
  it('a record the server does not want is dropped, not sent for ever, and so is one that cannot be read', async () => {
    keep('1');
    await sendLate(signIn, to, { wanted, fetch: replying(400) });
    expect(files()).toEqual([]);
    keep('2');
    writeFileSync(path.join(dir, files()[0]!), '{"cut');
    const f = replying(200);
    await sendLate(signIn, to, { wanted, fetch: f });
    expect(f).not.toHaveBeenCalled();
    expect(files()).toEqual([]);
  });
  it('an old one of any sign-in is dropped when another is noted, and a newer one stays', () => {
    const other = path.join(dir, 'b'.repeat(16));
    keep('NEW', new Date(Date.now() - DAY), other);
    keep('OLD', new Date(Date.now() - 8 * DAY), other);
    keep('1');
    expect(idsIn(dir)).toEqual(['1', 'NEW']);
  });
  it('an old record is not sent, and putting one back does not make it young again', async () => {
    keep('1', new Date(Date.now() - 6 * DAY));
    await sendLate(signIn, to, { wanted, fetch: replying(503) });
    expect(files()).toHaveLength(1);
    const f = replying(200);
    await sendLate(signIn, to, { wanted, fetch: f, now: Date.now() + 2 * DAY });
    expect(f).not.toHaveBeenCalled();
    expect(files()).toEqual([]);
  });
  it('what a sender that died left behind is found and sent, and what one is sending now is not', async () => {
    keep('1');
    expect(hasLate(signIn)).toBe(true);
    renameSync(path.join(dir, files()[0]!), path.join(dir, `${files()[0]!}.sending-abc`));
    expect(hasLate(signIn)).toBe(false);
    expect(await sendLate(signIn, to, { wanted, fetch: replying(200) })).toBe(0);
    const later = Date.now() + 61_000;
    expect(hasLate(signIn, later)).toBe(true);
    expect(hasLate(path.join(dir, 'b'.repeat(16)), later)).toBe(false);
    expect(await sendLate(signIn, to, { wanted, fetch: replying(200), now: later })).toBe(1);
    expect(files()).toEqual([]);
  });
});

describe('a sign-out or a removal while others are at work', () => {
  it.each([
    ['a sign-out', () => { signedIn = false; dropUnsendable([]); }],
    ['a removal', () => { signedIn = false; dropAll(); }],
  ])('%s reaches a sender: it sends no more and puts nothing back', async (_what, takeAway) => {
    const mine = lateSignIn({ gatewayUrl: to.gatewayUrl, tenantId: 't', authToken: to.token })!;
    const left = () => { try { return readdirSync(path.dirname(mine)).length; } catch { return 0; } };
    for (const id of ['1', '2', '3']) keep(id, undefined, mine);
    // CONTROL: with nobody signing out, the same failure keeps two of the three.
    await sendLate(mine, to, { wanted, fetch: replying(200, 503) });
    expect(left()).toBe(2);
    await sendLate(mine, to, { wanted, fetch: vi.fn(async () => { takeAway(); return new Response('{}', { status: 503 }); }) as unknown as typeof fetch });
    expect(left()).toBe(0);
    signedIn = true;
    keep('4', undefined, mine); keep('5', undefined, mine);
    const ok = vi.fn(async () => { takeAway(); return new Response('{}'); }) as unknown as typeof fetch;
    await sendLate(mine, to, { wanted, fetch: ok });
    expect(sentIds(ok)).toEqual(['4']);
    expect(left()).toBe(0);
  });
  // From here on the sweep has run already and missed the note, so all the writer can see is that the sign-in is gone.
  it('a note written just after the sweep does not stay', () => {
    signedIn = false;
    keep('1');
    expect(files()).toEqual([]);
  });
  it('a note a sender renamed under the sweep goes, and is not sent', async () => {
    keep('1');
    signedIn = false;
    const f = replying(200);
    await sendLate(signIn, to, { wanted, fetch: f });
    expect(f).not.toHaveBeenCalled();
    expect(files()).toEqual([]);
  });
  it('a note put back under the sweep goes', async () => {
    keep('1');
    await sendLate(signIn, to, { wanted, fetch: vi.fn(async () => { signedIn = false; return new Response('{}', { status: 503 }); }) as unknown as typeof fetch });
    expect(files()).toEqual([]);
  });
  it('a process from before a removal takes away its own note, and none made since', () => {
    keep('since');
    keepLate(signIn, request('before'), new Date(), () => false);
    expect(idsIn(dir)).toEqual(['since']);
  });
  it('a folder that is taken away under a sender is no error', async () => {
    keep('1');
    await expect(sendLate(signIn, to, { wanted, fetch: vi.fn(async () => { rmSync(dir, { recursive: true }); return new Response('{}', { status: 503 }); }) as unknown as typeof fetch })).resolves.toBe(0);
  });
});

describe('whose notes they are', () => {
  const of = (over: object = {}) => lateSignIn({ gatewayUrl: 'https://a.test', tenantId: '1', authToken: 'tok-A', ...over });
  it('two people, two companies or two servers never share notes, and the name does not give the sign-in away', () => {
    expect(new Set([of(), of({ authToken: 'tok-B' }), of({ tenantId: '2' }), of({ gatewayUrl: 'https://b.test' })]).size).toBe(4);
    expect(of()).toBe(of());
    expect(of()).not.toContain('tok-A');
  });
  it('one server spelled two ways is one server', () => expect(of({ gatewayUrl: 'https://A.test:443/' })).toBe(of()));
  it('with no company or no sign-in known there are none', () => expect([of({ tenantId: null }), of({ authToken: null })]).toEqual([null, null]));
});
