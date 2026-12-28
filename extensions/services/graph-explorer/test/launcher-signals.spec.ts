/**
 * The service entrypoint stops the launcher (and so its apigen children) on
 * TERM, INT and HUP.
 */
import { describe, expect, it, vi } from 'vitest';

const stop = vi.fn(async () => undefined);
vi.mock('../src/launcher/bootstrap.js', () => ({ buildLauncher: () => ({ start: async () => undefined, stop }) }));
vi.mock('@adhd/sox-telemetry', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  initTelemetry: () => undefined,
}));

describe('graph-explorer entrypoint signals', () => {
  it('stops the launcher on SIGTERM, SIGINT and SIGHUP', async () => {
    const listeners = new Map<string, () => void>();
    const on = vi.spyOn(process, 'on').mockImplementation(((event: string, listener: () => void) => {
      listeners.set(event, listener);
      return process;
    }) as never);
    try {
      const { main } = await import('../src/launcher/main.js');
      await main();
    } finally {
      on.mockRestore();
    }
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
      stop.mockClear();
      expect(listeners.has(signal), signal).toBe(true);
      listeners.get(signal)?.();
      expect(stop, signal).toHaveBeenCalledTimes(1);
    }
  });
});
