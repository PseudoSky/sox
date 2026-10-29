import type { GraphWindow, SourceInfo } from '@adhd/sox-graph-source/wire';
import { act, render } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphStoreProvider } from '../state/context';
import { createGraphStore, type GraphStore } from '../state/store';
import { SOURCE, deferred, fakeApi, meta, node, source, win } from '../test/builders';
import { CAMERA_WRITE_INTERVAL_MS, UrlStateBridge, defaultSourceId } from './UrlStateBridge';

const T = source('t');

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

function setup(search: string, sources: readonly SourceInfo[] = [SOURCE, T]) {
  window.history.replaceState(null, '', search === '' ? '/' : `/?${search}`);
  const f = fakeApi({ getOverview: async () => win([meta('c1', 2)]), getCommunityMembers: async () => win([node('m1')]), getNeighbourhood: async (_s, id) => win([node(id)]) });
  const store: GraphStore = createGraphStore({ api: f.api });
  const push = vi.spyOn(window.history, 'pushState');
  const replace = vi.spyOn(window.history, 'replaceState');
  const view = render(
    <GraphStoreProvider store={store}>
      <UrlStateBridge api={f.api} sources={sources} />
    </GraphStoreProvider>,
  );
  return { f, store, push, replace, ...view };
}

beforeEach(() => window.history.replaceState(null, '', '/'));
afterEach(() => vi.restoreAllMocks());

describe('UrlStateBridge', () => {
  it('9ff9ba0e AC-UI22 boots from the URL: source, expansion and selection are restored in order', async () => {
    const { store, f } = setup('s=t&x=c1&n=m1');
    await flush();
    expect(store.getState().activeSourceId).toBe('t');
    expect(f.mocks.getCommunityMembers).toHaveBeenCalled();
    expect(store.getState().selectedId).toBe('m1');
    expect(window.location.search).toBe('?s=t&n=m1&x=c1');
  });

  it('9ff9ba0e AC-UI22 with no URL state the first ready source is used and omitted from the URL', async () => {
    const { store } = setup('');
    await flush();
    expect(defaultSourceId([source('down', { health: { state: 'down' } as never }), T])).toBe('t');
    expect(store.getState().activeSourceId).toBe('s');
    expect(window.location.search).toBe('');
  });

  it('9ff9ba0e AC-UI22 selection and source changes push history entries; other changes replace', async () => {
    const { store, push, replace } = setup('');
    await flush();
    push.mockClear();
    replace.mockClear();
    act(() => store.getState().select('c1'));
    expect(push).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe('?n=c1');
    act(() => store.getState().toggleKind('entity'));
    expect(push).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledTimes(1);
    await act(async () => store.getState().setSource('t'));
    await flush();
    expect(push.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(window.location.search).toContain('s=t');
  });

  it('9ff9ba0e AC-UI22 camera-only changes are written at most once per 500 ms, via replaceState', async () => {
    const { store, push, replace } = setup('');
    await flush();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      push.mockClear();
      replace.mockClear();
      act(() => store.getState().setCamera({ x: 0.1, y: 0.2, ratio: 0.5, angle: 0 }));
      act(() => store.getState().setCamera({ x: 0.3, y: 0.2, ratio: 0.5, angle: 0 }));
      act(() => store.getState().setCamera({ x: 0.4, y: 0.2, ratio: 0.5, angle: 0 }));
      expect(replace).not.toHaveBeenCalled();
      act(() => void vi.advanceTimersByTime(CAMERA_WRITE_INTERVAL_MS - 1));
      expect(replace).not.toHaveBeenCalled();
      act(() => void vi.advanceTimersByTime(1));
      expect(replace).toHaveBeenCalledTimes(1);
      expect(push).not.toHaveBeenCalled();
      expect(window.location.search).toContain('cam=0.400,0.200,0.500');
    } finally {
      vi.useRealTimers();
    }
    expect(CAMERA_WRITE_INTERVAL_MS).toBe(500);
  });

  it('9ff9ba0e AC-UI22 popstate restores the URL state that the browser navigated to', async () => {
    const { store } = setup('');
    await flush();
    window.history.replaceState(null, '', '/?n=deep');
    act(() => void window.dispatchEvent(new PopStateEvent('popstate')));
    await flush();
    expect(store.getState().selectedId).toBe('deep');
  });

  it('9ff9ba0e AC-UI22 unknown query parameters survive a round trip', async () => {
    const { store } = setup('utm=1&n=c1');
    await flush();
    act(() => store.getState().toggleKind('entity'));
    expect(window.location.search).toContain('utm=1');
  });

  it('9ff9ba0e AC-UI22 StrictMode double effects restore once, not twice, and leave the URL consistent', async () => {
    window.history.replaceState(null, '', '/?s=t&x=c1');
    const f = fakeApi({ getOverview: async () => win([meta('c1', 2)]), getCommunityMembers: async () => win([node('m1')]) });
    const store = createGraphStore({ api: f.api });
    render(
      <StrictMode>
        <GraphStoreProvider store={store}>
          <UrlStateBridge api={f.api} sources={[SOURCE, T]} />
        </GraphStoreProvider>
      </StrictMode>,
    );
    await flush();
    expect(store.getState().activeSourceId).toBe('t');
    expect(window.location.search).toBe('?s=t&x=c1');
  });

  it('9ff9ba0e AC-UI22 nothing happens until the source list has loaded', async () => {
    window.history.replaceState(null, '', '/?s=t');
    const f = fakeApi();
    const store = createGraphStore({ api: f.api });
    render(
      <GraphStoreProvider store={store}>
        <UrlStateBridge api={f.api} sources={undefined} />
      </GraphStoreProvider>,
    );
    await flush();
    expect(store.getState().activeSourceId).toBeNull();
    expect(f.mocks.getOverview).not.toHaveBeenCalled();
  });

  it('9ff9ba0e AC-UI22 a popstate during an in-flight restore supersedes it: the stale restore never writes the URL or applies its steps (M1)', async () => {
    window.history.replaceState(null, '', '/?s=t&x=c1');
    const members = deferred<GraphWindow>();
    const overviewU = deferred<GraphWindow>();
    const f = fakeApi({
      getOverview: (sid) => (sid === 'u' ? overviewU.promise : Promise.resolve(win([meta('c1', 2)]))),
      getCommunityMembers: (_s, id) => (id === 'c1' ? members.promise : Promise.resolve(win([node(`${id}-m`)]))),
    });
    const store = createGraphStore({ api: f.api });
    const replace = vi.spyOn(window.history, 'replaceState');
    render(
      <GraphStoreProvider store={store}>
        <UrlStateBridge api={f.api} sources={[SOURCE, T, source('u')]} />
      </GraphStoreProvider>,
    );
    await flush();
    expect(f.mocks.getCommunityMembers).toHaveBeenCalledTimes(1);

    window.history.replaceState(null, '', '/?s=u&x=c9');
    replace.mockClear();
    act(() => void window.dispatchEvent(new PopStateEvent('popstate')));
    await flush();
    expect(store.getState().activeSourceId).toBe('u');

    // The superseded restore finishes now, while the second one is still waiting for its overview.
    members.resolve(win([node('m1')]));
    await flush();
    expect(replace).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?s=u&x=c9');

    overviewU.resolve(win([meta('c9', 2)]));
    await flush();
    expect(Object.keys(store.getState().expansions)).toEqual(['c9']);
    expect(window.location.search).toBe('?s=u&x=c9');
  });

  it('9ff9ba0e AC-UI22 a URL source that is not in the source list falls back to the default source with a notice (m2)', async () => {
    const { store } = setup('s=gone&x=c1&n=m1');
    await flush();
    expect(store.getState().activeSourceId).toBe('s');
    expect(store.getState().banners.some((b) => b.kind === 'info' && b.text.includes('gone'))).toBe(true);
    expect(window.location.search).toBe('');
  });

  it('9ff9ba0e AC-UI22 a popstate to an unknown source also falls back with a notice (m2)', async () => {
    const { store } = setup('s=t');
    await flush();
    window.history.replaceState(null, '', '/?s=gone');
    act(() => void window.dispatchEvent(new PopStateEvent('popstate')));
    await flush();
    expect(store.getState().activeSourceId).toBe('s');
    expect(store.getState().banners.some((b) => b.text.includes('gone'))).toBe(true);
  });

  it('9ff9ba0e AC-UI22 a same-source popstate during an in-flight restore kills the stale restore: its expansion never lands and the URL is not rewritten (M1)', async () => {
    window.history.replaceState(null, '', '/?s=t&x=c1');
    const members = deferred<GraphWindow>();
    const f = fakeApi({
      getOverview: async () => win([meta('c1', 2)]),
      getCommunityMembers: () => members.promise,
    });
    const store = createGraphStore({ api: f.api });
    const replace = vi.spyOn(window.history, 'replaceState');
    render(
      <GraphStoreProvider store={store}>
        <UrlStateBridge api={f.api} sources={[SOURCE, T]} />
      </GraphStoreProvider>,
    );
    await flush();
    expect(f.mocks.getCommunityMembers).toHaveBeenCalledTimes(1);
    window.history.replaceState(null, '', '/?s=t');
    replace.mockClear();
    act(() => void window.dispatchEvent(new PopStateEvent('popstate')));
    await flush();
    members.resolve(win([node('m1')]));
    await flush();
    expect(store.getState().expansions['c1']).toBeUndefined();
    expect(store.getState().nodes['m1']).toBeUndefined();
    expect(window.location.search).toBe('?s=t');
  });

  it('9ff9ba0e AC-UI22 back/forward within one source drops expansions the target URL does not list (m3)', async () => {
    const { store } = setup('s=t&x=c1');
    await flush();
    await act(async () => store.getState().expandCommunity('c2'));
    await flush();
    expect(window.location.search).toBe('?s=t&x=c1,c2');
    window.history.replaceState(null, '', '/?s=t&x=c1');
    act(() => void window.dispatchEvent(new PopStateEvent('popstate')));
    await flush();
    expect(Object.keys(store.getState().expansions)).toEqual(['c1']);
    expect(window.location.search).toBe('?s=t&x=c1');
  });
});
