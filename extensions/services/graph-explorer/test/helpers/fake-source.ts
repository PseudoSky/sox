/**
 * Deterministic in-memory GraphSource used by the G-1b specs and by the real-`apigen-cli serve` fixture
 * (`test/fixtures/served-client.ts`). It echoes what the server layer handed it (so a spec can prove how list
 * parameters were split) and throws the `ErrorCode` named by a source id of the form `err-<code>`.
 */
import { createGraphSourceError, isErrorCode } from '@adhd/sox-graph-source';
import type { GraphSource } from '@adhd/sox-graph-source';
import type { FlavorBuilder, RuntimeConfig, SourceConfig } from '../../src/runtime';
import type { EdgeSet, ErrorCode, GraphSchema, GraphWindow, NodeDetail, NodePage, PropValue, SearchPage, SourceInfo, WireEdge, WireNode } from '@adhd/sox-graph-source/wire';

export const ERROR_CODE_LIST: readonly ErrorCode[] = [
  'E_BAD_REQUEST',
  'E_NOT_FOUND',
  'E_FORBIDDEN_HOST',
  'E_METHOD_NOT_ALLOWED',
  'E_SOURCE_UNAVAILABLE',
  'E_SOURCE_BUSY',
  'E_SOURCE_TIMEOUT',
  'E_UNSUPPORTED',
  'E_INTERNAL',
];

export interface FakeCalls {
  /** Every call as `<method>`, in order (per-source instance). */
  methods: string[];
  maxNodes: number[];
}

const asProp = (list: readonly string[] | undefined): PropValue => (list === undefined ? null : [...list]);

function node(id: string, props: Record<string, PropValue> = {}): WireNode {
  return { id, kind: 'entity', label: id, props };
}

function emptyWindow(sourceId: string, nodes: WireNode[], extra: Partial<GraphWindow> = {}): GraphWindow {
  return { sourceId, nodes, edges: [], stubs: [], truncated: false, watermark: 'wm-1', ...extra };
}

export function createFakeSource(config: { id: string; label: string }, calls: FakeCalls = { methods: [], maxNodes: [] }): GraphSource {
  const code = config.id.startsWith('err-') ? config.id.slice('err-'.length) : undefined;
  const failing = code !== undefined && isErrorCode(code) ? code : undefined;
  const hit = <T>(method: string, value: () => T): T => {
    calls.methods.push(method);
    if (failing !== undefined) throw createGraphSourceError(failing, `fake ${failing} from ${method}`);
    return value();
  };
  const id = config.id;
  const info = (): SourceInfo => ({
    id,
    label: config.label,
    flavor: 'fake',
    readOnly: true,
    health: { state: 'idle' },
    watermark: null,
    capabilities: { search: true, communities: true, temporal: false },
  });
  return {
    id,
    flavor: 'fake',
    info: async () => hit('info', info),
    schema: async (): Promise<GraphSchema> =>
      hit('schema', () => ({ sourceId: id, nodeCount: 3, edgeCount: 2, kinds: [], rels: [], generatedAt: '2026-10-28T00:00:00.000Z' })),
    overview: async (q): Promise<GraphWindow> =>
      hit('overview', () => emptyWindow(id, [node('overview-seed', { kinds: asProp(q.kinds), limit: q.limit, cursor: q.cursor ?? null })])),
    node: async (nodeId): Promise<NodeDetail> =>
      hit('node', () => ({ node: node(nodeId), props: {}, degree: { in: 0, out: 0, byRel: {} } })),
    neighbourhood: async (nodeId, q): Promise<GraphWindow> =>
      hit('neighbourhood', () => {
        calls.maxNodes.push(q.maxNodes);
        return emptyWindow(id, [
          node(nodeId, {
            rels: asProp(q.rels),
            kinds: asProp(q.kinds),
            depth: q.depth,
            direction: q.direction,
            maxNodes: q.maxNodes,
            maxPerNode: q.maxPerNode,
            cursor: q.cursor ?? null,
          }),
        ]);
      }),
    communityMembers: async (nodeId, q): Promise<GraphWindow> =>
      hit('communityMembers', () => emptyWindow(id, [node(nodeId, { limit: q.limit, cursor: q.cursor ?? null })], { externalEdges: [] })),
    edgesBetween: async (q): Promise<EdgeSet> =>
      hit('edgesBetween', () => {
        const edges: WireEdge[] = q.fromIds.map((from, i) => ({
          id: `e${i}`,
          source: from,
          target: q.toIds[i % q.toIds.length] ?? from,
          rel: q.rels?.[0] ?? 'REL',
          props: { from: q.fromIds.length, to: q.toIds.length, rels: asProp(q.rels) },
        }));
        return { edges, truncated: false };
      }),
    listNodes: async (q): Promise<NodePage> =>
      hit('listNodes', () => ({ nodes: [node('list-1', { kind: q.kind ?? null, limit: q.limit, cursor: q.cursor ?? null })] })),
    search: async (q): Promise<SearchPage> =>
      hit('search', () => ({
        hits: [{ node: node('hit-1', { kinds: asProp(q.kinds), limit: q.limit, cursor: q.cursor ?? null }), score: 1, snippet: q.text }],
      })),
    watermark: async () => hit('watermark', () => 'wm-1'),
    close: async () => undefined,
  };
}

/** `flavor: 'fake'` builder shared by the unit specs and the served fixture. */
export const FAKE_FLAVORS: Readonly<Record<string, FlavorBuilder>> = {
  fake: async (source: SourceConfig) => createFakeSource(source),
};

/** One working source plus one always-failing source per `ErrorCode`. */
export function fakeRuntimeConfig(): RuntimeConfig {
  const sources: SourceConfig[] = [
    { id: 'fake', label: 'Fake', flavor: 'fake' },
    ...ERROR_CODE_LIST.map((c): SourceConfig => ({ id: `err-${c}`, label: `Fails with ${c}`, flavor: 'fake' })),
  ];
  return { idleReleaseMs: 30_000, queryTimeoutMs: 10_000, sources };
}
