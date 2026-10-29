/**
 * Memoised, pure selectors over the store (UI-SPEC-states section 1). Nothing here reads a clock or the network.
 *
 * "Visible" means: the node is loaded, is not a community meta-node that is currently expanded (an expansion hides
 * its meta-node and, with it, every aggregated edge incident to that meta-node), and its kind is not filtered out.
 * `externalEdges` of an expanded community are attached exactly while their target meta-node is visible
 * (9ff9ba0e AC-UI47), which makes attach / detach / re-attach a consequence of state, not a bookkeeping step.
 */
import type { NodeId, WireEdge } from '@adhd/sox-graph-source/wire';
import { VISIBLE_HARD_CAP } from './limits';
import type { Banner, GraphStoreState, RootRecord, StoredEdge, StoredNode, StoredStub, WindowMeta } from './types';

export interface VisibleGraph {
  nodes: StoredNode[];
  edges: Array<StoredEdge | (WireEdge & { seq: number })>;
  stubs: StoredStub[];
}

type VisibleInput = Pick<
  GraphStoreState,
  'nodes' | 'edges' | 'externalEdges' | 'stubs' | 'expansions' | 'hiddenKinds' | 'hiddenRels'
>;

const byId = <T extends { id: string }>(a: T, b: T): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function computeVisibleGraph(s: VisibleInput): VisibleGraph {
  const hiddenKinds = new Set(s.hiddenKinds);
  const hiddenRels = new Set(s.hiddenRels);
  const nodes = Object.values(s.nodes)
    .filter((n) => s.expansions[n.id] === undefined && !hiddenKinds.has(n.kind))
    .sort(byId);
  const visible = new Set<NodeId>(nodes.map((n) => n.id));
  const edges = new Map<string, StoredEdge | (WireEdge & { seq: number })>();
  for (const e of Object.values(s.edges)) {
    if (visible.has(e.source) && visible.has(e.target) && !hiddenRels.has(e.rel)) edges.set(e.id, e);
  }
  for (const list of Object.values(s.externalEdges)) {
    for (const e of list) {
      if (visible.has(e.source) && visible.has(e.target) && !hiddenRels.has(e.rel) && !edges.has(e.id)) edges.set(e.id, e);
    }
  }
  const stubs = Object.entries(s.stubs)
    .filter(([, st]) => visible.has(st.anchor))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, st]) => st);
  return { nodes, edges: [...edges.values()].sort(byId), stubs };
}

let lastVisibleInput: VisibleInput | undefined;
let lastVisible: VisibleGraph | undefined;

/** Memoised on the identity of its seven inputs, so repeated reads between mutations return the same object. */
export function selectVisibleGraph(s: GraphStoreState): VisibleGraph {
  const p = lastVisibleInput;
  if (
    p !== undefined &&
    lastVisible !== undefined &&
    p.nodes === s.nodes &&
    p.edges === s.edges &&
    p.externalEdges === s.externalEdges &&
    p.stubs === s.stubs &&
    p.expansions === s.expansions &&
    p.hiddenKinds === s.hiddenKinds &&
    p.hiddenRels === s.hiddenRels
  ) {
    return lastVisible;
  }
  lastVisible = computeVisibleGraph(s);
  lastVisibleInput = {
    nodes: s.nodes,
    edges: s.edges,
    externalEdges: s.externalEdges,
    stubs: s.stubs,
    expansions: s.expansions,
    hiddenKinds: s.hiddenKinds,
    hiddenRels: s.hiddenRels,
  };
  return lastVisible;
}

export interface VisibleCounts {
  shown: number;
  loaded: number;
  filteredOut: number;
  storeTotal?: number;
}

export function selectVisibleCounts(s: GraphStoreState): VisibleCounts {
  const shown = selectVisibleGraph(s).nodes.length;
  const loaded = Object.values(s.nodes).filter((n) => s.expansions[n.id] === undefined).length;
  return {
    shown,
    loaded,
    filteredOut: loaded - shown,
    ...(s.schema !== null && { storeTotal: s.schema.nodeCount }),
  };
}

/** Per-kind counts of loaded (not expansion-hidden) nodes, ignoring the kind filter so hidden kinds can be re-enabled. */
export function selectKindCounts(s: GraphStoreState): Record<string, number> {
  const out: Record<string, number> = {};
  for (const n of Object.values(s.nodes)) {
    if (s.expansions[n.id] !== undefined) continue;
    out[n.kind] = (out[n.kind] ?? 0) + 1;
  }
  return out;
}

/** Per-rel counts of edges between loaded visible-kind nodes, ignoring the rel filter. */
export function selectRelCounts(s: GraphStoreState): Record<string, number> {
  const g = computeVisibleGraph({ ...s, hiddenRels: [] });
  const out: Record<string, number> = {};
  for (const e of g.edges) out[e.rel] = (out[e.rel] ?? 0) + 1;
  return out;
}

export function selectNeighborIds(s: GraphStoreState, id: NodeId): Set<NodeId> {
  const out = new Set<NodeId>();
  for (const e of selectVisibleGraph(s).edges) {
    if (e.source === id) out.add(e.target);
    else if (e.target === id) out.add(e.source);
  }
  return out;
}

/** Expanded community ids, oldest expansion first (the order the URL keeps; the oldest are dropped past the cap). */
export function selectExpandedCommunities(s: GraphStoreState): NodeId[] {
  return Object.entries(s.expansions)
    .sort(([ia, a], [ib, b]) => a.seq - b.seq || (ia < ib ? -1 : 1))
    .map(([id]) => id);
}

export interface CanExpand {
  can: boolean;
  reason?: 'cap' | 'unsupported' | 'leaf';
}

export function selectCanExpand(s: GraphStoreState, id: NodeId): CanExpand {
  const node = s.nodes[id];
  if (node === undefined) return { can: false, reason: 'leaf' };
  const g = selectVisibleGraph(s);
  if (node.meta !== undefined) {
    if (s.activeSource !== null && !s.activeSource.capabilities.communities) return { can: false, reason: 'unsupported' };
    if (g.nodes.length + Math.min(node.meta.memberCount, 200) - 1 > VISIBLE_HARD_CAP) return { can: false, reason: 'cap' };
    return { can: true };
  }
  if (g.nodes.length >= VISIBLE_HARD_CAP) return { can: false, reason: 'cap' };
  const hasStub = g.stubs.some((st) => st.anchor === id);
  if (node.degree === 0) return { can: false, reason: 'leaf' };
  if (!hasStub && node.degree !== undefined && node.degree <= selectNeighborIds(s, id).size) {
    return { can: false, reason: 'leaf' };
  }
  return { can: true };
}

/** `kinds` / `rels` request parameters that mirror the filter panel (omitted when nothing is hidden). */
export function selectServerFilters(s: GraphStoreState): { kinds?: string[]; rels?: string[] } {
  if (s.schema === null || !s.applyFiltersToServer) return {};
  const hk = new Set(s.hiddenKinds);
  const hr = new Set(s.hiddenRels);
  return {
    ...(hk.size > 0 && { kinds: s.schema.kinds.map((k) => k.kind).filter((k) => !hk.has(k)) }),
    ...(hr.size > 0 && { rels: s.schema.rels.map((r) => r.rel).filter((r) => !hr.has(r)) }),
  };
}

export function selectTruncationNotice(s: GraphStoreState): {
  truncated: boolean;
  clamped?: { requestedMaxNodes: number; appliedMaxNodes: number };
  hiddenAnchors: number;
} {
  const g = selectVisibleGraph(s);
  return {
    truncated: s.windowMeta.truncated,
    ...(s.windowMeta.clamped !== undefined && { clamped: s.windowMeta.clamped }),
    hiddenAnchors: g.stubs.length,
  };
}

/** Window-level metadata derived from the per-root records, so it does not depend on arrival order. */
export function deriveWindowMeta(roots: Readonly<Record<string, RootRecord>>): WindowMeta {
  let truncated = false;
  let clamped: RootRecord['clamped'];
  let clampedSeq = -1;
  let latest: RootRecord | undefined;
  for (const r of Object.values(roots)) {
    if (r.truncated) truncated = true;
    if (r.clamped !== undefined && r.seq > clampedSeq) {
      clamped = r.clamped;
      clampedSeq = r.seq;
    }
    if (latest === undefined || r.seq > latest.seq) latest = r;
  }
  return {
    truncated,
    watermark: latest?.watermark ?? null,
    ...(clamped !== undefined && { clamped }),
  };
}

const NUMBER_FORMAT = new Intl.NumberFormat('en-US');
export const formatCount = (n: number): string => NUMBER_FORMAT.format(n);

/**
 * Banners that are a function of the window state (truncation, clamping, partial edge sets). Composed from state
 * only, with stable ids, so merging the same windows in any order produces the same banners (9ff9ba0e AC-UI39).
 */
export function deriveWindowBanners(
  s: Pick<GraphStoreState, 'windowMeta' | 'nodes' | 'expansions' | 'schema' | 'edgesBetweenTruncated'>,
): Banner[] {
  const out: Banner[] = [];
  const { windowMeta } = s;
  if (windowMeta.truncated) {
    const loaded = Object.values(s.nodes).filter((n) => s.expansions[n.id] === undefined).length;
    out.push({
      id: 'truncated',
      kind: 'truncated',
      severity: 'warning',
      text:
        s.schema !== null
          ? `Showing ${formatCount(loaded)} of ${formatCount(s.schema.nodeCount)} nodes`
          : `Showing ${formatCount(loaded)} nodes; more are available`,
      dismissible: true,
    });
  }
  if (windowMeta.clamped !== undefined) {
    out.push({
      id: 'clamped',
      kind: 'clamped',
      severity: 'warning',
      text: `Requested ${formatCount(windowMeta.clamped.requestedMaxNodes)}, limited to ${formatCount(windowMeta.clamped.appliedMaxNodes)}`,
      dismissible: true,
    });
  }
  if (s.edgesBetweenTruncated) {
    out.push({
      id: 'edges-truncated',
      kind: 'info',
      severity: 'info',
      text: 'Some edges between loaded nodes are not shown',
      dismissible: true,
    });
  }
  return out;
}

export const DERIVED_BANNER_IDS: readonly string[] = ['truncated', 'clamped', 'edges-truncated'];

const BANNER_RANK: Record<Banner['kind'], number> = {
  offline: 0,
  'source-unavailable': 1,
  clamped: 2,
  truncated: 2,
  evicted: 3,
  info: 4,
};

/** UI-SPEC section 3 priority: offline > source unavailable > clamped/truncated > evicted > info; stable by id. */
export function sortBanners(banners: readonly Banner[]): Banner[] {
  return [...banners].sort((a, b) => BANNER_RANK[a.kind] - BANNER_RANK[b.kind] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
