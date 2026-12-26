/**
 * Does a request to this URL stay on this machine? Asked where the promise is "your code does not leave this
 * machine", so every doubt is a no. It is stricter than `isLocalEndpoint` (local-llm.ts), which also counts a
 * private network: right for how long to wait, wrong here, because a 10.x address is somebody else's server.
 */

/** Loopback only. A `.localhost` name and Docker's host names go through a resolver, so they do not count. */
export function isThisMachine(url: string): boolean {
  let host: string;
  try {
    // The URL parser rewrites every other spelling of an IPv4 address (127.1, 0x7f000001) to the dotted one.
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  // 0.0.0.0 is what OLLAMA_HOST holds when Ollama is told to listen everywhere; connecting to it is loopback.
  return host === 'localhost' || host === '[::1]' || host === '0.0.0.0' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** Does this process send plain `fetch` calls through the proxy variables? Bun always does, Node only when told to. */
function readsProxyVariables(): boolean {
  return process.versions['bun'] !== undefined
    || process.env['NODE_USE_ENV_PROXY'] === '1'
    || [...process.execArgv, process.env['NODE_OPTIONS'] ?? ''].some((a) => a.includes('--use-env-proxy'));
}

/** The name of the proxy variable that would carry this request, loopback included, or null when it goes direct. */
export function proxyInTheWay(url: string): string | null {
  if (!readsProxyVariables()) return null;
  const { protocol, hostname, host } = new URL(url);
  const own = protocol === 'https:' ? ['https_proxy', 'HTTPS_PROXY'] : ['http_proxy', 'HTTP_PROXY'];
  const name = [...own, 'all_proxy', 'ALL_PROXY'].find((n) => process.env[n]);
  if (!name) return null;
  // Runtimes differ on which spelling of NO_PROXY wins, so every one that is set must name the host.
  const exempt = ['no_proxy', 'NO_PROXY'].map((n) => process.env[n]).filter((v): v is string => Boolean(v));
  const names = (list: string) => list.toLowerCase().split(/[\s,]+/).some((d) => d === '*' || d === hostname || d === host || `[${d}]` === hostname);
  return exempt.length > 0 && exempt.every(names) ? null : name;
}

/** Why a request to this URL could leave this machine, in words for the user, or null when it cannot. */
export function whyNotThisMachine(url: string): string | null {
  if (!isThisMachine(url)) return 'its address is not this machine';
  const proxy = proxyInTheWay(url);
  return proxy ? `${proxy} would carry the request to a proxy (add localhost,127.0.0.1 to NO_PROXY)` : null;
}
