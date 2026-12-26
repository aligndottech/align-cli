/** The offer at the end of a setup run, against an Align that has the check and one that does not have it yet. */
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const said = vi.hoisted(() => [] as string[]);
vi.mock('@clack/prompts', () => ({ log: { info: (t: string) => void said.push(t), success: () => {}, warn: () => {} }, confirm: async () => false, isCancel: () => false }));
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
