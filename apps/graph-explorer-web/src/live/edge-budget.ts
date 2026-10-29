/**
 * Request-head budgeting for `getEdgesBetween` (080bc7ba AC-G90; SPIKE-apigen.md (c): a 16 KiB default request head).
 *
 * The API client comma-joins `fromIds` and `toIds` into the query string, so the number of ids per request is not what
 * limits the head: 200 ids of 40 characters are 8.2 KiB per side, and the two sides together overrun 16 KiB. The
 * planner here splits both sides by encoded BYTES as well as by count, with the budget divided between the two sides
 * after reserving room for the rest of the request line (path, `sourceId`, `rels`).
 */
import type { NodeId } from '@adhd/sox-graph-source/wire';
import { EDGE_QUERY_BYTE_BUDGET, MAX_IDS_PER_EDGE_QUERY } from '../state/limits';
import { chunkIds, type GraphStore } from '../state/store';

/** Bytes of the request line that are not ids: path, `sourceId`, `rels`, parameter names and framing. */
export const EDGE_QUERY_RESERVED_BYTES = 2048;

/**
 * `chunkIds` counts a separator comma as one byte, but a form-encoded query writes it as `%2C`: up to two extra bytes
 * for each of the (at most `MAX_IDS_PER_EDGE_QUERY` - 1) separators of one side.
 */
export const EDGE_COMMA_ENCODING_BYTES = (MAX_IDS_PER_EDGE_QUERY - 1) * 2;

/**
 * The byte budget handed to `chunkIds` for ONE side (`fromIds` or `toIds`): both sides, in their worst-case encoding,
 * plus the reserved bytes fit in the request-head budget.
 */
export const EDGE_SIDE_BYTE_BUDGET =
  Math.floor((EDGE_QUERY_BYTE_BUDGET - EDGE_QUERY_RESERVED_BYTES) / 2) - EDGE_COMMA_ENCODING_BYTES;

/**
 * The (from, to) chunk pairs that cover every pair of `from x to` ids, each pair within the count and byte budgets.
 * An id on both sides is queried from the `from` side only, and duplicates are dropped.
 */
export function planEdgeQueries(
  from: readonly NodeId[],
  to: readonly NodeId[],
): Array<[NodeId[], NodeId[]]> {
  const fromIds = [...new Set(from)].sort();
  const fromSet = new Set(fromIds);
  const toIds = [...new Set(to)].filter((id) => !fromSet.has(id)).sort();
  if (fromIds.length === 0 || toIds.length === 0) return [];
  const pairs: Array<[NodeId[], NodeId[]]> = [];
  for (const f of chunkIds(fromIds, MAX_IDS_PER_EDGE_QUERY, EDGE_SIDE_BYTE_BUDGET)) {
    for (const t of chunkIds(toIds, MAX_IDS_PER_EDGE_QUERY, EDGE_SIDE_BYTE_BUDGET)) pairs.push([f, t]);
  }
  return pairs;
}

/**
 * Reveal the edges between `from` and `to` through the store (which merges them idempotently and honours the visible
 * `rels` filter, the three-request concurrency limit and the retry banner), one planned pair at a time. Each pair is
 * already within the budgets, so the store's own chunking passes it through unchanged whatever its configured budget.
 */
export async function revealNewEdges(
  store: GraphStore,
  from: readonly NodeId[],
  to: readonly NodeId[],
): Promise<void> {
  await Promise.all(planEdgeQueries(from, to).map(([f, t]) => store.getState().revealEdgesBetween(f, t)));
}
