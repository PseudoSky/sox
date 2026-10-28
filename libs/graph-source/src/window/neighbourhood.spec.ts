/**
 * Failure mode guarded: a neighbourhood window that exceeds its budget, drops the seed, miscounts or omits a frontier
 * stub, returns a dangling edge, or orders differently when a store returns rows in a different order.
 * Tier: S (pure functions over seeded random graphs; no process, store or network is involved).
 * Gap statement: P/H/X - none; the helpers take plain arrays, so an in-memory graph is the real input, not a stand-in.
 * Cites: item 92588837, AC-G10, AC-G11, AC-G12, AC-G13 (API-CONTRACT.md B1 behavioural contract 1-4).
 * Red runs (assertion-level, `npx nx test graph-source`, seeded fault reverted after each run; unbroken tree exit 0):
 *   (1) neighbourhood.ts `room = applied - included.size` -> `+ 1`: exit 1, "Tests  2 failed | 96 passed (98)":
 *       "AssertionError: seed 11: expected 4 to be less than or equal to 3" (AC-G10), "expected 2001 to be 2000".
 *   (2) neighbourhood.ts stub `hiddenCount += 1` -> `+= 2`: exit 1, "Tests  3 failed | 95 passed (98)":
 *       "AssertionError: seed 1 anchor n018: expected 12 to be 6" (AC-G11).
 *   (3) rank.ts compareRank drops the `compareIds(a.id, b.id)` tie-break: exit 1, "Tests  2 failed | 96 passed (98)":
 *       "AssertionError: seed 34: input row order does not change the output" and "seed 38 position 3: expected false to be
 *       true" (AC-G12).
 *   (4) neighbourhood.ts induces edges over all candidate nodes instead of the window: exit 1, "Tests  1 failed | 97 passed
 *       (98)": "AssertionError: seed 1 edge n000|CALLS|n002|15: expected false to be true" (AC-G13).
 *
 * Light risk map:
 *   AC-G10 -> budget off-by-one, seed evicted by a high-ranked neighbour, clamp above HARD_MAX_NODES, fractional maxNodes.
 *   AC-G11 -> hidden neighbour double-counted (multi-rel edge, both-direction edge), self-loop counted, kind/rel-filtered
 *             node wrongly counted as omitted, frontier node at max depth given no stub.
 *   AC-G12 -> comparator not total (NaN/undefined scores), result depends on Map insertion order or input order.
 *   AC-G13 -> edge to a node that lost the budget race, edge whose rel is filtered out, duplicate edge ids.
 */
import { describe, expect, it } from 'vitest';
import { isGraphSourceError } from '../contract/errors';
import { HARD_MAX_NODES } from '../contract/wire';
import type { WireEdge, WireNode } from '../contract/wire';
import { buildNeighbourhoodWindow } from './neighbourhood';
import type { CandidateGraph, NeighbourhoodWindowOptions } from './neighbourhood';
import { inducedEdges } from './induced';

/** mulberry32: small seeded PRNG so every property run is reproducible from its seed number. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RELS = ['CALLS', 'IMPORTS', 'MEMBER_OF', 'REFERS'];
const KINDS = ['fn', 'file', 'memory'];

function randomGraph(seed: number, maxN = 60): CandidateGraph {
  const rnd = prng(seed);
  const n = 1 + Math.floor(rnd() * maxN);
  const nodes: WireNode[] = [];
  for (let i = 0; i < n; i += 1) {
    const node: WireNode = { id: `n${String(i).padStart(3, '0')}`, kind: KINDS[Math.floor(rnd() * KINDS.length)] as string, label: `L${i}` };
    // few distinct scores so ties (and the id tie-break) are exercised; some rows carry no score at all
    if (rnd() < 0.8) node.importance = Math.floor(rnd() * 4) / 4;
    if (rnd() < 0.8) node.degree = Math.floor(rnd() * 5);
    nodes.push(node);
  }
  const edges: WireEdge[] = [];
  const m = Math.floor(rnd() * n * 3);
  for (let i = 0; i < m; i += 1) {
    const s = nodes[Math.floor(rnd() * n)] as WireNode; // self-loops and parallel multi-rel edges allowed on purpose
    const t = nodes[Math.floor(rnd() * n)] as WireNode;
    const rel = RELS[Math.floor(rnd() * RELS.length)] as string;
    edges.push({ id: `${s.id}|${rel}|${t.id}|${i}`, source: s.id, target: t.id, rel });
  }
  return { nodes, edges };
}

function shuffled<T>(items: readonly T[], rnd: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

function randomOptions(seed: number, graph: CandidateGraph): NeighbourhoodWindowOptions {
  const rnd = prng(seed ^ 0x9e3779b9);
  const seedNode = graph.nodes[Math.floor(rnd() * graph.nodes.length)] as WireNode;
  const options: NeighbourhoodWindowOptions = {
    seed: seedNode.id,
    depth: (1 + Math.floor(rnd() * 3)) as 1 | 2 | 3,
    direction: (['in', 'out', 'both'] as const)[Math.floor(rnd() * 3)] as 'in' | 'out' | 'both',
    maxNodes: 1 + Math.floor(rnd() * 25),
    maxPerNode: 1 + Math.floor(rnd() * 6),
  };
  if (rnd() < 0.3) options.rels = RELS.filter(() => rnd() < 0.6);
  if (rnd() < 0.3) options.kinds = KINDS.filter(() => rnd() < 0.7);
  return options;
}

/** Brute-force oracle: the eligible neighbours of `id` that are not in `returned`, straight from the edge list. */
function omittedNeighbours(graph: CandidateGraph, options: NeighbourhoodWindowOptions, id: string, returned: ReadonlySet<string>): Set<string> {
  const kind = new Map(graph.nodes.map((n) => [n.id, n.kind]));
  const out = new Set<string>();
  for (const e of graph.edges) {
    if (options.rels !== undefined && !options.rels.includes(e.rel)) continue;
    if (e.source === e.target) continue;
    const candidates: string[] = [];
    if (options.direction !== 'in' && e.source === id) candidates.push(e.target);
    if (options.direction !== 'out' && e.target === id) candidates.push(e.source);
    for (const c of candidates) {
      if (returned.has(c) || !kind.has(c)) continue;
      if (options.kinds !== undefined && !options.kinds.includes(kind.get(c) as string)) continue;
      out.add(c);
    }
  }
  return out;
}

const RUNS = 250;

describe('92588837 AC-G10: budget and seed', () => {
  it(`92588837 AC-G10: returned node count <= min(maxNodes, 2000) and the seed is always present (${RUNS} random graphs)`, () => {
    for (let seed = 1; seed <= RUNS; seed += 1) {
      const graph = randomGraph(seed);
      const options = randomOptions(seed, graph);
      const window = buildNeighbourhoodWindow(graph, options);
      expect(window.nodes.length, `seed ${seed}`).toBeLessThanOrEqual(Math.min(options.maxNodes as number, HARD_MAX_NODES));
      expect(window.nodes.map((n) => n.id), `seed ${seed}`).toContain(options.seed);
      expect(window.nodes[0]?.id, `seed ${seed}: seed is first`).toBe(options.seed);
      expect(new Set(window.nodes.map((n) => n.id)).size, `seed ${seed}: no duplicate nodes`).toBe(window.nodes.length);
    }
  });

  it('92588837 AC-G10: maxNodes above HARD_MAX_NODES is clamped to 2000 and the clamp is reported', () => {
    const nodes: WireNode[] = [{ id: 'hub', kind: 'fn', label: 'hub' }];
    const edges: WireEdge[] = [];
    for (let i = 0; i < 2600; i += 1) {
      nodes.push({ id: `m${String(i).padStart(4, '0')}`, kind: 'fn', label: 'm' });
      edges.push({ id: `e${i}`, source: 'hub', target: `m${String(i).padStart(4, '0')}`, rel: 'CALLS' });
    }
    const window = buildNeighbourhoodWindow({ nodes, edges }, { seed: 'hub', depth: 1, direction: 'out', maxNodes: 5000, maxPerNode: 5000 });
    expect(window.nodes.length).toBe(HARD_MAX_NODES);
    expect(window.clamped).toEqual({ requestedMaxNodes: 5000, appliedMaxNodes: HARD_MAX_NODES });
    expect(window.truncated).toBe(true);
    expect(window.stubs).toEqual([expect.objectContaining({ anchor: 'hub', hiddenCount: 2601 - HARD_MAX_NODES })]);
  });

  it('92588837 AC-G10: a request at or below the cap reports no clamp; maxNodes 1 returns exactly the seed', () => {
    const graph = randomGraph(7);
    const seedId = (graph.nodes[0] as WireNode).id;
    const exact = buildNeighbourhoodWindow(graph, { seed: seedId, depth: 3, direction: 'both', maxNodes: HARD_MAX_NODES });
    expect(exact.clamped).toBeUndefined();
    const one = buildNeighbourhoodWindow(graph, { seed: seedId, depth: 3, direction: 'both', maxNodes: 1 });
    expect(one.nodes.map((n) => n.id)).toEqual([seedId]);
  });

  it('92588837 AC-G10: unknown seed is E_NOT_FOUND; a non-positive or NaN maxNodes/maxPerNode is E_BAD_REQUEST', () => {
    const graph = randomGraph(3);
    const seed = (graph.nodes[0] as WireNode).id;
    const codeOf = (fn: () => unknown): unknown => {
      try {
        fn();
      } catch (error) {
        return isGraphSourceError(error) ? error.code : 'not-a-GraphSourceError';
      }
      return 'no-throw';
    };
    expect(codeOf(() => buildNeighbourhoodWindow(graph, { seed: 'nope', depth: 1, direction: 'both' }))).toBe('E_NOT_FOUND');
    expect(codeOf(() => buildNeighbourhoodWindow(graph, { seed, depth: 1, direction: 'both', maxNodes: 0 }))).toBe('E_BAD_REQUEST');
    expect(codeOf(() => buildNeighbourhoodWindow(graph, { seed, depth: 1, direction: 'both', maxNodes: Number.NaN }))).toBe('E_BAD_REQUEST');
    expect(codeOf(() => buildNeighbourhoodWindow(graph, { seed, depth: 1, direction: 'both', maxPerNode: -1 }))).toBe('E_BAD_REQUEST');
  });
});

describe('92588837 AC-G11: exact frontier stubs', () => {
  it(`92588837 AC-G11: stub.hiddenCount equals the true omitted neighbour count for every anchor (${RUNS} random graphs)`, () => {
    let stubsSeen = 0;
    for (let seed = 1; seed <= RUNS; seed += 1) {
      const graph = randomGraph(seed);
      const options = randomOptions(seed, graph);
      const window = buildNeighbourhoodWindow(graph, options);
      const returned = new Set(window.nodes.map((n) => n.id));
      const stubByAnchor = new Map(window.stubs.map((s) => [s.anchor, s]));
      expect(stubByAnchor.size, `seed ${seed}: one stub per anchor`).toBe(window.stubs.length);
      for (const node of window.nodes) {
        const truth = omittedNeighbours(graph, options, node.id, returned);
        const stub = stubByAnchor.get(node.id);
        expect(stub?.hiddenCount ?? 0, `seed ${seed} anchor ${node.id}`).toBe(truth.size);
        if (stub !== undefined) {
          stubsSeen += 1;
          expect(stub.direction).toBe(options.direction);
          expect(Object.values(stub.byRel).every((n) => n >= 1 && n <= stub.hiddenCount), `seed ${seed}: byRel within hiddenCount`).toBe(true);
        }
      }
      for (const anchor of stubByAnchor.keys()) expect(returned.has(anchor), `seed ${seed}: stub anchors are returned nodes`).toBe(true);
      expect(window.truncated, `seed ${seed}`).toBe(window.stubs.length > 0 || window.clamped !== undefined);
    }
    expect(stubsSeen, 'the property run must actually exercise stubs').toBeGreaterThan(100);
  });

  it('92588837 AC-G11: fan-out cap keeps the best-ranked maxPerNode neighbours and stubs the rest exactly, by rel', () => {
    const nodes: WireNode[] = [{ id: 'a', kind: 'fn', label: 'a' }];
    const edges: WireEdge[] = [];
    // b1..b5 ranked by importance 0.5..0.1, desc; two of them also have a second rel to the hub
    for (let i = 1; i <= 5; i += 1) {
      nodes.push({ id: `b${i}`, kind: 'fn', label: `b${i}`, importance: (6 - i) / 10 });
      edges.push({ id: `c${i}`, source: 'a', target: `b${i}`, rel: 'CALLS' });
    }
    edges.push({ id: 'x1', source: 'a', target: 'b4', rel: 'IMPORTS' }, { id: 'x2', source: 'a', target: 'b5', rel: 'IMPORTS' });
    const window = buildNeighbourhoodWindow({ nodes, edges }, { seed: 'a', depth: 1, direction: 'out', maxPerNode: 3, stubCursor: (anchor, n) => `next:${anchor}:${n}` });
    expect(window.nodes.map((n) => n.id)).toEqual(['a', 'b1', 'b2', 'b3']);
    expect(window.stubs).toEqual([{ anchor: 'a', hiddenCount: 2, direction: 'out', byRel: { CALLS: 2, IMPORTS: 2 }, next: 'next:a:2' }]);
    expect(window.truncated).toBe(true);
  });

  it('92588837 AC-G11: self-loops, kind-filtered and rel-filtered nodes are not counted as omitted', () => {
    const nodes: WireNode[] = [
      { id: 'a', kind: 'fn', label: 'a' },
      { id: 'f', kind: 'file', label: 'f' },
      { id: 'g', kind: 'fn', label: 'g' },
    ];
    const edges: WireEdge[] = [
      { id: 'loop', source: 'a', target: 'a', rel: 'CALLS' },
      { id: 'e1', source: 'a', target: 'f', rel: 'CALLS' },
      { id: 'e2', source: 'a', target: 'g', rel: 'IMPORTS' },
    ];
    const w = buildNeighbourhoodWindow({ nodes, edges }, { seed: 'a', depth: 1, direction: 'out', kinds: ['fn'], rels: ['CALLS'] });
    expect(w.nodes.map((n) => n.id)).toEqual(['a']);
    expect(w.stubs).toEqual([]);
    expect(w.truncated).toBe(false);
  });
});

describe('92588837 AC-G12: determinism and ordering', () => {
  it(`92588837 AC-G12: same input twice deep-equals; shuffled input rows give the identical output (${RUNS} random graphs)`, () => {
    for (let seed = 1; seed <= RUNS; seed += 1) {
      const graph = randomGraph(seed);
      const options = randomOptions(seed, graph);
      const first = buildNeighbourhoodWindow(graph, options);
      expect(buildNeighbourhoodWindow(graph, options), `seed ${seed}: repeat`).toEqual(first);
      expect(JSON.stringify(buildNeighbourhoodWindow(graph, options)), `seed ${seed}: byte-identical`).toBe(JSON.stringify(first));
      const rnd = prng(seed * 31);
      const permuted = { nodes: shuffled(graph.nodes, rnd), edges: shuffled(graph.edges, rnd) };
      expect(buildNeighbourhoodWindow(permuted, options), `seed ${seed}: input row order does not change the output`).toEqual(first);
    }
  });

  it('92588837 AC-G12: nodes after the seed are ordered importance desc, degree desc, id asc (missing scores rank as 0)', () => {
    const score = (n: WireNode): [number, number] => [n.importance ?? 0, n.degree ?? 0];
    for (let seed = 1; seed <= RUNS; seed += 1) {
      const graph = randomGraph(seed);
      const options = { ...randomOptions(seed, graph), depth: 1 as const, maxNodes: 40 };
      const rest = buildNeighbourhoodWindow(graph, options).nodes.slice(1);
      for (let i = 1; i < rest.length; i += 1) {
        const [pi, pd] = score(rest[i - 1] as WireNode);
        const [ci, cd] = score(rest[i] as WireNode);
        const ordered = pi > ci || (pi === ci && (pd > cd || (pd === cd && (rest[i - 1] as WireNode).id < (rest[i] as WireNode).id)));
        expect(ordered, `seed ${seed} position ${i}`).toBe(true);
      }
    }
  });

  it('92588837 AC-G12: NaN and Infinity scores rank as 0 and never break the order', () => {
    const nodes: WireNode[] = [
      { id: 'a', kind: 'fn', label: 'a' },
      { id: 'b', kind: 'fn', label: 'b', importance: Number.NaN },
      { id: 'c', kind: 'fn', label: 'c', importance: Number.POSITIVE_INFINITY },
      { id: 'd', kind: 'fn', label: 'd', importance: 0.2 },
    ];
    const edges: WireEdge[] = ['b', 'c', 'd'].map((t) => ({ id: `e${t}`, source: 'a', target: t, rel: 'CALLS' }));
    const w = buildNeighbourhoodWindow({ nodes, edges }, { seed: 'a', depth: 1, direction: 'out' });
    expect(w.nodes.map((n) => n.id)).toEqual(['a', 'd', 'b', 'c']);
  });
});

describe('92588837 AC-G13: induced edges', () => {
  it(`92588837 AC-G13: every returned edge has both endpoints in nodes (${RUNS} random graphs)`, () => {
    for (let seed = 1; seed <= RUNS; seed += 1) {
      const graph = randomGraph(seed);
      const options = randomOptions(seed, graph);
      const window = buildNeighbourhoodWindow(graph, options);
      const ids = new Set(window.nodes.map((n) => n.id));
      for (const edge of window.edges) {
        expect(ids.has(edge.source) && ids.has(edge.target), `seed ${seed} edge ${edge.id}`).toBe(true);
        if (options.rels !== undefined) expect(options.rels, `seed ${seed}: rels filter honoured`).toContain(edge.rel);
      }
      const expected = graph.edges.filter((e) => ids.has(e.source) && ids.has(e.target) && (options.rels === undefined || options.rels.includes(e.rel)));
      expect(window.edges.length, `seed ${seed}: induced set is complete`).toBe(new Set(expected.map((e) => e.id)).size);
    }
  });

  it('92588837 AC-G13: inducedEdges drops edges with a missing endpoint, de-duplicates by id and sorts by id', () => {
    const edges: WireEdge[] = [
      { id: 'z', source: 'a', target: 'b', rel: 'R' },
      { id: 'a', source: 'a', target: 'c', rel: 'R' },
      { id: 'm', source: 'b', target: 'a', rel: 'R' },
      { id: 'z', source: 'a', target: 'b', rel: 'R' },
      { id: 'q', source: 'x', target: 'a', rel: 'R' },
    ];
    expect(inducedEdges(new Set(['a', 'b']), edges).map((e) => e.id)).toEqual(['m', 'z']);
  });
});
