/**
 * Pure mapping from the store's visible graph to what the renderer draws (UI-SPEC section 5): sizes, states, edge
 * widths, hulls (AC-UI49) and expired nodes (AC-UI49). Nothing here touches a renderer, a clock (the clock is an
 * argument) or React.
 */
import type { NodeId, WireEdge, WireNode } from '@adhd/sox-graph-source/wire';
import { formatCount, type VisibleGraph } from '../state/selectors';
import type { XY } from '../state/layout-engine';
import type { RenderEdge, RenderHull, RenderNode, RenderNodeState, StyleBook } from './adapter/types';
import { ARROW_MAX_EDGES, HULL_MIN_MEMBERS } from './limits';
import type { LodLevel } from './lod';

/** Radius px by the UI-SPEC section 5 formulas; meta-nodes `10 + 4*log10(memberCount)` capped at 28. */
export function nodeSize(node: WireNode, sizeBy: 'importance' | 'degree' | 'memberCount' | 'fixed', lod: LodLevel): number {
  const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
  let size: number;
  if (node.meta !== undefined) {
    size = Math.min(28, 10 + 4 * Math.log10(Math.max(1, node.meta.memberCount)));
  } else if (sizeBy === 'fixed') {
    size = 6;
  } else if (sizeBy === 'degree') {
    size = 3 + 15 * clamp01(Math.log10((node.degree ?? 0) + 1) / 3);
  } else {
    size = 3 + 15 * Math.sqrt(clamp01(node.importance ?? 0));
  }
  return lod === 0 && node.meta === undefined ? Math.max(2, size / 2) : size;
}

/** Ids of nodes whose `validTo` is in the past (temporal sources only). An unparsable date is not expired. */
export function selectExpiredIds(nodes: readonly WireNode[], temporal: boolean, nowMs: number): Set<NodeId> {
  const out = new Set<NodeId>();
  if (!temporal) return out;
  for (const n of nodes) {
    if (n.validTo === undefined) continue;
    const t = Date.parse(n.validTo);
    if (Number.isFinite(t) && t < nowMs) out.add(n.id);
  }
  return out;
}

export interface CommunityInfo {
  label: string;
  memberCount?: number;
}

/**
 * Hulls grouped by `WireNode.communityId` over EVERY visible node, whichever operation loaded it (7aa7ca41 AC-UI49).
 * A community with fewer than 3 visible members, and nodes without a `communityId`, get none. Sorted by id.
 */
export function selectHulls(
  nodes: readonly WireNode[],
  styleBook: StyleBook,
  community?: (id: NodeId) => CommunityInfo | undefined,
): RenderHull[] {
  const groups = new Map<NodeId, NodeId[]>();
  for (const n of nodes) {
    if (n.communityId === undefined) continue;
    const list = groups.get(n.communityId);
    if (list === undefined) groups.set(n.communityId, [n.id]);
    else list.push(n.id);
  }
  const out: RenderHull[] = [];
  for (const [id, memberIds] of groups) {
    if (memberIds.length < HULL_MIN_MEMBERS) continue;
    const info = community?.(id);
    const count = info?.memberCount ?? memberIds.length;
    out.push({ id, label: `${info?.label ?? id} - ${formatCount(count)} members`, slot: styleBook.hullSlot(id), memberIds: memberIds.sort() });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export interface RenderContext {
  styleBook: StyleBook;
  lod: LodLevel;
  /** Labelled ids from `labelReducer`. */
  labels: ReadonlySet<NodeId>;
  positions: ReadonlyMap<NodeId, XY>;
  selectedId: NodeId | null;
  keyboardFocusId: NodeId | null;
  searchMatchIds: ReadonlySet<NodeId>;
  pinnedIds: ReadonlySet<NodeId>;
  expiredIds: ReadonlySet<NodeId>;
}

export function neighbourSet(edges: readonly WireEdge[], id: NodeId | null): Set<NodeId> {
  const out = new Set<NodeId>();
  if (id === null) return out;
  for (const e of edges) {
    if (e.source === id) out.add(e.target);
    else if (e.target === id) out.add(e.source);
  }
  return out;
}

function stateOf(id: NodeId, ctx: RenderContext, neighbours: ReadonlySet<NodeId>): RenderNodeState {
  if (id === ctx.selectedId) return 'selected';
  if (id === ctx.keyboardFocusId) return 'focused';
  if (ctx.searchMatchIds.has(id)) return 'match';
  if (ctx.selectedId !== null) return neighbours.has(id) ? 'neighbor' : 'dimmed';
  return 'default';
}

/** Nodes without a known position are omitted: the canvas draws a node only once the layout placed it. */
export function buildRenderNodes(graph: VisibleGraph, ctx: RenderContext): RenderNode[] {
  const neighbours = neighbourSet(graph.edges, ctx.selectedId);
  const out: RenderNode[] = [];
  for (const n of graph.nodes) {
    const p = ctx.positions.get(n.id);
    if (p === undefined) continue;
    const style = ctx.styleBook.node(n.kind);
    out.push({
      id: n.id,
      x: p.x,
      y: p.y,
      size: nodeSize(n, style.sizeBy, ctx.lod),
      colorSlot: style.colorSlot,
      shape: n.meta !== undefined ? 'circle' : style.shape,
      label: ctx.labels.has(n.id) ? n.label : null,
      meta: n.meta !== undefined,
      state: stateOf(n.id, ctx, neighbours),
      expired: ctx.expiredIds.has(n.id),
      pinned: ctx.pinnedIds.has(n.id),
    });
  }
  return out;
}

export function buildRenderEdges(graph: VisibleGraph, ctx: RenderContext): RenderEdge[] {
  const arrows = ctx.lod >= 2 && graph.edges.length < ARROW_MAX_EDGES;
  const out: RenderEdge[] = [];
  for (const e of graph.edges) {
    if (!ctx.positions.has(e.source) || !ctx.positions.has(e.target)) continue;
    const style = ctx.styleBook.rel(e.rel);
    const incident = ctx.selectedId !== null && (e.source === ctx.selectedId || e.target === ctx.selectedId);
    const focusIncident = ctx.keyboardFocusId !== null && (e.source === ctx.keyboardFocusId || e.target === ctx.keyboardFocusId);
    out.push({
      id: e.id,
      source: e.source,
      target: e.target,
      colorSlot: style.colorSlot,
      width: e.aggregated === true ? Math.min(4, 1 + Math.log2(Math.max(1, e.weight ?? 1))) : 1,
      dashed: style.dashed,
      arrow: arrows,
      // LOD 0 draws only the edges incident to the selection (or keyboard focus); hover edges are the renderer's.
      hidden: ctx.lod === 0 && !incident && !focusIncident,
      dimmed: ctx.selectedId !== null && !incident,
    });
  }
  return out;
}
