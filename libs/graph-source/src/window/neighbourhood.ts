/**
 * Neighbourhood windowing (API-CONTRACT.md B1 behavioural contract 1-4): budget, ranked fan-out caps, exact frontier
 * stubs and the induced edge set, computed over an in-memory candidate graph. Adapters materialise the candidate
 * nodes/edges with their own bounded reads and delegate every windowing decision here so all sources agree.
 */
import { createGraphSourceError } from '../contract/errors';
import type { Cursor, FrontierStub, GraphWindow, NodeId, WireEdge, WireNode } from '../contract/wire';
import { clampMaxNodes, resolveMaxPerNode } from './budget';
import { inducedEdges } from './induced';
import { compareIds, compareRank } from './rank';

export interface CandidateGraph {
  nodes: readonly WireNode[];
  edges: readonly WireEdge[];
}

export interface NeighbourhoodWindowOptions {
  seed: NodeId;
  depth: 1 | 2 | 3;
  direction: 'in' | 'out' | 'both';
  /** Only edges with one of these rels count as adjacency (and appear in the result). */
  rels?: readonly string[] | undefined;
  /** Only neighbours of these kinds are eligible; the seed is always kept. Filtered-out nodes are not "omitted". */
  kinds?: readonly string[] | undefined;
  /** Raw request value; clamped to `HARD_MAX_NODES` and reported in `clamped`. */
  maxNodes?: number | undefined;
  maxPerNode?: number | undefined;
  /** Optional: mint the `next` cursor of a stub (the adapter owns how hidden neighbours are paged). */
  stubCursor?: ((anchor: NodeId, hiddenCount: number) => Cursor | undefined) | undefined;
}

export type NeighbourhoodWindow = Pick<GraphWindow, 'nodes' | 'edges' | 'stubs' | 'truncated' | 'clamped'>;

type Adjacency = Map<NodeId, Map<NodeId, Set<string>>>;

function buildAdjacency(
  nodeIds: ReadonlySet<NodeId>,
  edges: readonly WireEdge[],
  direction: NeighbourhoodWindowOptions['direction'],
  rels: ReadonlySet<string> | undefined,
): Adjacency {
  const adjacency: Adjacency = new Map();
  const link = (from: NodeId, to: NodeId, rel: string): void => {
    let row = adjacency.get(from);
    if (row === undefined) adjacency.set(from, (row = new Map()));
    let seen = row.get(to);
    if (seen === undefined) row.set(to, (seen = new Set()));
    seen.add(rel);
  };
  for (const edge of edges) {
    if (edge.source === edge.target) continue; // a self-loop is not a neighbour
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) continue;
    if (rels !== undefined && !rels.has(edge.rel)) continue;
    if (direction !== 'in') link(edge.source, edge.target, edge.rel);
    if (direction !== 'out') link(edge.target, edge.source, edge.rel);
  }
  return adjacency;
}

/**
 * Build the window around `seed`.
 *  - at most `min(maxNodes, HARD_MAX_NODES)` nodes; the seed is always first and always present;
 *  - each expanded node contributes at most `maxPerNode` NEW neighbours per level (ranked importance desc, degree desc,
 *    id asc); when the level overflows the remaining budget the globally best-ranked candidates win;
 *  - a stub is emitted for every returned node that has eligible neighbours outside the window; `hiddenCount` is the
 *    exact number of such neighbours and `byRel[rel]` the number of them reachable through `rel`;
 *  - `edges` are the induced edges (both endpoints returned), so `edges` never dangles.
 * Output depends only on the SET of input rows, never their order.
 */
export function buildNeighbourhoodWindow(graph: CandidateGraph, options: NeighbourhoodWindowOptions): NeighbourhoodWindow {
  const byId = new Map<NodeId, WireNode>();
  for (const node of graph.nodes) if (!byId.has(node.id)) byId.set(node.id, node);
  const seedNode = byId.get(options.seed);
  if (seedNode === undefined) throw createGraphSourceError('E_NOT_FOUND', `node not found: ${options.seed}`);

  const { applied, clamped } = clampMaxNodes(options.maxNodes);
  const maxPerNode = resolveMaxPerNode(options.maxPerNode);
  const kinds = options.kinds === undefined ? undefined : new Set(options.kinds);
  const rels = options.rels === undefined ? undefined : new Set(options.rels);
  const eligible = (id: NodeId): boolean => {
    const node = byId.get(id);
    return node !== undefined && (kinds === undefined || kinds.has(node.kind));
  };

  const adjacency = buildAdjacency(new Set(byId.keys()), graph.edges, options.direction, rels);
  const neighboursOf = (id: NodeId): Map<NodeId, Set<string>> => adjacency.get(id) ?? new Map();

  const included = new Set<NodeId>([options.seed]);
  let frontier: WireNode[] = [seedNode];
  for (let level = 0; level < options.depth && included.size < applied && frontier.length > 0; level += 1) {
    const picked = new Map<NodeId, WireNode>();
    for (const anchor of frontier) {
      const fresh: WireNode[] = [];
      for (const id of neighboursOf(anchor.id).keys()) {
        const node = byId.get(id);
        if (node !== undefined && !included.has(id) && eligible(id)) fresh.push(node);
      }
      fresh.sort(compareRank);
      for (const node of fresh.slice(0, maxPerNode)) picked.set(node.id, node);
    }
    const room = applied - included.size;
    const next = [...picked.values()].sort(compareRank).slice(0, room);
    for (const node of next) included.add(node.id);
    frontier = next;
  }

  const nodes: WireNode[] = [seedNode, ...[...included].filter((id) => id !== options.seed).map((id) => byId.get(id) as WireNode).sort(compareRank)];

  const stubs: FrontierStub[] = [];
  for (const anchor of nodes) {
    const byRel = new Map<string, number>();
    let hiddenCount = 0;
    for (const [id, relSet] of neighboursOf(anchor.id)) {
      if (included.has(id) || !eligible(id)) continue;
      hiddenCount += 1;
      for (const rel of relSet) byRel.set(rel, (byRel.get(rel) ?? 0) + 1);
    }
    if (hiddenCount === 0) continue;
    const stub: FrontierStub = {
      anchor: anchor.id,
      hiddenCount,
      direction: options.direction,
      byRel: Object.fromEntries([...byRel].sort(([a], [b]) => compareIds(a, b))),
    };
    const next = options.stubCursor?.(anchor.id, hiddenCount);
    if (next !== undefined) stub.next = next;
    stubs.push(stub);
  }

  const window: NeighbourhoodWindow = {
    nodes,
    edges: inducedEdges(included, rels === undefined ? graph.edges : graph.edges.filter((e) => rels.has(e.rel))),
    stubs,
    truncated: stubs.length > 0 || clamped !== undefined,
  };
  if (clamped !== undefined) window.clamped = clamped;
  return window;
}
