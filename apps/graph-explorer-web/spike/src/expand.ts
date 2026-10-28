// Meta-node expand-swap with zero displacement of existing nodes (AC-G2).
// Mirrors the planned LayoutEngine.place(): incoming nodes seeded on a spiral around the meta-node,
// then ForceAtlas2 runs on a SUBGRAPH of {incoming + their existing neighbours}, neighbours flagged fixed.
import Graph from 'graphology';
import forceAtlas2 from 'graphology-layout-forceatlas2';
import { membersOf, SIZE_FOR, type EdgeAttrs, type NodeAttrs } from './fixture';

export interface ExpandResult {
  metaId: string;
  added: number;
  removed: number;
  existingBefore: number;
  existingMoved: number;
  maxDisplacement: number;
  layoutMs: number;
}

export function snapshot(g: Graph<NodeAttrs, EdgeAttrs>): Map<string, { x: number; y: number }> {
  const m = new Map<string, { x: number; y: number }>();
  g.forEachNode((id, a) => m.set(id, { x: a.x, y: a.y }));
  return m;
}

export interface ExpandOptions {
  /** Negative control only: let neighbours float and write them back, to prove the displacement metric can fail. */
  naiveFreeNeighbours?: boolean;
}

export function expandMeta(g: Graph<NodeAttrs, EdgeAttrs>, metaId: string, opts: ExpandOptions = {}): ExpandResult {
  const before = snapshot(g);
  const meta = g.getNodeAttributes(metaId);
  const incoming = membersOf(g, metaId);
  const t0 = performance.now();

  // Replace the meta-node with its members (the meta-node's aggregate edges go with it).
  g.dropNode(metaId);
  incoming.forEach((m, i) => {
    const ang = i * 2.399963; // golden angle spiral
    const rad = 6 * Math.sqrt(i + 1);
    g.addNode(m.id, {
      x: meta.x + Math.cos(ang) * rad, y: meta.y + Math.sin(ang) * rad, kind: m.kind,
      label: m.id, size: SIZE_FOR[m.kind], meta: false, communityId: metaId, memberCount: 0,
    });
  });
  for (const m of incoming) {
    for (const l of m.links) if (g.hasNode(l.other) && !g.hasEdge(m.id, l.other)) g.addEdge(m.id, l.other, { rel: l.rel });
  }

  // Layout: subgraph of incoming (free) + their existing neighbours (fixed).
  const sub = new Graph<{ x: number; y: number; fixed?: boolean }, { weight: number }>({ type: 'directed' });
  const free = new Set(incoming.map((m) => m.id));
  for (const id of free) sub.addNode(id, { x: g.getNodeAttribute(id, 'x'), y: g.getNodeAttribute(id, 'y') });
  g.forEachEdge((e, _a, s, t) => {
    if (!free.has(s) && !free.has(t)) return;
    for (const n of [s, t]) {
      if (!sub.hasNode(n)) sub.addNode(n, { x: g.getNodeAttribute(n, 'x'), y: g.getNodeAttribute(n, 'y'), fixed: opts.naiveFreeNeighbours ? false : true });
    }
    if (!sub.hasEdge(s, t)) sub.addEdge(s, t, { weight: 1 });
    void e;
  });
  forceAtlas2.assign(sub, { iterations: 120, settings: { gravity: 0.05, scalingRatio: 6, slowDown: 4 } });
  for (const id of opts.naiveFreeNeighbours ? sub.nodes() : free) {
    g.setNodeAttribute(id, 'x', sub.getNodeAttribute(id, 'x'));
    g.setNodeAttribute(id, 'y', sub.getNodeAttribute(id, 'y'));
  }
  const layoutMs = performance.now() - t0;

  let moved = 0;
  let maxD = 0;
  for (const [id, p] of before) {
    if (id === metaId) continue;
    const a = g.getNodeAttributes(id);
    const d = Math.hypot(a.x - p.x, a.y - p.y);
    if (d > 0) moved++;
    if (d > maxD) maxD = d;
  }
  return { metaId, added: incoming.length, removed: 1, existingBefore: before.size - 1, existingMoved: moved, maxDisplacement: maxD, layoutMs };
}
