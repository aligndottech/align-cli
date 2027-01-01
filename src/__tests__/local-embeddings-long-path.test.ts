/**
 * align-cli#764 item 1: on Windows ONNX Runtime cannot open a model path of 260 characters or more
 * (its C++ loader has no long-path prefix; Node's fs does). So the model goes to it as bytes.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as Runtime from '../lib/embedding-runtime.js';

const MAX_PATH = 260;
const MODEL_BYTES = Buffer.from('not really onnx, but these exact bytes');
const state = vi.hoisted(() => ({ model: '', received: [] as unknown[] }));

vi.mock('../lib/embedding-runtime.js', async (orig) => ({
  ...(await orig<typeof Runtime>()),
  ensureRuntime: async () => 'unused',
  ensureModel: async () => state.model,
  loadOrt: () => ({
    InferenceSession: {
      // What the real Windows loader does with a long path string.
      create: async (model: unknown) => {
        state.received.push(model);
        if (typeof model === 'string' && model.length >= MAX_PATH) {
          throw new Error(`Load model from ${model} failed:system error number 3. File doesn't exist`);
        }
        return { inputNames: ['input_ids'], outputNames: ['h'], run: async () => ({ h: { data: new Float32Array(384 * 8).fill(1) } }) };
      },
    },
    Tensor: class { constructor(readonly type: string, readonly data: BigInt64Array, readonly dims: number[]) {} },
  }),
}));

import { createNativeEmbeddingPipeline } from '../lib/local-embeddings-native.js';

describe('the native model load from a cache path longer than Windows MAX_PATH', () => {
  let base = '';
  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'align-long-'));
    state.model = join(base, 'a'.repeat(100), 'b'.repeat(100), 'c'.repeat(80));
    mkdirSync(join(state.model, 'onnx'), { recursive: true });
    writeFileSync(join(state.model, 'onnx', 'model_quantized.onnx'), MODEL_BYTES);
    writeFileSync(join(state.model, 'tokenizer.json'), JSON.stringify({
      version: '1.0', added_tokens: [], normalizer: null, pre_tokenizer: { type: 'Whitespace' }, post_processor: null,
      decoder: null, model: { type: 'WordLevel', vocab: { '[UNK]': 0, hello: 1 }, unk_token: '[UNK]' },
    }));
    writeFileSync(join(state.model, 'tokenizer_config.json'), '{}');
  });
  afterAll(() => { rmSync(base, { recursive: true, force: true }); });

  it('hands ONNX Runtime the model bytes, never the path', async () => {
    expect(join(state.model, 'onnx', 'model_quantized.onnx').length).toBeGreaterThan(MAX_PATH);
    const pipe = await createNativeEmbeddingPipeline();
    await expect(pipe('hello', {})).resolves.toHaveLength(1);
    const model = state.received[0] as Uint8Array;
    expect(Buffer.from(model).equals(MODEL_BYTES)).toBe(true);
  });
});
