/**
 * Deterministic 5000-node / 12000-edge window for the tier-P canvas trace (same shape as the SPIKE-viz fixture:
 * 200 communities on a phyllotaxis, 8 kinds, 5 rels). Seeded PRNG, so every run draws the same graph.
 */
import type { WireEdge, WireNode } from '@adhd/sox-graph-source/wire';
import type { XY } from '../../state/layout-engine';

export interface PerfFixtureSpec {
  nodes: number;
  edges: number;
  communities: number;
  seed: number;
}
/** The 5,000-node / 12,000-edge window the frame-rate criterion names (AC-G41). */
export const PERF_FIXTURE: PerfFixtureSpec = { nodes: 5000, edges: 12000, communities: 200, seed: 20261014 };
/**
 * The largest window the LOD ladder renders above the overview level (`LOD_OVERVIEW_NODE_COUNT` = 1,500 visible nodes),
 * at the same density (2.4 edges per node, 25 members per community), so LOD 1-3 and their edges are actually reachable.
 */
export const PERF_FIXTURE_LOD: PerfFixtureSpec = { nodes: 1500, edges: 3600, communities: 60, seed: 20261015 };
const KINDS = ['function', 'class', 'file', 'module', 'memory', 'entity', 'issue'] as const;
const RELS = ['CALLS', 'IMPORTS', 'DEFINES', 'REFERENCES', 'LINKS'] as const;

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface PerfFixture {
  nodes: WireNode[];
  edges: WireEdge[];
  positions: Map<string, XY>;
}

export function buildPerfFixture(spec: PerfFixtureSpec = PERF_FIXTURE): PerfFixture {
  const rnd = mulberry32(spec.seed);
  const golden = Math.PI * (3 - Math.sqrt(5));
  const nodes: WireNode[] = [];
  const positions = new Map<string, XY>();
  for (let i = 0; i < spec.nodes; i++) {
    const c = i % spec.communities;
    const r = 1000 * Math.sqrt((c + 0.5) / spec.communities);
    const id = `n${i}`;
    nodes.push({
      id,
      kind: KINDS[i % KINDS.length] as string,
      label: `node ${i}`,
      degree: 1 + Math.floor(rnd() * 30),
      communityId: `c${c}`,
    });
    positions.set(id, { x: r * Math.cos(c * golden) + (rnd() - 0.5) * 140, y: r * Math.sin(c * golden) + (rnd() - 0.5) * 140 });
  }
  const edges: WireEdge[] = [];
  for (let i = 0; i < spec.edges; i++) {
    const s = Math.floor(rnd() * spec.nodes);
    const sameCommunity = rnd() < 0.8;
    const t = sameCommunity
      ? (s % spec.communities) + spec.communities * Math.floor(rnd() * (spec.nodes / spec.communities))
      : Math.floor(rnd() * spec.nodes);
    const rel = RELS[i % RELS.length] as string;
    edges.push({ id: `e${i}`, source: `n${s}`, target: `n${t === s ? (t + 1) % spec.nodes : t}`, rel });
  }
  return { nodes, edges, positions };
}
