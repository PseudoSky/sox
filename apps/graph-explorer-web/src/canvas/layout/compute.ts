/**
 * The ForceAtlas2 computation behind the layout engine (7aa7ca41 AC-G42, AC-UI4). Pure data in, pure data out, so it
 * runs identically on the main thread (tests, no-Worker fallback) and inside the layout worker.
 *
 * `place` lays out ONLY the incoming nodes: the sub-graph is {incoming + the pinned nodes they touch}, the pinned
 * neighbours are flagged `fixed` (ForceAtlas2 never moves a fixed node) and only the incoming positions are returned,
 * so every pinned id has displacement 0 by construction (`mergePositions` re-enforces it on the way into the book).
 * Coordinates are taken relative to the anchor so ForceAtlas2's gravity pulls toward the anchor, not toward the origin.
 */
import Graph from 'graphology';
import forceAtlas2 from 'graphology-layout-forceatlas2';
import type { NodeId } from '@adhd/sox-graph-source/wire';
import { seedAround } from './merge';

export type PosTuple = [id: NodeId, x: number, y: number];

export interface PlaceJob {
  kind: 'place';
  incoming: Array<{ id: NodeId; x?: number; y?: number }>;
  edges: Array<{ source: NodeId; target: NodeId }>;
  pinned: PosTuple[];
  anchor: { x: number; y: number };
  budgetMs: number;
}

export interface AllJob {
  kind: 'all';
  nodes: Array<{ id: NodeId; x?: number; y?: number }>;
  edges: Array<{ source: NodeId; target: NodeId }>;
  budgetMs: number;
}

export type LayoutJob = PlaceJob | AllJob;

export const BATCH_ITERATIONS = 10;
/** Incoming nodes are nudged apart from every existing (and every other incoming) node closer than this, graph units. */
export const MIN_NODE_SEPARATION = 8;
const SEPARATION_MAX_TRIES = 600;
const PLACE_SETTINGS = { gravity: 0.05, scalingRatio: 6, slowDown: 4 } as const;

export interface LayoutAttrs {
  x: number;
  y: number;
  fixed?: boolean;
}

/** Iterations to aim for: small windows converge in a few dozen, large ones are capped by the time budget anyway. */
export function iterationTarget(nodeCount: number): number {
  if (nodeCount <= 200) return 150;
  if (nodeCount <= 1000) return 100;
  return 50;
}

/** Runs ForceAtlas2 in batches until `target` iterations or the wall-clock budget; returns the iterations performed. */
export function runFa2(
  g: Graph<LayoutAttrs>,
  budgetMs: number,
  target: number,
  settings: Record<string, unknown>,
): number {
  const start = performance.now();
  let done = 0;
  while (done < target) {
    forceAtlas2.assign(g, { iterations: BATCH_ITERATIONS, settings });
    done += BATCH_ITERATIONS;
    if (performance.now() - start >= budgetMs) break;
  }
  return done;
}

function addEdges(g: Graph<LayoutAttrs>, edges: ReadonlyArray<{ source: NodeId; target: NodeId }>): void {
  for (const e of edges) {
    if (e.source === e.target || !g.hasNode(e.source) || !g.hasNode(e.target)) continue;
    g.mergeEdge(e.source, e.target);
  }
}

const finite = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n);

export interface PlaceGraph {
  graph: Graph<LayoutAttrs>;
  /** Incoming ids in the (id-sorted) order they were added. */
  incomingIds: NodeId[];
  /** Starting position of each incoming node, relative to the anchor. */
  seedOf: Map<NodeId, { x: number; y: number }>;
  /** Pinned nodes that touch an incoming node: they sit in the sub-graph as `fixed` (ForceAtlas2 never moves them). */
  fixedIds: NodeId[];
}

/**
 * The sub-graph ForceAtlas2 sees for `place`: the incoming nodes (free) plus ONLY the pinned nodes they share an edge
 * with (`fixed: true`), coordinates relative to the anchor. Pinned nodes that touch no incoming node are not in the
 * physics (that would make an expansion cost the whole window); they are obstacles in `separateFromObstacles` instead.
 */
export function buildPlaceGraph(job: PlaceJob): PlaceGraph {
  const g = new Graph<LayoutAttrs>({ type: 'undirected', multi: false, allowSelfLoops: false });
  const incoming = [...job.incoming].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const seeds = seedAround(
    { x: 0, y: 0 },
    incoming.filter((n) => !(finite(n.x) && finite(n.y))).map((n) => n.id),
  );
  const seedOf = new Map<NodeId, { x: number; y: number }>();
  for (const n of incoming) {
    const s = finite(n.x) && finite(n.y) ? { x: n.x - job.anchor.x, y: n.y - job.anchor.y } : (seeds.get(n.id) ?? { x: 0, y: 0 });
    seedOf.set(n.id, s);
    g.addNode(n.id, { x: s.x, y: s.y });
  }
  const free = new Set(incoming.map((n) => n.id));
  const pinned = new Map(job.pinned.map(([id, x, y]) => [id, { x: x - job.anchor.x, y: y - job.anchor.y }] as const));
  const fixedIds: NodeId[] = [];
  for (const e of job.edges) {
    const touches = free.has(e.source) !== free.has(e.target);
    if (!touches) continue;
    const other = free.has(e.source) ? e.target : e.source;
    const p = pinned.get(other);
    if (p !== undefined && !g.hasNode(other)) {
      g.addNode(other, { x: p.x, y: p.y, fixed: true });
      fixedIds.push(other);
    }
  }
  addEdges(g, job.edges);
  return { graph: g, incomingIds: incoming.map((n) => n.id), seedOf, fixedIds };
}

/**
 * Deterministic collision avoidance: walks `order` and moves any node that lies closer than `minDist` to an obstacle or to
 * an already-settled node along a golden-angle spiral until it is clear (grid-bucketed, so the cost is O(obstacles +
 * nodes), not their product). A node that finds no free spot within the try limit keeps its position.
 */
export function separateFromObstacles(
  placed: Map<NodeId, { x: number; y: number }>,
  order: readonly NodeId[],
  obstacles: ReadonlyArray<{ x: number; y: number }>,
  minDist: number = MIN_NODE_SEPARATION,
): void {
  const cell = (v: number): number => Math.floor(v / minDist);
  const grid = new Map<string, Array<{ x: number; y: number }>>();
  const add = (p: { x: number; y: number }): void => {
    const key = `${cell(p.x)},${cell(p.y)}`;
    const list = grid.get(key);
    if (list === undefined) grid.set(key, [p]);
    else list.push(p);
  };
  const clear = (p: { x: number; y: number }): boolean => {
    const cx = cell(p.x);
    const cy = cell(p.y);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const list = grid.get(`${cx + dx},${cy + dy}`);
        if (list === undefined) continue;
        for (const o of list) if (Math.hypot(o.x - p.x, o.y - p.y) < minDist) return false;
      }
    }
    return true;
  };
  for (const o of obstacles) add(o);
  const golden = 2.399963229728653;
  for (const id of order) {
    const p = placed.get(id);
    if (p === undefined) continue;
    let at = p;
    if (!clear(at)) {
      for (let k = 1; k <= SEPARATION_MAX_TRIES; k++) {
        const candidate = { x: p.x + Math.cos(k * golden) * minDist * Math.sqrt(k), y: p.y + Math.sin(k * golden) * minDist * Math.sqrt(k) };
        if (clear(candidate)) {
          at = candidate;
          break;
        }
      }
    }
    placed.set(id, at);
    add(at);
  }
}

export interface PlaceResult {
  positions: PosTuple[];
  /** ForceAtlas2 iterations performed (a deterministic function of the sub-graph size unless the time budget cut it short). */
  iterations: number;
  /** Nodes in the physics sub-graph: the incoming nodes plus the pinned nodes they touch. */
  order: number;
}

export function computePlaceDetailed(job: PlaceJob): PlaceResult {
  const { graph: g, incomingIds, seedOf } = buildPlaceGraph(job);
  const iterations = g.order > 0 ? runFa2(g, job.budgetMs, iterationTarget(g.order), { ...PLACE_SETTINGS, barnesHutOptimize: g.order > 300 }) : 0;
  const placed = new Map<NodeId, { x: number; y: number }>();
  for (const id of incomingIds) {
    const x = g.getNodeAttribute(id, 'x');
    const y = g.getNodeAttribute(id, 'y');
    const fallback = seedOf.get(id) ?? { x: 0, y: 0 };
    placed.set(id, { x: (Number.isFinite(x) ? x : fallback.x) + job.anchor.x, y: (Number.isFinite(y) ? y : fallback.y) + job.anchor.y });
  }
  separateFromObstacles(placed, incomingIds, job.pinned.map(([, x, y]) => ({ x, y })));
  return { positions: incomingIds.map((id): PosTuple => [id, (placed.get(id) as { x: number }).x, (placed.get(id) as { y: number }).y]), iterations, order: g.order };
}

export function computePlace(job: PlaceJob): PosTuple[] {
  return computePlaceDetailed(job).positions;
}

export function computeAll(job: AllJob): PosTuple[] {
  const g = new Graph<LayoutAttrs>({ type: 'undirected', multi: false, allowSelfLoops: false });
  const nodes = [...job.nodes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const unseeded = seedAround(
    { x: 0, y: 0 },
    nodes.filter((n) => !(finite(n.x) && finite(n.y))).map((n) => n.id),
    Math.max(6, 120 / Math.sqrt(Math.max(1, nodes.length)) + 6),
  );
  const seedOf = new Map<NodeId, { x: number; y: number }>();
  for (const n of nodes) {
    const s = finite(n.x) && finite(n.y) ? { x: n.x, y: n.y } : (unseeded.get(n.id) ?? { x: 0, y: 0 });
    seedOf.set(n.id, s);
    g.addNode(n.id, { x: s.x, y: s.y });
  }
  addEdges(g, job.edges);
  if (g.order > 0) {
    const inferred = forceAtlas2.inferSettings(g);
    runFa2(g, job.budgetMs, iterationTarget(g.order), { ...inferred, slowDown: 2 });
  }
  return nodes.map((n): PosTuple => {
    const x = g.getNodeAttribute(n.id, 'x');
    const y = g.getNodeAttribute(n.id, 'y');
    const fallback = seedOf.get(n.id) ?? { x: 0, y: 0 };
    return [n.id, Number.isFinite(x) ? x : fallback.x, Number.isFinite(y) ? y : fallback.y];
  });
}

export function computeLayoutJob(job: LayoutJob): PosTuple[] {
  return job.kind === 'place' ? computePlace(job) : computeAll(job);
}
