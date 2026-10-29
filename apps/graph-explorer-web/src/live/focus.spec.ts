/**
 * Seeded faults for the correction tests (red against the pre-fix focus.ts, then green): m6 returns `refetched` for any
 * refresh status and calls `listSources` without a signal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UiRequestError } from '../api/errors';
import { createGraphStore } from '../state/store';
import { SOURCE, fakeApi, node, source, win } from '../test/builders';
import { FOCUS_PROBE_MIN_INTERVAL_MS, attachFocusRefetch, createFocusRefetch } from './focus';
import { createRefresher } from './refresh';

const T0 = 1_000_000;

async function setup(probeWatermark: string | null = 'w2') {
  let watermark = probeWatermark;
  const f = fakeApi({
    getOverview: async () => win([node('a')], [], { watermark: 'w1' }),
    listSources: async () => [source('s', { watermark })],
  });
  const store = createGraphStore({ api: f.api, now: Date.now });
  await store.getState().setSource('s', SOURCE);
  const refresher = createRefresher({ store, api: f.api, invalidator: { invalidateQueries: async () => undefined } });
  const refresh = vi.fn(refresher.refreshRoots);
  const focus = createFocusRefetch({ store, api: f.api, refresh });
  return { ...f, store, refresh, focus, setWatermark: (w: string | null) => (watermark = w) };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('focus refetch rule', () => {
  it('080bc7ba AC-G85b / AC-UI52 does nothing while less than 30 s have passed since the last fetch', async () => {
    const h = await setup();
    vi.setSystemTime(T0 + FOCUS_PROBE_MIN_INTERVAL_MS - 1);
    expect(await h.focus.check()).toBe('too-soon');
    expect(h.mocks.listSources).not.toHaveBeenCalled();
    expect(h.store.getState().lastProbedAt).toBeNull();
  });

  it('080bc7ba AC-G85b after >= 30 s probes listSources(probeIds=[activeSource]) once and records lastProbedAt', async () => {
    const h = await setup('w1');
    vi.setSystemTime(T0 + FOCUS_PROBE_MIN_INTERVAL_MS);
    expect(await h.focus.check()).toBe('unchanged');
    expect(h.mocks.listSources).toHaveBeenCalledTimes(1);
    expect(h.mocks.listSources.mock.calls[0]?.[0]).toEqual(['s']);
    expect(h.store.getState().lastProbedAt).toBe(T0 + FOCUS_PROBE_MIN_INTERVAL_MS);
  });

  it('080bc7ba AC-G85b a changed watermark refetches the roots and marks the fetch', async () => {
    const h = await setup('w2');
    vi.setSystemTime(T0 + 45_000);
    h.mocks.getOverview.mockImplementation(async () => win([node('a'), node('b')], [], { watermark: 'w2' }));
    expect(await h.focus.check()).toBe('refetched');
    expect(h.refresh).toHaveBeenCalledTimes(1);
    expect(h.store.getState().nodes['b']).toBeDefined();
    expect(h.store.getState().lastFetchedAt).toBe(T0 + 45_000);
    expect(h.store.getState().windowMeta.watermark).toBe('w2');
  });

  it('080bc7ba AC-G85b an unchanged watermark refetches nothing, and the 30 s window restarts at the probe (no re-probe on every focus)', async () => {
    const h = await setup('w1');
    vi.setSystemTime(T0 + 40_000);
    expect(await h.focus.check()).toBe('unchanged');
    expect(h.refresh).not.toHaveBeenCalled();
    const overviewCalls = h.mocks.getOverview.mock.calls.length;

    vi.setSystemTime(T0 + 40_000 + 29_999);
    expect(await h.focus.check()).toBe('too-soon');
    expect(h.mocks.listSources).toHaveBeenCalledTimes(1);

    vi.setSystemTime(T0 + 40_000 + 30_000);
    expect(await h.focus.check()).toBe('unchanged');
    expect(h.mocks.listSources).toHaveBeenCalledTimes(2);
    expect(h.mocks.getOverview.mock.calls.length).toBe(overviewCalls);
  });

  it('080bc7ba AC-G85b measures 30 s from max(lastFetchedAt, lastProbedAt): a recent fetch suppresses an old probe', async () => {
    const h = await setup('w1');
    h.store.getState().markProbed(T0 - 120_000);
    h.store.getState().markFetched(T0 + 100_000);
    vi.setSystemTime(T0 + 110_000);
    expect(await h.focus.check()).toBe('too-soon');
    expect(h.mocks.listSources).not.toHaveBeenCalled();
  });

  it('080bc7ba AC-G85b a null watermark does nothing but still records the probe', async () => {
    const h = await setup(null);
    vi.setSystemTime(T0 + 60_000);
    expect(await h.focus.check()).toBe('unknown-watermark');
    expect(h.refresh).not.toHaveBeenCalled();
    expect(h.store.getState().lastProbedAt).toBe(T0 + 60_000);
    expect(h.store.getState().lastFetchedAt).toBe(T0);
  });

  it('080bc7ba AC-G85b does nothing without an active source or before the first load', async () => {
    const f = fakeApi();
    const store = createGraphStore({ api: f.api, now: Date.now });
    const refresh = vi.fn(async () => ({}) as never);
    const focus = createFocusRefetch({ store, api: f.api, refresh });
    expect(await focus.check()).toBe('no-source');
    store.setState({ activeSourceId: 's' });
    expect(await focus.check()).toBe('not-loaded');
    expect(f.mocks.listSources).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('080bc7ba AC-G85b focus and visibilitychange firing together probe once', async () => {
    const h = await setup('w1');
    vi.setSystemTime(T0 + 60_000);
    const [a, b] = await Promise.all([h.focus.check(), h.focus.check()]);
    expect([a, b].sort()).toEqual(['in-flight', 'unchanged']);
    expect(h.mocks.listSources).toHaveBeenCalledTimes(1);
  });

  it('080bc7ba AC-G85b a failed probe raises offline, is recorded as a probe, and Retry probes again immediately', async () => {
    const h = await setup('w1');
    vi.setSystemTime(T0 + 60_000);
    h.mocks.listSources.mockRejectedValueOnce(new UiRequestError({ code: 'E_NETWORK', message: 'down', retryable: true }));
    expect(await h.focus.check()).toBe('failed');
    expect(h.store.getState().banners.map((b) => b.id)).toContain('offline');
    expect(h.store.getState().lastProbedAt).toBe(T0 + 60_000);
    expect(await h.focus.check()).toBe('too-soon');

    await h.store.getState().runBannerAction('offline', 'retry');
    expect(h.mocks.listSources).toHaveBeenCalledTimes(2);
    expect(h.store.getState().banners.map((b) => b.id)).not.toContain('offline');
  });

  it('080bc7ba AC-G85b a source switch while probing discards the probe', async () => {
    const h = await setup('w2');
    vi.setSystemTime(T0 + 60_000);
    let release!: () => void;
    h.mocks.listSources.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve([source('s', { watermark: 'w2' })]))),
    );
    const pending = h.focus.check();
    await vi.advanceTimersByTimeAsync(0);
    await h.store.getState().setSource('t', source('t'));
    release();
    expect(await pending).toBe('aborted');
    expect(h.refresh).not.toHaveBeenCalled();
    expect(h.store.getState().lastProbedAt).toBeNull();
  });

  it('080bc7ba AC-G85b m6 the probe carries the epoch signal, aborted when the source switches', async () => {
    const h = await setup('w2');
    vi.setSystemTime(T0 + 60_000);
    h.mocks.listSources.mockImplementationOnce(() => new Promise(() => undefined));
    void h.focus.check();
    await vi.advanceTimersByTimeAsync(0);
    const opts = h.mocks.listSources.mock.calls.at(-1)?.[1];
    expect(opts?.signal).toBeInstanceOf(AbortSignal);
    expect(opts?.signal?.aborted).toBe(false);
    await h.store.getState().setSource('t', source('t'));
    expect(opts?.signal?.aborted).toBe(true);
  });

  for (const [status, outcome] of [
    ['failed', 'failed'],
    ['partial', 'partial'],
    ['aborted', 'aborted'],
    ['skipped', 'skipped'],
    ['refreshed', 'refetched'],
  ] as const) {
    it(`080bc7ba AC-G85b m6 a refresh that ends ${status} is reported as ${outcome}, not as refetched`, async () => {
      const h = await setup('w2');
      vi.setSystemTime(T0 + 60_000);
      const real = await h.refresh();
      const focus = createFocusRefetch({ store: h.store, api: h.api, refresh: async () => ({ ...real, status }) });
      h.store.getState().markProbed(0);
      h.store.getState().markFetched(0);
      expect(await focus.check()).toBe(outcome);
    });
  }

  it('080bc7ba AC-G85b m6 a refresh that rejects is traced and reported as failed, and the probe lock is released', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const h = await setup('w2');
      vi.setSystemTime(T0 + 60_000);
      const focus = createFocusRefetch({
        store: h.store,
        api: h.api,
        refresh: async () => {
          throw new Error('boom');
        },
      });
      expect(await focus.check()).toBe('failed');
      expect(warn).toHaveBeenCalledWith('graph-explorer: the focus refresh rejected', expect.any(Error));
      expect(await focus.check({ force: true })).toBe('failed');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('attachFocusRefetch', () => {
  const setVisibility = (state: 'visible' | 'hidden'): void => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  };
  afterEach(() => setVisibility('visible'));

  it('080bc7ba AC-G85b window focus and a visible visibilitychange trigger the check; hidden does not', async () => {
    const check = vi.fn(async () => 'unchanged' as const);
    const detach = attachFocusRefetch({ window, document, check });
    window.dispatchEvent(new Event('focus'));
    expect(check).toHaveBeenCalledTimes(1);

    setVisibility('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(check).toHaveBeenCalledTimes(1);

    setVisibility('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(check).toHaveBeenCalledTimes(2);

    detach();
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('080bc7ba AC-UI52 a focus event after 30 s drives the whole rule end to end (fake timers + fake client)', async () => {
    const h = await setup('w2');
    h.mocks.getOverview.mockImplementation(async () => win([node('a'), node('n')], [], { watermark: 'w2' }));
    const detach = attachFocusRefetch({ window, document, check: h.focus.check });
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.mocks.listSources).not.toHaveBeenCalled();

    vi.setSystemTime(T0 + 31_000);
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.mocks.listSources).toHaveBeenCalledTimes(1);
    expect(h.store.getState().nodes['n']).toBeDefined();
    detach();
  });
});
