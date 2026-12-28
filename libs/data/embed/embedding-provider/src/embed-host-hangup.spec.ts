/**
 * The detached embed host retires in order (listener closed, pool terminated) on
 * TERM, INT and HUP, and leaves no private child behind.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { FunneledFastembedClient } from './funnelClient.js';
import {
  applyEnv,
  destroyFunnelDir,
  funnelEnvVars,
  hostPids,
  killPid,
  makeFunnelDir,
  pidAlive,
  pidsMatching,
  readHostTelemetry,
  waitFor,
} from './test-support/funnelHarness.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

describe('embed host signals', () => {
  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('%s retires the host and its pool', async (signal) => {
    const f = makeFunnelDir(`sox-ehsig-${signal}`);
    cleanups.push(() => destroyFunnelDir(f));
    cleanups.push(applyEnv(funnelEnvVars(f)));

    const client = new FunneledFastembedClient();
    await client.request({ type: 'init', model: 'stub', cacheDir: f.cache }, 30_000);
    const [pid] = hostPids(f.shimPath);
    expect(pid).toBeDefined();

    killPid(pid as number, signal);

    await waitFor(() => !pidAlive(pid as number), 15_000, 'host exit');
    const fired = readHostTelemetry(f.home).filter((r) => JSON.stringify(r).includes(`signal:${signal}`));
    expect(fired.length, 'no ordered retirement was logged').toBeGreaterThan(0);
    await waitFor(() => pidsMatching(f.stubPath).length === 0, 10_000, 'private pool exit');
  }, 60_000);
});
