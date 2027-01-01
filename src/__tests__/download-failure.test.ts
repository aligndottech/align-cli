/**
 * align-cli#764 item 1: the binary's loader (transformers.js) throws plain Errors for a failed
 * download, and for everything else. Only the first kind may be reported as a connection problem.
 */
import { describe, expect, it } from 'vitest';
import { asDownloadError } from '../lib/download-failure.js';
import { DownloadError } from '../lib/verified-download.js';

const env = (fetchImpl: typeof fetch): { fetch: typeof fetch } => ({ fetch: fetchImpl });
const answers = (status: number) => (async () => new Response('', { status })) as unknown as typeof fetch;
const caught = (p: Promise<unknown>): Promise<Error> => p.then(() => { throw new Error('did not throw'); }, (e: Error) => e);

describe('asDownloadError', () => {
  it('turns a failure after a rejected fetch into a DownloadError that keeps the message', async () => {
    const e = env((async () => { throw new TypeError('Unable to connect'); }) as unknown as typeof fetch);
    const err = await caught(asDownloadError(e, async () => { await e.fetch('https://huggingface.co/x'); }));
    expect(err).toBeInstanceOf(DownloadError);
    expect((err as DownloadError).kind).toBe('network');
    expect(err.message).toContain('Unable to connect');
  });

  it('does the same after an HTTP error answer', async () => {
    const e = env(answers(503));
    const err = await caught(asDownloadError(e, async () => { await e.fetch('https://huggingface.co/x'); throw new Error('boom'); }));
    expect(err).toBeInstanceOf(DownloadError);
    expect((err as DownloadError).kind).toBe('http');
  });

  // A 404 on an optional file is normal, so it must not mark a later load error as a download problem.
  it('leaves a load error alone, even after a 404 for an optional file', async () => {
    const e = env(answers(404));
    const boom = new Error('no available backend found');
    const err = await caught(asDownloadError(e, async () => { await e.fetch('https://huggingface.co/optional'); throw boom; }));
    expect(err).toBe(boom);
  });

  it.each([
    'Could not locate file: "https://huggingface.co/m/tokenizer.json".',
    'Unauthorized access to file: "https://huggingface.co/m/config.json".',
    'Internal server error error occurred while trying to load file: "https://huggingface.co/m".',
    'terminated',
  ])('recognises a download failure that fetch did not report: %s', async (message) => {
    const err = await caught(asDownloadError(env(answers(200)), async () => { throw new Error(message); }));
    expect(err).toBeInstanceOf(DownloadError);
  });

  it('puts the original fetch back, after success and after failure', async () => {
    const real = answers(200);
    const e = env(real);
    await expect(asDownloadError(e, async () => 'ok')).resolves.toBe('ok');
    expect(e.fetch).toBe(real);
    await caught(asDownloadError(e, async () => { throw new Error('x'); }));
    expect(e.fetch).toBe(real);
  });
});

describe('asDownloadError, the errors Bun reports once the answer has started arriving', () => {
  const named = (name: string, message: string, code?: string): Error => Object.assign(new Error(message), { name, ...(code ? { code } : {}) });

  it.each([
    ['a timeout', named('TimeoutError', 'The operation timed out.')],
    ['a broken compressed body', named('Error', 'ZlibError fetching "https://huggingface.co/m/onnx". For more information, pass `verbose: true`', 'ZlibError')],
    ['a garbled reply', named('Error', 'InvalidHTTPResponse fetching "https://huggingface.co/m". For more information, pass `verbose: true`', 'InvalidHTTPResponse')],
  ])('calls %s a download failure', async (_label, thrown) => {
    const err = await caught(asDownloadError(env(answers(200)), async () => { throw thrown; }));
    expect(err).toBeInstanceOf(DownloadError);
    expect(err.message).toBe(thrown.message);
  });
});
