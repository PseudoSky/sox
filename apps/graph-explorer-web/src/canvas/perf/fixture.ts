/**
 * Deterministic 5000-node / 12000-edge window for the tier-P canvas trace (same shape as the SPIKE-viz fixture:
 * 200 communities on a phyllotaxis, 8 kinds, 5 rels). Seeded PRNG, so every run draws the same graph.
 */
import type { WireEdge, WireNode } from '@adhd/sox-graph-source/wire';
import type { XY } from '../../state/layout-engine';

export const PERF_FIXTURE = { nodes: 5000, edges: 12000, communities: 200, seed: 20261014 } as const;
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

export function buildPerfFixture(): PerfFixture {
  const rnd = mulberry32(PERF_FIXTURE.seed);
  const golden = Math.PI * (3 - Math.sqrt(5));
  const nodes: WireNode[] = [];
  const positions = new Map<string, XY>();
  for (let i = 0; i < PERF_FIXTURE.nodes; i++) {
    const c = i % PERF_FIXTURE.communities;
    const r = 1000 * Math.sqrt((c + 0.5) / PERF_FIXTURE.communities);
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
  for (let i = 0; i < PERF_FIXTURE.edges; i++) {
    const s = Math.floor(rnd() * PERF_FIXTURE.nodes);
    const sameCommunity = rnd() < 0.8;
    const t = sameCommunity
      ? (s % PERF_FIXTURE.communities) + PERF_FIXTURE.communities * Math.floor(rnd() * (PERF_FIXTURE.nodes / PERF_FIXTURE.communities))
      : Math.floor(rnd() * PERF_FIXTURE.nodes);
    const rel = RELS[i % RELS.length] as string;
    edges.push({ id: `e${i}`, source: `n${s}`, target: `n${t === s ? (t + 1) % PERF_FIXTURE.nodes : t}`, rel });
  }
  return { nodes, edges, positions };
}
