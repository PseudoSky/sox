/**
 * Edge-induced subgraph filter (API-CONTRACT.md A `GraphWindow.edges`: only edges whose BOTH endpoints are in `nodes`).
 */
import type { NodeId, WireEdge } from '../contract/wire';
import { compareIds } from './rank';

/** Edges with both endpoints in `nodeIds`, de-duplicated by edge id (first wins), sorted by id asc. */
export function inducedEdges(nodeIds: ReadonlySet<NodeId>, edges: readonly WireEdge[]): WireEdge[] {
  const seen = new Set<string>();
  const kept: WireEdge[] = [];
  for (const edge of edges) {
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target) || seen.has(edge.id)) continue;
    seen.add(edge.id);
    kept.push(edge);
  }
  return kept.sort((a, b) => compareIds(a.id, b.id));
}
