/**
 * Tier: unit (real graphology ForceAtlas2, run inline; no worker, no browser). Failure modes guarded: (M7) the engine
 * spec only proved that `place` returns the incoming ids, never that ForceAtlas2 is told the pinned neighbours are fixed,
 * that incoming nodes are pulled toward the neighbours their REAL edges name, or that an incoming node cannot land on an
 * existing node; and the time bound was a wall-clock assertion that depends on the machine.
 * Fidelity gap: the physics runs on the main thread here, the worker runs the same `computeLayoutJob`; layout QUALITY
 * (how pretty) is not asserted, only the invariants: fixed pins, neighbour attraction, no overlap, bounded work.
 *
 * Seeded faults (red evidence): dropping `fixed: true` in `buildPlaceGraph` fails the fixed-flag and no-movement specs;
 * deleting the `separateFromObstacles` call fails the collision specs; building the physics graph from ALL pinned nodes
 * fails the bounded-work spec.
 */
import type { NodeId } from '@adhd/sox-graph-source/wire';
import { describe, expect, it } from 'vitest';
import {
  BATCH_ITERATIONS,
  buildPlaceGraph,
  computePlace,
  computePlaceDetailed,
  iterationTarget,
  MIN_NODE_SEPARATION,
  runFa2,
  separateFromObstacles,
  type PlaceJob,
  type PosTuple,
} from './compute';

const dist = (a: { x: number; y: number }, b: { x: number; y: number }): number => Math.hypot(a.x - b.x, a.y - b.y);
const at = (out: PosTuple[], id: NodeId): { x: number; y: number } => {
  const t = out.find(([i]) => i === id);
  if (t === undefined) throw new Error(`no position for ${id}`);
  return { x: t[1], y: t[2] };
};
const AMPLE = Number.MAX_SAFE_INTEGER;

describe('the physics sub-graph (what ForceAtlas2 receives)', () => {
  const job: PlaceJob = {
    kind: 'place',
    incoming: [{ id: 'a' }, { id: 'b' }],
    edges: [
      { source: 'a', target: 'p1' },
      { source: 'p2', target: 'b' },
      { source: 'a', target: 'b' },
      { source: 'p3', target: 'p4' }, // pinned-pinned, touches no incoming node
    ],
    pinned: [
      ['p1', 1000, 0],
      ['p2', -1000, 0],
      ['p3', 50, 50],
      ['p4', 60, 60],
    ],
    anchor: { x: 100, y: 0 },
    budgetMs: AMPLE,
  };

  it('7aa7ca41 AC-G42 pinned nodes that share an edge with an incoming node are in the sub-graph as fixed, at anchor-relative coordinates', () => {
    const { graph, fixedIds } = buildPlaceGraph(job);
    expect([...fixedIds].sort()).toEqual(['p1', 'p2']);
    expect(graph.getNodeAttributes('p1')).toMatchObject({ x: 900, y: 0, fixed: true });
    expect(graph.getNodeAttributes('p2')).toMatchObject({ x: -1100, y: 0, fixed: true });
    expect(graph.getNodeAttribute('a', 'fixed')).toBeUndefined();
    expect(graph.getNodeAttribute('b', 'fixed')).toBeUndefined();
  });

  it('7aa7ca41 AC-G42 pinned nodes that touch no incoming node stay out of the physics, so the work does not grow with the window', () => {
    const { graph } = buildPlaceGraph(job);
    expect(graph.hasNode('p3')).toBe(false);
    expect(graph.hasNode('p4')).toBe(false);
    expect(graph.order).toBe(4); // a, b, p1, p2
  });

  it('7aa7ca41 AC-G42 the real edges are in the sub-graph: a-p1, p2-b and a-b, and nothing else', () => {
    const { graph } = buildPlaceGraph(job);
    const edges = graph.edges().map((e) => [graph.source(e), graph.target(e)].sort().join('-')).sort();
    expect(edges).toEqual(['a-b', 'a-p1', 'b-p2']);
  });

  it('7aa7ca41 AC-G42 ForceAtlas2 leaves every fixed node exactly where it was, and does move the free ones', () => {
    const { graph, fixedIds, incomingIds, seedOf } = buildPlaceGraph(job);
    const before = new Map(fixedIds.map((id) => [id, { x: graph.getNodeAttribute(id, 'x'), y: graph.getNodeAttribute(id, 'y') }] as const));
    runFa2(graph, AMPLE, 100, { gravity: 0.05, scalingRatio: 6, slowDown: 4 });
    for (const id of fixedIds) expect({ x: graph.getNodeAttribute(id, 'x'), y: graph.getNodeAttribute(id, 'y') }).toEqual(before.get(id));
    const moved = incomingIds.some((id) => dist({ x: graph.getNodeAttribute(id, 'x'), y: graph.getNodeAttribute(id, 'y') }, seedOf.get(id) as { x: number; y: number }) > 1);
    expect(moved).toBe(true);
  });
});

describe('incoming nodes land near the neighbours their edges name', () => {
  it('7aa7ca41 AC-G42 two incoming nodes tied to pinned nodes on opposite sides each end up closer to their own neighbour', () => {
    const out = computePlace({
      kind: 'place',
      incoming: [{ id: 'a' }, { id: 'b' }],
      edges: [
        { source: 'a', target: 'west' },
        { source: 'b', target: 'east' },
      ],
      pinned: [
        ['west', -400, 0],
        ['east', 400, 0],
      ],
      anchor: { x: 0, y: 0 },
      budgetMs: AMPLE,
    });
    const a = at(out, 'a');
    const b = at(out, 'b');
    expect(dist(a, { x: -400, y: 0 })).toBeLessThan(dist(a, { x: 400, y: 0 }));
    expect(dist(b, { x: 400, y: 0 })).toBeLessThan(dist(b, { x: -400, y: 0 }));
  });

  it('7aa7ca41 AC-G42 an incoming node with no edges is placed by the anchor and its neighbour-less seed, not near unrelated pinned nodes', () => {
    const out = computePlace({
      kind: 'place',
      incoming: [{ id: 'loner' }],
      edges: [],
      pinned: [['far', -5000, -5000]],
      anchor: { x: 800, y: 800 },
      budgetMs: AMPLE,
    });
    expect(dist(at(out, 'loner'), { x: 800, y: 800 })).toBeLessThan(300);
  });

  it('7aa7ca41 AC-G42 a 40-member expansion tied to a pinned grid lands on its own neighbours, not on the average of the grid', () => {
    const pinned: PosTuple[] = Array.from({ length: 400 }, (_v, i): PosTuple => [`p${i}`, (i % 20) * 60, Math.floor(i / 20) * 60]);
    const incoming = Array.from({ length: 40 }, (_v, i) => ({ id: `m${i}` }));
    const own = (i: number): number => (i * 37) % 400;
    const out = computePlace({
      kind: 'place',
      incoming,
      edges: incoming.map((m, i) => ({ source: m.id, target: `p${own(i)}` })),
      pinned,
      anchor: { x: 570, y: 570 },
      budgetMs: AMPLE,
    });
    let near = 0;
    let far = 0;
    incoming.forEach((m, i) => {
      const p = at(out, m.id);
      const mine = pinned[own(i)] as PosTuple;
      const other = pinned[(own(i) + 200) % 400] as PosTuple;
      near += dist(p, { x: mine[1], y: mine[2] });
      far += dist(p, { x: other[1], y: other[2] });
    });
    expect(near).toBeLessThan(far);
  });
});

describe('an incoming node never lands on an existing node', () => {
  it('7aa7ca41 AC-G42 collision avoidance: with pinned obstacles under the seed spiral, no incoming node ends within the minimum separation of any node', () => {
    // 15 x 15 pinned lattice (spacing 5 < separation) right where an anchor-less expansion would be seeded.
    const pinned: PosTuple[] = [];
    for (let i = 0; i < 15; i++) for (let j = 0; j < 15; j++) pinned.push([`p${i}-${j}`, i * 5 - 35, j * 5 - 35]);
    const incoming = Array.from({ length: 25 }, (_v, i) => ({ id: `m${i}` }));
    const out = computePlace({ kind: 'place', incoming, edges: [], pinned, anchor: { x: 0, y: 0 }, budgetMs: AMPLE });
    expect(out).toHaveLength(25);
    for (const [id, x, y] of out) {
      for (const [, px, py] of pinned) expect(dist({ x, y }, { x: px, y: py }), `${id} vs pinned`).toBeGreaterThanOrEqual(MIN_NODE_SEPARATION - 1e-9);
    }
    for (let i = 0; i < out.length; i++) for (let j = i + 1; j < out.length; j++) expect(dist(at(out, `m${i}`), at(out, `m${j}`))).toBeGreaterThanOrEqual(MIN_NODE_SEPARATION - 1e-9);
  });

  it('7aa7ca41 AC-G42 an incoming node tied to a pinned node sits beside it, not on top of it', () => {
    const out = computePlace({ kind: 'place', incoming: [{ id: 'a' }], edges: [{ source: 'a', target: 'p' }], pinned: [['p', 0, 0]], anchor: { x: 0, y: 0 }, budgetMs: AMPLE });
    expect(dist(at(out, 'a'), { x: 0, y: 0 })).toBeGreaterThanOrEqual(MIN_NODE_SEPARATION - 1e-9);
  });

  it('7aa7ca41 AC-G42 separateFromObstacles is deterministic and moves nothing that is already clear', () => {
    const run = (): Map<NodeId, { x: number; y: number }> => {
      const placed = new Map([['a', { x: 0, y: 0 }], ['b', { x: 1, y: 1 }], ['c', { x: 500, y: 500 }]]);
      separateFromObstacles(placed, ['a', 'b', 'c'], [{ x: 0, y: 0 }]);
      return placed;
    };
    expect([...run()]).toEqual([...run()]);
    expect(run().get('c')).toEqual({ x: 500, y: 500 });
  });
});

describe('bounded work (deterministic, no wall clock)', () => {
  const grid = (n: number): PosTuple[] => Array.from({ length: n }, (_v, i): PosTuple => [`p${i}`, (i % 50) * 10, Math.floor(i / 50) * 10]);
  const incoming = Array.from({ length: 40 }, (_v, i) => ({ id: `m${i}` }));
  const jobWith = (pinnedCount: number, budgetMs: number): PlaceJob => ({
    kind: 'place',
    incoming,
    edges: incoming.map((m, i) => ({ source: m.id, target: `p${(i * 37) % pinnedCount}` })),
    pinned: grid(pinnedCount),
    anchor: { x: 250, y: 250 },
    budgetMs,
  });

  it('7aa7ca41 AC-UI4 one 40-member expansion runs exactly iterationTarget(sub-graph) ForceAtlas2 iterations, however many nodes are pinned', () => {
    const small = computePlaceDetailed(jobWith(100, AMPLE));
    const large = computePlaceDetailed(jobWith(4999, AMPLE));
    expect(small.order).toBeLessThanOrEqual(80);
    expect(large.order).toBeLessThanOrEqual(80); // 40 incoming + at most 40 touched pinned neighbours, never 5,039
    expect(large.iterations).toBe(iterationTarget(large.order));
    expect(small.iterations).toBe(iterationTarget(small.order));
  });

  it('7aa7ca41 AC-UI4 the time budget cuts the iterations at a batch boundary: a zero budget is one batch, never zero and never a runaway', () => {
    const r = computePlaceDetailed(jobWith(4999, 0));
    expect(r.iterations).toBe(BATCH_ITERATIONS);
    expect(r.positions).toHaveLength(40);
    for (const [, x, y] of r.positions) expect(Number.isFinite(x) && Number.isFinite(y)).toBe(true);
  });

  it('7aa7ca41 AC-UI4 the iteration target shrinks with the sub-graph size (the lever that keeps big windows inside the budget)', () => {
    expect(iterationTarget(80)).toBeGreaterThan(iterationTarget(5000));
  });
});
