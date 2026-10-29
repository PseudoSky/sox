import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { BASE, fakeFetch, jsonResponse } from '../test/fakes';
import { SCHEMA, node, win } from '../test/builders';
import { createApiClient } from './client';
import { createGraphApi, joinList, type GraphApi } from './graph-api';
import {
  GraphApiProvider,
  useNode,
  useNodeList,
  useOverviewPages,
  useSchema,
  useSearch,
  useSources,
} from './hooks';
import { GRAPH_API_FNS, OPS, type GraphApiFn } from './ops';

/** Minimal valid bodies, one per operation. */
const BODIES: Record<GraphApiFn, unknown> = {
  listSources: [],
  getSchema: SCHEMA,
  getOverview: win([node('a')]),
  getNode: { node: node('a'), props: {}, degree: { in: 0, out: 0, byRel: {} } },
  getNeighbourhood: win([node('a')]),
  getCommunityMembers: win([node('a')]),
  getEdgesBetween: { edges: [], truncated: false },
  listNodes: { nodes: [] },
  searchNodes: { hits: [] },
};

function harness() {
  const f = fakeFetch((req) => {
    const op = (Object.keys(OPS) as GraphApiFn[]).find((k) => req.url.includes(OPS[k]));
    return jsonResponse(op === undefined ? {} : BODIES[op]);
  });
  const api = createGraphApi(createApiClient({ baseUrl: BASE, fetch: f.fetch }));
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <GraphApiProvider api={api}>{children}</GraphApiProvider>
    </QueryClientProvider>
  );
  const lastCall = () => {
    const req = f.calls.at(-1);
    if (req === undefined) throw new Error('no request was made');
    const url = new URL(req.url);
    return { pathname: url.pathname, keys: [...url.searchParams.keys()].sort(), get: (k: string) => url.searchParams.get(k), method: req.method };
  };
  return { f, api, wrapper, lastCall };
}

describe('operation map', () => {
  it('9ff9ba0e AC-UI36 Object.keys(OPS) is exactly the nine API-CONTRACT B0 operations', () => {
    const b0 = ['listSources', 'getSchema', 'getOverview', 'getNode', 'getNeighbourhood', 'getCommunityMembers', 'getEdgesBetween', 'listNodes', 'searchNodes'];
    expect(Object.keys(OPS).sort()).toEqual([...b0].sort());
    expect([...GRAPH_API_FNS].sort()).toEqual([...b0].sort());
  });
});

describe('hooks call exactly one generated operation with the exact parameter names', () => {
  it('9ff9ba0e AC-UI36 useSources: listSources, no params by default; probeIds comma-joined when given', async () => {
    const h = harness();
    const plain = renderHook(() => useSources(), { wrapper: h.wrapper });
    await waitFor(() => expect(plain.result.current.isSuccess).toBe(true));
    expect(h.f.calls).toHaveLength(1);
    expect(h.lastCall()).toMatchObject({ pathname: `/api${OPS.listSources}`, keys: [], method: 'GET' });
    const probed = renderHook(() => useSources(['a', 'b']), { wrapper: h.wrapper });
    await waitFor(() => expect(probed.result.current.isSuccess).toBe(true));
    expect(h.f.calls).toHaveLength(2);
    expect(h.lastCall().keys).toEqual(['probeIds']);
    expect(h.lastCall().get('probeIds')).toBe('a,b');
  });

  it('9ff9ba0e AC-UI36 useSchema: getSchema with sourceId only; disabled without a source', async () => {
    const h = harness();
    const off = renderHook(() => useSchema(null), { wrapper: h.wrapper });
    expect(off.result.current.fetchStatus).toBe('idle');
    expect(h.f.calls).toHaveLength(0);
    const on = renderHook(() => useSchema('src', 'w1'), { wrapper: h.wrapper });
    await waitFor(() => expect(on.result.current.isSuccess).toBe(true));
    expect(h.f.calls).toHaveLength(1);
    expect(h.lastCall()).toMatchObject({ pathname: `/api${OPS.getSchema}`, keys: ['sourceId'] });
    expect(h.lastCall().get('sourceId')).toBe('src');
  });

  it('9ff9ba0e AC-UI36 useOverviewPages: getOverview with sourceId, limit and joined kinds; cursor from GraphWindow.next', async () => {
    const h = harness();
    const r = renderHook(() => useOverviewPages('src', { kinds: ['a', 'b'], limit: 50 }), { wrapper: h.wrapper });
    await waitFor(() => expect(r.result.current.isSuccess).toBe(true));
    expect(h.f.calls).toHaveLength(1);
    expect(h.lastCall()).toMatchObject({ pathname: `/api${OPS.getOverview}`, keys: ['kinds', 'limit', 'sourceId'] });
    expect(h.lastCall().get('kinds')).toBe('a,b');
    expect(h.lastCall().get('limit')).toBe('50');
  });

  it('9ff9ba0e AC-UI36 useNode: getNode with sourceId and nodeId', async () => {
    const h = harness();
    const r = renderHook(() => useNode('src', 'n1'), { wrapper: h.wrapper });
    await waitFor(() => expect(r.result.current.isSuccess).toBe(true));
    expect(h.f.calls).toHaveLength(1);
    expect(h.lastCall()).toMatchObject({ pathname: `/api${OPS.getNode}`, keys: ['nodeId', 'sourceId'] });
  });

  it('9ff9ba0e AC-UI36 useNodeList: listNodes with sourceId, kind and limit', async () => {
    const h = harness();
    const r = renderHook(() => useNodeList('src', 'claim'), { wrapper: h.wrapper });
    await waitFor(() => expect(r.result.current.isSuccess).toBe(true));
    expect(h.f.calls).toHaveLength(1);
    expect(h.lastCall()).toMatchObject({ pathname: `/api${OPS.listNodes}`, keys: ['kind', 'limit', 'sourceId'] });
    expect(h.lastCall().get('limit')).toBe('100');
  });

  it('9ff9ba0e AC-UI36 useSearch: searchNodes with sourceId, q, limit and kinds; issues nothing below the minimum length', async () => {
    const h = harness();
    const short = renderHook(() => useSearch('src', ' a '), { wrapper: h.wrapper });
    expect(short.result.current.fetchStatus).toBe('idle');
    expect(h.f.calls).toHaveLength(0);
    const unsupported = renderHook(() => useSearch('src', 'auth', { supported: false }), { wrapper: h.wrapper });
    expect(unsupported.result.current.fetchStatus).toBe('idle');
    const r = renderHook(() => useSearch('src', ' auth ', { kinds: ['claim'] }), { wrapper: h.wrapper });
    await waitFor(() => expect(r.result.current.isSuccess).toBe(true));
    expect(h.f.calls).toHaveLength(1);
    expect(h.lastCall()).toMatchObject({ pathname: `/api${OPS.searchNodes}`, keys: ['kinds', 'limit', 'q', 'sourceId'] });
    expect(h.lastCall().get('q')).toBe('auth');
    expect(h.lastCall().get('limit')).toBe('20');
  });
});

describe('imperative window operations', () => {
  type Case = { fn: GraphApiFn; call: (api: GraphApi) => Promise<unknown>; keys: string[]; check?: (get: (k: string) => string | null) => void };
  const cases: Case[] = [
    {
      fn: 'getNeighbourhood',
      call: (api) =>
        api.getNeighbourhood('src', 'n1', { depth: 2, direction: 'out', rels: ['R1', 'R2'], kinds: ['k'], maxNodes: 50, maxPerNode: 5, cursor: 'c' }),
      keys: ['cursor', 'depth', 'direction', 'kinds', 'maxNodes', 'maxPerNode', 'nodeId', 'rels', 'sourceId'],
      check: (get) => {
        expect(get('rels')).toBe('R1,R2');
        expect(get('depth')).toBe('2');
        expect(get('direction')).toBe('out');
        expect(get('cursor')).toBe('c');
      },
    },
    {
      fn: 'getNeighbourhood',
      call: (api) => api.getNeighbourhood('src', 'n1'),
      keys: ['depth', 'direction', 'maxNodes', 'maxPerNode', 'nodeId', 'sourceId'],
      check: (get) => {
        expect(get('depth')).toBe('1');
        expect(get('direction')).toBe('both');
        expect(get('maxNodes')).toBe('400');
        expect(get('maxPerNode')).toBe('25');
      },
    },
    {
      fn: 'getCommunityMembers',
      call: (api) => api.getCommunityMembers('src', 'c1', { cursor: 'p2' }),
      keys: ['cursor', 'limit', 'nodeId', 'sourceId'],
      check: (get) => expect(get('limit')).toBe('200'),
    },
    {
      fn: 'getEdgesBetween',
      call: (api) => api.getEdgesBetween('src', ['a', 'b'], ['c'], ['R']),
      keys: ['fromIds', 'rels', 'sourceId', 'toIds'],
      check: (get) => {
        expect(get('fromIds')).toBe('a,b');
        expect(get('toIds')).toBe('c');
        expect(get('rels')).toBe('R');
      },
    },
    { fn: 'getEdgesBetween', call: (api) => api.getEdgesBetween('src', ['a'], ['c']), keys: ['fromIds', 'sourceId', 'toIds'] },
  ];

  for (const c of cases) {
    it(`9ff9ba0e AC-UI36 ${c.fn} issues one GET with exactly [${c.keys.join(', ')}]`, async () => {
      const h = harness();
      await c.call(h.api);
      expect(h.f.calls).toHaveLength(1);
      const call = h.lastCall();
      expect(call.pathname).toBe(`/api${OPS[c.fn]}`);
      expect(call.method).toBe('GET');
      expect(call.keys).toEqual(c.keys);
      c.check?.(call.get);
    });
  }

  it('9ff9ba0e AC-UI36 the GraphApi has exactly one method per operation and each hits its own path', async () => {
    const h = harness();
    expect(Object.keys(h.api).sort()).toEqual([...GRAPH_API_FNS].sort());
    await h.api.listSources();
    await h.api.getSchema('s');
    await h.api.getOverview('s');
    await h.api.getNode('s', 'n');
    await h.api.getNeighbourhood('s', 'n');
    await h.api.getCommunityMembers('s', 'n');
    await h.api.getEdgesBetween('s', ['a'], ['b']);
    await h.api.listNodes('s');
    await h.api.searchNodes('s', 'ab');
    expect(h.f.calls.map((r) => new URL(r.url).pathname)).toEqual(GRAPH_API_FNS.map((fn) => `/api${OPS[fn]}`));
  });
});

describe('list parameters', () => {
  it('9ff9ba0e AC-G82 list parameters are comma-joined; empty lists are omitted', () => {
    expect(joinList(['a', 'b', 'c'], 'rels')).toBe('a,b,c');
    expect(joinList([], 'rels')).toBeUndefined();
    expect(joinList(undefined, 'rels')).toBeUndefined();
  });

  it('9ff9ba0e AC-G82 a list element containing a comma is unrepresentable and is rejected before any request', async () => {
    const h = harness();
    await expect(h.api.getEdgesBetween('s', ['a,b'], ['c'])).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    expect(() => joinList(['ok', 'x,y'], 'kinds')).toThrow(/comma/);
    expect(h.f.calls).toHaveLength(0);
  });

  it('9ff9ba0e AC-G82 values with reserved characters survive in a single comma-joined parameter', async () => {
    const h = harness();
    await h.api.getEdgesBetween('s', ['mem:ab12', 'x y'], ['c&d=e']);
    expect(h.lastCall().get('fromIds')).toBe('mem:ab12,x y');
    expect(h.lastCall().get('toIds')).toBe('c&d=e');
  });
});
