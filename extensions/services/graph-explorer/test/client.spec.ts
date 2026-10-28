/**
 * Failure mode guarded: the server layer (client.ts + runtime.ts) hands a source the wrong thing - an unsplit or mis-split
 * list, an unclamped `maxNodes`, an out-of-range page size, a probed/opened store on a plain listing - or lets a failure
 * escape as something other than the contract's structural ApiError with `details.{domainCode,retryable,sourceId}`.
 * Tier: S (in-process; the registry is replaced by the deterministic fake flavor, no process/network/store).
 * Gap statement: none required at tier S.
 * Cites: item 000454e5 (G-1b), AC-G78 (direct-call side: list parameters and the 200-id edge query), AC-G69 (error
 * projection, all nine ErrorCodes), AC-G65(b)/(f) (what each operation hands the source; comma-joined fallback).
 * Tags: contract
 *
 * Red records (seeded faults, `npx nx test graph-explorer`, failing assertion quoted): SPIKE-apigen.md section "Test teeth"
 * (rows G-client-1, G-client-2).
 *
 * Light risk map:
 *   AC-G78 -> 'A' / 'A,B' / a comma inside a value split wrongly; 200 ids rejected or 201 accepted; empty item accepted.
 *   AC-G69 -> a code mapped to the wrong canonical status; `retryable` or `sourceId` dropped; a plain Error escaping.
 *   AC-G65(b) -> depth/direction not validated; maxNodes not clamped or the clamp not reported; defaults drifting from the
 *             wire constants; listSources opening/probing stores it was not asked to; one bad source failing the list.
 */
import { createGraphSourceError, toApiErrorBody } from '@adhd/sox-graph-source';
import type { GraphSource } from '@adhd/sox-graph-source';
import { DEFAULT_MAX_NODES, DEFAULT_MAX_PER_NODE, HARD_MAX_NODES, HARD_MAX_PAGE, MAX_IDS_PER_EDGE_QUERY } from '@adhd/sox-graph-source/wire';
import type { ApiErrorBody, ErrorCode, GraphWindow } from '@adhd/sox-graph-source/wire';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getCommunityMembers,
  getEdgesBetween,
  getNeighbourhood,
  getNode,
  getOverview,
  getSchema,
  listNodes,
  listSources,
  searchNodes,
} from '../src/client';
import { configureRegistry, createRegistry } from '../src/runtime';
import type { FlavorBuilder, SourceConfig } from '../src/runtime';
import { ERROR_CODE_LIST, createFakeSource, fakeRuntimeConfig } from './helpers/fake-source';
import type { FakeCalls } from './helpers/fake-source';

let calls: FakeCalls;

function useFake(extra: Record<string, FlavorBuilder> = {}, config = fakeRuntimeConfig()): void {
  configureRegistry(async () =>
    createRegistry({
      config,
      flavors: { fake: async (s: SourceConfig) => createFakeSource(s, calls), ...extra },
    }),
  );
}

beforeEach(() => {
  calls = { methods: [], maxNodes: [] };
  useFake();
});
afterEach(() => configureRegistry(undefined));

/** The structural ApiError: what apigen's `isApiError` accepts (name, canonical code, toJSON). */
async function failure(promise: Promise<unknown>): Promise<ApiErrorBody & { name: string }> {
  try {
    await promise;
  } catch (error) {
    const e = error as { name: string; code: string; toJSON(): ApiErrorBody };
    expect(e.name).toBe('ApiError');
    expect(typeof e.toJSON).toBe('function');
    return { name: e.name, ...e.toJSON() };
  }
  throw new Error('expected the call to reject');
}

const props = (w: GraphWindow): Record<string, unknown> => w.nodes[0]?.props ?? {};

describe('000454e5 AC-G78 (direct calls): list parameters are comma-joined strings', () => {
  it.each([
    ['one value', 'A', ['A']],
    ['two values', 'A,B', ['A', 'B']],
    ['a value containing a comma is two values (a comma always separates)', 'a,b', ['a', 'b']],
  ])('getNeighbourhood rels: %s', async (_label, rels, expected) => {
    const w = await getNeighbourhood('fake', 'n1', 1, 'both', rels);
    expect(props(w)['rels']).toEqual(expected);
  });

  it('an absent or empty list is "not given" and never reaches the source as []', async () => {
    expect(props(await getNeighbourhood('fake', 'n1'))['rels']).toBeNull();
    expect(props(await getNeighbourhood('fake', 'n1', 1, 'both', ''))['rels']).toBeNull();
  });

  it('an empty item is a bad request and the source is never called', async () => {
    const body = await failure(getNeighbourhood('fake', 'n1', 1, 'both', 'A,,B'));
    expect(body.details?.domainCode).toBe('E_BAD_REQUEST');
    expect(calls.methods).toEqual([]);
  });

  it('getEdgesBetween accepts 200 ids per side and returns what the direct source call returns', async () => {
    const ids = Array.from({ length: MAX_IDS_PER_EDGE_QUERY }, (_, i) => `id-${String(i).padStart(32, '0')}`);
    const set = await getEdgesBetween('fake', ids.join(','), ids.slice(0, 5).join(','));
    expect(set.edges).toHaveLength(MAX_IDS_PER_EDGE_QUERY);
    expect(set.edges[0]).toMatchObject({ source: ids[0], target: ids[0] });
    const direct = await createFakeSource({ id: 'fake', label: 'Fake' }).edgesBetween({ fromIds: ids, toIds: ids.slice(0, 5), signal: new AbortController().signal });
    expect(set).toEqual(direct);
  });

  it('getEdgesBetween rejects 201 ids on either side before opening the source', async () => {
    const many = Array.from({ length: MAX_IDS_PER_EDGE_QUERY + 1 }, (_, i) => `i${i}`).join(',');
    for (const [from, to] of [[many, 'a'], ['a', many]] as const) {
      const body = await failure(getEdgesBetween('fake', from, to));
      expect(body.details?.domainCode).toBe('E_BAD_REQUEST');
    }
    expect(calls.methods).toEqual([]);
  });

  it('getEdgesBetween with an empty side is an empty EdgeSet and never scans', async () => {
    expect(await getEdgesBetween('fake', '', 'a')).toEqual({ edges: [], truncated: false });
    expect(calls.methods).toEqual([]);
  });

  it('kinds lists for overview/search are split the same way', async () => {
    expect(props(await getOverview('fake', 'x,y'))['kinds']).toEqual(['x', 'y']);
    expect((await searchNodes('fake', 'ab', 'x,y')).hits[0]?.node.props?.['kinds']).toEqual(['x', 'y']);
  });
});

describe('000454e5 AC-G65(b): what each operation hands the source', () => {
  it('defaults equal the wire constants', async () => {
    const p = props(await getNeighbourhood('fake', 'n1'));
    expect(p).toMatchObject({ depth: 1, direction: 'both', maxNodes: DEFAULT_MAX_NODES, maxPerNode: DEFAULT_MAX_PER_NODE });
  });

  it('maxNodes above the hard cap is clamped and the clamp is reported; at the cap it is not', async () => {
    const over = await getNeighbourhood('fake', 'n1', 1, 'both', undefined, undefined, HARD_MAX_NODES + 3000);
    expect(over.clamped).toEqual({ requestedMaxNodes: HARD_MAX_NODES + 3000, appliedMaxNodes: HARD_MAX_NODES });
    expect(over.truncated).toBe(true);
    expect(calls.maxNodes).toEqual([HARD_MAX_NODES]);
    const at = await getNeighbourhood('fake', 'n1', 1, 'both', undefined, undefined, HARD_MAX_NODES);
    expect(at.clamped).toBeUndefined();
    expect(at.truncated).toBe(false);
  });

  it.each([
    ['depth 0', () => getNeighbourhood('fake', 'n1', 0)],
    ['depth 4', () => getNeighbourhood('fake', 'n1', 4)],
    ['depth 1.5', () => getNeighbourhood('fake', 'n1', 1.5)],
    ['direction sideways', () => getNeighbourhood('fake', 'n1', 1, 'sideways')],
    ['maxNodes 0', () => getNeighbourhood('fake', 'n1', 1, 'both', undefined, undefined, 0)],
    ['empty nodeId', () => getNode('fake', '')],
    ['empty sourceId', () => getSchema('')],
    ['search q of one character', () => searchNodes('fake', 'a')],
    ['negative limit', () => listNodes('fake', undefined, -1)],
  ])('%s is E_BAD_REQUEST and the source is never called', async (_label, call) => {
    const body = await failure(call());
    expect(body.code).toBe('invalid_argument');
    expect(body.details?.domainCode).toBe('E_BAD_REQUEST');
    expect(body.details?.retryable).toBe(false);
    expect(calls.methods).toEqual([]);
  });

  it('page sizes are capped: overview/members/list at 500, search at 50', async () => {
    expect(props(await getOverview('fake', undefined, 99_999))['limit']).toBe(HARD_MAX_PAGE);
    expect(props(await getCommunityMembers('fake', 'c1', 99_999))['limit']).toBe(HARD_MAX_PAGE);
    expect((await listNodes('fake', 'k', 99_999)).nodes[0]?.props?.['limit']).toBe(HARD_MAX_PAGE);
    expect((await searchNodes('fake', 'ab', undefined, 99_999)).hits[0]?.node.props?.['limit']).toBe(50);
  });

  it('listSources never probes or opens a source unless named, then probes only that one', async () => {
    const plain = await listSources();
    expect(plain.map((s) => s.id)).toEqual(fakeRuntimeConfig().sources.map((s) => s.id));
    expect(calls.methods).not.toContain('watermark');
    expect(plain.find((s) => s.id === 'fake')?.watermark).toBeNull();
    const probed = await listSources('fake');
    expect(calls.methods.filter((m) => m === 'watermark')).toHaveLength(1);
    expect(probed.find((s) => s.id === 'fake')?.watermark).toBe('wm-1');
  });

  it('listSources reports a source that cannot answer as unavailable instead of failing the list', async () => {
    const list = await listSources();
    const busy = list.find((s) => s.id === 'err-E_SOURCE_BUSY');
    expect(busy?.health).toEqual({ state: 'unavailable', code: 'E_SOURCE_BUSY', message: 'fake E_SOURCE_BUSY from info' });
    expect(list.find((s) => s.id === 'fake')?.health).toEqual({ state: 'idle' });
  });

  it('listSources with an unknown probe id is E_NOT_FOUND', async () => {
    const body = await failure(listSources('nope'));
    expect(body.code).toBe('not_found');
    expect(body.details?.domainCode).toBe('E_NOT_FOUND');
  });

  it('a source that outlives queryTimeoutMs is aborted and reported as retryable E_SOURCE_TIMEOUT', async () => {
    const slow: FlavorBuilder = async (s) => ({
      ...createFakeSource(s),
      schema: (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted by signal')));
        }),
    });
    const config = { ...fakeRuntimeConfig(), queryTimeoutMs: 25, sources: [{ id: 'slow', label: 'Slow', flavor: 'slow' }] };
    useFake({ slow }, config);
    const body = await failure(getSchema('slow'));
    expect(body.details).toMatchObject({ domainCode: 'E_SOURCE_TIMEOUT', retryable: true, sourceId: 'slow' });
  });
});

describe('000454e5 AC-G69: every ErrorCode reaches the caller as a structural ApiError with details', () => {
  const EXPECTED: Record<ErrorCode, { code: ApiErrorBody['code']; retryable: boolean }> = {
    E_BAD_REQUEST: { code: 'invalid_argument', retryable: false },
    E_NOT_FOUND: { code: 'not_found', retryable: false },
    E_FORBIDDEN_HOST: { code: 'permission_denied', retryable: false },
    E_METHOD_NOT_ALLOWED: { code: 'invalid_argument', retryable: false },
    E_UNSUPPORTED: { code: 'invalid_argument', retryable: false },
    E_SOURCE_UNAVAILABLE: { code: 'internal', retryable: true },
    E_SOURCE_BUSY: { code: 'internal', retryable: true },
    E_SOURCE_TIMEOUT: { code: 'internal', retryable: true },
    E_INTERNAL: { code: 'internal', retryable: false },
  };

  it.each(ERROR_CODE_LIST)('%s', async (code) => {
    const body = await failure(getSchema(`err-${code}`));
    expect(body).toEqual({
      name: 'ApiError',
      code: EXPECTED[code].code,
      message: `fake ${code} from schema`,
      details: { domainCode: code, retryable: EXPECTED[code].retryable, sourceId: `err-${code}` },
    });
  });

  it('the body equals toApiErrorBody, and a foreign Error becomes E_INTERNAL without a stack', async () => {
    const boom: FlavorBuilder = async (s) => ({ ...createFakeSource(s), schema: async () => Promise.reject(new TypeError('driver exploded')) });
    useFake({ boom }, { ...fakeRuntimeConfig(), sources: [{ id: 'boom', label: 'Boom', flavor: 'boom' }] });
    const body = await failure(getSchema('boom'));
    const { name: _name, ...rest } = body;
    expect(rest).toEqual(toApiErrorBody(new TypeError('driver exploded'), 'boom'));
    expect(JSON.stringify(body)).not.toContain('at ');
  });

  it('a hint set on the GraphSourceError survives into details', async () => {
    const hinted: FlavorBuilder = async (s) => ({
      ...createFakeSource(s),
      schema: async () => Promise.reject(createGraphSourceError('E_SOURCE_BUSY', 'busy', { hint: 'wait idle_release_ms or retry' })),
    });
    useFake({ hinted }, { ...fakeRuntimeConfig(), sources: [{ id: 'h', label: 'H', flavor: 'hinted' }] });
    expect((await failure(getSchema('h'))).details).toEqual({ domainCode: 'E_SOURCE_BUSY', retryable: true, sourceId: 'h', hint: 'wait idle_release_ms or retry' });
  });
});

describe('000454e5 AC-G65(b): the registry is lazy and a failed build is not cached', () => {
  it('builds nothing at import, builds a source once on first use, shares concurrent builds', async () => {
    let builds = 0;
    const counting: FlavorBuilder = async (s) => {
      builds += 1;
      return createFakeSource(s);
    };
    useFake({ counting }, { ...fakeRuntimeConfig(), sources: [{ id: 'c', label: 'C', flavor: 'counting' }] });
    expect(builds).toBe(0);
    await Promise.all([getSchema('c'), getSchema('c'), getNode('c', 'n')]);
    await getSchema('c');
    expect(builds).toBe(1);
  });

  it('a failing builder is retried on the next call instead of poisoning the process', async () => {
    let attempts = 0;
    const flaky: FlavorBuilder = async (s) => {
      attempts += 1;
      if (attempts === 1) throw createGraphSourceError('E_SOURCE_UNAVAILABLE', 'store not ready');
      return createFakeSource(s);
    };
    useFake({ flaky }, { ...fakeRuntimeConfig(), sources: [{ id: 'f', label: 'F', flavor: 'flaky' }] });
    expect((await failure(getSchema('f'))).details?.domainCode).toBe('E_SOURCE_UNAVAILABLE');
    expect((await getSchema('f')).sourceId).toBe('f');
    expect(attempts).toBe(2);
  });

  it('an unknown flavor is a startup error naming it (the registry refuses to build)', async () => {
    const config = { ...fakeRuntimeConfig(), sources: [{ id: 'x', label: 'X', flavor: 'sqlite3' }] };
    configureRegistry(async () => createRegistry({ config }));
    const body = await failure(getSchema('x'));
    expect(body.details?.domainCode).toBe('E_BAD_REQUEST');
    expect(body.message).toContain("unknown source flavor 'sqlite3'");
  });
});

describe('000454e5 AC-G65(b): source typing', () => {
  it('the fake satisfies GraphSource (compile-time) so the registry contract cannot drift unnoticed', () => {
    const source: GraphSource = createFakeSource({ id: 'z', label: 'Z' });
    expect(source.flavor).toBe('fake');
  });
});
