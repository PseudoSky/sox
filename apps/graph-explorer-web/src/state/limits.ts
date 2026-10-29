/**
 * Named limits: the single source for every number the UI budgets against (UI-SPEC section 7). Tests import these;
 * nothing else hard-codes them. Server-side values mirror `@adhd/sox-graph-source/wire` and are cross-checked by a
 * spec against that package's runtime constants.
 */
export const HARD_MAX_NODES = 2000;
export const DEFAULT_MAX_NODES = 400;
export const DEFAULT_MAX_PER_NODE = 25;
export const HARD_MAX_PAGE = 500;
export const MAX_IDS_PER_EDGE_QUERY = 200;
/**
 * Request-head budget for one side of a `getEdgesBetween` query (comma-joined, percent-encoded ids). SPIKE-apigen.md (c)
 * measured a 16 KiB default head. The store takes the budget as `GraphStoreDeps.edgeQueryByteBudget`; it is unlimited
 * unless a caller passes one (G-10 wires this constant in for AC-G90).
 */
export const EDGE_QUERY_BYTE_BUDGET = 16 * 1024;
export const MAX_EXTERNAL_EDGES = 200;

/** Overview page size and member/list/search page sizes. */
export const OVERVIEW_PAGE_SIZE = 200;
export const MEMBERS_PAGE_SIZE = 200;
export const NODE_LIST_PAGE_SIZE = 100;
export const SEARCH_PAGE_SIZE = 20;
export const SEARCH_MIN_CHARS = 2;
export const SEARCH_DEBOUNCE_MS = 250;

/** Visible-node guards (auto-collapse the least recently used expansion above SOFT; refuse above HARD). */
export const VISIBLE_SOFT_CAP = 1500;
export const VISIBLE_HARD_CAP = 2500;

/** At most this many window / edges-between requests are in flight at once. */
export const MAX_CONCURRENT_WINDOW_REQUESTS = 3;

/** Retry policy: delay = min(CAP, BASE * 2^n) with jitter, at most MAX retries after the first attempt. */
export const RETRY_BASE_DELAY_MS = 500;
export const RETRY_MAX_DELAY_MS = 8000;
export const RETRY_MAX_RETRIES = 3;
/** The client aborts a request that the server (query_timeout_ms = 10 s) has not answered after this long. */
export const REQUEST_TIMEOUT_MS = 15000;

/** URL state caps (components spec section 5). */
export const URL_MAX_EXPANDED = 20;
export const URL_MAX_ROOTS = 10;

/** Announcements: at most one message per this interval. */
export const ANNOUNCE_MIN_INTERVAL_MS = 5000;
