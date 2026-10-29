/**
 * React bindings for the refresh / focus-refetch logic. They render nothing: `RefreshControl` (G-9) calls
 * `useRefreshRoots()`, and the app shell calls `useFocusRefetch()` once.
 */
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { GraphApi } from '../api/graph-api';
import { useGraphApi } from '../api/hooks';
import { useGraphStoreApi } from '../state/context';
import type { GraphStore } from '../state/store';
import { attachFocusRefetch, createFocusRefetch } from './focus';
import { createRefresher, type RefreshResult, type Refresher } from './refresh';

/**
 * One refresher per (store, api, queryClient): Refresh and the focus rule share a single-flight run however many
 * components ask, while a caller with a different api or query client gets a refresher bound to its own.
 */
const refreshers = new WeakMap<GraphStore, WeakMap<GraphApi, WeakMap<QueryClient, Refresher>>>();

function refresherFor(store: GraphStore, api: GraphApi, queryClient: QueryClient): Refresher {
  let byApi = refreshers.get(store);
  if (byApi === undefined) {
    byApi = new WeakMap();
    refreshers.set(store, byApi);
  }
  let byClient = byApi.get(api);
  if (byClient === undefined) {
    byClient = new WeakMap();
    byApi.set(api, byClient);
  }
  let r = byClient.get(queryClient);
  if (r === undefined) {
    r = createRefresher({ store, api, invalidator: queryClient });
    byClient.set(queryClient, r);
  }
  return r;
}

export interface LiveHookOptions {
  /** Wall clock for `lastFetchedAt` / `lastProbedAt`; tests inject one. */
  now?: () => number;
}

function useRefresher(): Refresher {
  const store = useGraphStoreApi();
  const api = useGraphApi();
  const queryClient = useQueryClient();
  return useMemo(() => refresherFor(store, api, queryClient), [store, api, queryClient]);
}

/** The latest `now` without making the callers that depend on it change identity when an inline function is passed. */
function useLatestNow(now: (() => number) | undefined): () => number {
  const ref = useRef(now);
  ref.current = now;
  return useCallback(() => (ref.current ?? Date.now)(), []);
}

/** The Refresh action: refetch the active source's root windows. Safe to call from any number of components. */
export function useRefreshRoots(opts: LiveHookOptions = {}): () => Promise<RefreshResult> {
  const refresher = useRefresher();
  const now = useLatestNow(opts.now);
  return useCallback(() => refresher.refreshRoots({ now }), [refresher, now]);
}

/** Install the window-focus / visibility refetch rule for the lifetime of the calling component. */
export function useFocusRefetch(opts: LiveHookOptions = {}): void {
  const store = useGraphStoreApi();
  const api = useGraphApi();
  const refresher = useRefresher();
  const now = useLatestNow(opts.now);
  useEffect(() => {
    const focus = createFocusRefetch({ store, api, refresh: () => refresher.refreshRoots({ now }), now });
    return attachFocusRefetch({ window, document, check: () => focus.check() });
  }, [store, api, refresher, now]);
}
