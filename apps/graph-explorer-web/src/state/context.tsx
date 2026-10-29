/** React binding for the graph store: a provider and a selector hook (zustand `useStore`). */
import { createContext, useContext, useMemo, type ReactElement, type ReactNode } from 'react';
import { useStore } from 'zustand';
import { createGraphStore, type GraphStore, type GraphStoreDeps, type GraphStoreValue } from './store';

const StoreContext = createContext<GraphStore | null>(null);

export function GraphStoreProvider(props: { store: GraphStore; children?: ReactNode }): ReactElement {
  return <StoreContext.Provider value={props.store}>{props.children}</StoreContext.Provider>;
}

/** Build a store once per mount from the injected dependencies. */
export function useCreateGraphStore(deps: GraphStoreDeps): GraphStore {
  // The dependencies are fixed for the lifetime of an app instance; a changed `api` means a new app instance.
  return useMemo(() => createGraphStore(deps), [deps.api]);
}

export function useGraphStoreApi(): GraphStore {
  const store = useContext(StoreContext);
  if (store === null) throw new Error('useGraphStore must be used inside <GraphStoreProvider>');
  return store;
}

export function useGraphStore<T>(selector: (s: GraphStoreValue) => T): T {
  return useStore(useGraphStoreApi(), selector);
}
