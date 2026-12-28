import { log } from '@adhd/sox-telemetry';

/**
 * ONNX Runtime does not skip a provider it cannot load: the session fails even
 * with 'cpu' later in the list (a Linux x64 host without CUDA libraries). Load
 * with the preferred list, and on failure with cpu alone.
 */
export async function initWithCpuFallback<P extends string, T>(
  providers: P[],
  init: (providers: P[]) => Promise<T>,
): Promise<{ value: T; provider: P }> {
  try {
    return { value: await init(providers), provider: providers[0] as P };
  } catch (error) {
    if (providers[0] === 'cpu') throw error;
    log.warn('embedding_provider.fastembed.execution_provider_unavailable', {
      provider: providers[0],
      error: error instanceof Error ? error.message : String(error),
    });
    return { value: await init(['cpu' as P]), provider: 'cpu' as P };
  }
}
