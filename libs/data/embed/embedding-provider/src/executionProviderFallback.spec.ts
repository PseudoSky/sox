import { describe, expect, it, vi } from 'vitest';
import { initWithCpuFallback } from './executionProviderFallback.js';

// The message onnxruntime gives on a Linux x64 host with no CUDA libraries.
const NO_CUDA = 'Failed to load library libonnxruntime_providers_cuda.so';

describe('initWithCpuFallback', () => {
  it('retries on cpu alone when the preferred provider cannot load, and reports cpu', async () => {
    const init = vi.fn(async (providers: string[]) => {
      if (providers.includes('cuda')) throw new Error(NO_CUDA);
      return 'embedder';
    });
    await expect(initWithCpuFallback(['cuda', 'cpu'], init)).resolves.toEqual({ value: 'embedder', provider: 'cpu' });
    expect(init.mock.calls.map((c) => c[0])).toEqual([['cuda', 'cpu'], ['cpu']]);
  });

  it('keeps the preferred provider when it loads', async () => {
    const init = vi.fn(async () => 'embedder');
    await expect(initWithCpuFallback(['coreml', 'cpu'], init)).resolves.toEqual({ value: 'embedder', provider: 'coreml' });
    expect(init).toHaveBeenCalledTimes(1);
  });

  it('surfaces the cpu error when cpu fails too', async () => {
    const init = vi.fn(async (providers: string[]) => {
      throw new Error(providers[0] === 'cpu' ? 'model missing' : NO_CUDA);
    });
    await expect(initWithCpuFallback(['cuda', 'cpu'], init)).rejects.toThrow('model missing');
  });

  it('does not retry a cpu-only list', async () => {
    const init = vi.fn(async () => {
      throw new Error('model missing');
    });
    await expect(initWithCpuFallback(['cpu'], init)).rejects.toThrow('model missing');
    expect(init).toHaveBeenCalledTimes(1);
  });
});
