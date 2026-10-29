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

/** Bytes of the request line that are neither ids nor `rels`: path, `sourceId`, parameter names and framing. */
export const EDGE_REQUEST_FIXED_BYTES = 1024;

/**
 * Bytes allowed for the encoded, comma-joined `rels` parameter (the active relation names the store sends). The store
 * derives `rels` from the schema and does not bound it, so the strict-under invariant below holds while the encoded
 * `rels` list stays within this allowance; `worstCaseEdgeHeadBytes` takes the actual size to check a given schema.
 */
export const EDGE_RELS_BYTE_BUDGET = 1024;

/** Bytes of the request line that are not ids: the fixed framing plus the `rels` allowance. */
export const EDGE_QUERY_RESERVED_BYTES = EDGE_REQUEST_FIXED_BYTES + EDGE_RELS_BYTE_BUDGET;

/** Unused head bytes the worst case must leave (headers such as Host / Accept are not counted by the parts above). */
export const EDGE_HEAD_MARGIN_BYTES = 256;

/**
 * `chunkIds` counts a separator comma as one byte, but a form-encoded query writes it as `%2C`: two extra bytes for
 * each of the (at most `MAX_IDS_PER_EDGE_QUERY` - 1) separators of one side.
 */
export const EDGE_COMMA_ENCODING_BYTES = (MAX_IDS_PER_EDGE_QUERY - 1) * 2;

/**
 * The byte budget handed to `chunkIds` for ONE side (`fromIds` or `toIds`). Chosen so that the worst case of both sides
 * (each `EDGE_SIDE_BYTE_BUDGET` of counted bytes plus `EDGE_COMMA_ENCODING_BYTES` of comma expansion), the reserved
 * bytes and the margin together stay STRICTLY under `EDGE_QUERY_BYTE_BUDGET`.
 */
export const EDGE_SIDE_BYTE_BUDGET =
  Math.floor((EDGE_QUERY_BYTE_BUDGET - EDGE_QUERY_RESERVED_BYTES - EDGE_HEAD_MARGIN_BYTES) / 2) - EDGE_COMMA_ENCODING_BYTES;

/**
 * Upper bound of the request head for any plan from `planEdgeQueries`, given the encoded size of the `rels` list
 * (default: the full allowance). Holds for ids each within one side budget; a single id larger than that travels alone
 * (`chunkIds` never drops one) and is outside the bound.
 */
export function worstCaseEdgeHeadBytes(relsEncodedBytes: number = EDGE_RELS_BYTE_BUDGET): number {
  return 2 * (EDGE_SIDE_BYTE_BUDGET + EDGE_COMMA_ENCODING_BYTES) + EDGE_REQUEST_FIXED_BYTES + relsEncodedBytes;
}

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
