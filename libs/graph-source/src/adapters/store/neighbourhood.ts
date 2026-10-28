/**
 * Store-backed neighbourhood windows (API-CONTRACT.md B1, behavioural contract 1-4).
 *
 * The store is never asked for "the neighbourhood": the window is grown one level at a time from bounded, batched edge
 * reads, and every windowing decision (budget, ranking, fan-out caps, exact stubs, induced edges) is delegated to the
 * shared `buildNeighbourhoodWindow`, so this source agrees with every other source.
 *
 *   level L: read the edges incident to the nodes picked at level L-1 (`GraphReads.incident`, <= 500 ids per statement),
 *            add their eligible far ends as candidates, read the candidates' own incident edges for their degree (the
 *            ranking key), run the shared window at depth L and take its picks as the next anchors.
 *   last   : the final picks are expanded once more so every returned node's stub counts every neighbour outside the window.
 *
 * Cost per level is 2 edge statements per 500 anchors plus 2 per 500 candidates; nothing is read for a node the window
 * can not reach. A level never degree-ranks more than `DEGREE_RANK_CAP` candidates: past it, candidates keep their
 * importance rank and rank as degree 0 (counts, stubs and `truncated` stay exact; only the tie-break order degrades).
 */
import type { EdgeRecord } from './store-types';
import { createGraphSourceError } from '../../contract/errors';
import type { FrontierStub, NodeId, WireEdge, WireNode } from '../../contract/wire';
import { buildNeighbourhoodWindow, compareRank, compareSortKeys, rankKey } from '../../window';
import type { NeighbourhoodWindow, SortKey } from '../../window';
import { degreeIn } from './graph-reads';
import type { GraphReads, LightNode } from './graph-reads';
import { toWireEdge } from './mapping';
import { encodeWireName } from './wire-names';

export const DEGREE_RANK_CAP = 5000;
/** Sorts before every real rank key (`-importance` is >= -1), so "after the sentinel" is the whole list. */
export const CURSOR_START: SortKey = [-2, 0, ''];

export interface NeighbourhoodParams {
  seedRow: number;
  seedWire: NodeId;
  depth: 1 | 2 | 3;
  direction: 'in' | 'out' | 'both';
  /** Stored (decoded) rel names; undefined => every rel. */
  rels: ReadonlySet<string> | undefined;
  /** Stored (decoded) kinds; undefined => every kind. */
  kinds: ReadonlySet<string> | undefined;
  maxNodes: number;
  maxPerNode: number;
  /** Cursor mode: only the seed's neighbours ranked strictly after this key, depth forced to 1. */
  after?: SortKey | undefined;
  /** Builds the scoped cursor of the seed's stub from the last fully served rank key. */
  mintCursor(after: SortKey): string;
}

export interface StoreNeighbourhood {
  window: NeighbourhoodWindow;
  /** Wire id -> rowid, for every node in `window.nodes`. */
  rowOf: Map<NodeId, number>;
}

const edgeKey = (e: EdgeRecord): string => `${e.src}\u0000${e.rel}\u0000${e.dst}`;

export async function growNeighbourhood(reads: GraphReads, p: NeighbourhoodParams): Promise<StoreNeighbourhood> {
  const depth = p.after === undefined ? p.depth : 1;
  const graphNodes = new Map<number, WireNode>();
  const rowOf = new Map<NodeId, number>();
  const edgePool = new Map<string, EdgeRecord>();
  const expanded = new Set<number>();
  const degreeOf = new Map<number, number>();
  let seedNeighbours: WireNode[] = [];
  /** Cursor mode: seed neighbours served by earlier pages. They must stay out of the window however they are reached. */
  const served = new Set<number>();

  const wireNode = (light: LightNode, degree: number | undefined): WireNode => {
    const node: WireNode = { id: encodeWireName(light.uid), kind: encodeWireName(light.kind), label: '', importance: light.importance };
    if (degree !== undefined) node.degree = degree;
    return node;
  };
  const addNode = (light: LightNode): WireNode => {
    const existing = graphNodes.get(light.rowid);
    if (existing !== undefined) return existing;
    const node = wireNode(light, degreeOf.get(light.rowid));
    graphNodes.set(light.rowid, node);
    rowOf.set(node.id, light.rowid);
    return node;
  };

  const seedLight = (await reads.lights([p.seedRow])).get(p.seedRow);
  if (seedLight === undefined) {
    throw createGraphSourceError('E_NOT_FOUND', `node '${p.seedWire}' left the graph while its neighbourhood was being read`);
  }
  const seedIncident = await reads.incident([p.seedRow]);
  degreeOf.set(p.seedRow, degreeIn(p.seedRow, seedIncident.get(p.seedRow)));
  addNode(seedLight);

  const expand = async (anchors: readonly number[]): Promise<void> => {
    const fresh = anchors.filter((r) => !expanded.has(r));
    if (fresh.length === 0) return;
    const inc = await reads.incident(fresh);
    const candidates = new Map<number, Set<number>>(); // candidate row -> anchors it neighbours
    for (const anchor of fresh) {
      expanded.add(anchor);
      for (const e of inc.get(anchor) ?? []) {
        if (p.rels !== undefined && !p.rels.has(e.rel)) continue;
        edgePool.set(edgeKey(e), e);
        if (e.src === e.dst) continue;
        const outward = e.src === anchor;
        if ((outward && p.direction === 'in') || (!outward && p.direction === 'out')) continue;
        const far = outward ? e.dst : e.src;
        let from = candidates.get(far);
        if (from === undefined) candidates.set(far, (from = new Set()));
        from.add(anchor);
      }
    }
    const lights = await reads.lights([...candidates.keys()]);
    const eligible = [...candidates.keys()]
      .map((r) => lights.get(r))
      .filter((l): l is LightNode => l !== undefined && (p.kinds === undefined || p.kinds.has(l.kind) || graphNodes.has(l.rowid)));
    // Degree is the ranking key: read it for the best candidates by importance (all of them below the cap).
    const toRank = [...eligible].filter((l) => !degreeOf.has(l.rowid)).sort((a, b) => b.importance - a.importance || (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
    const ranked = toRank.slice(0, DEGREE_RANK_CAP).map((l) => l.rowid);
    const degreeEdges = await reads.incident(ranked);
    for (const row of ranked) degreeOf.set(row, degreeIn(row, degreeEdges.get(row)));
    for (const l of toRank.slice(DEGREE_RANK_CAP)) degreeOf.set(l.rowid, 0);
    const isFirstExpansion = fresh.includes(p.seedRow) && seedNeighbours.length === 0;
    for (const l of eligible) {
      if (served.has(l.rowid)) continue;
      const node = wireNode(l, degreeOf.get(l.rowid));
      if (isFirstExpansion && candidates.get(l.rowid)?.has(p.seedRow) === true && (p.after === undefined || compareSortKeys(rankKey(node), p.after) > 0)) {
        seedNeighbours.push(node);
      }
      if (p.after !== undefined && candidates.get(l.rowid)?.has(p.seedRow) === true && compareSortKeys(rankKey(node), p.after) <= 0) {
        served.add(l.rowid);
        continue;
      }
      addNode(l);
    }
  };

  const build = (level: 1 | 2 | 3): NeighbourhoodWindow => {
    const edges: WireEdge[] = [];
    for (const e of edgePool.values()) {
      if (!graphNodes.has(e.src) || !graphNodes.has(e.dst)) continue;
      const src = reads.known(e.src);
      const dst = reads.known(e.dst);
      if (src === undefined || dst === undefined) continue;
      edges.push(toWireEdge(e, src.uid, dst.uid));
    }
    return buildNeighbourhoodWindow(
      { nodes: [...graphNodes.values()], edges },
      {
        seed: p.seedWire,
        depth: level,
        direction: p.direction,
        rels: p.rels === undefined ? undefined : [...p.rels].map(encodeWireName),
        maxNodes: p.maxNodes,
        maxPerNode: p.maxPerNode,
      },
    );
  };

  const nextAnchors = (w: NeighbourhoodWindow): number[] =>
    w.nodes.map((n) => rowOf.get(n.id)).filter((r): r is number => r !== undefined && !expanded.has(r));

  let level: 1 | 2 | 3 = 1;
  await expand([p.seedRow]);
  let window = build(level);
  let anchors = nextAnchors(window);
  while (level < depth && anchors.length > 0) {
    level = (level + 1) as 1 | 2 | 3;
    await expand(anchors);
    window = build(level);
    anchors = nextAnchors(window);
  }
  if (anchors.length > 0) {
    await expand(anchors); // exact stubs for the last picks
    window = build(level);
  }

  return { window: withSeedCursor(window, p, seedNeighbours), rowOf };
}

/**
 * The seed's stub pages its hidden neighbours: the cursor holds the rank key of the last neighbour of the longest
 * fully served prefix of the seed's ranked neighbours, so the next page resumes strictly after it and never skips one.
 */
function withSeedCursor(window: NeighbourhoodWindow, p: NeighbourhoodParams, seedNeighbours: readonly WireNode[]): NeighbourhoodWindow {
  const shown = new Set(window.nodes.map((n) => n.id));
  let after: SortKey = p.after ?? CURSOR_START;
  for (const node of [...seedNeighbours].sort(compareRank)) {
    if (!shown.has(node.id)) break;
    after = rankKey(node);
  }
  const stubs: FrontierStub[] = window.stubs.map((stub) => (stub.anchor === p.seedWire ? { ...stub, next: p.mintCursor(after) } : stub));
  return { ...window, stubs };
}
