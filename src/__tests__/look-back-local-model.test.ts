/** `--local-model`: the change must never reach a hosted provider, even with a key exported. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { callChatDetailed } from '../lib/local-llm.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function network(models: string[] | null) {
  const urls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
    urls.push(String(url));
    if (models === null) throw new Error('connect ECONNREFUSED');
    if (String(url).endsWith('/api/tags')) return new Response(JSON.stringify({ models: models.map((name) => ({ name })) }));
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

  it('refuses an Ollama host that is another machine, sending nothing', async () => {
    vi.stubEnv('OLLAMA_HOST', 'http://models.example.com:11434');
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
