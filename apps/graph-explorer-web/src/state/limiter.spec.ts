import { describe, expect, it } from 'vitest';
import { deferred } from '../test/builders';
import { createLimiter } from './limiter';

describe('limiter', () => {
  it('9ff9ba0e AC-UI43 never runs more than max tasks at once and keeps FIFO order', async () => {
    const limiter = createLimiter(3);
    const gates = Array.from({ length: 7 }, () => deferred<void>());
    const started: number[] = [];
    const runs = gates.map((g, i) =>
      limiter.run(async () => {
        started.push(i);
        await g.promise;
        return i;
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual([0, 1, 2]);
    expect(limiter.inFlight).toBe(3);
    gates[1]?.resolve();
    await runs[1];
    await Promise.resolve();
    expect(started).toEqual([0, 1, 2, 3]);
    for (const g of gates) g.resolve();
    expect(await Promise.all(runs)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(limiter.peak).toBe(3);
    expect(limiter.inFlight).toBe(0);
  });

  it('9ff9ba0e AC-UI43 a task that throws releases its slot', async () => {
    const limiter = createLimiter(1);
    await expect(limiter.run(async () => { throw new Error('x'); })).rejects.toThrow('x');
    await expect(limiter.run(async () => 'ok')).resolves.toBe('ok');
    expect(limiter.inFlight).toBe(0);
  });

  it('9ff9ba0e AC-UI43 a queued task whose signal aborts is dropped without running', async () => {
    const limiter = createLimiter(1);
    const gate = deferred<void>();
    const first = limiter.run(() => gate.promise);
    const controller = new AbortController();
    let ran = false;
    const queued = limiter.run(async () => { ran = true; }, controller.signal);
    controller.abort();
    await expect(queued).rejects.toMatchObject({ code: 'E_ABORTED' });
    gate.resolve();
    await first;
    expect(ran).toBe(false);
    await expect(limiter.run(async () => 1, AbortSignal.abort())).rejects.toMatchObject({ code: 'E_ABORTED' });
  });

  it('9ff9ba0e AC-UI43 rejects a non-positive max', () => {
    expect(() => createLimiter(0)).toThrow(RangeError);
    expect(() => createLimiter(1.5)).toThrow(RangeError);
  });
});
