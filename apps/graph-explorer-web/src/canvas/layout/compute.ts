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

const BATCH_ITERATIONS = 10;
const PLACE_SETTINGS = { gravity: 0.05, scalingRatio: 6, slowDown: 4 } as const;

interface LayoutAttrs {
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

function runFa2(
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

export function computePlace(job: PlaceJob): PosTuple[] {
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
  for (const e of job.edges) {
    const touches = free.has(e.source) !== free.has(e.target);
    if (!touches) continue;
    const other = free.has(e.source) ? e.target : e.source;
    const p = pinned.get(other);
    if (p !== undefined && !g.hasNode(other)) g.addNode(other, { x: p.x, y: p.y, fixed: true });
  }
  addEdges(g, job.edges);
  if (g.order > 0) runFa2(g, job.budgetMs, iterationTarget(g.order), { ...PLACE_SETTINGS, barnesHutOptimize: g.order > 300 });
  const out: PosTuple[] = [];
  for (const n of incoming) {
    const x = g.getNodeAttribute(n.id, 'x');
    const y = g.getNodeAttribute(n.id, 'y');
    const fallback = seedOf.get(n.id) ?? { x: 0, y: 0 };
    out.push([n.id, (Number.isFinite(x) ? x : fallback.x) + job.anchor.x, (Number.isFinite(y) ? y : fallback.y) + job.anchor.y]);
  }
  return out;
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
