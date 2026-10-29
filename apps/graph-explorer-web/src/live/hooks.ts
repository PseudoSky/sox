/**
 * React bindings for the refresh / focus-refetch logic. They render nothing: `RefreshControl` (G-9) calls
 * `useRefreshRoots()`, and the app shell calls `useFocusRefetch()` once.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';
import { useGraphApi } from '../api/hooks';
import { useGraphStoreApi } from '../state/context';
import type { GraphStore } from '../state/store';
import { attachFocusRefetch, createFocusRefetch } from './focus';
import { createRefresher, type RefreshResult, type Refresher } from './refresh';

const refreshers = new WeakMap<GraphStore, Refresher>();

/** One refresher per store, so Refresh and the focus rule share a single-flight run however many components ask. */
function refresherFor(store: GraphStore, build: () => Refresher): Refresher {
  let r = refreshers.get(store);
  if (r === undefined) {
    r = build();
    refreshers.set(store, r);
  }
  return r;
}

export interface LiveHookOptions {
  /** Wall clock for `lastFetchedAt` / `lastProbedAt`; tests inject one. */
  now?: () => number;
}

function useRefresher(now: (() => number) | undefined): Refresher {
  const store = useGraphStoreApi();
  const api = useGraphApi();
  const queryClient = useQueryClient();
  return useMemo(
    () => refresherFor(store, () => createRefresher({ store, api, invalidator: queryClient, ...(now !== undefined && { now }) })),
    [store, api, queryClient, now],
  );
}

/** The Refresh action: refetch the active source's root windows. Safe to call from any number of components. */
export function useRefreshRoots(opts: LiveHookOptions = {}): () => Promise<RefreshResult> {
  return useRefresher(opts.now).refreshRoots;
}

/** Install the window-focus / visibility refetch rule for the lifetime of the calling component. */
export function useFocusRefetch(opts: LiveHookOptions = {}): void {
  const store = useGraphStoreApi();
  const api = useGraphApi();
  const refresher = useRefresher(opts.now);
  const { now } = opts;
  useEffect(() => {
    const focus = createFocusRefetch({ store, api, refresh: refresher.refreshRoots, ...(now !== undefined && { now }) });
    return attachFocusRefetch({ window, document, check: () => focus.check() });
  }, [store, api, refresher, now]);
}
