import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { GraphApiProvider, useSchema, useSources } from '../api/hooks';
import { GraphStoreProvider } from '../state/context';
import { createGraphStore } from '../state/store';
import { SOURCE, fakeApi, node, win } from '../test/builders';
import { useFocusRefetch, useRefreshRoots } from './hooks';

async function harness() {
  const f = fakeApi({ getOverview: async () => win([node('a')]) });
  const store = createGraphStore({ api: f.api });
  await store.getState().setSource('s', SOURCE);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <GraphApiProvider api={f.api}>
        <GraphStoreProvider store={store}>{children}</GraphStoreProvider>
      </GraphApiProvider>
    </QueryClientProvider>
  );
  return { ...f, store, wrapper, queryClient };
}

describe('live hooks', () => {
  it('080bc7ba AC-G49 / AC-UI51 useRefreshRoots refetches the roots and the live listSources / getSchema queries of the real data hooks', async () => {
    const h = await harness();
    const { result } = renderHook(
      () => ({ refresh: useRefreshRoots(), sources: useSources(), schema: useSchema('s', 'w1') }),
      { wrapper: h.wrapper },
    );
    await waitFor(() => expect(result.current.sources.isSuccess && result.current.schema.isSuccess).toBe(true));
    const sourcesCalls = h.mocks.listSources.mock.calls.length;
    const schemaCalls = h.mocks.getSchema.mock.calls.length;
    const overviewCalls = h.mocks.getOverview.mock.calls.length;
    await act(async () => {
      await result.current.refresh();
    });
    expect(h.mocks.listSources.mock.calls.length).toBe(sourcesCalls + 1);
    expect(h.mocks.getSchema.mock.calls.length).toBe(schemaCalls + 1);
    expect(h.mocks.getOverview.mock.calls.length).toBe(overviewCalls + 1);
  });

  it('080bc7ba AC-G49 every component using useRefreshRoots shares one single-flight refresher per store', async () => {
    const h = await harness();
    const { result } = renderHook(() => [useRefreshRoots(), useRefreshRoots()] as const, { wrapper: h.wrapper });
    const before = h.mocks.getOverview.mock.calls.length;
    await act(async () => {
      await Promise.all([result.current[0](), result.current[1]()]);
    });
    expect(h.mocks.getOverview.mock.calls.length).toBe(before + 1);
  });

  it('080bc7ba AC-G85b useFocusRefetch listens for window focus and detaches on unmount', async () => {
    const h = await harness();
    const { unmount } = renderHook(() => useFocusRefetch({ now: () => Date.now() + 60_000 }), { wrapper: h.wrapper });
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(h.mocks.listSources).toHaveBeenCalledTimes(1));
    expect(h.mocks.listSources.mock.calls[0]?.[0]).toEqual(['s']);
    unmount();
    h.store.getState().markFetched(0);
    h.store.getState().markProbed(0);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(h.mocks.listSources).toHaveBeenCalledTimes(1);
  });
});
