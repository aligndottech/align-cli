/** "Stays on this machine" is loopback only: a private network, a name a resolver answers and a proxy are all a no. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isThisMachine, whyNotThisMachine } from '../lib/this-machine.js';

const PROXY_VARS = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'NO_PROXY', 'NODE_USE_ENV_PROXY', 'NODE_OPTIONS'];
beforeEach(() => { for (const v of PROXY_VARS) vi.stubEnv(v, undefined); });
afterEach(() => vi.unstubAllEnvs());

describe('this machine', () => {
  it.each(['http://localhost:11434', 'http://127.0.0.1:11434', 'http://127.1:8080/v1', 'http://[::1]:11434', 'http://0.0.0.0:11434', 'https://LOCALHOST'])(
    'is %s', (url) => expect(isThisMachine(url)).toBe(true));

  it.each([
    'http://192.168.1.20:11434', 'http://10.0.0.5:11434', 'http://172.16.0.9:1', 'http://models.local:11434', 'http://models.localhost:1',
    'http://host.docker.internal:11434', 'https://localhost.example.com', 'https://127.0.0.1.example.com', 'http://localhost@example.com', 'not a url', '',
  ])('is not %s', (url) => expect(isThisMachine(url)).toBe(false));
});

describe('a proxy would carry even a loopback request away', () => {
  const URL_ = 'http://localhost:11434';
  /** Lower case: Windows has one variable under both spellings, so which one is named there is not ours to pick. */
  const why = (url: string) => whyNotThisMachine(url)?.toLowerCase();

  it.each([['HTTP_PROXY'], ['http_proxy'], ['ALL_PROXY']])('%s counts once this process reads it', (name) => {
    vi.stubEnv(name, 'http://proxy.example.com:3128');
    expect(whyNotThisMachine(URL_)).toBeNull();
    vi.stubEnv('NODE_USE_ENV_PROXY', '1');
    expect(why(URL_)).toContain(name.toLowerCase());
  });

  it('does not count when NO_PROXY names the host, or the proxy is for the other scheme', () => {
    vi.stubEnv('NODE_USE_ENV_PROXY', '1');
    vi.stubEnv('HTTP_PROXY', 'http://proxy.example.com:3128');
    vi.stubEnv('NO_PROXY', 'example.com, localhost');
    expect(whyNotThisMachine(URL_)).toBeNull();
    expect(why('http://127.0.0.1:11434')).toContain('http_proxy');
    vi.stubEnv('NO_PROXY', '::1');
    expect(whyNotThisMachine('http://[::1]:11434')).toBeNull();
    expect(whyNotThisMachine('https://127.0.0.1:1')).toBeNull();
  });

  it('counts when only one of two set NO_PROXY spellings names the host', () => {
    vi.stubEnv('NODE_USE_ENV_PROXY', '1');
    vi.stubEnv('HTTP_PROXY', 'http://proxy.example.com:3128');
    vi.stubEnv('NO_PROXY', 'localhost');
    // On Windows the two names are one variable, so there is nothing to disagree.
    vi.stubEnv('no_proxy', 'example.com');
    expect(why(URL_)).toContain('http_proxy');
  });

  it('is read from NODE_OPTIONS too', () => {
    vi.stubEnv('HTTP_PROXY', 'http://proxy.example.com:3128');
    vi.stubEnv('NODE_OPTIONS', '--use-env-proxy');
    expect(why(URL_)).toContain('http_proxy');
  });
});
