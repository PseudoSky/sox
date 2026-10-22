/**
 * fire-and-trace.90ba140a.spec.ts — 90ba140a AC-C9.
 *
 * Failure mode: the recluster request watcher fires `runPeriodicEnrichPassGuarded()`
 * without awaiting it; if the fire-and-forget loses its catch, a tick that throws
 * becomes an unhandled rejection (process-level) and is never traced.
 * Tier: S (pure helper, no I/O, nothing spawned).
 * Gap statement: this proves the helper routes errors; that the watcher call site
 * uses it is covered by the typecheck of index.ts (the old inline .catch is gone).
 * Item: 90ba140a AC-C9.
 *
 * Risk map (Light): rejection -> onError; sync throw -> onError; resolve -> no onError;
 * no unhandled rejection.
 *
 * Red run (recorded 2026-10-21, worktree k-r1): fault seeded in fire-and-trace.ts,
 * `started.catch(onError)` replaced by `void started` (the catch dropped).
 * Command: npx nx test memory-server -- src/fire-and-trace.90ba140a.spec.ts
 * Exit 1 (1 failed, 2 passed): `a rejecting fn delivers the error to onError ...`
 * AssertionError: expected "vi.fn()" to be called 1 times, but got 0 times.
 * Restored byte-identical (cmp) and re-run green: 3 passed, exit 0.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireAndTrace } from './fire-and-trace.js';

const flush = () => new Promise<void>((r) => setImmediate(r));

describe('90ba140a AC-C9 fireAndTrace', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  afterEach(() => { process.off('unhandledRejection', onUnhandled); unhandled.length = 0; });

  it('90ba140a AC-C9: a rejecting fn delivers the error to onError and raises no unhandled rejection', async () => {
    process.on('unhandledRejection', onUnhandled);
    const boom = new Error('tick exploded');
    const onError = vi.fn();
    fireAndTrace(() => Promise.reject(boom), onError);
    await flush();
    await flush();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(boom);
    expect(unhandled).toEqual([]);
  });

  it('90ba140a AC-C9: a synchronously throwing fn is also traced, not thrown at the caller', () => {
    const boom = new Error('sync');
    const onError = vi.fn();
    expect(() => fireAndTrace(() => { throw boom; }, onError)).not.toThrow();
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it('90ba140a AC-C9: a resolving fn runs once and never calls onError', async () => {
    const fn = vi.fn().mockResolvedValue('ok');
    const onError = vi.fn();
    fireAndTrace(fn, onError);
    await flush();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });
});
