/**
 * Pure window-merge reducers (UI-SPEC-states section 1; 9ff9ba0e AC-G40, AC-UI38, AC-UI47, AC-UI48).
 *
 * Invariants every function here keeps, because the arrival order of responses is not under our control:
 *  - idempotent: merging the same (window, seq) twice yields deep-equal data;
 *  - order independent: any order of the same set of (window, seq) yields deep-equal data. Records are last-writer-
 *    wins by `seq`; `owners` are sorted unions; stub sets are decided per anchor by the highest `seq`; nothing reads
 *    a clock and nothing bumps the request counter.
 * Inputs are never mutated; unchanged sub-records keep their identity.
 */
import type { EdgeId, GraphWindow, NodeId, WireEdge, WireNode } from '@adhd/sox-graph-source/wire';
import type {
  Expansion,
  GraphData,
  RootKey,
  RootRecord,
  RootSpec,
  StoredEdge,
  StoredExternalEdge,
  StoredNode,
  StoredStub,
} from './types';

export const stubKey = (anchor: NodeId, direction: string): string => `${anchor}|${direction}`;
export const membersRootKey = (communityId: NodeId): RootKey => `mem:${communityId}`;
export const EDGES_BETWEEN_OWNER: RootKey = 'eb';

export function emptyGraphData(): GraphData {
  return {
    nodes: {},
    edges: {},
    externalEdges: {},
    edgesBetweenTruncated: false,
    stubs: {},
    stubSeq: {},
    roots: {},
    expansions: {},
  };
}

function withOwner(owners: readonly RootKey[], key: RootKey): RootKey[] {
  return owners.includes(key) ? [...owners] : [...owners, key].sort();
}

function sameOwners(a: readonly RootKey[], b: readonly RootKey[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function mergeNode(existing: StoredNode | undefined, incoming: WireNode, key: RootKey, seq: number): StoredNode {
  if (existing === undefined) {
    return { ...incoming, seq, owners: [key], lastTouched: seq };
  }
  const owners = withOwner(existing.owners, key);
  const lastTouched = Math.max(existing.lastTouched, seq);
  if (seq >= existing.seq) {
    return { ...incoming, seq, owners, lastTouched };
  }
  if (sameOwners(owners, existing.owners) && lastTouched === existing.lastTouched) return existing;
  return { ...existing, owners, lastTouched };
}

function mergeEdge(existing: StoredEdge | undefined, incoming: WireEdge, key: RootKey, seq: number): StoredEdge {
  if (existing === undefined) return { ...incoming, seq, owners: [key] };
  const owners = withOwner(existing.owners, key);
  if (seq >= existing.seq) return { ...incoming, seq, owners };
  if (sameOwners(owners, existing.owners)) return existing;
  return { ...existing, owners };
}

/** Merge one window under `root`. Does not touch `expansions` (see `withExpansion`). */
export function mergeWindowData(data: GraphData, win: GraphWindow, root: RootSpec, seq: number): GraphData {
  const nodes: Record<NodeId, StoredNode> = { ...data.nodes };
  for (const n of win.nodes) nodes[n.id] = mergeNode(data.nodes[n.id], n, root.key, seq);

  const edges: Record<EdgeId, StoredEdge> = { ...data.edges };
  for (const e of win.edges) edges[e.id] = mergeEdge(data.edges[e.id], e, root.key, seq);

  // Stubs: a window decides the stub set of every anchor it contains; the highest seq per anchor wins. A members
  // window only decides the anchors it reports stubs for (it never carries hidden-neighbour information for the
  // other members, so it must not clear a stub that a neighbourhood window set).
  const anchors = new Set<NodeId>([
    ...(root.kind === 'members' ? [] : win.nodes.map((n) => n.id)),
    ...win.stubs.map((s) => s.anchor),
  ]);
  const stubs: Record<string, StoredStub> = { ...data.stubs };
  const stubSeq = { ...data.stubSeq };
  const decided = new Set<NodeId>();
  for (const anchor of anchors) {
    if ((stubSeq[anchor] ?? -1) > seq) continue;
    decided.add(anchor);
    stubSeq[anchor] = seq;
  }
  for (const key of Object.keys(stubs)) {
    const s = stubs[key];
    if (s !== undefined && decided.has(s.anchor)) delete stubs[key];
  }
  for (const s of win.stubs) {
    if (decided.has(s.anchor)) stubs[stubKey(s.anchor, s.direction)] = { ...s, seq, root: root.key };
  }

  const existingRoot = data.roots[root.key];
  const roots = { ...data.roots };
  if (existingRoot === undefined || seq >= existingRoot.seq) {
    const rec: RootRecord = {
      key: root.key,
      kind: root.kind,
      params: root.params,
      seq,
      lastUsed: Math.max(existingRoot?.lastUsed ?? 0, seq),
      truncated: win.truncated,
      watermark: win.watermark,
      ...(win.next !== undefined && { next: win.next }),
      ...(win.clamped !== undefined && { clamped: win.clamped }),
    };
    roots[root.key] = rec;
  }

  let externalEdges = data.externalEdges;
  if (root.kind === 'members' && win.externalEdges !== undefined) {
    const communityId = String(root.params['nodeId'] ?? '');
    const byId = new Map<EdgeId, StoredExternalEdge>((data.externalEdges[communityId] ?? []).map((e) => [e.id, e]));
    for (const e of win.externalEdges) {
      const prior = byId.get(e.id);
      if (prior === undefined || seq >= prior.seq) byId.set(e.id, { ...e, seq });
    }
    externalEdges = {
      ...data.externalEdges,
      [communityId]: [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    };
  }

  return { ...data, nodes, edges, stubs, stubSeq, roots, externalEdges };
}

/** Merge plain edges from `getEdgesBetween`. Edges whose endpoints are not loaded are dropped. */
export function mergeEdgesData(
  data: GraphData,
  edges: readonly WireEdge[],
  seq: number,
  truncated: boolean,
): GraphData {
  const next: Record<EdgeId, StoredEdge> = { ...data.edges };
  for (const e of edges) {
    if (data.nodes[e.source] === undefined || data.nodes[e.target] === undefined) continue;
    next[e.id] = mergeEdge(data.edges[e.id], e, EDGES_BETWEEN_OWNER, seq);
  }
  return { ...data, edges: next, edgesBetweenTruncated: data.edgesBetweenTruncated || truncated };
}

/** Record that community `id` is expanded into `memberIds` (hiding its meta-node and its aggregated edges). */
export function withExpansion(
  data: GraphData,
  id: NodeId,
  memberIds: readonly NodeId[],
  next: string | undefined,
  seq: number,
): GraphData {
  const prior = data.expansions[id];
  const merged = [...new Set([...(prior?.memberIds ?? []), ...memberIds])].sort();
  const expansion: Expansion = {
    memberIds: merged,
    hidMeta: id,
    seq: Math.max(prior?.seq ?? 0, seq),
    touched: Math.max(prior?.touched ?? 0, seq),
    ...(next !== undefined && { next }),
  };
  return { ...data, expansions: { ...data.expansions, [id]: expansion } };
}

export function touchExpansion(data: GraphData, id: NodeId, seq: number): GraphData {
  const e = data.expansions[id];
  if (e === undefined || e.touched >= seq) return data;
  return { ...data, expansions: { ...data.expansions, [id]: { ...e, touched: seq } } };
}

/** Remove nodes/edges/stubs for `removed` ids (and every edge that loses an endpoint). */
function dropNodes(data: GraphData, removed: ReadonlySet<NodeId>): GraphData {
  if (removed.size === 0) return data;
  const nodes = { ...data.nodes };
  for (const id of removed) delete nodes[id];
  const edges = { ...data.edges };
  for (const [id, e] of Object.entries(edges)) {
    if (removed.has(e.source) || removed.has(e.target)) delete edges[id];
  }
  const stubs = { ...data.stubs };
  for (const [k, s] of Object.entries(stubs)) if (removed.has(s.anchor)) delete stubs[k];
  const stubSeq = { ...data.stubSeq };
  for (const id of removed) delete stubSeq[id];
  return { ...data, nodes, edges, stubs, stubSeq };
}

function stripOwner<T extends { owners: RootKey[] }>(rec: T, key: RootKey): T {
  return rec.owners.includes(key) ? { ...rec, owners: rec.owners.filter((o) => o !== key) } : rec;
}

/**
 * Collapse community `id`: drop members nothing else owns (and that are not protected), the community's external
 * edges, its members root and its expansion record, which makes its meta-node (and its aggregated edges) visible again.
 */
export function collapseData(data: GraphData, id: NodeId, protectedIds: ReadonlySet<NodeId>): GraphData {
  if (data.expansions[id] === undefined) return data;
  const key = membersRootKey(id);
  const nodes: Record<NodeId, StoredNode> = {};
  const removed = new Set<NodeId>();
  for (const [nid, n] of Object.entries(data.nodes)) {
    if (!n.owners.includes(key)) {
      nodes[nid] = n;
      continue;
    }
    const stripped = stripOwner(n, key);
    if (stripped.owners.length === 0 && !protectedIds.has(nid)) removed.add(nid);
    else nodes[nid] = stripped;
  }
  const edges: Record<EdgeId, StoredEdge> = {};
  for (const [eid, e] of Object.entries(data.edges)) {
    const stripped = stripOwner(e, key);
    if (stripped.owners.length === 0) continue;
    edges[eid] = stripped;
  }
  const expansions = { ...data.expansions };
  delete expansions[id];
  const externalEdges = { ...data.externalEdges };
  delete externalEdges[id];
  const roots = { ...data.roots };
  delete roots[key];
  return dropNodes({ ...data, nodes, edges, expansions, externalEdges, roots }, removed);
}

export interface ReconcileResult {
  data: GraphData;
  /** Nodes removed because the refetched window no longer contains them. */
  removed: StoredNode[];
}

/**
 * Merge a refetched root, then remove everything the root no longer reports: a node owned ONLY by `key` and absent
 * from `win` goes away; a node owned by several roots just loses `key`. Edges follow the same rule.
 *
 * Absence is only provable from the FULL current root, so two guards apply (9ff9ba0e AC-G40, AC-UI38):
 *  - a refetch older than the root record it targets (`seq` below the record's) is ignored entirely, because a newer
 *    response has already decided what the root contains;
 *  - a refetch that is itself one page (`win.next` set) or cut off (`win.truncated`) is merged but removes nothing:
 *    the nodes it does not list may simply live on pages it did not fetch.
 */
export function reconcileData(data: GraphData, win: GraphWindow, root: RootSpec, seq: number): ReconcileResult {
  const prior = data.roots[root.key];
  if (prior !== undefined && seq < prior.seq) return { data, removed: [] };
  const merged = mergeWindowData(data, win, root, seq);
  if (win.next !== undefined || win.truncated) return { data: merged, removed: [] };
  const present = new Set(win.nodes.map((n) => n.id));
  const presentEdges = new Set(win.edges.map((e) => e.id));
  const nodes: Record<NodeId, StoredNode> = {};
  const removedIds = new Set<NodeId>();
  const removed: StoredNode[] = [];
  for (const [nid, n] of Object.entries(merged.nodes)) {
    if (!n.owners.includes(root.key) || present.has(nid)) {
      nodes[nid] = n;
      continue;
    }
    const stripped = stripOwner(n, root.key);
    if (stripped.owners.length === 0) {
      removedIds.add(nid);
      removed.push(n);
    } else nodes[nid] = stripped;
  }
  const edges: Record<EdgeId, StoredEdge> = {};
  for (const [eid, e] of Object.entries(merged.edges)) {
    if (!e.owners.includes(root.key) || presentEdges.has(eid)) {
      edges[eid] = e;
      continue;
    }
    const stripped = stripOwner(e, root.key);
    if (stripped.owners.length > 0) edges[eid] = stripped;
  }
  return { data: dropNodes({ ...merged, nodes, edges }, removedIds), removed };
}

/** Expansion ids whose members include `nodeId`, found through node ownership. */
export function expansionsOwning(data: GraphData, nodeId: NodeId): NodeId[] {
  const n = data.nodes[nodeId];
  if (n === undefined) return [];
  return n.owners.filter((o) => o.startsWith('mem:')).map((o) => o.slice('mem:'.length)).filter((c) => data.expansions[c] !== undefined);
}
