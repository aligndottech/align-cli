import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { APPS } from '../../lib/tool-calls/apps/index.js';
import { notYetOn, offerToolCallChecks } from '../../lib/tool-calls/offer.js';
import type { Machine } from '../../lib/tool-calls/types.js';

let machine: Machine;
let said: string[];
beforeEach(() => { machine = { home: mkdtempSync(path.join(os.homedir(), 'offer-')), env: {} }; said = []; });
const offer = (o: { answer?: boolean; interactive?: boolean; approve?: boolean; companyName?: string }) => {
  const ask = vi.fn(async () => o.answer);
  return offerToolCallChecks(APPS, { machine, target: { env: 'prod', host: 'gw.test' }, companyName: o.companyName ?? 'Acme', print: (t) => void said.push(t), ask, interactive: o.interactive ?? true, ...(o.approve ? { approve: true } : {}) }).then((end) => ({ ...end, ask }));
};
const written = () => APPS.filter((a) => existsSync(a.hook.path(machine)));

describe('the offer', () => {
  it.each([[false], [undefined]])('an answer of %s writes nothing', async (answer) => {
    const { on, ask, ended } = await offer(answer === undefined ? {} : { answer });
    expect(ask).toHaveBeenCalledOnce();
    expect([on, written(), ended]).toEqual([[], [], 'declined']);
  });
  it('names every file, the host and what is sent, before it asks', async () => {
    await offer({ answer: false });
    for (const a of APPS) expect(said[0]).toContain(a.capabilities.name);
    expect(said[0]).toMatch(/~\/\.claude\/settings\.json/);
    expect(said[0]).toContain('Acme at gw.test');
    expect(said[0]).toContain('Confluence');
    expect(said[0]).toContain('align mcp --remove');
  });
  it('promises no stop that only a level can give, and says what is kept', async () => {
    await offer({ answer: false });
    expect(said[0]).toContain('a rule about what a call says is recorded');
    expect(said[0]).toContain('the level your admin picked');
    expect(said[0]).toMatch(/person, agent, tool, time, reason and matched rule.*90 days.*not the text of the call/);
  });
  it('says a pause reaches Linear only, though it lists the other tools', async () => {
    await offer({ answer: false });
    expect(said[0]).toContain('A pause, a blocked tool or an access rule can stop a call to Linear at its own address, and to no other tool yet.');
  });
  it('a company name cannot rewrite the question', async () => {
    await offer({ answer: false, companyName: 'Acme\x1b[2J\rnothing is sent' });
    expect(said[0]).toContain('Acme\\x1b[2J\\x0dnothing is sent');
    for (const raw of ['\x1b', '\r']) expect(said[0]).not.toContain(raw);
  });
  it('a yes writes one hook per agent, and says what is still needed', async () => {
    const { on } = await offer({ answer: true });
    expect(on).toHaveLength(APPS.length);
    expect(written()).toHaveLength(APPS.length);
    expect(said.join('\n')).toMatch(/Cursor can stop a call but cannot show a note/);
    expect(said.join('\n')).toMatch(/open Codex once/);
    expect(notYetOn(APPS, machine)).toEqual([]);
  });
  it('with nobody to ask, only --approve is a yes', async () => {
    const { ask, ended } = await offer({ interactive: false });
    expect(ended).toBe('nobody_to_ask');
    expect(ask).not.toHaveBeenCalled();
    expect(written()).toEqual([]);
    await offer({ interactive: false, approve: true });
    expect(written()).toHaveLength(APPS.length);
  });
  it('one agent that cannot be written does not stop the others', async () => {
    mkdirSync(APPS[0]!.hook.path(machine), { recursive: true });
    const { on, failed } = await offer({ answer: true });
    expect(on).toHaveLength(APPS.length - 1);
    expect(failed).toEqual([APPS[0]]);
    expect(said.join('\n')).toContain('not written');
  });
  it('a file that was left alone counts as not written', async () => {
    const plugin = APPS.find((a) => a.hook.kind === 'file')!;
    mkdirSync(path.dirname(plugin.hook.path(machine)), { recursive: true });
    writeFileSync(plugin.hook.path(machine), '// mine');
    expect((await offer({ answer: true })).failed).toEqual([plugin]);
  });
  it('a no does not say off about a check that is still on', async () => {
    await offer({ answer: false });
    expect(said.at(-1)).toContain('Left off');
    await offer({ answer: true });
    await offer({ answer: false });
    expect(said.at(-1)).toContain('still on for');
    expect(said.at(-1)).not.toContain('off');
    expect(written()).toHaveLength(APPS.length);
  });
});
