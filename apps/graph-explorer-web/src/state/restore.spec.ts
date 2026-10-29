import { describe, expect, it } from 'vitest';
import { UiRequestError } from '../api/errors';
import { SCHEMA, SOURCE, edge, fakeApi, meta, node, source, win } from '../test/builders';
import { restoreUrlState } from './restore';
import { selectExpandedCommunities, selectVisibleGraph } from './selectors';
import { createGraphStore } from './store';
import { parseUrl, serializeUrl, urlStateFromStore } from './url';

const world = (log: string[] = []) =>
  fakeApi({
    getSchema: async (id) => {
      log.push('getSchema');
      return { ...SCHEMA, sourceId: id };
    },
    getOverview: async () => {
      log.push('getOverview');
      return win([meta('c1', 2), meta('c2', 2), node('lone')], [edge('c1', 'c2', { aggregated: true })]);
    },
    getCommunityMembers: async (_s, id) => {
      log.push('getCommunityMembers');
      return win([node(`${id}-m1`, { communityId: id })]);
    },
    getNeighbourhood: async (_s, id) => {
      log.push('getNeighbourhood');
      return win([node(id), node(`${id}-nb`)], [edge(id, `${id}-nb`)]);
    },
    getNode: async (_s, id) => {
      log.push('getNode');
      return { node: node(id), props: {}, degree: { in: 0, out: 0, byRel: {} } };
    },
  });

describe('URL round trip through the store', () => {
  it('9ff9ba0e AC-UI22 reload restores source, selection, filters, expansions, roots, view and camera', async () => {
    // Session 1: build up some state.
    const a = world();
    const s1 = createGraphStore({ api: a.api });
    await s1.getState().setSource('s', SOURCE);
    await s1.getState().expandCommunity('c1');
    await s1.getState().expandNeighbourhood('lone', { depth: 2, direction: 'out' });
    s1.getState().select('c1-m1');
    s1.getState().toggleKind('claim');
    s1.getState().toggleRel('MEMBER_OF');
    s1.getState().setView('table');
    s1.getState().setSearchQuery('auth');
    s1.getState().setCamera({ x: 0.3, y: 0.7, ratio: 0.5, angle: 0 });
    const search = serializeUrl(urlStateFromStore(s1.getState()));

    // Session 2: a fresh store restored from nothing but that URL.
    const b = world();
    const s2 = createGraphStore({ api: b.api });
    const result = await restoreUrlState(s2, b.api, parseUrl(search), [SOURCE]);
    expect(result.dropped).toEqual({ x: [], f: [], n: null });
    const st = s2.getState();
    expect(st.activeSourceId).toBe('s');
    expect(st.selectedId).toBe('c1-m1');
    expect(st.hiddenKinds).toEqual(['claim']);
    expect(st.hiddenRels).toEqual(['MEMBER_OF']);
    expect(st.view).toBe('table');
    expect(st.searchQuery).toBe('auth');
    expect(st.camera).toMatchObject({ x: 0.3, y: 0.7, ratio: 0.5 });
    expect(selectExpandedCommunities(st)).toEqual(['c1']);
    expect(selectVisibleGraph(st).nodes.map((n) => n.id)).toEqual(selectVisibleGraph(s1.getState()).nodes.map((n) => n.id));
    expect(serializeUrl(urlStateFromStore(st))).toBe(search);
  });

  it('9ff9ba0e AC-UI22 restore applies source, expansions, roots, selection and camera in that order', async () => {
    const order: string[] = [];
    const f = world(order);
    const s = createGraphStore({ api: f.api });
    await restoreUrlState(s, f.api, parseUrl('s=s&x=c1&f=lone:1:both&n=ghost&cam=0.1,0.2,0.3'), [SOURCE]);
    const firstOf = (k: string): number => order.indexOf(k);
    expect(firstOf('getOverview')).toBeLessThan(firstOf('getCommunityMembers'));
    expect(firstOf('getCommunityMembers')).toBeLessThan(firstOf('getNeighbourhood'));
    expect(firstOf('getNeighbourhood')).toBeLessThan(firstOf('getNode'));
    expect(s.getState().camera).toMatchObject({ x: 0.1, y: 0.2, ratio: 0.3 });
  });

  it('9ff9ba0e AC-UI22 ids that the server reports E_NOT_FOUND are dropped and announced', async () => {
    const notFound = new UiRequestError({ code: 'E_NOT_FOUND', message: 'nope', retryable: false, status: 404 });
    const f = fakeApi({
      getOverview: async () => win([meta('c1', 2)]),
      getCommunityMembers: async (_s, id) => {
        if (id === 'gone') throw notFound;
        return win([node('m1')]);
      },
      getNeighbourhood: async () => {
        throw notFound;
      },
      getNode: async () => {
        throw notFound;
      },
    });
    // The polite announcer allows one message per 5 s (UI-SPEC section 5), so the clock steps past it per call.
    let t = 0;
    const s = createGraphStore({ api: f.api, now: () => (t += 6000) });
    const r = await restoreUrlState(s, f.api, parseUrl('s=s&x=gone,c1&f=missing:1:both&n=vanished'), [SOURCE]);
    expect(r.dropped).toEqual({ x: ['gone'], f: ['missing'], n: 'vanished' });
    expect(s.getState().selectedId).toBeNull();
    expect(s.getState().errors).toEqual({});
    expect(s.getState().announcements.map((a) => a.text).join('|')).toContain('Community gone no longer exists');
    expect(s.getState().announcements.every((a) => a.politeness === 'polite')).toBe(true);
    expect(serializeUrl(urlStateFromStore(s.getState()))).toBe('s=s&x=c1');
  });

  it('9ff9ba0e AC-UI22 a selected node that is not in any loaded window is fetched and its neighbourhood loaded', async () => {
    const f = world();
    const s = createGraphStore({ api: f.api });
    await restoreUrlState(s, f.api, parseUrl('s=s&n=deep'), [SOURCE]);
    expect(f.mocks.getNode.mock.calls[0]?.[1]).toBe('deep');
    expect(s.getState().selectedId).toBe('deep');
  });

  it('9ff9ba0e AC-UI22 a cancelled restore stops before touching later state', async () => {
    const f = world();
    const s = createGraphStore({ api: f.api });
    let cancelled = false;
    f.mocks.getOverview.mockImplementation(async () => {
      cancelled = true;
      return win([meta('c1', 2)]);
    });
    await restoreUrlState(s, f.api, parseUrl('s=s&x=c1&v=table'), [source('s')], () => cancelled);
    expect(f.mocks.getCommunityMembers).not.toHaveBeenCalled();
    expect(s.getState().view).toBe('graph');
  });

  it('9ff9ba0e AC-UI22 without a source in the URL nothing is restored', async () => {
    const f = world();
    const s = createGraphStore({ api: f.api });
    await restoreUrlState(s, f.api, parseUrl('v=table'), [SOURCE]);
    expect(f.mocks.getOverview).not.toHaveBeenCalled();
    expect(s.getState().activeSourceId).toBeNull();
  });
});
