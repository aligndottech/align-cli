import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The on-device runtime and model are downloaded on first use. getEmbedding must
// surface a clear, actionable error when the platform has no runtime or the download fails -
// never a raw fetch or dlopen error.
const native = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('../lib/local-embeddings-native.js', () => ({ createNativeEmbeddingPipeline: native.create }));

describe('getEmbedding error surfacing (npm distribution)', () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock('../lib/distribution.js');
    vi.unstubAllEnvs();
    native.create.mockReset();
  });

  it('says a platform without a runtime bundle is a platform limit, and points at cloud mode', async () => {
    const { EmbeddingAssetsMissing } = await import('../lib/embedding-runtime.js');
    native.create.mockRejectedValue(new EmbeddingAssetsMissing('No runtime for sunos-x64', 'unsupported-platform'));
    const { getEmbedding } = await import('../lib/local-embeddings.js');
    await expect(getEmbedding('hello')).rejects.toThrow(/not available on this platform[\s\S]*align login[\s\S]*reinstall on a supported platform/i);
  });

  it('passes the hook-safe "not downloaded yet" message through unchanged', async () => {
    const { EmbeddingAssetsMissing } = await import('../lib/embedding-runtime.js');
    native.create.mockRejectedValue(new EmbeddingAssetsMissing('The on-device embedding runtime is not downloaded yet. Run `align doctor`', 'not-downloaded'));
    const { getEmbedding } = await import('../lib/local-embeddings.js');
    await expect(getEmbedding('hello')).rejects.toThrow('The on-device embedding runtime is not downloaded yet. Run `align doctor`');
  });

  it('surfaces a clear error when the download fails, naming the cause and the cloud fallback', async () => {
    const { DownloadError } = await import('../lib/verified-download.js');
    native.create.mockRejectedValue(new DownloadError('network', 'could not reach github.com: getaddrinfo ENOTFOUND'));
    const { getEmbedding } = await import('../lib/local-embeddings.js');
    await expect(getEmbedding('hello')).rejects.toThrow(/embedding model[\s\S]*connection or proxy[\s\S]*align login[\s\S]*ENOTFOUND/i);
  });

  // align-cli#764 item 1: a model that is on disk and fails to load is not a connection problem.
  it('does not blame the connection when a downloaded model fails to load', async () => {
    const root = path.join(os.tmpdir(), 'shared-cache-here');
    vi.stubEnv('ALIGN_MODEL_CACHE', root);
    native.create.mockRejectedValue(new Error("Load model from C:\\cache\\model_quantized.onnx failed:system error number 3. File doesn't exist"));
    const { getEmbedding } = await import('../lib/local-embeddings.js');
    const message = await getEmbedding('hello').then(() => '', (e: Error) => e.message);
    expect(message).toMatch(/on-device embedding model[\s\S]*not a download problem[\s\S]*align login[\s\S]*File doesn't exist/);
    expect(message).not.toMatch(/internet|proxy/i);
    // ALIGN_MODEL_CACHE can be a shared cache or a home folder, so only Align's own folders under it are named.
    expect(message).toContain(path.join(root, 'hf', 'Xenova', 'all-MiniLM-L6-v2'));
    expect(message).toContain(path.join(root, 'ort'));
    expect(message.split(root + path.sep)).toHaveLength(message.split(root).length);
  });

  it('shares one setup between concurrent first calls instead of downloading once per caller', async () => {
    let release!: () => void;
    native.create.mockReturnValue(new Promise((r) => { release = () => r(async () => [{ data: new Float32Array(384) }]); }));
    const { getEmbedding } = await import('../lib/local-embeddings.js');
    const calls = [getEmbedding('a'), getEmbedding('b'), getEmbedding('c')];
    release();
    await Promise.all(calls);
    expect(native.create).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failed setup: the next call tries again', async () => {
    native.create.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(async () => [{ data: new Float32Array(384) }]);
    const { getEmbedding } = await import('../lib/local-embeddings.js');
    await expect(getEmbedding('a')).rejects.toThrow(/offline/);
    await expect(getEmbedding('a')).resolves.toBeInstanceOf(Float32Array);
  });
});

// The binary bundles a WASM backend and registers it at startup, so it should
// never reach the native loader. If it does, its own build is broken - and the npm-shaped advice
// ("reinstall on a supported platform") is unfollowable for someone who downloaded a binary.
describe('getEmbedding error surfacing (binary distribution)', () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock('../lib/distribution.js');
    native.create.mockReset();
  });

  it('blames the connection for a WASM backend only when the download failed', async () => {
    vi.doMock('../lib/distribution.js', () => ({ alignDistribution: () => 'binary' }));
    const { DownloadError } = await import('../lib/verified-download.js');
    const { getEmbedding, setEmbeddingBackend } = await import('../lib/local-embeddings.js');
    setEmbeddingBackend(async () => { throw new DownloadError('network', 'could not reach huggingface.co'); });
    await expect(getEmbedding('hello')).rejects.toThrow(/connection or proxy[\s\S]*could not reach huggingface\.co/i);
    setEmbeddingBackend(async () => { throw new Error('no available backend found'); });
    const message = await getEmbedding('hello').then(() => '', (e: Error) => e.message);
    expect(message).toMatch(/not a download problem[\s\S]*no available backend found/);
    expect(message).not.toMatch(/internet|proxy/i);
  });

  // The binary writes its model files straight into the cache root, so it has no folder of its own to name.
  it('names the files it used, never the cache directory they sit in', async () => {
    vi.doMock('../lib/distribution.js', () => ({ alignDistribution: () => 'binary' }));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-cache-'));
    try {
      fs.writeFileSync(path.join(root, 'someone-elses-file'), 'keep');
      const { modelFileCache } = await import('../lib/model-cache.js');
      const { getEmbedding, setEmbeddingBackend } = await import('../lib/local-embeddings.js');
      setEmbeddingBackend(async () => {
        const cache = modelFileCache(root);
        await cache.put('https://huggingface.co/m/model.onnx', new Response('weights'));
        await cache.match('https://huggingface.co/m/model.onnx');
        throw new Error('protobuf parsing failed');
      });
      const message = await getEmbedding('hello').then(() => '', (e: Error) => e.message);
      const ours = fs.readdirSync(root).filter((f) => f !== 'someone-elses-file');
      expect(ours).toHaveLength(1);
      expect(message).toContain(path.join(root, ours[0]!));
      expect(message.split(root + path.sep)).toHaveLength(message.split(root).length);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('gives no delete advice when the binary read no cached file', async () => {
    vi.doMock('../lib/distribution.js', () => ({ alignDistribution: () => 'binary' }));
    const { getEmbedding, setEmbeddingBackend } = await import('../lib/local-embeddings.js');
    setEmbeddingBackend(async () => { throw new Error('no available backend found'); });
    const message = await getEmbedding('hello').then(() => '', (e: Error) => e.message);
    expect(message).toContain('not a download problem');
    expect(message).not.toMatch(/delete/i);
  });

  it('names a missing WASM backend as a build defect, not a platform limit, and never tries the native path', async () => {
    vi.doMock('../lib/distribution.js', () => ({ alignDistribution: () => 'binary' }));
    const { getEmbedding } = await import('../lib/local-embeddings.js');
    await expect(getEmbedding('hello')).rejects.toThrow(/standalone binary did not register/i);
    expect(native.create).not.toHaveBeenCalled();
  });
});
