/** Request/response freshness: Refresh and refetch-on-focus. No components, no socket, no timers. */
export { EDGE_COMMA_ENCODING_BYTES, EDGE_QUERY_RESERVED_BYTES, EDGE_SIDE_BYTE_BUDGET, planEdgeQueries, revealNewEdges } from './edge-budget';
export {
  FOCUS_PROBE_MIN_INTERVAL_MS,
  attachFocusRefetch,
  createFocusRefetch,
  type FocusOutcome,
  type FocusRefetch,
} from './focus';
export { useFocusRefetch, useRefreshRoots } from './hooks';
export {
  REFRESH_MAX_ROOTS,
  REFRESH_RECENT_ROOTS,
  createRefresher,
  selectRefreshRoots,
  type RefreshResult,
  type Refresher,
} from './refresh';
