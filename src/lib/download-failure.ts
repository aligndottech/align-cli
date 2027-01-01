/**
 * transformers.js (the standalone binary's loader) throws a plain Error for a failed download, the
 * same as for a model that will not load. This tells them apart, so only a real download failure is
 * reported as a connection problem (#764). The npm loader needs none of this: fetchVerified already
 * throws DownloadError.
 */
import { DownloadError } from './verified-download.js';

/**
 * The wording transformers.js uses for an HTTP error, and what a connection that drops mid-body reads like. Bun reports a
 * body that fails after the answer started as `<code> fetching "<url>"` (ZlibError, InvalidHTTPResponse, ...).
 */
const DOWNLOAD_ERROR = /while trying to load file|(Unauthorized|Forbidden) access to file|Could not locate file|fetch failed|fetching "https?:|TimeoutError|timed out|terminated|unable to connect|socket connection|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN/i;

export async function asDownloadError<T>(env: { fetch: typeof fetch }, build: () => Promise<T>): Promise<T> {
  const real = env.fetch;
  let failed: 'network' | 'http' | null = null;
  env.fetch = (async (...args: Parameters<typeof fetch>) => {
    try {
      const res = await real(...args);
      // 404 is how an optional file says it does not exist.
      if (!res.ok && res.status !== 404) failed = 'http';
      return res;
    } catch (err) {
      failed = 'network';
      throw err;
    }
  }) as typeof fetch;
  try {
    return await build();
  } catch (err) {
    const message = (err as Error).message;
    // `failed` is set inside the fetch wrapper, which the compiler cannot see.
    const kind = failed as 'network' | 'http' | null;
    if (kind === null && !DOWNLOAD_ERROR.test(`${(err as Error).name} ${message}`)) throw err;
    throw new DownloadError(kind ?? 'network', message);
  } finally {
    env.fetch = real;
  }
}
