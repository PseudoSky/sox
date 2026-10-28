/**
 * Neighbourhood windows over a code graph that is far too large to load.
 *
 * The shared helper `buildNeighbourhoodWindow` decides WHAT is returned (ranked fan-out, budget, exact stubs, induced
 * edges); this module decides what has to be READ so the helper sees every fact its decisions depend on, in
 * `depth + 1` rounds of batched queries:
 *   round 0       the seed (properties + degree) and, in parallel, its incident edges;
 *   round L (>=1) the candidates discovered by round L-1 get their degree (needed to rank them), the helper picks level L;
 *   last round    the incident edges of the final picks (exact stubs + induced edges) and the picks' properties.
 * Nodes whose degree is not needed (neighbours of the last level, which can never be picked) are carried as bare
 * `{id, kind}` entries: the helper only needs their kind to apply a `kinds` filter.
 */
import { createGraphSourceError } from '../../contract/errors';
import type { NeighbourhoodQuery } from '../../contract/graph-source';
import type { GraphWindow, WireEdge, WireNode } from '../../contract/wire';
import { buildNeighbourhoodWindow } from '../../window';
import type { GitNexusBackend, IncidentEdge } from './backend';
import { EDGE_ROW_CAP, edgeFrom, importanceOf, wireId } from './model';
import { encodeWire } from './ids';

export interface NeighbourhoodRequest {
  seedRaw: string;
  q: NeighbourhoodQuery;
  rels: readonly string[] | undefined;
  kinds: readonly string[] | undefined;
}

export type NeighbourhoodResult = Pick<GraphWindow, 'nodes' | 'edges' | 'stubs' | 'truncated' | 'clamped'>;

export async function readNeighbourhood(backend: GitNexusBackend, req: NeighbourhoodRequest): Promise<NeighbourhoodResult> {
  const { seedRaw, q, rels, kinds } = req;
  const { signal } = q;
  const rawOf = new Map<string, string>(); // wire id -> raw id
  const known = new Map<string, WireNode>(); // raw id -> node as the helper will see it
  const edges = new Map<string, WireEdge>();
  const fetched = new Set<string>(); // raw ids whose incident edges are already in `edges`
  let capped = false;

  const remember = (raw: string, node: WireNode): void => {
    known.set(raw, node);
    rawOf.set(node.id, raw);
  };
  const absorb = (rows: readonly IncidentEdge[]): string[] => {
    const fresh: string[] = [];
    for (const e of rows) {
      const edge = edgeFrom(e.s, e.t, e.d);
      edges.set(edge.id, edge);
      for (const [raw, kind] of [[e.s, e.sk], [e.d, e.dk]] as const) {
        if (known.has(raw)) continue;
        remember(raw, { id: wireId(raw), kind: encodeWire(kind), label: raw });
        fresh.push(raw);
      }
    }
    return fresh;
  };
  const fetchEdges = async (ids: readonly string[]): Promise<string[]> => {
    const need = ids.filter((id) => !fetched.has(id));
    for (const id of need) fetched.add(id);
    if (need.length === 0) return [];
    const r = await backend.incidentEdges(need, q.direction, rels, EDGE_ROW_CAP, signal);
    if (r.capped) capped = true;
    return absorb(r.edges);
  };
  const window = (depth: 1 | 2 | 3) =>
    buildNeighbourhoodWindow(
      { nodes: [...known.values()], edges: [...edges.values()] },
      { seed: wireId(seedRaw), depth, direction: q.direction, rels, kinds, maxNodes: q.maxNodes, maxPerNode: q.maxPerNode },
    );

  // round 0: seed facts and the seed's incident edges, in parallel
  const [seedFacts, discovered] = await Promise.all([backend.loadNodes([seedRaw], signal), fetchEdges([seedRaw])]);
  const seed = seedFacts[0];
  if (seed === undefined) throw createGraphSourceError('E_NOT_FOUND', `node not found: ${wireId(seedRaw)}`);
  remember(seedRaw, seed.node);

  let candidates = discovered.filter((raw) => raw !== seedRaw);
  let previous = new Set<string>([seedRaw]);
  for (let level = 1; level <= q.depth; level += 1) {
    // rank what the previous round exposed: candidates need their degree
    if (candidates.length > 0) {
      const degrees = await backend.degrees(candidates, signal);
      for (const raw of candidates) {
        const node = known.get(raw);
        if (node === undefined) continue;
        const d = degrees.get(raw);
        const degree = d === undefined ? 0 : d.in + d.out;
        remember(raw, { ...node, degree, importance: importanceOf(degree) });
      }
    }
    const picks = window(level as 1 | 2 | 3).nodes.map((n) => rawOf.get(n.id) as string);
    const added = picks.filter((raw) => !previous.has(raw));
    previous = new Set(picks);
    if (level === q.depth || added.length === 0) break;
    candidates = await fetchEdges(added);
  }

  // last round, in parallel: the final picks' edges decide stubs and induced edges; their properties complete the nodes
  const finalPicks = [...previous];
  const [filled] = await Promise.all([
    backend.fillNodes(new Map(finalPicks.map((raw) => [raw, known.get(raw) as WireNode])), signal),
    fetchEdges(finalPicks),
  ]);
  const final = window(q.depth);
  const nodes = final.nodes.map((n) => filled.get(rawOf.get(n.id) as string) ?? n);
  const result: NeighbourhoodResult = { nodes, edges: final.edges, stubs: final.stubs, truncated: final.truncated || capped };
  if (final.clamped !== undefined) result.clamped = final.clamped;
  return result;
}
