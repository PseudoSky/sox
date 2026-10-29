/** Wire-shape builders and a scriptable `GraphApi` for the store specs. No network, no timers. */
import type {
  EdgeSet,
  GraphSchema,
  GraphWindow,
  NodeDetail,
  NodePage,
  SearchPage,
  SourceInfo,
  WireEdge,
  WireNode,
} from '@adhd/sox-graph-source/wire';
import { vi, type Mock } from 'vitest';
import type { GraphApi } from '../api/graph-api';

export function node(id: string, over: Partial<WireNode> = {}): WireNode {
  return { id, kind: 'entity', label: id, ...over };
}

export function meta(id: string, memberCount: number, over: Partial<WireNode> = {}): WireNode {
  return node(id, { kind: 'community', label: `Community ${id}`, meta: { memberCount, memberKinds: {} }, ...over });
}

export function edge(source: string, target: string, over: Partial<WireEdge> = {}): WireEdge {
  const rel = over.rel ?? 'RELATES_TO';
  return { id: `${source}|${rel}|${target}`, source, target, rel, ...over };
}

export function win(nodes: WireNode[], edges: WireEdge[] = [], over: Partial<GraphWindow> = {}): GraphWindow {
  return { sourceId: 's', nodes, edges, stubs: [], truncated: false, watermark: 'w1', ...over };
}

export const SCHEMA: GraphSchema = {
  sourceId: 's',
  nodeCount: 12034,
  edgeCount: 40000,
  kinds: [
    { kind: 'entity', count: 800, propertyKeys: [], style: { colorKey: 0 } },
    { kind: 'claim', count: 300, propertyKeys: [], style: { colorKey: 1 } },
    { kind: 'community', count: 20, propertyKeys: [], style: { colorKey: 2 } },
  ],
  rels: [
    { rel: 'RELATES_TO', count: 10, directed: true, style: { colorKey: 0 } },
    { rel: 'MEMBER_OF', count: 10, directed: true, style: { colorKey: 1 } },
  ],
  generatedAt: '2026-01-01T00:00:00Z',
};

export const SOURCE: SourceInfo = {
  id: 's',
  label: 'S',
  flavor: 'graph-store',
  readOnly: true,
  health: { state: 'ready' },
  watermark: 'w1',
  capabilities: { search: true, communities: true, temporal: false },
};

export function source(id: string, over: Partial<SourceInfo> = {}): SourceInfo {
  return { ...SOURCE, id, label: id, ...over };
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export type FakeApi = { api: GraphApi; mocks: { [K in keyof GraphApi]: Mock<GraphApi[K]> } };

const EMPTY_DETAIL: NodeDetail = {
  node: node('x'),
  props: {},
  degree: { in: 0, out: 0, byRel: {} },
};
const EMPTY_PAGE: NodePage = { nodes: [] };
const EMPTY_SEARCH: SearchPage = { hits: [] };
const EMPTY_EDGES: EdgeSet = { edges: [], truncated: false };

/** Every operation is a vitest mock with a harmless default; override the ones a spec cares about. */
export function fakeApi(overrides: Partial<GraphApi> = {}): FakeApi {
  const mocks = {
    listSources: vi.fn<GraphApi['listSources']>(overrides.listSources ?? (async () => [SOURCE])),
    getSchema: vi.fn<GraphApi['getSchema']>(overrides.getSchema ?? (async () => SCHEMA)),
    getOverview: vi.fn<GraphApi['getOverview']>(overrides.getOverview ?? (async () => win([]))),
    getNode: vi.fn<GraphApi['getNode']>(overrides.getNode ?? (async () => EMPTY_DETAIL)),
    getNeighbourhood: vi.fn<GraphApi['getNeighbourhood']>(overrides.getNeighbourhood ?? (async () => win([]))),
    getCommunityMembers: vi.fn<GraphApi['getCommunityMembers']>(overrides.getCommunityMembers ?? (async () => win([]))),
    getEdgesBetween: vi.fn<GraphApi['getEdgesBetween']>(overrides.getEdgesBetween ?? (async () => EMPTY_EDGES)),
    listNodes: vi.fn<GraphApi['listNodes']>(overrides.listNodes ?? (async () => EMPTY_PAGE)),
    searchNodes: vi.fn<GraphApi['searchNodes']>(overrides.searchNodes ?? (async () => EMPTY_SEARCH)),
  };
  return { api: mocks, mocks };
}

/** A pseudo-random generator with a fixed seed (mulberry32) so permutation specs are reproducible. */
export function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function permutations<T>(xs: readonly T[]): T[][] {
  if (xs.length <= 1) return [[...xs]];
  const out: T[][] = [];
  xs.forEach((x, i) => {
    for (const rest of permutations([...xs.slice(0, i), ...xs.slice(i + 1)])) out.push([x, ...rest]);
  });
  return out;
}
