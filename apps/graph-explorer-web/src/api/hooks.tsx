/**
 * Data hooks (components spec section 4): one hook per read operation, each delegating to exactly one `GraphApi`
 * method, which issues exactly one `client.GET(OPS.<fn>)` (9ff9ba0e AC-UI36). Window operations
 * (`getNeighbourhood`, `getCommunityMembers`, `getEdgesBetween`) are imperative: their results live in the graph
 * store, not in the query cache, and are driven by the store actions.
 */
import {
  QueryClient,
  QueryClientProvider,
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
} from '@tanstack/react-query';
import type { NodeId, SourceId } from '@adhd/sox-graph-source/wire';
import { createContext, useContext, type ReactElement, type ReactNode } from 'react';
import { NODE_LIST_PAGE_SIZE, OVERVIEW_PAGE_SIZE, SEARCH_MIN_CHARS, SEARCH_PAGE_SIZE } from '../state/limits';
import type { GraphApi } from './graph-api';

const ApiContext = createContext<GraphApi | null>(null);

export function GraphApiProvider(props: { api: GraphApi; children?: ReactNode }): ReactElement {
  return <ApiContext.Provider value={props.api}>{props.children}</ApiContext.Provider>;
}

export function useGraphApi(): GraphApi {
  const api = useContext(ApiContext);
  if (api === null) throw new Error('useGraphApi must be used inside <GraphApiProvider>');
  return api;
}

/** Server-state cache defaults: the client already retries, so the query layer never does, and nothing refetches on focus. */
export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
}

export { QueryClientProvider };

/** `listSources`; with `probeIds` the server gives those sources a cheap watermark probe, without it nothing is opened. */
export function useSources(probeIds?: readonly SourceId[]) {
  const api = useGraphApi();
  return useQuery({
    queryKey: ['sources', probeIds ?? null],
    queryFn: ({ signal }) => api.listSources(probeIds, { signal }),
    staleTime: 5_000,
    refetchOnWindowFocus: false,
  });
}

/** `getSchema`; keyed by the source watermark so a changed graph refetches it. */
export function useSchema(sourceId: SourceId | null, watermark?: string | null) {
  const api = useGraphApi();
  return useQuery({
    queryKey: ['schema', sourceId, watermark ?? null],
    queryFn: ({ signal }) => api.getSchema(sourceId as SourceId, { signal }),
    enabled: sourceId !== null,
    staleTime: 60_000,
  });
}

/** `getOverview` pages (cursor = `GraphWindow.next`). */
export function useOverviewPages(sourceId: SourceId | null, o: { kinds?: readonly string[]; limit?: number } = {}) {
  const api = useGraphApi();
  return useInfiniteQuery({
    queryKey: ['overview', sourceId, o.kinds ?? null, o.limit ?? OVERVIEW_PAGE_SIZE],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      api.getOverview(
        sourceId as SourceId,
        {
          limit: o.limit ?? OVERVIEW_PAGE_SIZE,
          ...(o.kinds !== undefined && { kinds: o.kinds }),
          ...(pageParam !== undefined && { cursor: pageParam }),
        },
        { signal },
      ),
    getNextPageParam: (last) => last.next,
    enabled: sourceId !== null,
  });
}

/** `getNode`. Invalidated by Refresh / a watermark-changed focus refetch, not by time. */
export function useNode(sourceId: SourceId | null, nodeId: NodeId | null) {
  const api = useGraphApi();
  return useQuery({
    queryKey: ['node', sourceId, nodeId],
    queryFn: ({ signal }) => api.getNode(sourceId as SourceId, nodeId as NodeId, { signal }),
    enabled: sourceId !== null && nodeId !== null,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/** `listNodes` pages for one kind (table "browse" mode). */
export function useNodeList(sourceId: SourceId | null, kind: string | null) {
  const api = useGraphApi();
  return useInfiniteQuery({
    queryKey: ['nodes', sourceId, kind],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      api.listNodes(
        sourceId as SourceId,
        { limit: NODE_LIST_PAGE_SIZE, ...(kind !== null && { kind }), ...(pageParam !== undefined && { cursor: pageParam }) },
        { signal },
      ),
    getNextPageParam: (last) => last.next,
    enabled: sourceId !== null && kind !== null,
  });
}

/** `searchNodes`; enabled only for queries of at least `SEARCH_MIN_CHARS` characters on a source that can search. */
export function useSearch(
  sourceId: SourceId | null,
  q: string,
  o: { kinds?: readonly string[]; supported?: boolean } = {},
) {
  const api = useGraphApi();
  const text = q.trim();
  return useQuery({
    queryKey: ['search', sourceId, text, o.kinds ?? null],
    queryFn: ({ signal }) =>
      api.searchNodes(sourceId as SourceId, text, { limit: SEARCH_PAGE_SIZE, ...(o.kinds !== undefined && { kinds: o.kinds }) }, { signal }),
    enabled: sourceId !== null && text.length >= SEARCH_MIN_CHARS && o.supported !== false,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
  });
}
