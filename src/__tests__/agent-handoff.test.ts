import http from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { expiryProblem, parseDays, requestAgentTokenViaBrowser } from '../lib/agent-connect/agent-handoff.js';
import type { EnvironmentConfig } from '../lib/config.js';

const NOW = new Date('2026-12-07T12:00:00Z');
const days = (n: number) => new Date(NOW.getTime() + n * 86_400_000).toISOString();

describe('parseDays', () => {
  it('defaults to 30', () => expect(parseDays(undefined)).toBe(30));
  it.each(['1', '7', '90'])('accepts %s', (v) => expect(parseDays(v)).toBe(Number(v)));
  it.each(['0', '91', '1.5', '-1', 'abc', '', '7d'])('refuses %s', (v) => expect(parseDays(v)).toMatch(/whole number of days from 1 to 90/));
});

describe('expiryProblem', () => {
  it('passes an expiry inside the days asked for, and up to a day beyond', () => {
    expect(expiryProblem(days(7), 7, NOW)).toBeNull();
    expect(expiryProblem(days(1), 7, NOW)).toBeNull();
    expect(expiryProblem(days(8), 7, NOW)).toBeNull();
  });
  it('refuses none, past, unparseable and too far', () => {
    expect(expiryProblem(null, 7, NOW)).toMatch(/no expiry/);
    expect(expiryProblem(days(-1), 7, NOW)).toMatch(/already passed/);
    expect(expiryProblem('soon', 7, NOW)).toMatch(/not a date/);
    expect(expiryProblem(days(8.01), 7, NOW)).toMatch(/later than the 7 days/);
  });
  it('refuses a calendar date that does not exist, which Date.parse would quietly roll into the next month', () => {
    // 30 February 2027 is about 85 days out, inside a 90-day request, so only the calendar check can refuse it.
    expect(expiryProblem('2027-02-30T12:00:00Z', 90, NOW)).toMatch(/not a date/);
    expect(expiryProblem('2027-02-28T12:00:00Z', 90, NOW)).toBeNull();
    expect(expiryProblem('2027-02-28T12:00:00.123+00:00', 90, NOW)).toBeNull();
  });
});

/** The browser, played by the test: it takes the URL the CLI opens and posts to the loopback listener as the web page does. */
const post = (port: number, body: unknown): Promise<number> =>
  new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: '/callback', method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('error', reject);
    req.end(data);
  });

/** A port nobody holds right now. Fixed ports collided between two test runs on one machine (TIME-WAIT, another worktree). */
const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

const env = (url: string): EnvironmentConfig => ({ gatewayUrl: url, authToken: null, tenantId: null, mode: 'auth' });
const ID = '22222222-2222-4222-8222-222222222222';

function gatewayFor(app: string) {
  return vi.fn(async (u: string) => {
    const q = new URL(u).searchParams;
    return { ok: true, status: 200, json: async () => ({ url: `${app}/cli-login?port=${q.get('port')}&nonce=${q.get('nonce')}` }) } as Response;
  });
}

describe('requestAgentTokenViaBrowser', () => {
  it('opens the sign-in page with mint=agent, the days and the name, and returns what the page posts', async () => {
    const opened: string[] = [];
    const out = await requestAgentTokenViaBrowser({
      env: env('http://127.0.0.1:1'), name: 'align-agent-x-ab12', days: 7, say: () => {}, ports: [await freePort(), await freePort()],
      fetchFn: gatewayFor('http://127.0.0.1:1') as unknown as typeof fetch,
      open: async (u) => {
        opened.push(u);
        const q = new URL(u).searchParams;
        void post(Number(q.get('port')), { token: 'tok-secret-1234', token_id: ID, expires_at: days(7), cli_nonce: q.get('nonce') });
        return true;
      },
    });
    expect(out).toEqual({ token: 'tok-secret-1234', tokenId: ID, expiresAt: days(7) });
    const q = new URL(opened[0]!).searchParams;
    expect([q.get('mint'), q.get('days'), q.get('name')]).toEqual(['agent', '7', 'align-agent-x-ab12']);
    expect(opened[0]).not.toContain('tok-secret');
  });

  it('ignores a post with the wrong nonce, then takes the right one', async () => {
    let status = 0;
    const out = await requestAgentTokenViaBrowser({
      env: env('http://127.0.0.1:1'), name: 'n', days: 7, say: () => {}, ports: [await freePort()],
      fetchFn: gatewayFor('http://127.0.0.1:1') as unknown as typeof fetch,
      open: async (u) => {
        const q = new URL(u).searchParams;
        const port = Number(q.get('port'));
        void post(port, { token: 'evil', cli_nonce: 'wrong' }).then((s) => { status = s; }).then(() => post(port, { token: 'good-token-1', cli_nonce: q.get('nonce') }));
        return true;
      },
    });
    expect(status).toBe(403);
    expect(out).toMatchObject({ token: 'good-token-1', tokenId: null, expiresAt: null });
  });

  it('a token_id that is not a UUID is dropped, not trusted', async () => {
    const out = await requestAgentTokenViaBrowser({
      env: env('http://127.0.0.1:1'), name: 'n', days: 7, say: () => {}, ports: [await freePort()],
      fetchFn: gatewayFor('http://127.0.0.1:1') as unknown as typeof fetch,
      open: async (u) => { const q = new URL(u).searchParams; void post(Number(q.get('port')), { token: 't-12345678', token_id: '../../x', cli_nonce: q.get('nonce') }); return true; },
    });
    expect(out).toMatchObject({ tokenId: null });
  });

  it('times out with a reason and no token when nobody answers', async () => {
    const out = await requestAgentTokenViaBrowser({
      env: env('http://127.0.0.1:1'), name: 'n', days: 7, say: () => {}, ports: [await freePort()], timeoutMs: 50,
      fetchFn: gatewayFor('http://127.0.0.1:1') as unknown as typeof fetch,
      open: async () => true,
    });
    expect(out).toEqual({ error: expect.stringContaining('no token came back') });
  });

  it('refuses a sign-in address on another origin for a team destination, and opens nothing', async () => {
    const open = vi.fn().mockResolvedValue(true);
    const team: EnvironmentConfig = { kind: 'team', gatewayUrl: 'http://127.0.0.1:1', appUrl: 'http://127.0.0.1:2', authToken: null, tenantId: null, mode: 'auth' } as EnvironmentConfig;
    const out = await requestAgentTokenViaBrowser({
      env: team, name: 'n', days: 7, say: () => {}, ports: [await freePort()], open,
      fetchFn: gatewayFor('https://evil.example') as unknown as typeof fetch,
    });
    expect(out).toEqual({ error: expect.stringContaining("is not this destination's gateway or web app") });
    expect(open).not.toHaveBeenCalled();
  });

  it('refuses a sign-in address that carries another port or another one-time code, and opens nothing', async () => {
    for (const mutate of [(q: URLSearchParams) => q.set('port', '9999'), (q: URLSearchParams) => q.set('nonce', 'attacker')]) {
      const open = vi.fn().mockResolvedValue(true);
      const out = await requestAgentTokenViaBrowser({
        env: env('http://127.0.0.1:1'), name: 'n', days: 7, say: () => {}, ports: [await freePort()], open,
        fetchFn: (async (u: string) => {
          const q = new URL(u).searchParams;
          const a = new URL(`http://127.0.0.1:1/cli-login?port=${q.get('port')}&nonce=${q.get('nonce')}`);
          mutate(a.searchParams);
          return { ok: true, status: 200, json: async () => ({ url: a.toString() }) } as Response;
        }) as unknown as typeof fetch,
      });
      expect(out).toEqual({ error: expect.stringContaining("does not carry this run's port and one-time code") });
      expect(open).not.toHaveBeenCalled();
    }
  });

  it('strips a scope, days or name the server put in the address: only the CLI chooses them', async () => {
    const opened: string[] = [];
    await requestAgentTokenViaBrowser({
      env: env('http://127.0.0.1:1'), name: 'mine', days: 7, say: () => {}, ports: [await freePort()], timeoutMs: 80,
      fetchFn: (async (u: string) => {
        const q = new URL(u).searchParams;
        return { ok: true, status: 200, json: async () => ({ url: `http://127.0.0.1:1/cli-login?port=${q.get('port')}&nonce=${q.get('nonce')}&scope=owner&days=90&name=evil&mint=human` }) } as Response;
      }) as unknown as typeof fetch,
      open: async (u) => { opened.push(u); return true; },
    });
    const q = new URL(opened[0]!).searchParams;
    expect([q.get('scope'), q.get('days'), q.get('name'), q.get('mint')]).toEqual([null, '7', 'mine', 'agent']);
    expect(q.getAll('mint')).toHaveLength(1);
  });

  it('a sign-in address that arrives after the wait has ended opens nothing and says nothing, and its request is cancelled', async () => {
    const open = vi.fn().mockResolvedValue(true);
    const said: string[] = [];
    let signal: AbortSignal | undefined;
    const out = await requestAgentTokenViaBrowser({
      env: env('http://127.0.0.1:1'), name: 'n', days: 7, say: (l) => said.push(l), ports: [await freePort()], timeoutMs: 50, open,
      fetchFn: (async (u: string, init?: { signal?: AbortSignal }) => {
        signal = init?.signal ?? undefined;
        await new Promise((r) => setTimeout(r, 150));
        const q = new URL(u).searchParams;
        return { ok: true, status: 200, json: async () => ({ url: `http://127.0.0.1:1/cli-login?port=${q.get('port')}&nonce=${q.get('nonce')}` }) } as Response;
      }) as unknown as typeof fetch,
    });
    expect(out).toEqual({ error: expect.stringContaining('no token came back') });
    await new Promise((r) => setTimeout(r, 250));
    expect(signal?.aborted).toBe(true);
    expect(open).not.toHaveBeenCalled();
    expect(said).toEqual([]);
  });

  it('says so when the server cannot be asked for the page', async () => {
    const out = await requestAgentTokenViaBrowser({
      env: env('http://127.0.0.1:1'), name: 'n', days: 7, say: () => {}, ports: [await freePort()],
      fetchFn: (async () => ({ ok: false, status: 500 })) as unknown as typeof fetch,
    });
    expect(out).toEqual({ error: expect.stringContaining('answered 500') });
  });
});
