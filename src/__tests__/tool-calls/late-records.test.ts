import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dropAll, dropOld, dropUnsendable, hasLate, keepLate, lateFile, sendLate } from '../../lib/tool-calls/late-records.js';

const to = { gatewayUrl: 'https://gw.test', token: 'tok-secret' };
const request = (id: string) => ({ app: 'an-app', session_id: 's', tool_use_id: id, tool_name: 'save_issue', tool_input: { title: 'MARKER' }, server: { name: 'linear' } });
let file: string;
/** The sign-in is still saved. A test that signs out changes it. */
let signedIn = true;
const wanted = (): boolean => signedIn;
beforeEach(() => { signedIn = true; file = path.join(mkdtempSync(path.join(os.tmpdir(), 'align-late-')), 'x', 'aaaaaaaaaaaaaaaa.jsonl'); });
const replying = (...statuses: number[]) => {
  let i = 0;
  return vi.fn(async () => new Response('{}', { status: statuses[Math.min(i++, statuses.length - 1)]! })) as unknown as typeof fetch;
};
const sentIds = (f: typeof fetch) => vi.mocked(f).mock.calls.map(([, init]) => (JSON.parse(String(init!.body)) as { tool_use_id: string }).tool_use_id);

describe('calls Align missed', () => {
  it('keeps the tool and the time, and never the arguments', () => {
    keepLate(file, request('1'), new Date('2026-12-24T10:00:00Z'), wanted);
    const text = readFileSync(file, 'utf8');
    expect(JSON.parse(text)).toEqual({ app: 'an-app', session_id: 's', tool_use_id: '1', tool_name: 'save_issue', server: { name: 'linear' }, late: { called_at: '2026-12-24T10:00:00.000Z' } });
    expect(text).not.toContain('MARKER');
  });
  it.skipIf(process.platform === 'win32')('is readable by this user only', () => {
    keepLate(file, request('1'), new Date(), wanted);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });
  it('stops growing', () => {
    for (let i = 0; i < 1000; i++) keepLate(file, request(`${i}`), new Date(), wanted);
    expect(statSync(file).size).toBeLessThan(70_000);
  });
  it('sends each once, then has none left', async () => {
    keepLate(file, request('1'), new Date(), wanted); keepLate(file, request('2'), new Date(), wanted);
    const f = replying(200);
    expect(await sendLate(file, to, { wanted, fetch: f })).toBe(2);
    expect(sentIds(f)).toEqual(['1', '2']);
    expect(hasLate(file)).toBe(false);
    expect(await sendLate(file, to, { wanted, fetch: f })).toBe(0);
    expect(readdirSync(path.dirname(file))).toEqual([]);
  });
  it.each([[503], [401], [429]])('%i keeps what was not taken', async (status) => {
    for (const id of ['1', '2', '3']) keepLate(file, request(id), new Date(), wanted);
    expect(await sendLate(file, to, { wanted, fetch: replying(200, status) })).toBe(1);
    const again = replying(200);
    await sendLate(file, to, { wanted, fetch: again });
    expect(sentIds(again)).toEqual(['2', '3']);
  });
  it('a record the server does not want is dropped, not sent for ever', async () => {
    keepLate(file, request('1'), new Date(), wanted);
    await sendLate(file, to, { wanted, fetch: replying(400) });
    expect(existsSync(file)).toBe(false);
  });
  it('an old one is dropped when another is noted', () => {
    const at = (name: string) => path.join(path.dirname(file), name);
    const [a, b] = [at('0123456789abcdef.jsonl'), at('fedcba9876543210.jsonl')];
    keepLate(a, request('old'), new Date(Date.now() - 40 * 86_400_000), wanted);
    keepLate(b, request('new'), new Date(), wanted);
    expect(readdirSync(path.dirname(file))).toEqual(['fedcba9876543210.jsonl']);
  });
  it('an old record is not sent', async () => {
    keepLate(file, request('1'), new Date(Date.now() - 8 * 86_400_000), wanted);
    const f = replying(200);
    await sendLate(file, to, { wanted, fetch: f });
    expect(f).not.toHaveBeenCalled();
  });
  it('picks up what a sender that died left behind, and not what one is sending now', async () => {
    keepLate(file, request('1'), new Date(), wanted);
    renameSync(file, `${file}.sending-abc`);
    expect(await sendLate(file, to, { wanted, fetch: replying(200) })).toBe(0);
    expect(await sendLate(file, to, { wanted, fetch: replying(200), now: Date.now() + 61_000 })).toBe(1);
    expect(readdirSync(path.dirname(file))).toEqual([]);
  });
  it('notes a dead sender left are something to send, though no new call was missed, and those of one at work are not', () => {
    keepLate(file, request('1'), new Date(), wanted);
    expect(hasLate(file)).toBe(true);
    renameSync(file, `${file}.sending-abc`);
    expect(hasLate(file)).toBe(false);
    expect(hasLate(file, Date.now() + 61_000)).toBe(true);
    expect(hasLate(path.join(path.dirname(file), 'bbbbbbbbbbbbbbbb.jsonl'), Date.now() + 61_000)).toBe(false);
  });
  it('a sender that is slow is still at work, so nobody else takes its notes', async () => {
    keepLate(file, request('1'), new Date(), wanted); keepLate(file, request('2'), new Date(), wanted);
    const long = new Date(Date.now() - 3_600_000);
    const seen: number[] = [];
    const f = vi.fn(async () => {
      const taken = path.join(path.dirname(file), readdirSync(path.dirname(file))[0]!);
      seen.push(Date.now() - statSync(taken).mtimeMs);
      utimesSync(taken, long, long);
      return new Response('{}');
    }) as unknown as typeof fetch;
    await sendLate(file, to, { wanted, fetch: f });
    expect(seen).toHaveLength(2);
    expect(Math.max(...seen)).toBeLessThan(60_000);
  });
  it.each([
    ['a sign-out', () => { signedIn = false; dropUnsendable([]); }],
    ['a removal', () => { signedIn = false; dropAll(); }],
  ])('%s reaches a sender that is already at work: it sends no more and puts nothing back', async (_what, drop) => {
    const mine = lateFile({ gatewayUrl: to.gatewayUrl, tenantId: 't', authToken: to.token })!;
    for (const id of ['1', '2', '3']) keepLate(mine, request(id), new Date(), wanted);
    // CONTROL: with nobody signing out, the same failure keeps two of the three.
    await sendLate(mine, to, { wanted, fetch: replying(200, 503) });
    expect(readFileSync(mine, 'utf8').trim().split('\n')).toHaveLength(2);
    const f = vi.fn(async () => { drop(); return new Response('{}', { status: 503 }); }) as unknown as typeof fetch;
    await sendLate(mine, to, { wanted, fetch: f });
    expect(existsSync(mine)).toBe(false);
    signedIn = true;
    keepLate(mine, request('4'), new Date(), wanted); keepLate(mine, request('5'), new Date(), wanted);
    const ok = vi.fn(async () => { drop(); return new Response('{}'); }) as unknown as typeof fetch;
    await sendLate(mine, to, { wanted, fetch: ok });
    expect(sentIds(ok)).toEqual(['4']);
  });
  it('an old note behind a newer one is dropped too, which is the order a sender puts them back in', () => {
    const own = path.join(path.dirname(file), '0123456789abcdef.jsonl');
    keepLate(own, request('NEW'), new Date(), wanted);
    // Put back behind it, as a sender that got no answer does.
    const old = JSON.stringify({ app: 'an-app', session_id: 's', tool_use_id: 'OLD', tool_name: 'save_issue', late: { called_at: new Date(Date.now() - 8 * 86_400_000).toISOString() } });
    appendFileSync(own, `${old}\n`);
    dropOld(path.dirname(own), Date.now(), wanted);
    expect(readFileSync(own, 'utf8')).toContain('NEW');
    expect(readFileSync(own, 'utf8')).not.toContain('OLD');
  });
  it('a note written just after a sign-out swept the folder does not stay', () => {
    // The sweep ran first, so all the writer can still see is that the sign-in is gone.
    signedIn = false;
    keepLate(file, request('1'), new Date(), wanted);
    expect(readdirSync(path.dirname(file))).toEqual([]);
  });
  it.each([['before it asks', 0], ['after its last look, before notes are put back', 1]])('a sender puts nothing back when the sign-out comes %s', async (_when, after) => {
    keepLate(file, request('1'), new Date(), wanted);
    let looks = 0;
    // The sign-out lands right after look number `after`: it clears the sign-in, and sweeps what it listed a moment before.
    const look = (): boolean => {
      const said = signedIn;
      if (looks++ === after) signedIn = false;
      return said;
    };
    await sendLate(file, to, { wanted: look, fetch: replying(503) });
    expect(signedIn).toBe(false);
    expect(readdirSync(path.dirname(file))).toEqual([]);
  });
  it('a file a sender took while the sign-out was sweeping, and so was missed by it, goes too, and is not sent', async () => {
    keepLate(file, request('1'), new Date(), wanted);
    signedIn = false;
    const f = replying(200);
    await sendLate(file, to, { wanted, fetch: f });
    expect(f).not.toHaveBeenCalled();
    expect(readdirSync(path.dirname(file))).toEqual([]);
  });
  it('taking old notes out puts none back after a sign-out', () => {
    const own = path.join(path.dirname(file), '0123456789abcdef.jsonl');
    keepLate(own, request('NEW'), new Date(), wanted);
    const old = JSON.stringify({ app: 'an-app', session_id: 's', tool_use_id: 'OLD', tool_name: 'save_issue', late: { called_at: new Date(Date.now() - 8 * 86_400_000).toISOString() } });
    appendFileSync(own, `${old}\n`);
    signedIn = false;
    dropOld(path.dirname(own), Date.now(), wanted);
    expect(readdirSync(path.dirname(own))).toEqual([]);
  });
  it('two people in one company never share a file, and the name does not give the sign-in away', () => {
    const of = (authToken: string | null) => lateFile({ gatewayUrl: 'https://a.test', tenantId: '1', authToken });
    expect(of('tok-A')).not.toBe(of('tok-B'));
    expect(of('tok-A')).toBe(of('tok-A'));
    expect(of('tok-A')).not.toContain('tok-A');
    expect(of(null)).toBeNull();
  });
  it('takes away files of an earlier sign-in once they are too old to send, and leaves newer ones', async () => {
    const dir = path.dirname(file);
    const other = path.join(dir, '0123456789abcdef.jsonl');
    keepLate(other, request('1'), new Date(), wanted);
    await sendLate(file, to, { wanted, fetch: replying(200) });
    expect(existsSync(other)).toBe(true);
    await sendLate(file, to, { wanted, fetch: replying(200), now: Date.now() + 8 * 86_400_000 });
    expect(existsSync(other)).toBe(false);
  });
  it('two companies never share a file, and with no company known there is none', () => {
    expect(lateFile({ gatewayUrl: 'https://a.test', tenantId: null, authToken: 't' })).toBeNull();
    expect(lateFile({ gatewayUrl: 'https://a.test', tenantId: '1', authToken: 't' })).not.toBe(lateFile({ gatewayUrl: 'https://a.test', tenantId: '2', authToken: 't' }));
  });
});
