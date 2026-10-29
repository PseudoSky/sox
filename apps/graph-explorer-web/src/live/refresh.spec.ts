/**
 * Seeded faults for the correction tests (each was run red against the pre-fix refresh.ts, then green): m2 pushes the
 * root into `refreshed` before checking that the guarded reconcile applied; m3 ends a cap-skipped / unrebuildable root
 * as `refreshed`; m4 invalidates only the node selected at refresh start; m5 `void entry.promise.finally(...)` with
 * unguarded store calls; n9 invalidates only sources / schema / selected node.
 */
import type { GraphWindow, NodeId } from '@adhd/sox-graph-source/wire';
import { describe, expect, it, vi } from 'vitest';
import { UiRequestError } from '../api/errors';
import type { GraphApi } from '../api/graph-api';
import {
  type LayoutAllRequest,
  type LayoutEngine,
  type LayoutPlaceRequest,
  type XY,
} from '../state/layout-engine';
import { createGraphStore, type GraphStore } from '../state/store';
import { SOURCE, deferred, fakeApi, meta, node, win } from '../test/builders';
import { REFRESH_MAX_ROOTS, REFRESH_RECENT_ROOTS, createRefresher, selectRefreshRoots } from './refresh';

/** A `LayoutEngine` spy (the injected seam of AC-G51): records every call, positions every incoming node at (1, 1). */
class SpyLayout implements LayoutEngine {
  readonly placeCalls: LayoutPlaceRequest[] = [];
  readonly layoutAllCalls: LayoutAllRequest[] = [];
  place = vi.fn(async (req: LayoutPlaceRequest): Promise<ReadonlyMap<NodeId, XY>> => {
    this.placeCalls.push(req);
    return new Map(req.incoming.map((n) => [n.id, { x: 1, y: 1 }]));
  });
  layoutAll = vi.fn(async (req: LayoutAllRequest): Promise<ReadonlyMap<NodeId, XY>> => {
    this.layoutAllCalls.push(req);
    return new Map();
  });
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const many = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => node(`${prefix}${i}`));

async function setup(initial: GraphWindow, overrides: Partial<GraphApi> = {}) {
  let overview = initial;
  const f = fakeApi({ getOverview: async () => overview, ...overrides });
  const layout = new SpyLayout();
  const clock = { t: 1_000 };
  const store: GraphStore = createGraphStore({ api: f.api, now: () => clock.t, layoutEngine: layout });
  await store.getState().setSource('s', SOURCE);
  const invalidateQueries = vi.fn(async (_filters?: unknown) => undefined);
  const refresher = createRefresher({ store, api: f.api, invalidator: { invalidateQueries }, now: () => clock.t });
  return {
    ...f,
    store,
    layout,
    clock,
    refresher,
    invalidateQueries,
    serve: (w: GraphWindow) => {
      overview = w;
    },
  };
}

describe('refreshRoots', () => {
  it('080bc7ba AC-G49 / AC-UI51 refetches the root windows of the active source (overview, members, neighbourhood)', async () => {
    const h = await setup(win([meta('c1', 5), node('a')]));
    await h.store.getState().expandCommunity('c1');
    await h.store.getState().expandNeighbourhood('a', { depth: 2, direction: 'out', rels: ['RELATES_TO'], maxNodes: 50 });
    const before = {
      overview: h.mocks.getOverview.mock.calls.length,
      members: h.mocks.getCommunityMembers.mock.calls.length,
      hood: h.mocks.getNeighbourhood.mock.calls.length,
    };
    const result = await h.refresher.refreshRoots();
    expect(result.status).toBe('refreshed');
    expect(h.mocks.getOverview.mock.calls.length).toBe(before.overview + 1);
    expect(h.mocks.getCommunityMembers.mock.calls.length).toBe(before.members + 1);
    expect(h.mocks.getNeighbourhood.mock.calls.length).toBe(before.hood + 1);
    expect(h.mocks.getCommunityMembers.mock.calls.at(-1)?.slice(0, 3)).toEqual(['s', 'c1', { limit: 200 }]);
    expect(h.mocks.getNeighbourhood.mock.calls.at(-1)?.slice(0, 3)).toEqual([
      's',
      'a',
      { depth: 2, direction: 'out', maxNodes: 50, maxPerNode: 25, rels: ['RELATES_TO'] },
    ]);
    expect(h.mocks.getOverview.mock.calls.at(-1)?.[1]).toEqual({ limit: 200 });
  });

  it('080bc7ba AC-G49 invalidates listSources and getSchema for all sources, and getNode for the selected node', async () => {
    const h = await setup(win([node('a')]));
    h.store.getState().select('a');
    await h.refresher.refreshRoots();
    const filters = h.invalidateQueries.mock.calls.map((c) => c[0]);
    expect(filters).toContainEqual({ queryKey: ['sources'] });
    expect(filters).toContainEqual({ queryKey: ['schema'] });
    expect(filters).toContainEqual({ queryKey: ['node', 's', 'a'] });
  });

  it('080bc7ba AC-G49 n9 also invalidates the overview and node-list queries of the active source only', async () => {
    const h = await setup(win([node('a')]));
    await h.refresher.refreshRoots();
    const filters = h.invalidateQueries.mock.calls.map((c) => c[0]);
    expect(filters).toContainEqual({ queryKey: ['overview', 's'] });
    expect(filters).toContainEqual({ queryKey: ['nodes', 's'] });
    expect(filters).not.toContainEqual({ queryKey: ['overview'] });
    expect(filters).not.toContainEqual({ queryKey: ['nodes'] });
  });

  it('080bc7ba AC-G49 m4 a node selected while the refresh is running is invalidated too (the selection is read when invalidating)', async () => {
    const h = await setup(win([node('a'), node('b')]));
    h.store.getState().select('a');
    const gate = deferred<GraphWindow>();
    h.mocks.getOverview.mockImplementationOnce(() => gate.promise);
    const pending = h.refresher.refreshRoots();
    await flush();
    h.store.getState().select('b');
    gate.resolve(win([node('a'), node('b')]));
    await pending;
    const filters = h.invalidateQueries.mock.calls.map((c) => c[0]);
    expect(filters).toContainEqual({ queryKey: ['node', 's', 'a'] });
    expect(filters).toContainEqual({ queryKey: ['node', 's', 'b'] });
    expect(filters.filter((f) => JSON.stringify(f) === JSON.stringify({ queryKey: ['node', 's', 'a'] }))).toHaveLength(1);
  });

  it('080bc7ba AC-G49 does not invalidate getNode when nothing is selected', async () => {
    const h = await setup(win([node('a')]));
    await h.refresher.refreshRoots();
    expect(h.invalidateQueries.mock.calls.map((c) => (c[0] as { queryKey: readonly string[] }).queryKey[0])).not.toContain('node');
  });

  it('080bc7ba AC-G49 sets refreshing during the fetch and calls markFetched when it completes', async () => {
    const h = await setup(win([node('a')]));
    const gate = deferred<GraphWindow>();
    h.mocks.getOverview.mockImplementationOnce(() => gate.promise);
    h.clock.t = 5_000;
    const pending = h.refresher.refreshRoots();
    await flush();
    expect(h.store.getState().refreshing).toBe(true);
    expect(h.store.getState().lastFetchedAt).toBe(1_000);
    gate.resolve(win([node('a')]));
    await pending;
    expect(h.store.getState().refreshing).toBe(false);
    expect(h.store.getState().lastFetchedAt).toBe(5_000);
  });

  it('080bc7ba AC-G49 / AC-UI51 merges the windows leaving selection, pins and every existing node position unchanged', async () => {
    const h = await setup(win([node('a', { x: 10, y: 20 }), node('b', { x: 30, y: 40 }), node('c')]));
    h.store.getState().select('a');
    h.store.getState().pin('b', { x: 3, y: 4 });
    const pinnedBefore = h.store.getState().pinned;
    // The server now reports different seed positions for a and b, plus a new node.
    h.serve(win([node('a', { x: 99, y: 99, label: 'A2' }), node('b', { x: 98, y: 98 }), node('c'), node('d')]));
    await h.refresher.refreshRoots();
    const s = h.store.getState();
    expect(s.selectedId).toBe('a');
    expect(s.pinned).toBe(pinnedBefore);
    expect(s.nodes['a']).toMatchObject({ x: 10, y: 20, label: 'A2' });
    expect(s.nodes['b']).toMatchObject({ x: 30, y: 40 });
    expect(s.nodes['c']?.x).toBeUndefined();
    expect(s.nodes['d']).toBeDefined();
    // Only the new node is handed to the layout engine, with the pins held fixed.
    expect(h.layout.placeCalls).toHaveLength(1);
    expect(h.layout.placeCalls[0]?.incoming.map((n) => n.id)).toEqual(['d']);
    expect([...(h.layout.placeCalls[0]?.pinned ?? new Map()).entries()]).toEqual([['b', { x: 3, y: 4 }]]);
  });

  it('080bc7ba AC-G49 reuses the guarded store.reconcileRoot path with a fresh seq per root', async () => {
    const h = await setup(win([node('a')]));
    const real = h.store.getState().reconcileRoot;
    const spy = vi.fn(real);
    h.store.setState({ reconcileRoot: spy });
    const seqBefore = h.store.getState().seqCounter;
    await h.refresher.refreshRoots();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]).toBe('overview');
    expect(spy.mock.calls[0]?.[2]).toBeGreaterThan(seqBefore);
  });

  it('080bc7ba AC-G49 keeps nodes loaded from later pages of a paginated root (refetch of the first page removes nothing)', async () => {
    const page1 = win([node('a'), node('b')], [], { next: 'p2' });
    const h = await setup(page1);
    h.mocks.getOverview.mockImplementationOnce(async () => win([node('c')]));
    await h.store.getState().loadMoreOverview();
    expect(Object.keys(h.store.getState().nodes).sort()).toEqual(['a', 'b', 'c']);
    h.serve(page1);
    await h.refresher.refreshRoots();
    expect(Object.keys(h.store.getState().nodes).sort()).toEqual(['a', 'b', 'c']);
  });

  it('080bc7ba AC-G49 a node the source no longer reports is removed, and a selected one stays as a ghost', async () => {
    const h = await setup(win([node('a'), node('b')]));
    h.store.getState().select('b');
    h.serve(win([node('a')]));
    const result = await h.refresher.refreshRoots();
    expect(h.store.getState().nodes['b']).toBeUndefined();
    expect(h.store.getState().ghostNode?.id).toBe('b');
    expect(h.store.getState().selectedId).toBe('b');
    expect(result).toMatchObject({ added: 0, removed: 1 });
  });

  it('080bc7ba AC-G49 announces what changed', async () => {
    const h = await setup(win([node('a'), node('b')]));
    h.serve(win([node('a'), node('c'), node('d')]));
    h.clock.t = 10_000;
    await h.refresher.refreshRoots();
    expect(h.store.getState().announcements.at(-1)?.text).toBe('Refreshed: 2 nodes added, 1 removed');
  });

  it('080bc7ba AC-G49 a refresh that fails leaves the graph and lastFetchedAt intact, raises offline, and Retry re-runs it', async () => {
    const h = await setup(win([node('a')]));
    const before = h.store.getState().nodes;
    h.mocks.getOverview.mockRejectedValueOnce(new UiRequestError({ code: 'E_NETWORK', message: 'down', retryable: true }));
    h.clock.t = 9_000;
    const failed = await h.refresher.refreshRoots();
    expect(failed.status).toBe('failed');
    expect(h.store.getState().nodes).toBe(before);
    expect(h.store.getState().lastFetchedAt).toBe(1_000);
    expect(h.store.getState().refreshing).toBe(false);
    expect(h.store.getState().banners.map((b) => b.id)).toContain('offline');
    expect(h.store.getState().errors['refresh']?.code).toBe('E_NETWORK');

    h.serve(win([node('a'), node('z')]));
    await h.store.getState().runBannerAction('offline', 'retry');
    expect(h.store.getState().nodes['z']).toBeDefined();
    expect(h.store.getState().lastFetchedAt).toBe(9_000);
    expect(h.store.getState().banners.map((b) => b.id)).not.toContain('offline');
    expect(h.store.getState().errors['refresh']).toBeUndefined();
  });

  it('080bc7ba AC-G49 concurrent refreshes share one run', async () => {
    const h = await setup(win([node('a')]));
    const before = h.mocks.getOverview.mock.calls.length;
    const [x, y] = await Promise.all([h.refresher.refreshRoots(), h.refresher.refreshRoots()]);
    expect(x).toBe(y);
    expect(h.mocks.getOverview.mock.calls.length).toBe(before + 1);
  });

  it('080bc7ba AC-G49 is skipped without an active source', async () => {
    const f = fakeApi();
    const store = createGraphStore({ api: f.api });
    const refresher = createRefresher({ store, api: f.api, invalidator: { invalidateQueries: async () => undefined } });
    expect((await refresher.refreshRoots()).status).toBe('skipped');
    expect(f.mocks.getOverview).not.toHaveBeenCalled();
    expect(store.getState().refreshing).toBe(false);
  });

  it('080bc7ba AC-G49 a source switch during a refresh discards the response', async () => {
    const h = await setup(win([node('a')]));
    const gate = deferred<GraphWindow>();
    h.mocks.getOverview.mockImplementationOnce(() => gate.promise);
    const pending = h.refresher.refreshRoots();
    await flush();
    h.mocks.getOverview.mockImplementation(async () => win([node('other')]));
    await h.store.getState().setSource('t', { ...SOURCE, id: 't' });
    gate.resolve(win([node('a'), node('stale')]));
    expect((await pending).status).toBe('aborted');
    expect(Object.keys(h.store.getState().nodes)).toEqual(['other']);
    expect(h.store.getState().lastFetchedAt).toBe(1_000);
    expect(h.store.getState().refreshing).toBe(false);
  });

  it('080bc7ba AC-G49 runs at most two root fetches at once', async () => {
    const h = await setup(win([node('a')]));
    for (const id of ['n1', 'n2', 'n3', 'n4']) await h.store.getState().expandNeighbourhood(id);
    let active = 0;
    let peak = 0;
    const slow = async (): Promise<GraphWindow> => {
      active++;
      peak = Math.max(peak, active);
      await flush();
      active--;
      return win([]);
    };
    h.mocks.getOverview.mockImplementation(slow);
    h.mocks.getNeighbourhood.mockImplementation(slow);
    await h.refresher.refreshRoots();
    expect(h.mocks.getNeighbourhood.mock.calls.length).toBeGreaterThanOrEqual(8);
    expect(peak).toBe(2);
  });
});

describe('refresh outcomes', () => {
  it('080bc7ba AC-G49 m2 a response older than what the root already holds merges nothing: not counted refreshed, nothing added or placed', async () => {
    const h = await setup(win([node('a')]));
    const gate = deferred<GraphWindow>();
    h.mocks.getOverview.mockImplementationOnce(() => gate.promise);
    const pending = h.refresher.refreshRoots();
    await flush();
    // A newer fetch of the same root lands while the refresh is in flight.
    h.serve(win([node('a'), node('n')]));
    await h.store.getState().loadOverview();
    gate.resolve(win([node('a'), node('q')]));
    const result = await pending;
    expect(result.refreshed).toEqual([]);
    expect(result).toMatchObject({ added: 0, relayoutSuggested: false });
    expect(h.layout.place).not.toHaveBeenCalled();
    expect(h.store.getState().nodes['q']).toBeUndefined();
    expect(h.store.getState().nodes['n']).toBeDefined();
  });

  it('080bc7ba AC-G49 m2 nodes another path loaded are not counted as added by the refresh', async () => {
    const h = await setup(win([node('a')]));
    const gate = deferred<GraphWindow>();
    h.mocks.getOverview.mockImplementationOnce(() => gate.promise);
    const pending = h.refresher.refreshRoots();
    await flush();
    h.mocks.getNeighbourhood.mockImplementationOnce(async () => win([node('x'), node('e1')]));
    await h.store.getState().expandNeighbourhood('x');
    gate.resolve(win([node('a'), node('e1'), node('new')]));
    const result = await pending;
    expect(result.added).toBe(1);
    expect(h.layout.placeCalls[0]?.incoming.map((n) => n.id)).toEqual(['new']);
  });

  it('080bc7ba AC-G49 m3 a root skipped by the hard cap ends partial: reported, lastFetchedAt kept, announced truthfully', async () => {
    const h = await setup(win(many('o', 1000)));
    h.mocks.getNeighbourhood.mockImplementationOnce(async () => win([node('x')]));
    await h.store.getState().expandNeighbourhood('x');
    h.mocks.getNeighbourhood.mockImplementation(async () => win(many('big', 1600)));
    h.clock.t = 7_000;
    const result = await h.refresher.refreshRoots();
    const key = Object.keys(h.store.getState().roots).find((k) => k.startsWith('nbr:')) as string;
    expect(result.status).toBe('partial');
    expect(result.skippedRoots).toEqual([key]);
    expect(result.refreshed).toContain('overview');
    expect(h.store.getState().lastFetchedAt).toBe(1_000);
    expect(h.store.getState().announcements.at(-1)?.text).toMatch(/not updated/);
    expect(h.store.getState().announcements.at(-1)?.text).not.toMatch(/^Refreshed:/);
    expect(h.store.getState().refreshing).toBe(false);
  });

  it('080bc7ba AC-G49 m3 a root that cannot be rebuilt from its stored parameters ends partial', async () => {
    const h = await setup(win([node('a')]));
    h.store.setState({
      roots: { ...h.store.getState().roots, 'mem:ghost': { key: 'mem:ghost', kind: 'members', params: {}, seq: 1, lastUsed: 99, truncated: false, watermark: null } },
    });
    h.clock.t = 7_000;
    const result = await h.refresher.refreshRoots();
    expect(result.status).toBe('partial');
    expect(result.skippedRoots).toEqual(['mem:ghost']);
    expect(h.store.getState().lastFetchedAt).toBe(1_000);
  });

  it('080bc7ba AC-G49 m5 a store action that throws while reporting a failure neither rejects nor leaves refreshing set', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const h = await setup(win([node('a')]));
      h.mocks.getOverview.mockRejectedValueOnce(new UiRequestError({ code: 'E_NETWORK', message: 'down', retryable: true }));
      h.store.setState({
        reportFailure: () => {
          throw new Error('banner store broke');
        },
      });
      const result = await h.refresher.refreshRoots();
      await flush();
      expect(result.status).toBe('failed');
      expect(h.store.getState().refreshing).toBe(false);
      expect(warn).toHaveBeenCalledWith('graph-explorer: could not report a refresh failure', expect.any(Error));
      // The single-flight slot was freed: a later refresh runs again.
      const calls = h.mocks.getOverview.mock.calls.length;
      await h.refresher.refreshRoots();
      expect(h.mocks.getOverview.mock.calls.length).toBe(calls + 1);
    } finally {
      warn.mockRestore();
    }
  });

  it('080bc7ba AC-G49 m5 a throwing setRefreshing(false) is traced, not thrown', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const h = await setup(win([node('a')]));
      const real = h.store.getState().setRefreshing;
      h.store.setState({
        setRefreshing: (on: boolean) => {
          if (!on) throw new Error('flag store broke');
          real(on);
        },
      });
      await expect(h.refresher.refreshRoots()).resolves.toMatchObject({ status: 'refreshed' });
      expect(warn).toHaveBeenCalledWith('graph-explorer: could not clear the refreshing flag', expect.any(Error));
    } finally {
      warn.mockRestore();
    }
  });

  it('080bc7ba AC-G49 m1 a later call can carry its own clock; concurrent calls still share the first call\'s run', async () => {
    const h = await setup(win([node('a')]));
    h.clock.t = 5_000;
    const [x, y] = await Promise.all([h.refresher.refreshRoots({ now: () => 11_000 }), h.refresher.refreshRoots({ now: () => 22_000 })]);
    expect(x).toBe(y);
    expect(h.store.getState().lastFetchedAt).toBe(11_000);
    await h.refresher.refreshRoots({ now: () => 33_000 });
    expect(h.store.getState().lastFetchedAt).toBe(33_000);
  });
});

describe('layout (AC-G51)', () => {
  it('080bc7ba AC-G51 / AC-UI53 a refresh adding < 10% new nodes calls place and never layoutAll', async () => {
    const h = await setup(win(many('n', 20)));
    h.serve(win([...many('n', 20), node('new1')]));
    const result = await h.refresher.refreshRoots();
    expect(h.layout.place).toHaveBeenCalledTimes(1);
    expect(h.layout.placeCalls[0]?.incoming.map((n) => n.id)).toEqual(['new1']);
    expect(h.layout.placeCalls[0]?.animate).toBe(false);
    expect(h.layout.layoutAll).not.toHaveBeenCalled();
    expect(result.relayoutSuggested).toBe(false);
    expect([...result.placed.keys()]).toEqual(['new1']);
  });

  it('080bc7ba AC-G51 at or above 10% new nodes they are still placed incrementally, never layoutAll, and a Re-layout is suggested', async () => {
    const h = await setup(win(many('n', 20)));
    h.serve(win([...many('n', 20), ...many('new', 5)]));
    const result = await h.refresher.refreshRoots();
    expect(h.layout.place).toHaveBeenCalledTimes(1);
    expect(h.layout.placeCalls[0]?.incoming).toHaveLength(5);
    expect(h.layout.layoutAll).not.toHaveBeenCalled();
    expect(result.relayoutSuggested).toBe(true);
  });

  it('080bc7ba AC-G51 a refresh with no new nodes calls neither place nor layoutAll', async () => {
    const h = await setup(win(many('n', 5)));
    await h.refresher.refreshRoots();
    expect(h.layout.place).not.toHaveBeenCalled();
    expect(h.layout.layoutAll).not.toHaveBeenCalled();
  });

  it('080bc7ba AC-G51 a layout failure does not fail the refresh and is reported', async () => {
    const h = await setup(win([node('a')]));
    h.layout.place.mockRejectedValueOnce(new Error('worker died'));
    h.serve(win([node('a'), node('b')]));
    const result = await h.refresher.refreshRoots();
    expect(result.status).toBe('refreshed');
    expect(result.layoutError?.message).toBe('worker died');
    expect(h.store.getState().lastFetchedAt).toBe(1_000);
    expect(h.store.getState().announcements.at(-1)).toMatchObject({ politeness: 'assertive' });
  });

  it('080bc7ba AC-G51 new nodes also reveal their edges to the already visible graph', async () => {
    const h = await setup(win([node('a')]));
    h.mocks.getEdgesBetween.mockClear();
    h.serve(win([node('a'), node('b')]));
    await h.refresher.refreshRoots();
    expect(h.mocks.getEdgesBetween).toHaveBeenCalledTimes(0); // b's only possible partner (a) is in the same response
    h.mocks.getNeighbourhood.mockImplementationOnce(async () => win([node('x')]));
    await h.store.getState().expandNeighbourhood('x');
    h.mocks.getEdgesBetween.mockClear();
    h.mocks.getNeighbourhood.mockImplementation(async () => win([node('x'), node('y')]));
    await h.refresher.refreshRoots();
    expect(h.mocks.getEdgesBetween).toHaveBeenCalledWith('s', ['y'], expect.arrayContaining(['a', 'b']), undefined, expect.anything());
  });
});

describe('selectRefreshRoots', () => {
  it('080bc7ba AC-G49 orders overview, the selected node root, then the 10 most recently used roots, capped at 12', async () => {
    const h = await setup(win([node('a')]));
    h.mocks.getNeighbourhood.mockImplementationOnce(async (_s, id) => win([node(`child-of-${id}`)]));
    await h.store.getState().expandNeighbourhood('r0');
    for (let i = 1; i < 14; i++) await h.store.getState().expandNeighbourhood(`r${i}`);

    const plain = selectRefreshRoots(h.store.getState()).map((r) => String(r.params['nodeId'] ?? r.key));
    expect(plain[0]).toBe('overview');
    expect(plain).toHaveLength(1 + REFRESH_RECENT_ROOTS);
    expect(plain).not.toContain('r0'); // the least recently used root is dropped ...

    h.store.getState().select('child-of-r0');
    const ordered = selectRefreshRoots(h.store.getState());
    expect(ordered[0]?.key).toBe('overview');
    expect(ordered[1]?.params['nodeId']).toBe('r0'); // ... unless the selected node lives in it
    expect(ordered).toHaveLength(REFRESH_MAX_ROOTS);
    expect(new Set(ordered.map((r) => r.key)).size).toBe(ordered.length);
  });
});
