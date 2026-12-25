import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hasLate, keepLate, lateFile, sendLate } from '../../lib/tool-calls/late-records.js';

const to = { gatewayUrl: 'https://gw.test', token: 'tok-secret' };
const request = (id: string) => ({ app: 'an-app', session_id: 's', tool_use_id: id, tool_name: 'save_issue', tool_input: { title: 'MARKER' }, server: { name: 'linear' } });
let file: string;
beforeEach(() => { file = path.join(mkdtempSync(path.join(os.tmpdir(), 'align-late-')), 'x', 'a.jsonl'); });
const replying = (...statuses: number[]) => {
  let i = 0;
  return vi.fn(async () => new Response('{}', { status: statuses[Math.min(i++, statuses.length - 1)]! })) as unknown as typeof fetch;
};
const sentIds = (f: typeof fetch) => vi.mocked(f).mock.calls.map(([, init]) => (JSON.parse(String(init!.body)) as { tool_use_id: string }).tool_use_id);

describe('calls Align missed', () => {
  it('keeps the tool and the time, and never the arguments', () => {
    keepLate(file, request('1'), new Date('2026-12-24T10:00:00Z'));
    const text = readFileSync(file, 'utf8');
    expect(JSON.parse(text)).toEqual({ app: 'an-app', session_id: 's', tool_use_id: '1', tool_name: 'save_issue', server: { name: 'linear' }, late: { called_at: '2026-12-24T10:00:00.000Z' } });
    expect(text).not.toContain('MARKER');
  });
  it.skipIf(process.platform === 'win32')('is readable by this user only', () => {
    keepLate(file, request('1'), new Date());
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });
  it('stops growing', () => {
    for (let i = 0; i < 1000; i++) keepLate(file, request(`${i}`), new Date());
    expect(statSync(file).size).toBeLessThan(70_000);
  });
  it('sends each once, then has none left', async () => {
    keepLate(file, request('1'), new Date()); keepLate(file, request('2'), new Date());
    const f = replying(200);
    expect(await sendLate(file, to, { fetch: f })).toBe(2);
    expect(sentIds(f)).toEqual(['1', '2']);
    expect(hasLate(file)).toBe(false);
    expect(await sendLate(file, to, { fetch: f })).toBe(0);
    expect(readdirSync(path.dirname(file))).toEqual([]);
  });
  it.each([[503], [401], [429]])('%i keeps what was not taken', async (status) => {
    for (const id of ['1', '2', '3']) keepLate(file, request(id), new Date());
    expect(await sendLate(file, to, { fetch: replying(200, status) })).toBe(1);
    const again = replying(200);
    await sendLate(file, to, { fetch: again });
    expect(sentIds(again)).toEqual(['2', '3']);
  });
  it('a record the server does not want is dropped, not sent for ever', async () => {
    keepLate(file, request('1'), new Date());
    await sendLate(file, to, { fetch: replying(400) });
    expect(existsSync(file)).toBe(false);
  });
  it('an old one is dropped when another is noted', () => {
    const at = (name: string) => path.join(path.dirname(file), name);
    const [a, b] = [at('0123456789abcdef.jsonl'), at('fedcba9876543210.jsonl')];
    keepLate(a, request('old'), new Date(Date.now() - 40 * 86_400_000));
    keepLate(b, request('new'), new Date());
    expect(readdirSync(path.dirname(file))).toEqual(['fedcba9876543210.jsonl']);
  });
  it('an old record is not sent', async () => {
    keepLate(file, request('1'), new Date(Date.now() - 8 * 86_400_000));
    const f = replying(200);
    await sendLate(file, to, { fetch: f });
    expect(f).not.toHaveBeenCalled();
  });
  it('picks up what a sender that died left behind, and not what one is sending now', async () => {
    keepLate(file, request('1'), new Date());
    renameSync(file, `${file}.sending-abc`);
    expect(await sendLate(file, to, { fetch: replying(200) })).toBe(0);
    expect(await sendLate(file, to, { fetch: replying(200), now: Date.now() + 61_000 })).toBe(1);
    expect(readdirSync(path.dirname(file))).toEqual([]);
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
    keepLate(other, request('1'), new Date());
    await sendLate(file, to, { fetch: replying(200) });
    expect(existsSync(other)).toBe(true);
    await sendLate(file, to, { fetch: replying(200), now: Date.now() + 8 * 86_400_000 });
    expect(existsSync(other)).toBe(false);
  });
  it('two companies never share a file, and with no company known there is none', () => {
    expect(lateFile({ gatewayUrl: 'https://a.test', tenantId: null, authToken: 't' })).toBeNull();
    expect(lateFile({ gatewayUrl: 'https://a.test', tenantId: '1', authToken: 't' })).not.toBe(lateFile({ gatewayUrl: 'https://a.test', tenantId: '2', authToken: 't' }));
  });
});
