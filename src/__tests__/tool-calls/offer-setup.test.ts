/** The offer at the end of a setup run, against an Align that has the check and one that does not have it yet. */
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const said = vi.hoisted(() => [] as string[]);
const asked = vi.hoisted(() => [] as string[]);
vi.mock('@clack/prompts', () => ({ log: { info: (t: string) => void said.push(t), success: () => {}, warn: () => {} }, confirm: async (o: { message: string }) => { asked.push(o.message); return false; }, isCancel: () => false }));
const { offerToolCallChecksFor } = await import('../../commands/tool-call-offer.js');
const { createConfigStore } = await import('../../lib/config.js');

const close: Array<() => void> = [];
afterEach(() => close.splice(0).forEach((c) => c()));

it.each([
  [404, 0],
  [200, 1],
])('when GET /tool-call-check/apps answers %i, setup asks %i times', async (status, asks) => {
  said.length = 0;
  const server = createServer((req, res) => {
    const me = JSON.stringify({ user: { id: 'u', email: 'a@b.test', role: 'member' }, tenant: { id: 'A', name: 'Acme' } });
    res.writeHead(req.url === '/auth/me' ? 200 : status, { 'content-type': 'application/json' }).end(req.url === '/auth/me' ? me : '{"apps":[]}');
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  close.push(() => { server.closeAllConnections(); server.close(); });
  const config = createConfigStore();
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  config.saveTeamDestination('acme', { gatewayUrl: url, appUrl: url, authToken: 'tok', tenantId: null });
  mkdirSync(path.join(os.homedir(), '.claude'), { recursive: true });
  expect(await offerToolCallChecksFor({ env: 'acme' as never, quiet: true, interactive: true })).toMatchObject({ refused: null });
  expect(said.filter((t) => t.includes('Align can also check a tool call'))).toHaveLength(asks);
});

it('an address that only a variable names is shown before the sign-in goes there, and a no sends nothing', async () => {
  let reached = 0;
  const server = createServer((_req, res) => { reached += 1; res.end('{}'); });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  close.push(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  createConfigStore().setAuthToken('prod', 'tok');
  mkdirSync(path.join(os.homedir(), '.claude'), { recursive: true });
  vi.stubEnv('ALIGN_GATEWAY_URL', url);
  asked.length = 0;
  const end = await offerToolCallChecksFor({ env: 'prod', interactive: true });
  vi.unstubAllEnvs();
  expect(asked).toEqual([expect.stringContaining(new URL(url).host)]);
  expect(end).toEqual({ refused: null, said: 'Nothing changed, and nothing was sent.' });
  expect(reached).toBe(0);
});
