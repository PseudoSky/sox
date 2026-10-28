// Deterministic synthetic fixture: 5000 nodes (8 kinds, 200 of them meta-nodes of kind "community"),
// 12000 edges over 5 rels. Seeded PRNG => identical output every run (AC-G1/G2/G4 reproducible).
import Graph from 'graphology';

export const NODE_KINDS = [
  'function',
  'class',
  'file',
  'module',
  'memory',
  'entity',
  'issue',
  'community', // meta-node kind
] as const;
export type NodeKind = (typeof NODE_KINDS)[number];
export const EDGE_RELS = ['CALLS', 'IMPORTS', 'DEFINES', 'REFERENCES', 'LINKS'] as const;
export type EdgeRel = (typeof EDGE_RELS)[number];

export interface NodeAttrs {
  x: number;
  y: number;
  kind: NodeKind;
  label: string;
  size: number;
  meta: boolean;
  communityId: string | null;
  memberCount: number;
}
export interface EdgeAttrs {
  rel: EdgeRel;
}

export const FIXTURE = { nodes: 5000, edges: 12000, metaNodes: 200, expandMembers: 40, seed: 20261014 } as const;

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

const ORDINARY_RELS: readonly EdgeRel[] = ['CALLS', 'IMPORTS', 'DEFINES', 'REFERENCES'];
const ORDINARY_KINDS = NODE_KINDS.filter((k) => k !== 'community');
export const SIZE_FOR: Record<NodeKind, number> = {
  function: 3, class: 5, file: 4, module: 7, memory: 4, entity: 5, issue: 6, community: 12,
};

/** Phyllotaxis centres: 200 communities spread evenly over a ~2000x2000 plane. */
function communityCentre(i: number, n: number): { x: number; y: number } {
  const golden = Math.PI * (3 - Math.sqrt(5));
  const r = 1000 * Math.sqrt((i + 0.5) / n);
  return { x: r * Math.cos(i * golden), y: r * Math.sin(i * golden) };
}

export function buildFixture(): Graph<NodeAttrs, EdgeAttrs> {
  const rnd = mulberry32(FIXTURE.seed);
  const g = new Graph<NodeAttrs, EdgeAttrs>({ type: 'directed', multi: false });
  const ordinaryCount = FIXTURE.nodes - FIXTURE.metaNodes;
  const members: string[][] = Array.from({ length: FIXTURE.metaNodes }, () => []);

  for (let c = 0; c < FIXTURE.metaNodes; c++) {
    const { x, y } = communityCentre(c, FIXTURE.metaNodes);
    g.addNode(`c${c}`, {
      x, y, kind: 'community', label: `cluster ${c}`, size: SIZE_FOR.community, meta: true,
      communityId: null, memberCount: 0,
    });
  }
  for (let i = 0; i < ordinaryCount; i++) {
    const c = i % FIXTURE.metaNodes;
    const centre = communityCentre(c, FIXTURE.metaNodes);
    const kind = ORDINARY_KINDS[Math.floor(rnd() * ORDINARY_KINDS.length)] as NodeKind;
    const ang = rnd() * Math.PI * 2;
    const rad = 14 + Math.sqrt(rnd()) * 60;
    g.addNode(`n${i}`, {
      x: centre.x + Math.cos(ang) * rad, y: centre.y + Math.sin(ang) * rad, kind,
      label: `${kind} ${i}`, size: SIZE_FOR[kind], meta: false, communityId: `c${c}`, memberCount: 0,
    });
    members[c]?.push(`n${i}`);
  }
  members.forEach((m, c) => g.setNodeAttribute(`c${c}`, 'memberCount', m.length));

  const addEdge = (s: string, t: string, rel: EdgeRel): boolean => {
    if (s === t || g.hasEdge(s, t)) return false;
    g.addEdge(s, t, { rel });
    return true;
  };
  // 600 meta<->meta edges (aggregated), the rest between ordinary nodes (70% intra-community).
  let metaEdges = 0;
  while (metaEdges < 600) {
    if (addEdge(`c${Math.floor(rnd() * 200)}`, `c${Math.floor(rnd() * 200)}`, 'LINKS')) metaEdges++;
  }
    while (g.size < FIXTURE.edges) {
    const intra = rnd() < 0.7;
    const a = Math.floor(rnd() * ordinaryCount);
    const comm = a % FIXTURE.metaNodes;
    const pool = members[intra ? comm : Math.floor(rnd() * FIXTURE.metaNodes)] as string[];
    const b = pool[Math.floor(rnd() * pool.length)] as string;
    addEdge(`n${a}`, b, ORDINARY_RELS[Math.floor(rnd() * ORDINARY_RELS.length)] as EdgeRel);
  }
  return g;
}

export interface Member {
  id: string;
  kind: NodeKind;
  /** ids of already-present nodes this member connects to */
  links: Array<{ other: string; rel: EdgeRel }>;
}

/** The 40 members a server would return for expanding `metaId` (deterministic). */
export function membersOf(g: Graph<NodeAttrs, EdgeAttrs>, metaId: string): Member[] {
  const rnd = mulberry32(FIXTURE.seed ^ metaId.length ^ metaId.charCodeAt(metaId.length - 1));
  const existing = g.nodes().filter((n) => g.getNodeAttribute(n, 'communityId') === metaId);
  const out: Member[] = [];
  for (let i = 0; i < FIXTURE.expandMembers; i++) {
    const links: Member['links'] = [];
    for (let k = 0; k < 3; k++) {
      const other = existing[Math.floor(rnd() * existing.length)];
      if (other !== undefined && !links.some((l) => l.other === other)) {
        links.push({ other, rel: ORDINARY_RELS[k % ORDINARY_RELS.length] as EdgeRel });
      }
    }
    out.push({ id: `${metaId}:m${i}`, kind: ORDINARY_KINDS[i % ORDINARY_KINDS.length] as NodeKind, links });
  }
  return out;
}
