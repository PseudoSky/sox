/**
 * Failure mode guarded: a SIGTERM that lands while `start()` is still parked on an await (startup reap, listener bind,
 * port pick) lets `start()` resume and spawn an apigen child after the shutdown already ran, so `exit(0)` orphans the
 * pair; and a requested stop that releases the listen port (the singleton lock) before its final reap lets a second
 * instance bind in the gap, after which the old instance's reap kills the winner's child.
 * Tier: S (real launcher over real loopback sockets; `child_process.spawn`, the reaper and the process exit are doubles).
 * Gap statement: a double cannot show that a real `apigen-cli serve` pair is gone after a mid-startup SIGTERM or that the
 * real `reapBySource` of the old instance spares the winner's pair; `launcher.e2e.spec.ts` (tier P) holds the real-process
 * half of AC-G73 for the steady state, and the identity filter itself is held by `launcher-reap-identity.spec.ts`.
 * Cites: item 29965fde (G-5), AC-G73 (zero child processes after SIGTERM), AC-G28 (the listener is the singleton lock).
 * Tags: lifecycle, concurrency
 *
 * Light risk map:
 *   AC-G73 -> start() resuming after stop() and spawning (parked at the startup reap, at the bind, at the port pick); a
 *             listener left bound after a stop that landed mid-bind.
 *   AC-G28 -> the port released before the final reap, so a second instance can take the lock and be reaped by the first.
 */
import http from 'node:http';
import { listenGuarded } from '@adhd/sox-listen-guard';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLauncher, productionBind } from '../src/launcher/launcher';
import { makeHarness } from './helpers/launcher-harness';
import type { Harness } from './helpers/launcher-harness';

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const ID = '29965fde';
const harnesses: Harness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((x) => x.cleanup()));
});
async function make(options: Parameters<typeof makeHarness>[0] = {}): Promise<Harness> {
  const harness = await makeHarness(options);
  harnesses.push(harness);
  return harness;
}
interface Gate {
  readonly open: () => void;
  readonly wait: Promise<void>;
}
function gate(): Gate {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { open, wait };
}
const until = async (predicate: () => boolean): Promise<void> => {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition never became true');
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe(`${ID} AC-G73: a stop that lands while start() is parked never leaves a spawned child behind`, () => {
  it('stop() during the startup reap: no child is spawned, the listener is closed, exit is 0', async () => {
    const reapGate = gate();
    const h = await make({ reap: () => reapGate.wait });
    const started = h.launcher.start();
    await until(() => h.reaps.length === 1); // start() is parked at `await reapQuietly('startup')`
    const stopped = h.launcher.stop();
    reapGate.open();
    await started;
    await stopped;
    expect(h.spawns).toHaveLength(0);
    expect(h.child.kills).toHaveLength(0);
    expect(h.launcher.server.listening).toBe(false);
    expect(h.exits).toEqual([0]);
  });

  it('stop() during the listener bind: no child is spawned and the late-bound listener is released', async () => {
    const bindGate = gate();
    const h = await make({
      bind: async (server, port) => {
        await bindGate.wait;
        return productionBind(server, port);
      },
    });
    const started = h.launcher.start();
    await until(() => h.order.includes('listen')); // start() is parked inside `await deps.bind`
    const stopped = h.launcher.stop();
    bindGate.open();
    await started;
    await stopped;
    expect(h.spawns).toHaveLength(0);
    expect(h.reaps.every((token) => token === '/fake/ext/src/client.ts')).toBe(true);
    expect(h.launcher.server.listening).toBe(false);
    expect(h.exits[0]).toBe(0);
  });

  it('stop() during the port pick: no child is spawned, exit is 0', async () => {
    const pickGate = gate();
    const h = await make();
    const launcher = createLauncher(h.config, {
      ...h.deps,
      pickPort: async () => {
        h.order.push('pickPort');
        await pickGate.wait;
        return h.front.port;
      },
    });
    const started = launcher.start();
    await until(() => h.order.includes('pickPort')); // start() is parked at `await deps.pickPort()`
    const stopped = launcher.stop();
    pickGate.open();
    await started;
    await stopped;
    expect(h.spawns).toHaveLength(0);
    expect(h.child.kills).toHaveLength(0);
    expect(launcher.server.listening).toBe(false);
    expect(h.exits).toEqual([0]);
  });
});

describe(`${ID} AC-G73 / AC-G28: the listen port is the singleton lock and is released only after the final reap`, () => {
  it('a second instance cannot bind while the first instance is still terminating its child and reaping', async () => {
    const seenDuringFinalReap: Array<{ ok: boolean }> = [];
    let h: Harness | undefined;
    h = await make({
      reap: async () => {
        if (h?.reaps.length !== 2) return; // the startup reap is call 1; the shutdown reap is call 2 (recorded before this runs)
        const rival = http.createServer();
        const outcome = await listenGuarded(rival, { host: '127.0.0.1', port: h.port });
        seenDuringFinalReap.push({ ok: outcome.ok });
        if (outcome.ok) await new Promise<void>((resolve) => rival.close(() => resolve()));
      },
    });
    await h.launcher.start();
    expect(await h.launcher.whenReady()).toBe(true);
    await h.launcher.stop();
    expect(seenDuringFinalReap).toEqual([{ ok: false }]);
    expect(h.launcher.server.listening).toBe(false);
    expect(h.exits).toEqual([0]);
  });
});
