/**
 * The layout seam (UI-SPEC-components section 3; 9ff9ba0e AC-G82). The interface and a no-op default live here so the
 * store, the refresh code (G-10) and their tests depend only on this file; the worker implementation
 * (graphology ForceAtlas2) is G-8's and is injected through the store.
 */
import type { NodeId, WireEdge, WireNode } from '@adhd/sox-graph-source/wire';

export type XY = { x: number; y: number };

export interface LayoutPlaceRequest {
  incoming: readonly WireNode[];
  edges: readonly WireEdge[];
  /** Ids in this map keep displacement 0. */
  pinned: ReadonlyMap<NodeId, XY>;
  anchor?: XY;
  signal: AbortSignal;
  budgetMs: number;
  animate: boolean;
}

export interface LayoutAllRequest {
  nodes: readonly WireNode[];
  edges: readonly WireEdge[];
  signal: AbortSignal;
}

export interface LayoutEngine {
  /** Place only `incoming`; every id in `pinned` has displacement 0. Resolves with positions for incoming. */
  place(req: LayoutPlaceRequest): Promise<ReadonlyMap<NodeId, XY>>;
  /** Full relayout. Only user-triggered ("Re-layout") or first paint; the spy target for AC-G51. */
  layoutAll(req: LayoutAllRequest): Promise<ReadonlyMap<NodeId, XY>>;
}

const ORIGIN: XY = { x: 0, y: 0 };

/**
 * Default engine until the canvas provides one: every node keeps the server-provided seed position (`x`/`y`) and
 * the rest sit at the anchor (or the origin). Deterministic, synchronous in effect, touches nothing else.
 */
export class NoopLayoutEngine implements LayoutEngine {
  place(req: LayoutPlaceRequest): Promise<ReadonlyMap<NodeId, XY>> {
    const fallback = req.anchor ?? ORIGIN;
    return Promise.resolve(seedPositions(req.incoming, fallback));
  }

  layoutAll(req: LayoutAllRequest): Promise<ReadonlyMap<NodeId, XY>> {
    return Promise.resolve(seedPositions(req.nodes, ORIGIN));
  }
}

function seedPositions(nodes: readonly WireNode[], fallback: XY): ReadonlyMap<NodeId, XY> {
  const out = new Map<NodeId, XY>();
  for (const n of nodes) {
    out.set(n.id, n.x !== undefined && n.y !== undefined ? { x: n.x, y: n.y } : { ...fallback });
  }
  return out;
}
