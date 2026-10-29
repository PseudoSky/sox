/** A small async semaphore: at most `max` tasks run at once; the rest wait in FIFO order. */
import { abortedError } from '../api/errors';

export interface Limiter {
  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  readonly inFlight: number;
  /** Highest number of tasks that were ever in flight together (for assertions). */
  readonly peak: number;
}

export function createLimiter(max: number): Limiter {
  if (!Number.isInteger(max) || max < 1) throw new RangeError(`limiter max must be a positive integer, got ${max}`);
  let active = 0;
  let peak = 0;
  const waiting: Array<() => void> = [];

  const release = (): void => {
    active--;
    const next = waiting.shift();
    if (next !== undefined) next();
  };

  const acquire = (signal: AbortSignal | undefined): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(abortedError());
        return;
      }
      const start = (): void => {
        signal?.removeEventListener('abort', onAbort);
        active++;
        if (active > peak) peak = active;
        resolve();
      };
      const onAbort = (): void => {
        const i = waiting.indexOf(start);
        if (i >= 0) waiting.splice(i, 1);
        reject(abortedError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (active < max) start();
      else waiting.push(start);
    });

  return {
    async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      await acquire(signal);
      try {
        return await task();
      } finally {
        release();
      }
    },
    get inFlight() {
      return active;
    },
    get peak() {
      return peak;
    },
  };
}
