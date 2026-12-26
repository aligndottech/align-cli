/** `--local-model`: the change must never reach a hosted provider, even with a key exported. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { callChatDetailed } from '../lib/local-llm.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

type Listed = string | { name: string; remote_host?: string; remote_model?: string };

function network(models: Listed[] | null) {
  const urls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
    urls.push(String(url));
    if (models === null) throw new Error('connect ECONNREFUSED');
    if (String(url).endsWith('/api/tags')) return new Response(JSON.stringify({ models: models.map((m) => (typeof m === 'string' ? { name: m } : m)) }));
    if (String(url).endsWith('/api/chat')) return new Response(JSON.stringify({ message: { content: 'ok' } }));
    return new Response('{}');
  }));
  return urls;
}

const ask = () => callChatDetailed('system', 'the code', { only: 'ollama' });

describe('a local model only', () => {
  it('asks Ollama on this machine and no one else, though a hosted key is set', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'made-up');
    const urls = network(['llama3.2:3b']);
    expect(await ask()).toEqual({ ok: true, text: 'ok' });
    expect(urls.every((u) => u.startsWith('http://localhost:11434/'))).toBe(true);
  });

  it('fails rather than falling back to a hosted provider', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'made-up');
    const urls = network(null);
    expect((await ask()).ok).toBe(false);
    expect(urls.every((u) => u.startsWith('http://localhost:11434/'))).toBe(true);
  });

  it.each(['http://models.example.com:11434', 'http://192.168.1.20:11434', 'http://10.0.0.5:11434', 'http://models.local:11434', 'http://host.docker.internal:11434'])(
    'refuses an Ollama host that is another machine, sending nothing: %s', async (host) => {
    vi.stubEnv('OLLAMA_HOST', host);
    const urls = network(['llama3.2:3b']);
    expect((await ask()).ok).toBe(false);
    expect(urls).toEqual([]);
  });

  it('refuses a model Ollama runs in its cloud', async () => {
    vi.stubEnv('ALIGN_OLLAMA_MODEL', 'llama3.2:3b-cloud');
    const urls = network(['llama3.2:3b-cloud']);
    expect((await ask()).ok).toBe(false);
    expect(urls.some((u) => u.endsWith('/api/chat'))).toBe(false);
  });
});

describe('a local model only, when something on this machine passes the request on', () => {
  const servers: Server[] = [];
  const serve = async (answer: (req: IncomingMessage, res: ServerResponse) => void) => {
    const seen: string[] = [];
    const server = createServer((req, res) => { seen.push(req.url ?? ''); req.resume(); answer(req, res); });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };
  afterEach(() => { for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); } });
  const json = (res: ServerResponse, body: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
  const ollama = (req: IncomingMessage, res: ServerResponse) =>
    json(res, req.url === '/api/tags' ? { models: [{ name: 'llama3.2:3b' }] } : req.url === '/api/chat' ? { message: { content: 'ok' } } : {});

  it.each(['/api/tags', '/api/show', '/api/chat'])('does not follow a redirect from %s, over real HTTP', async (redirected) => {
    const away = await serve(ollama);
    const here = await serve((req, res) => {
      if (req.url !== redirected) return ollama(req, res);
      res.writeHead(307, { location: `${away.url}${redirected}` });
      res.end();
    });
    vi.stubEnv('OLLAMA_HOST', here.url);
    const got = await ask();
    expect(here.seen).toContain(redirected);
    expect(away.seen).toEqual([]);
    // Only the window lookup may fail without failing the call: it carries no text and has a floor.
    expect(got.ok).toBe(redirected === '/api/show');
  });

  it('still asks a direct one', async () => {
    const here = await serve(ollama);
    vi.stubEnv('OLLAMA_HOST', here.url);
    expect(await ask()).toEqual({ ok: true, text: 'ok' });
  });

  it('refuses to go through a proxy, sending nothing', async () => {
    vi.stubEnv('NODE_USE_ENV_PROXY', '1');
    vi.stubEnv('HTTP_PROXY', 'http://proxy.example.com:3128');
    vi.stubEnv('NO_PROXY', undefined);
    vi.stubEnv('no_proxy', undefined);
    const urls = network(['llama3.2:3b']);
    const got = await ask();
    expect(JSON.stringify(got)).toContain('NO_PROXY');
    expect(urls).toEqual([]);
  });
});

describe('a local model only, with a cloud model in Ollama', () => {
  const CLOUD = { name: 'llama3.2:latest', remote_host: 'https://ollama.example.com', remote_model: 'llama3.2' };

  it('refuses one that was given a local name', async () => {
    vi.stubEnv('ALIGN_OLLAMA_MODEL', 'llama3.2');
    const urls = network([CLOUD]);
    expect((await ask()).ok).toBe(false);
    expect(urls.some((u) => u.endsWith('/api/chat'))).toBe(false);
  });

  it('refuses one Ollama does not list, since nothing says where it runs', async () => {
    vi.stubEnv('ALIGN_OLLAMA_MODEL', 'mystery');
    const urls = network(['llama3.2:3b']);
    expect((await ask()).ok).toBe(false);
    expect(urls.some((u) => u.endsWith('/api/chat'))).toBe(false);
  });

  it('picks one that runs here instead when none is named', async () => {
    network([CLOUD, 'mistral:7b']);
    expect(await ask()).toEqual({ ok: true, text: 'ok' });
    const chat = vi.mocked(fetch).mock.calls.find(([u]) => String(u).endsWith('/api/chat'));
    expect(JSON.parse(String(chat![1]!.body))).toMatchObject({ model: 'mistral:7b' });
  });
});

describe('what a call used', () => {
  it.each([
    ['ANTHROPIC_API_KEY', { content: [{ text: 'ok' }], usage: { input_tokens: 120, output_tokens: 7 } }],
    ['OPENAI_API_KEY', { choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 120, completion_tokens: 7 } }],
    ['GEMINI_API_KEY', { candidates: [{ content: { parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 4, thoughtsTokenCount: 3 } }],
  ])('is passed on from the provider (%s)', async (key, body) => {
    for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'ALIGN_LLM_BASE_URL', 'ALIGN_LLM_API_KEY']) vi.stubEnv(k, undefined);
    vi.stubEnv(key, 'made-up');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body))));
    expect(await callChatDetailed('s', 'u')).toEqual({ ok: true, text: 'ok', usage: { input: 120, output: 7 } });
  });
});
