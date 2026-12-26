/**
 * Would a local-graph model call leave this machine? The edit hook's background check asks before it
 * starts one, because in local mode that check calls the user's own provider, and the egress default
 * is that local mode makes no hosted provider call.
 *
 * `hostedProviderConfigured` walks the same credentials the chat chain would try (local-llm.ts credentials()),
 * so it answers for the call that would happen, not for a list of key names kept somewhere else.
 * `localModelReachable` is the other half: a local model has to be there to use.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { callChatDetailed, hostedProviderConfigured, localModelReachable, onlyModelsOnThisMachine, resetOnlyModelsOnThisMachine, setSavedLlmSource } from '../lib/local-llm.js';

const mockFetch = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', mockFetch);
  mockFetch.mockReset();
  // The test setup already clears every provider variable; state the ones this file depends on.
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'ALIGN_LLM_BASE_URL', 'ALIGN_LLM_API_KEY', 'OPENROUTER_API_KEY', 'ALIGN_LLM_PROVIDER', 'OLLAMA_HOST']) vi.stubEnv(k, undefined);
  setSavedLlmSource(() => ({ keys: {} }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  setSavedLlmSource(() => ({ keys: {} }));
  resetOnlyModelsOnThisMachine();
});

describe('a process that promised to use only models on this machine', () => {
  const urls = () => mockFetch.mock.calls.map((c) => String(c[0]));
  const ollama = (models: object[]) => mockFetch.mockImplementation(async (url: string) => (
    new Response(JSON.stringify(String(url).endsWith('/api/tags') ? { models } : { message: { content: 'local answer' }, content: [{ text: 'hosted answer' }] }))));
  const QWEN = { name: 'qwen2.5:7b' };

  it.each<[string, () => void]>([
    ['a key saved by `align ai`', () => setSavedLlmSource(() => ({ keys: { anthropic: 'made-up', gemini: 'made-up' }, provider: 'anthropic' }))],
    ['an exported key', () => vi.stubEnv('OPENAI_API_KEY', 'made-up')],
    ['a custom endpoint elsewhere', () => vi.stubEnv('ALIGN_LLM_BASE_URL', 'https://llm.example.com/v1')],
    ['a custom endpoint on the network', () => vi.stubEnv('ALIGN_LLM_BASE_URL', 'http://10.0.0.5:8080/v1')],
  ])('%s that appears after the promise is never asked, and the local model answers', async (_name, appears) => {
    ollama([QWEN]);
    appears();
    await callChatDetailed('s', 'the edit');
    expect(urls().some((u) => !u.startsWith('http://localhost:11434/'))).toBe(true); // control: without the promise it is asked

    mockFetch.mockClear();
    onlyModelsOnThisMachine();
    expect(await callChatDetailed('s', 'the edit')).toEqual({ ok: true, text: 'local answer' });
    expect(urls().every((u) => u.startsWith('http://localhost:11434/'))).toBe(true);
  });

  it('asks nobody when Ollama is another machine, or runs only a cloud model', async () => {
    onlyModelsOnThisMachine();
    vi.stubEnv('OLLAMA_HOST', 'http://192.168.1.50:11434');
    ollama([QWEN]);
    expect((await callChatDetailed('s', 'the edit')).ok).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();

    vi.stubEnv('OLLAMA_HOST', undefined);
    for (const m of [{ ...QWEN, remote_host: 'https://ollama.example.com' }, { name: 'qwen3:cloud' }]) {
      ollama([m]);
      expect((await callChatDetailed('s', 'the edit')).ok).toBe(false);
      expect(await localModelReachable()).toBe(false);
    }
    expect(urls().some((u) => u.endsWith('/api/chat'))).toBe(false);
  });

  it('makes every request through the one function that keeps the promise', () => {
    const source = readFileSync(new URL('../lib/local-llm.ts', import.meta.url), 'utf8');
    const send = /async function send\([\s\S]*?\n\}\n/.exec(source)![0];
    expect(send.match(/\bfetch\(/g)).toHaveLength(2); // control: the pattern finds them
    expect(source.replace(send, '').match(/(?<![\w.])fetch\(/g)).toBeNull();
  });
});

describe('a server on this machine that passes the request on, over real HTTP', () => {
  const servers: Server[] = [];
  const serve = async (answer: (req: IncomingMessage, res: ServerResponse) => void) => {
    const seen: string[] = [];
    const server = createServer((req, res) => { seen.push(req.url ?? ''); req.resume(); answer(req, res); });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };
  beforeEach(() => vi.unstubAllGlobals());
  afterEach(() => { for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); } });
  const reply = (_req: IncomingMessage, res: ServerResponse) => res.end(JSON.stringify({ choices: [{ message: { content: 'far answer' } }] }));

  it('is not followed by a check that uses only this machine, and is by any other', async () => {
    const away = await serve(reply);
    const here = await serve((req, res) => { res.writeHead(307, { location: `${away.url}${req.url}` }); res.end(); });
    vi.stubEnv('ALIGN_LLM_BASE_URL', `${here.url}/v1`);
    vi.stubEnv('OLLAMA_HOST', here.url);
    expect(await callChatDetailed('s', 'the edit')).toEqual({ ok: true, text: 'far answer' }); // control
    expect(await localModelReachable()).toBe(false);

    away.seen.length = 0;
    here.seen.length = 0;
    onlyModelsOnThisMachine();
    expect((await callChatDetailed('s', 'the edit')).ok).toBe(false);
    expect(here.seen).toContain('/v1/chat/completions');
    expect(away.seen).toEqual([]);
  });
});

describe('hostedProviderConfigured', () => {
  it('nothing configured -> false', () => {
    expect(hostedProviderConfigured()).toBe(false);
  });

  it('an exported Anthropic key -> true', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-test');
    expect(hostedProviderConfigured()).toBe(true);
  });

  it('a key saved by `align ai` -> true', () => {
    setSavedLlmSource(() => ({ keys: { openai: 'sk-saved' } }));
    expect(hostedProviderConfigured()).toBe(true);
  });

  it('a custom endpoint on this machine is not hosted', () => {
    vi.stubEnv('ALIGN_LLM_BASE_URL', 'http://localhost:1234/v1');
    expect(hostedProviderConfigured()).toBe(false);
  });

  it.each([['http://10.0.0.5:8080/v1'], ['http://192.168.1.20:1234/v1'], ['http://172.16.0.9/v1'], ['http://llm-box.local:1234/v1'], ['http://host.docker.internal:1234/v1']])('a custom endpoint on a network, not on this machine (%s), is hosted: egress means leaving the machine', (url) => {
    vi.stubEnv('ALIGN_LLM_BASE_URL', url);
    expect(hostedProviderConfigured()).toBe(true);
  });

  it.each([['http://127.0.0.1:8080/v1'], ['http://[::1]:8080/v1'], ['http://localhost:1234/v1'], ['http://127.5.5.5/v1']])('a custom endpoint at %s is this machine', (url) => {
    vi.stubEnv('ALIGN_LLM_BASE_URL', url);
    expect(hostedProviderConfigured()).toBe(false);
  });

  it('a custom endpoint elsewhere is hosted', () => {
    vi.stubEnv('ALIGN_LLM_BASE_URL', 'https://api.x.ai/v1');
    expect(hostedProviderConfigured()).toBe(true);
  });

  it('a hostile look-alike host is not local', () => {
    vi.stubEnv('ALIGN_LLM_BASE_URL', 'https://localhost.evil.com/v1');
    expect(hostedProviderConfigured()).toBe(true);
  });

  it('a local endpoint does not hide a hosted key beside it', () => {
    vi.stubEnv('ALIGN_LLM_BASE_URL', 'http://127.0.0.1:8080/v1');
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-test');
    expect(hostedProviderConfigured()).toBe(true);
  });

  it('a key exported for another tool that align would not use (OpenRouter, not chosen) is not hosted egress', () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'or-key');
    expect(hostedProviderConfigured()).toBe(false);
  });

  it('...until the user chooses it', () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'or-key');
    vi.stubEnv('ALIGN_LLM_PROVIDER', 'openrouter');
    expect(hostedProviderConfigured()).toBe(true);
  });
});

describe('localModelReachable', () => {
  it('a custom endpoint on this machine that answers is a local model: any HTTP reply means a server is there', async () => {
    vi.stubEnv('ALIGN_LLM_BASE_URL', 'http://localhost:1234/v1/');
    mockFetch.mockResolvedValueOnce(new Response('not found', { status: 404 }));
    expect(await localModelReachable()).toBe(true);
    const [url, init] = mockFetch.mock.calls[0] as [string, { signal?: AbortSignal }];
    expect(url).toBe('http://localhost:1234/v1/models');
    expect(init.signal).toBeInstanceOf(AbortSignal); // bounded: the hook is waiting on this
  });

  it('a stopped custom endpoint on this machine, and no Ollama, is no local model', async () => {
    vi.stubEnv('ALIGN_LLM_BASE_URL', 'http://localhost:1234/v1');
    mockFetch.mockRejectedValue(new TypeError('fetch failed: ECONNREFUSED'));
    expect(await localModelReachable()).toBe(false);
    // Both were asked: the custom endpoint, then the Ollama it would fall through to.
    expect(mockFetch.mock.calls.map((c) => String(c[0]))).toEqual(['http://localhost:1234/v1/models', 'http://localhost:11434/api/tags']);
  });

  it('a stopped custom endpoint with a local Ollama that has a model is still a local model', async () => {
    vi.stubEnv('ALIGN_LLM_BASE_URL', 'http://localhost:1234/v1');
    mockFetch
      .mockRejectedValueOnce(new TypeError('fetch failed: ECONNREFUSED'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ models: [{ name: 'qwen2.5:7b' }] }), { status: 200 }));
    expect(await localModelReachable()).toBe(true);
  });

  it('the two probes run at once, so a custom endpoint that hangs does not hold up an Ollama that answers', async () => {
    vi.stubEnv('ALIGN_LLM_BASE_URL', 'http://localhost:1234/v1');
    mockFetch.mockImplementation((url: string) => (String(url).endsWith('/models')
      ? new Promise(() => {}) // accepts and never replies
      : Promise.resolve(new Response(JSON.stringify({ models: [{ name: 'qwen2.5:7b' }] }), { status: 200 }))));
    // One after the other, this would wait on the hung endpoint first: here the promise never settles.
    expect(await localModelReachable()).toBe(true);
  });

  it('a local custom endpoint does not excuse a remote OLLAMA_HOST: a stopped local server falls through to Ollama', async () => {
    vi.stubEnv('ALIGN_LLM_BASE_URL', 'http://localhost:1234/v1');
    vi.stubEnv('OLLAMA_HOST', 'https://ollama.example.com');
    expect(await localModelReachable()).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('an Ollama on the network, not on this machine, is not a local model', async () => {
    vi.stubEnv('OLLAMA_HOST', 'http://192.168.1.50:11434');
    expect(await localModelReachable()).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('a running Ollama with a model is reachable', async () => {
    mockFetch.mockImplementation(async (url: string) => (String(url).includes('/api/tags')
      ? { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:7b' }] }) }
      : { ok: false }));
    expect(await localModelReachable()).toBe(true);
    expect(String(mockFetch.mock.calls[0]?.[0])).toBe('http://localhost:11434/api/tags');
  });

  it('no Ollama answering -> not reachable', async () => {
    mockFetch.mockRejectedValue(new Error('ECONNREFUSED'));
    expect(await localModelReachable()).toBe(false);
  });

  it('Ollama with no model installed -> not reachable', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ models: [] }) });
    expect(await localModelReachable()).toBe(false);
  });

  it('an OLLAMA_HOST that is not on this machine is not a local model, and is not even probed', async () => {
    vi.stubEnv('OLLAMA_HOST', 'https://ollama.example.com');
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ models: [{ name: 'qwen2.5:7b' }] }) });
    expect(await localModelReachable()).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
