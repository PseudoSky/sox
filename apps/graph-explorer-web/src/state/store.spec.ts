import type { GraphWindow, WireNode } from '@adhd/sox-graph-source/wire';
import { describe, expect, it } from 'vitest';
import { UiRequestError } from '../api/errors';
import { SCHEMA, SOURCE, deferred, edge, fakeApi, meta, node, source, win } from '../test/builders';
import { ANNOUNCE_MIN_INTERVAL_MS, MAX_CONCURRENT_WINDOW_REQUESTS, MAX_IDS_PER_EDGE_QUERY, VISIBLE_HARD_CAP, VISIBLE_SOFT_CAP, EDGE_QUERY_BYTE_BUDGET } from './limits';
import { NoopLayoutEngine } from './layout-engine';
import { membersRootKey } from './merge';
import { selectVisibleGraph } from './selectors';
import { chunkIds, createGraphStore, neighbourhoodRootKey, type GraphStore } from './store';

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function setup(overrides: Parameters<typeof fakeApi>[0] = {}, clock: { t: number } = { t: 1_000 }) {
  const f = fakeApi(overrides);
  const store = createGraphStore({ api: f.api, now: () => clock.t });
  return { ...f, store, clock };
}

const ids = (g: GraphStore): string[] => selectVisibleGraph(g.getState()).nodes.map((n) => n.id);
const many = (prefix: string, n: number): WireNode[] => Array.from({ length: n }, (_, i) => node(`${prefix}${i}`));

describe('status slices', () => {
  it('9ff9ba0e AC-G87 the store defines refreshing, lastFetchedAt and lastProbedAt with their actions', () => {
    const { store } = setup();
    const s = store.getState();
    expect(s.refreshing).toBe(false);
    expect(s.lastFetchedAt).toBeNull();
    expect(s.lastProbedAt).toBeNull();
    s.setRefreshing(true);
    expect(store.getState().refreshing).toBe(true);
    s.setRefreshing(false);
    expect(store.getState().refreshing).toBe(false);
  });

  it('9ff9ba0e AC-G87 markFetched sets lastFetchedAt and markProbed sets only lastProbedAt', () => {
    const { store } = setup();
    store.getState().markFetched(111);
    expect(store.getState()).toMatchObject({ lastFetchedAt: 111, lastProbedAt: null });
    store.getState().markProbed(222);
    expect(store.getState()).toMatchObject({ lastFetchedAt: 111, lastProbedAt: 222 });
    store.getState().markProbed(333);
    expect(store.getState().lastFetchedAt).toBe(111);
  });

  it('9ff9ba0e AC-G87 the initial overview load stamps lastFetchedAt from the injected clock', async () => {
    const { store, clock } = setup({ getOverview: async () => win([meta('c1', 5)]) });
    clock.t = 4242;
    await store.getState().setSource('s', SOURCE);
    expect(store.getState().lastFetchedAt).toBe(4242);
  });

  it('9ff9ba0e AC-UI33 announce emits at most one polite message per 5 s using timestamps only; assertive is never throttled', () => {
    const { store, clock } = setup();
    const a = store.getState().announce;
    a('first');
    clock.t += ANNOUNCE_MIN_INTERVAL_MS - 1;
    a('dropped');
    a('urgent', 'assertive');
    clock.t += 1;
    a('second');
    expect(store.getState().announcements.map((x) => x.text)).toEqual(['first', 'urgent', 'second']);
  });

  it('9ff9ba0e AC-G82 the layout engine slot defaults to the no-op engine and can be injected', () => {
    const { store } = setup();
    expect(store.getState().layoutEngine).toBeInstanceOf(NoopLayoutEngine);
    const spy = new NoopLayoutEngine();
    store.getState().setLayoutEngine(spy);
    expect(store.getState().layoutEngine).toBe(spy);
  });
});

describe('truncation and clamp banners (data only)', () => {
  const truncatedWin = win(many('n', 3), [], {
    truncated: true,
    clamped: { requestedMaxNodes: 5000, appliedMaxNodes: 2000 },
  });

  it('9ff9ba0e AC-UI39 a truncated or clamped window exposes banners naming the requested and applied maxNodes', async () => {
    const { store } = setup({ getOverview: async () => truncatedWin });
    await store.getState().setSource('s', SOURCE);
    const banners = store.getState().banners;
    expect(banners.map((b) => b.id)).toEqual(['clamped', 'truncated']);
    expect(banners.find((b) => b.id === 'clamped')?.text).toBe('Requested 5,000, limited to 2,000');
    expect(banners.find((b) => b.id === 'truncated')?.text).toBe('Showing 3 of 12,034 nodes');
    expect(store.getState().windowMeta).toMatchObject({ truncated: true, clamped: { requestedMaxNodes: 5000, appliedMaxNodes: 2000 } });
  });

  it('9ff9ba0e AC-UI39 an untruncated, unclamped window produces no banner', async () => {
    const { store } = setup({ getOverview: async () => win(many('n', 3)) });
    await store.getState().setSource('s', SOURCE);
    expect(store.getState().banners).toEqual([]);
  });

  it('9ff9ba0e AC-UI39 banners are order independent and idempotent under repeated merges', () => {
    const a = setup().store;
    const b = setup().store;
    const w1 = win([node('a')], [], { truncated: true });
    const w2 = win([node('b')], [], { clamped: { requestedMaxNodes: 900, appliedMaxNodes: 400 } });
    const spec1 = { key: 'nbr:a', kind: 'neighbourhood' as const, params: {} };
    const spec2 = { key: 'nbr:b', kind: 'neighbourhood' as const, params: {} };
    a.getState().mergeWindow(w1, spec1, 1);
    a.getState().mergeWindow(w2, spec2, 2);
    b.getState().mergeWindow(w2, spec2, 2);
    b.getState().mergeWindow(w1, spec1, 1);
    b.getState().mergeWindow(w1, spec1, 1);
    expect(b.getState().banners).toEqual(a.getState().banners);
    expect(a.getState().banners.map((x) => x.id)).toEqual(['clamped', 'truncated']);
  });

  it('9ff9ba0e AC-UI39 a dismissed banner stays dismissed until its text changes', () => {
    const { store } = setup();
    const spec = { key: 'nbr:a', kind: 'neighbourhood' as const, params: {} };
    store.getState().mergeWindow(win([node('a')], [], { truncated: true }), spec, 1);
    store.getState().dismissBanner('truncated');
    expect(store.getState().banners).toEqual([]);
    store.getState().mergeWindow(win([node('a')], [], { truncated: true }), spec, 2);
    expect(store.getState().banners).toEqual([]);
    store.getState().mergeWindow(win([node('a'), node('b')], [], { truncated: true }), spec, 3);
    expect(store.getState().banners.map((b) => b.id)).toEqual(['truncated']);
  });
});

describe('source switching and concurrency', () => {
  it('9ff9ba0e AC-UI43 switching source aborts in-flight requests and discards responses tagged with the old epoch', async () => {
    const slow = deferred<GraphWindow>();
    const signals: AbortSignal[] = [];
    const { store } = setup({
      getOverview: async (id, _q, o) => {
        if (o?.signal) signals.push(o.signal);
        return id === 'a' ? slow.promise : win([node('b-node')]);
      },
    });
    const first = store.getState().setSource('a', source('a'));
    await flush();
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    await store.getState().setSource('b', source('b'));
    expect(signals[0]?.aborted).toBe(true);
    expect(ids(store)).toEqual(['b-node']);
    slow.resolve(win([node('a-late')]));
    await first;
    expect(ids(store)).toEqual(['b-node']);
    expect(store.getState().activeSourceId).toBe('b');
    expect(store.getState().epoch).toBe(2);
    expect(store.getState().roots['overview']?.seq).toBeGreaterThan(0);
  });

  it('9ff9ba0e AC-UI43 a late schema response from the previous epoch does not change state', async () => {
    const slowSchema = deferred<typeof SCHEMA>();
    const { store } = setup({ getSchema: async (id) => (id === 'a' ? slowSchema.promise : { ...SCHEMA, sourceId: id, nodeCount: 7 }) });
    const first = store.getState().setSource('a', source('a'));
    await flush();
    await store.getState().setSource('b', source('b'));
    slowSchema.resolve({ ...SCHEMA, sourceId: 'a', nodeCount: 999 });
    await first;
    expect(store.getState().schema?.sourceId).toBe('b');
    expect(store.getState().schema?.nodeCount).toBe(7);
  });

  it('9ff9ba0e AC-UI43 at most three window requests are in flight at once', async () => {
    let inFlight = 0;
    let peak = 0;
    const pending: Array<() => void> = [];
    const { store, mocks } = setup({
      getNeighbourhood: async (_s, nodeId) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise<void>((r) => pending.push(r));
        inFlight--;
        return win([node(`${nodeId}-n`)]);
      },
    });
    await store.getState().setSource('s', SOURCE);
    const runs = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => store.getState().expandNeighbourhood(id));
    await flush();
    expect(mocks.getNeighbourhood).toHaveBeenCalledTimes(MAX_CONCURRENT_WINDOW_REQUESTS);
    while (pending.length > 0) {
      pending.shift()?.();
      await flush();
    }
    await Promise.all(runs);
    expect(mocks.getNeighbourhood).toHaveBeenCalledTimes(6);
    expect(peak).toBe(MAX_CONCURRENT_WINDOW_REQUESTS);
    expect(inFlight).toBe(0);
  });

  it('9ff9ba0e AC-UI43 a newer request for the same root aborts the older one', async () => {
    const signals: AbortSignal[] = [];
    const gate = deferred<GraphWindow>();
    const { store } = setup({
      getNeighbourhood: async (_s, _n, _q, o) => {
        if (o?.signal) signals.push(o.signal);
        return signals.length === 1 ? gate.promise : win([node('fresh')]);
      },
    });
    await store.getState().setSource('s', SOURCE);
    const older = store.getState().expandNeighbourhood('a');
    await flush();
    const newer = store.getState().expandNeighbourhood('a');
    await newer;
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    gate.resolve(win([node('stale')]));
    await older;
    expect(ids(store)).toEqual(['fresh']);
  });

  it('9ff9ba0e AC-UI43 setSource resets selection, filters, graph, banners and errors', async () => {
    const { store } = setup({ getOverview: async () => win([node('a')], [], { truncated: true }) });
    await store.getState().setSource('s', SOURCE);
    store.getState().select('a');
    store.getState().toggleKind('entity');
    store.getState().toggleRel('X');
    await store.getState().setSource('t', source('t'));
    expect(store.getState()).toMatchObject({ selectedId: null, hiddenKinds: [], hiddenRels: [], activeSourceId: 't' });
    expect(store.getState().errors).toEqual({});
  });
});

describe('edges between new and visible nodes', () => {
  async function seeded(visible: number) {
    const f = setup({ getOverview: async () => win(many('v', visible)) });
    await f.store.getState().setSource('s', SOURCE);
    return f;
  }

  it('9ff9ba0e AC-UI48 after a merge that adds nodes the store requests getEdgesBetween(new, visible) in chunks of <= 200 ids per side', async () => {
    const f = await seeded(250);
    f.mocks.getNeighbourhood.mockImplementation(async () => win(many('n', 450)));
    await f.store.getState().expandNeighbourhood('v0');
    expect(f.mocks.getEdgesBetween).toHaveBeenCalledTimes(Math.ceil(450 / MAX_IDS_PER_EDGE_QUERY) * Math.ceil(250 / MAX_IDS_PER_EDGE_QUERY));
    const sentFrom = new Set<string>();
    const sentTo = new Set<string>();
    for (const [source, from, to] of f.mocks.getEdgesBetween.mock.calls) {
      expect(source).toBe('s');
      expect(from.length).toBeLessThanOrEqual(MAX_IDS_PER_EDGE_QUERY);
      expect(to.length).toBeLessThanOrEqual(MAX_IDS_PER_EDGE_QUERY);
      from.forEach((i) => sentFrom.add(i));
      to.forEach((i) => sentTo.add(i));
    }
    expect(sentFrom.size).toBe(450);
    expect([...sentFrom].every((i) => i.startsWith('n'))).toBe(true);
    expect(sentTo.size).toBe(250);
    expect([...sentTo].every((i) => i.startsWith('v'))).toBe(true);
  });

  it('9ff9ba0e AC-G83 the edges returned are merged idempotently by edge id', async () => {
    const f = await seeded(3);
    const e = edge('n0', 'v1');
    f.mocks.getNeighbourhood.mockImplementation(async () => win([node('n0')]));
    f.mocks.getEdgesBetween.mockImplementation(async () => ({ edges: [e], truncated: false }));
    await f.store.getState().expandNeighbourhood('v0');
    expect(Object.keys(f.store.getState().edges)).toEqual([e.id]);
    await f.store.getState().revealEdgesBetween(['n0'], ['v1']);
    await f.store.getState().revealEdgesBetween(['n0'], ['v1']);
    expect(Object.keys(f.store.getState().edges)).toEqual([e.id]);
    expect(selectVisibleGraph(f.store.getState()).edges.map((x) => x.id)).toEqual([e.id]);
  });

  it('9ff9ba0e AC-UI48 a truncated EdgeSet sets a visible note', async () => {
    const f = await seeded(3);
    f.mocks.getNeighbourhood.mockImplementation(async () => win([node('n0')]));
    f.mocks.getEdgesBetween.mockImplementation(async () => ({ edges: [], truncated: true }));
    await f.store.getState().expandNeighbourhood('v0');
    expect(f.store.getState().edgesBetweenTruncated).toBe(true);
    expect(f.store.getState().banners.find((b) => b.id === 'edges-truncated')?.text).toBe('Some edges between loaded nodes are not shown');
  });

  it('9ff9ba0e AC-G83 no request is made when either side is empty or only meta-nodes', async () => {
    const f = setup({ getOverview: async () => win([meta('c1', 5), meta('c2', 5)]) });
    await f.store.getState().setSource('s', SOURCE);
    expect(f.mocks.getEdgesBetween).not.toHaveBeenCalled();
    f.mocks.getNeighbourhood.mockImplementation(async () => win([meta('c3', 2)]));
    await f.store.getState().expandNeighbourhood('c1');
    expect(f.mocks.getEdgesBetween).not.toHaveBeenCalled();
  });

  it('9ff9ba0e AC-UI48 the request honours the active rel filter', async () => {
    const f = await seeded(3);
    await f.store.getState().setSource('s', SOURCE);
    f.mocks.getOverview.mockImplementation(async () => win(many('v', 3)));
    await f.store.getState().setSource('s', SOURCE);
    f.store.getState().toggleRel('MEMBER_OF');
    f.mocks.getNeighbourhood.mockImplementation(async () => win([node('n0')]));
    await f.store.getState().expandNeighbourhood('v0');
    const rels = f.mocks.getEdgesBetween.mock.calls.at(-1)?.[3];
    expect(rels).toEqual(['RELATES_TO']);
  });

  it('9ff9ba0e AC-UI48 edges requests count toward the concurrency limit of three', async () => {
    let inFlight = 0;
    let peak = 0;
    const f = setup({
      getOverview: async () => win(many('v', 450)),
      getNeighbourhood: async () => win(many('n', 450)),
      getEdgesBetween: async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await flush();
        inFlight--;
        return { edges: [], truncated: false };
      },
    });
    await f.store.getState().setSource('s', SOURCE);
    await f.store.getState().expandNeighbourhood('v0');
    expect(f.mocks.getEdgesBetween.mock.calls.length).toBeGreaterThan(MAX_CONCURRENT_WINDOW_REQUESTS);
    expect(peak).toBeLessThanOrEqual(MAX_CONCURRENT_WINDOW_REQUESTS);
  });
});

describe('community expansion through the store', () => {
  function communityApi() {
    return {
      getOverview: async () => win([meta('c1', 2), meta('c2', 2)], [edge('c1', 'c2', { aggregated: true, weight: 4 })]),
      getCommunityMembers: async (_s: string, id: string) =>
        id === 'c1'
          ? win([node('m1', { communityId: 'c1' }), node('m2', { communityId: 'c1' })], [edge('m1', 'm2')], {
              externalEdges: [edge('m1', 'c2', { aggregated: true, weight: 3 })],
            })
          : win([node('k1', { communityId: 'c2' })]),
    };
  }

  it('9ff9ba0e AC-UI47 expandCommunity fetches members with the exact params and attaches external edges while the target is visible', async () => {
    const f = setup(communityApi());
    await f.store.getState().setSource('s', SOURCE);
    await f.store.getState().expandCommunity('c1');
    expect(f.mocks.getCommunityMembers.mock.calls[0]?.slice(0, 3)).toEqual(['s', 'c1', { limit: 200 }]);
    const extId = edge('m1', 'c2').id;
    const visibleEdges = () => selectVisibleGraph(f.store.getState()).edges.map((e) => e.id);
    expect(ids(f.store)).toEqual(['c2', 'm1', 'm2']);
    expect(visibleEdges()).toContain(extId);
    expect(visibleEdges()).not.toContain(edge('c1', 'c2').id);
    await f.store.getState().expandCommunity('c2');
    expect(visibleEdges()).not.toContain(extId);
    f.store.getState().collapseCommunity('c2');
    expect(visibleEdges()).toContain(extId);
    f.store.getState().collapseCommunity('c1');
    expect(visibleEdges()).toEqual([edge('c1', 'c2').id]);
    expect(ids(f.store)).toEqual(['c1', 'c2']);
  });

  it('9ff9ba0e AC-G40 expanding an already expanded community is a no-op and collapse then expand round-trips', async () => {
    const f = setup(communityApi());
    await f.store.getState().setSource('s', SOURCE);
    await f.store.getState().expandCommunity('c1');
    const before = f.store.getState().nodes;
    await f.store.getState().expandCommunity('c1');
    expect(f.mocks.getCommunityMembers).toHaveBeenCalledTimes(1);
    expect(f.store.getState().nodes).toBe(before);
    f.store.getState().collapseCommunity('c1');
    await f.store.getState().expandCommunity('c1');
    expect(ids(f.store)).toEqual(['c2', 'm1', 'm2']);
  });

  it('9ff9ba0e AC-G40 collapse never removes the selected or pinned member', async () => {
    const f = setup(communityApi());
    await f.store.getState().setSource('s', SOURCE);
    await f.store.getState().expandCommunity('c1');
    f.store.getState().select('m1');
    f.store.getState().pin('m2', { x: 1, y: 2 });
    f.store.getState().collapseCommunity('c1');
    expect(Object.keys(f.store.getState().nodes).sort()).toEqual(['c1', 'c2', 'm1', 'm2']);
  });

  it('9ff9ba0e AC-G83 paging more members extends the expansion and drops the cursor at the end', async () => {
    const f = setup({
      ...communityApi(),
      getCommunityMembers: async (_s, _id, q) =>
        q?.cursor === undefined ? win([node('m1')], [], { next: 'p2' }) : win([node('m2')]),
    });
    await f.store.getState().setSource('s', SOURCE);
    await f.store.getState().expandCommunity('c1');
    expect(f.store.getState().expansions['c1']?.next).toBe('p2');
    await f.store.getState().loadMoreMembers('c1');
    expect(f.mocks.getCommunityMembers.mock.calls[1]?.[2]).toEqual({ limit: 200, cursor: 'p2' });
    expect(f.store.getState().expansions['c1']).toMatchObject({ memberIds: ['m1', 'm2'] });
    expect(f.store.getState().expansions['c1']?.next).toBeUndefined();
    expect(f.store.getState().roots[membersRootKey('c1')]?.kind).toBe('members');
  });
});

describe('errors, offline banner and retry', () => {
  const network = (): UiRequestError => new UiRequestError({ code: 'E_NETWORK', message: 'Failed to fetch', retryable: true });

  it('9ff9ba0e AC-UI40 an exhausted E_NETWORK raises the offline banner with a Retry that re-issues the failed request', async () => {
    let failing = true;
    const f = setup({
      getNeighbourhood: async () => {
        if (failing) throw network();
        return win([node('n1')]);
      },
    });
    await f.store.getState().setSource('s', SOURCE);
    await f.store.getState().expandNeighbourhood('a');
    const offline = f.store.getState().banners.find((b) => b.id === 'offline');
    expect(offline).toMatchObject({ kind: 'offline', severity: 'error', actions: [{ id: 'retry', label: 'Retry' }] });
    expect(ids(f.store)).toEqual([]);
    failing = false;
    await f.store.getState().runBannerAction('offline', 'retry');
    expect(f.mocks.getNeighbourhood).toHaveBeenCalledTimes(2);
    expect(ids(f.store)).toEqual(['n1']);
    expect(f.store.getState().banners.some((b) => b.id === 'offline')).toBe(false);
    expect(f.store.getState().errors).toEqual({});
  });

  it('9ff9ba0e AC-UI40 the graph stays interactive while offline: existing nodes remain and can be selected', async () => {
    const f = setup({ getOverview: async () => win([node('a')]), getNeighbourhood: async () => { throw network(); } });
    await f.store.getState().setSource('s', SOURCE);
    await f.store.getState().expandNeighbourhood('a');
    f.store.getState().select('a');
    expect(ids(f.store)).toEqual(['a']);
    expect(f.store.getState().selectedId).toBe('a');
  });

  it('9ff9ba0e AC-UI40 a non-retryable error is recorded but raises no offline banner and registers no retry', async () => {
    const f = setup({
      getNeighbourhood: async () => {
        throw new UiRequestError({ code: 'E_NOT_FOUND', message: 'gone', retryable: false, status: 404 });
      },
    });
    await f.store.getState().setSource('s', SOURCE);
    await f.store.getState().expandNeighbourhood('a');
    const key = neighbourhoodRootKey('a', { depth: 1, direction: 'both' });
    expect(f.store.getState().errors[`root:${key}`]).toMatchObject({ code: 'E_NOT_FOUND' });
    expect(f.store.getState().banners).toEqual([]);
    await f.store.getState().retryFailed();
    expect(f.mocks.getNeighbourhood).toHaveBeenCalledTimes(1);
  });

  it('9ff9ba0e AC-UI40 an unavailable source raises a retryable source-unavailable banner', async () => {
    const f = setup({
      getCommunityMembers: async () => {
        throw new UiRequestError({ code: 'E_SOURCE_UNAVAILABLE', message: 'store is opening', retryable: true, status: 500 });
      },
      getOverview: async () => win([meta('c1', 2)]),
    });
    await f.store.getState().setSource('s', SOURCE);
    await f.store.getState().expandCommunity('c1');
    expect(f.store.getState().banners.find((b) => b.id === 'source-unavailable')).toMatchObject({
      kind: 'source-unavailable',
      text: 'store is opening',
      actions: [{ id: 'retry', label: 'Retry' }],
    });
  });

  it('9ff9ba0e AC-UI40 banners are ordered offline, then source-unavailable, then clamp and truncation', () => {
    const { store } = setup();
    const spec = { key: 'nbr:a', kind: 'neighbourhood' as const, params: {} };
    store.getState().pushBanner({ id: 'evicted', kind: 'evicted', severity: 'info', text: 'e', dismissible: true });
    store.getState().mergeWindow(win([node('a')], [], { truncated: true }), spec, 1);
    store.getState().pushBanner({ id: 'offline', kind: 'offline', severity: 'error', text: 'o', dismissible: false });
    store.getState().pushBanner({ id: 'source-unavailable', kind: 'source-unavailable', severity: 'error', text: 's', dismissible: true });
    expect(store.getState().banners.map((b) => b.id)).toEqual(['offline', 'source-unavailable', 'truncated', 'evicted']);
  });
});

describe('visible caps, stubs and filters (store half of the canvas ACs)', () => {
  it('9ff9ba0e AC-UI10 above the hard cap an expansion is refused with a banner and nothing is merged', async () => {
    const f = setup({ getOverview: async () => win(many('v', 10)), getNeighbourhood: async () => win(many('n', VISIBLE_HARD_CAP)) });
    await f.store.getState().setSource('s', SOURCE);
    await f.store.getState().expandNeighbourhood('v0');
    expect(ids(f.store)).toHaveLength(10);
    expect(f.store.getState().banners.find((b) => b.id === 'cap')?.severity).toBe('error');
  });

  it('9ff9ba0e AC-UI10 above the soft cap the least recently used expansion is collapsed with an Undo that re-expands it', async () => {
    const f = setup({
      getOverview: async () => win([meta('c1', 3), meta('c2', 3)]),
      getCommunityMembers: async (_s, id) => win([node(`${id}-a`), node(`${id}-b`)]),
      getNeighbourhood: async () => win(many('big', VISIBLE_SOFT_CAP - 3)),
    });
    await f.store.getState().setSource('s', SOURCE);
    await f.store.getState().expandCommunity('c1');
    await f.store.getState().expandCommunity('c2');
    f.store.getState().select('c2-a');
    await f.store.getState().expandNeighbourhood('c2-a');
    expect(f.store.getState().expansions['c1']).toBeUndefined();
    expect(f.store.getState().expansions['c2']).toBeDefined();
    const evicted = f.store.getState().banners.find((b) => b.id === 'evicted');
    expect(evicted?.actions).toEqual([{ id: 'undo', label: 'Undo' }]);
    // Make room (drop the big neighbourhood) so the undo does not itself hit the soft cap again.
    const bigRoot = neighbourhoodRootKey('c2-a', { depth: 1, direction: 'both' });
    f.store.getState().reconcileRoot(bigRoot, win([]), f.store.getState().nextSeq());
    await f.store.getState().runBannerAction('evicted', 'undo');
    expect(f.store.getState().expansions['c1']).toBeDefined();
    expect(f.store.getState().banners.some((b) => b.id === 'evicted')).toBe(false);
  });

  it('9ff9ba0e AC-UI8 paging a stub requests getNeighbourhood with cursor = stub.next and the root\'s own params', async () => {
    const stub = { anchor: 'a', hiddenCount: 40, direction: 'out' as const, byRel: {}, next: 'cur1' };
    const f = setup({ getNeighbourhood: async (_s, _n, q) => (q?.cursor === undefined ? win([node('a')], [], { stubs: [stub] }) : win([node('a'), node('z')])) });
    await f.store.getState().setSource('s', SOURCE);
    await f.store.getState().expandNeighbourhood('a', { depth: 2, direction: 'out', rels: ['RELATES_TO'], maxNodes: 50 });
    const stored = Object.values(f.store.getState().stubs)[0];
    expect(stored?.hiddenCount).toBe(40);
    await f.store.getState().pageStub(stored ?? stub);
    const [, nodeId, q] = f.mocks.getNeighbourhood.mock.calls[1] ?? [];
    expect(nodeId).toBe('a');
    expect(q).toMatchObject({ depth: 2, direction: 'out', rels: ['RELATES_TO'], maxNodes: 50, cursor: 'cur1' });
    expect(Object.keys(f.store.getState().stubs)).toEqual([]);
    expect(ids(f.store)).toEqual(['a', 'z']);
  });

  it('9ff9ba0e AC-UI19 hidden kinds and rels narrow the next neighbourhood request exactly, and are omitted when nothing is hidden', async () => {
    const f = setup({ getNeighbourhood: async () => win([node('n')]) });
    await f.store.getState().setSource('s', SOURCE);
    await f.store.getState().expandNeighbourhood('a');
    expect(f.mocks.getNeighbourhood.mock.calls[0]?.[2]).not.toHaveProperty('kinds');
    expect(f.mocks.getNeighbourhood.mock.calls[0]?.[2]).not.toHaveProperty('rels');
    f.store.getState().toggleKind('claim');
    f.store.getState().toggleRel('MEMBER_OF');
    await f.store.getState().expandNeighbourhood('b');
    expect(f.mocks.getNeighbourhood.mock.calls[1]?.[2]).toMatchObject({ kinds: ['entity', 'community'], rels: ['RELATES_TO'] });
    f.store.getState().resetFilters();
    await f.store.getState().expandNeighbourhood('c');
    expect(f.mocks.getNeighbourhood.mock.calls[2]?.[2]).not.toHaveProperty('kinds');
  });

  it('9ff9ba0e AC-UI19 filters hide kinds and rels from the visible graph instantly without a request', async () => {
    const f = setup({ getOverview: async () => win([node('a'), node('b', { kind: 'claim' })], [edge('a', 'b', { rel: 'MEMBER_OF' })]) });
    await f.store.getState().setSource('s', SOURCE);
    expect(selectVisibleGraph(f.store.getState()).edges).toHaveLength(1);
    f.store.getState().toggleRel('MEMBER_OF');
    expect(selectVisibleGraph(f.store.getState()).edges).toHaveLength(0);
    f.store.getState().toggleKind('claim');
    expect(ids(f.store)).toEqual(['a']);
    f.store.getState().soloKind('claim');
    expect(f.store.getState().hiddenKinds).toEqual(['community', 'entity']);
    expect(f.mocks.getOverview).toHaveBeenCalledTimes(1);
  });

  it('9ff9ba0e AC-UI38 reconcileRoot keeps a removed selected node as a ghost until navigation', async () => {
    const f = setup({ getOverview: async () => win([node('a'), node('b')]) });
    await f.store.getState().setSource('s', SOURCE);
    f.store.getState().select('b');
    f.store.getState().reconcileRoot('overview', win([node('a')]), f.store.getState().nextSeq());
    expect(ids(f.store)).toEqual(['a']);
    expect(f.store.getState().selectedId).toBe('b');
    expect(f.store.getState().ghostNode?.id).toBe('b');
    f.store.getState().select('a');
    expect(f.store.getState().ghostNode).toBeNull();
  });

  it('9ff9ba0e AC-UI41 without WebGL2 the store switches to the table view and refuses the graph view', () => {
    const { store } = setup();
    store.getState().setWebGl2Available(false);
    expect(store.getState()).toMatchObject({ view: 'table', webgl2Available: false });
    store.getState().setView('graph');
    expect(store.getState().view).toBe('table');
    store.getState().setWebGl2Available(true);
    store.getState().setView('graph');
    expect(store.getState().view).toBe('graph');
  });
});

describe('request sequence', () => {
  it('9ff9ba0e AC-UI38 every request takes a fresh increasing seq at issue time; merging never bumps the counter', async () => {
    const f = setup({ getNeighbourhood: async () => win([node('n')]) });
    await f.store.getState().setSource('s', SOURCE);
    const afterLoad = f.store.getState().seqCounter;
    expect(afterLoad).toBeGreaterThanOrEqual(1);
    f.store.getState().mergeWindow(win([node('x')]), { key: 'nbr:x', kind: 'neighbourhood', params: {} }, 99);
    expect(f.store.getState().seqCounter).toBe(afterLoad);
    expect(f.store.getState().nextSeq()).toBe(afterLoad + 1);
  });
});

describe('reconcile, eviction and caps (correction bucket G-6c)', () => {
  it('9ff9ba0e AC-UI38 reconcileRoot with a refetched first page keeps nodes loaded from later pages (M3)', async () => {
    const f = setup({
      getOverview: async (_s, q) => (q?.cursor === undefined ? win([node('a'), node('b')], [], { next: 'p2' }) : win([node('c'), node('d')])),
    });
    await f.store.getState().setSource('s', SOURCE);
    await f.store.getState().loadMoreOverview();
    expect(ids(f.store)).toEqual(['a', 'b', 'c', 'd']);
    f.store.getState().reconcileRoot('overview', win([node('a'), node('b')], [], { next: 'p2' }), f.store.getState().nextSeq());
    expect(ids(f.store)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('9ff9ba0e AC-G40 reconcileRoot with a seq older than the root changes nothing (M3)', async () => {
    const f = setup({ getOverview: async () => win([node('a'), node('b')]) });
    await f.store.getState().setSource('s', SOURCE);
    const stale = f.store.getState().roots['overview']?.seq ?? 0;
    f.store.getState().nextSeq();
    f.store.getState().reconcileRoot('overview', win([node('a')]), stale - 1);
    expect(ids(f.store)).toEqual(['a', 'b']);
  });

  const members = async (_s: string, id: string, q?: { cursor?: string }) =>
    q?.cursor === undefined ? win([node(`${id}-a`), node(`${id}-b`)], [], { next: 'p2' }) : win(many(`${id}-p2-`, VISIBLE_SOFT_CAP - 3));

  it('9ff9ba0e AC-UI10 loading more members never evicts the community that is being loaded (M4)', async () => {
    const f = setup({ getOverview: async () => win([meta('c1', 3), meta('c2', 3)]), getCommunityMembers: members });
    await f.store.getState().setSource('s', SOURCE);
    await f.store.getState().expandCommunity('c1');
    await f.store.getState().expandCommunity('c2');
    await f.store.getState().loadMoreMembers('c1');
    const st = f.store.getState();
    expect(st.expansions['c1']?.memberIds).toEqual(expect.arrayContaining(['c1-a', 'c1-b', 'c1-p2-0']));
    expect(st.nodes['c1-a']).toBeDefined();
    expect(st.expansions['c2']).toBeUndefined();
  });

  it('9ff9ba0e AC-UI10 eviction skips the expansion that owns the selected node (M4)', async () => {
    const f = setup({
      getOverview: async () => win([meta('c1', 3), meta('c2', 3)]),
      getCommunityMembers: async (_s, id) => win([node(`${id}-a`), node(`${id}-b`)]),
      getNeighbourhood: async () => win(many('big', VISIBLE_SOFT_CAP - 3)),
    });
    await f.store.getState().setSource('s', SOURCE);
    await f.store.getState().expandCommunity('c1');
    f.store.getState().select('c1-a');
    await f.store.getState().expandCommunity('c2');
    await f.store.getState().expandNeighbourhood('c2-a');
    expect(f.store.getState().expansions['c1']).toBeDefined();
    expect(f.store.getState().expansions['c2']).toBeUndefined();
  });

  it('9ff9ba0e AC-UI10 eviction skips the expansion that owns a pinned node (M4)', async () => {
    const f = setup({
      getOverview: async () => win([meta('c1', 3), meta('c2', 3)]),
      getCommunityMembers: async (_s, id) => win([node(`${id}-a`), node(`${id}-b`)]),
      getNeighbourhood: async () => win(many('big', VISIBLE_SOFT_CAP - 3)),
    });
    await f.store.getState().setSource('s', SOURCE);
    await f.store.getState().expandCommunity('c1');
    await f.store.getState().expandCommunity('c2');
    f.store.getState().pin('c1-a', { x: 1, y: 1 });
    await f.store.getState().expandNeighbourhood('c2-a');
    expect(f.store.getState().expansions['c1']).toBeDefined();
    expect(f.store.getState().expansions['c2']).toBeUndefined();
  });

  it('9ff9ba0e AC-UI39 loading more overview pages cannot grow the view past the hard cap and says so in a banner (m1)', async () => {
    const f = setup({
      getOverview: async (_s, q) => (q?.cursor === undefined ? win(many('o', VISIBLE_HARD_CAP - 100), [], { next: 'p2' }) : win(many('q', 600))),
    });
    await f.store.getState().setSource('s', SOURCE);
    expect(ids(f.store)).toHaveLength(VISIBLE_HARD_CAP - 100);
    await f.store.getState().loadMoreOverview();
    expect(ids(f.store)).toHaveLength(VISIBLE_HARD_CAP - 100);
    expect(f.store.getState().banners.find((b) => b.id === 'cap')?.severity).toBe('error');
    expect(f.store.getState().roots['overview']?.next).toBe('p2');
  });
});

describe('edge query chunker budget (parameter only; the byte-budget wiring is G-10 / AC-G90)', () => {
  it('9ff9ba0e AC-UI48 by default only the id count splits a query, exactly as before', () => {
    const ids = Array.from({ length: 450 }, (_, i) => `id-${String(i).padStart(40, 'x')}`);
    expect(chunkIds(ids, MAX_IDS_PER_EDGE_QUERY).map((c) => c.length)).toEqual([200, 200, 50]);
    expect(chunkIds([], 200)).toEqual([]);
  });

  it('9ff9ba0e AC-G90 a supplied byte budget bounds the comma-joined encoded length of every chunk', () => {
    const ids = Array.from({ length: 200 }, (_, i) => `${String(i).padStart(4, '0')}${'y'.repeat(96)}`);
    const chunks = chunkIds(ids, MAX_IDS_PER_EDGE_QUERY, EDGE_QUERY_BYTE_BUDGET);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.flat()).toEqual(ids);
    for (const c of chunks) expect(c.map(encodeURIComponent).join(',').length).toBeLessThanOrEqual(EDGE_QUERY_BYTE_BUDGET);
    expect(chunkIds(['a'.repeat(50), 'b'], 200, 10)).toEqual([['a'.repeat(50)], ['b']]);
  });

  it('9ff9ba0e AC-G90 the store hands edgeQueryByteBudget to the chunker', async () => {
    const f = setup({ getOverview: async () => win([node('a'), node('b'), node('c'), node('d')]) });
    const store = createGraphStore({ api: f.api, edgeQueryByteBudget: 2 });
    await store.getState().setSource('s', SOURCE);
    await store.getState().revealEdgesBetween(['a', 'b'], ['c', 'd']);
    expect(f.mocks.getEdgesBetween).toHaveBeenCalledTimes(4);
  });
});

describe('failures reported from outside the store (M2)', () => {
  it('9ff9ba0e AC-UI40 reportFailure raises offline for E_NETWORK and source-unavailable otherwise, registers Retry, and reportRecovered clears it', async () => {
    const { store } = setup();
    let retried = 0;
    store.getState().reportFailure('sources', new UiRequestError({ code: 'E_NETWORK', message: 'x', retryable: true }), async () => void retried++);
    expect(store.getState().banners.map((b) => b.id)).toEqual(['offline']);
    await store.getState().runBannerAction('offline', 'retry');
    expect(retried).toBe(1);
    store.getState().reportFailure('sources', new UiRequestError({ code: 'E_INTERNAL', message: 'boom', retryable: false }), async () => void retried++);
    expect(store.getState().banners.map((b) => b.id)).toContain('source-unavailable');
    expect(store.getState().errors['sources']?.code).toBe('E_INTERNAL');
    await store.getState().runBannerAction('source-unavailable', 'retry');
    expect(retried).toBe(2);
    store.getState().reportRecovered('sources');
    expect(store.getState().banners).toEqual([]);
    expect(store.getState().errors['sources']).toBeUndefined();
  });
});
