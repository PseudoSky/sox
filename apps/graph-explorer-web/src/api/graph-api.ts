/**
 * The nine API operations as typed calls (API-CONTRACT B0). Each method issues exactly one `client.GET(OPS.<fn>)`
 * with the exact generated query parameter names (9ff9ba0e AC-UI36); the path strings live only in ops.ts.
 *
 * List-valued parameters (`probeIds`, `kinds`, `rels`, `fromIds`, `toIds`) are `string` in the generated schema
 * (AC-G78), so arrays are comma-joined here; an element that itself contains a comma is unrepresentable and is
 * rejected before any request is made. Empty lists are omitted.
 */
import type {
  Cursor,
  EdgeSet,
  GraphSchema,
  GraphWindow,
  NodeDetail,
  NodeId,
  NodePage,
  SearchPage,
  SourceId,
  SourceInfo,
} from '@adhd/sox-graph-source/wire';
import {
  DEFAULT_MAX_NODES,
  DEFAULT_MAX_PER_NODE,
  MEMBERS_PAGE_SIZE,
  NODE_LIST_PAGE_SIZE,
  OVERVIEW_PAGE_SIZE,
  SEARCH_PAGE_SIZE,
} from '../state/limits';
import type { ApiClient } from './client';
import { UiRequestError, toUiError } from './errors';
import type { paths } from './generated/schema';
import { OPS, type GraphApiFn } from './ops';

export interface CallOptions {
  signal?: AbortSignal;
}

export interface NeighbourhoodQuery {
  depth?: 1 | 2 | 3;
  direction?: 'in' | 'out' | 'both';
  rels?: readonly string[];
  kinds?: readonly string[];
  maxNodes?: number;
  maxPerNode?: number;
  cursor?: Cursor;
}

export interface GraphApi {
  listSources(probeIds?: readonly SourceId[], o?: CallOptions): Promise<SourceInfo[]>;
  getSchema(sourceId: SourceId, o?: CallOptions): Promise<GraphSchema>;
  getOverview(
    sourceId: SourceId,
    q?: { kinds?: readonly string[]; limit?: number; cursor?: Cursor },
    o?: CallOptions,
  ): Promise<GraphWindow>;
  getNode(sourceId: SourceId, nodeId: NodeId, o?: CallOptions): Promise<NodeDetail>;
  getNeighbourhood(sourceId: SourceId, nodeId: NodeId, q?: NeighbourhoodQuery, o?: CallOptions): Promise<GraphWindow>;
  getCommunityMembers(
    sourceId: SourceId,
    nodeId: NodeId,
    q?: { limit?: number; cursor?: Cursor },
    o?: CallOptions,
  ): Promise<GraphWindow>;
  getEdgesBetween(
    sourceId: SourceId,
    fromIds: readonly NodeId[],
    toIds: readonly NodeId[],
    rels?: readonly string[],
    o?: CallOptions,
  ): Promise<EdgeSet>;
  listNodes(sourceId: SourceId, q?: { kind?: string; limit?: number; cursor?: Cursor }, o?: CallOptions): Promise<NodePage>;
  searchNodes(
    sourceId: SourceId,
    text: string,
    q?: { kinds?: readonly string[]; limit?: number; cursor?: Cursor },
    o?: CallOptions,
  ): Promise<SearchPage>;
}

/** Comma-join a list parameter; `undefined` when empty. Rejects elements that cannot survive the join. */
export function joinList(values: readonly string[] | undefined, param: string): string | undefined {
  if (values === undefined || values.length === 0) return undefined;
  const bad = values.find((v) => v.includes(','));
  if (bad !== undefined) {
    throw new UiRequestError({
      code: 'E_BAD_REQUEST',
      message: `Cannot send ${param}: "${bad}" contains a comma, which list parameters cannot represent.`,
      retryable: false,
    });
  }
  return values.join(',');
}

/** Unwrap an openapi-fetch result: the client throws on errors, so a missing body is a contract violation. */
async function unwrap<T>(op: GraphApiFn, call: Promise<{ data?: T; error?: unknown }>): Promise<T> {
  let result: { data?: T; error?: unknown };
  try {
    result = await call;
  } catch (e) {
    throw new UiRequestError(toUiError(e, op));
  }
  if (result.data === undefined) {
    throw new UiRequestError({
      code: 'E_SCHEMA_MISMATCH',
      message: `${op} returned no body`,
      retryable: false,
      operationId: op,
    });
  }
  return result.data;
}

type GeneratedNodeDetail =
  paths[typeof OPS.getNode]['get']['responses']['200']['content']['application/json'];

/**
 * The generated schema types `NodeDetail.temporal.*` as `unknown` (the committed OpenAPI document declares those
 * three properties as `{}`), so the wire type cannot be assigned from it directly. Keep exactly the string
 * values the contract promises and drop anything else.
 */
export function narrowNodeDetail(raw: GeneratedNodeDetail): NodeDetail {
  const { temporal, ...rest } = raw;
  if (temporal === undefined) return rest;
  const pick = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  const validFrom = pick(temporal.validFrom);
  const validTo = pick(temporal.validTo);
  const createdAt = pick(temporal.createdAt);
  return {
    ...rest,
    temporal: {
      ...(validFrom !== undefined && { validFrom }),
      ...(validTo !== undefined && { validTo }),
      ...(createdAt !== undefined && { createdAt }),
    },
  };
}

const signalInit = (o: CallOptions | undefined): { signal?: AbortSignal } =>
  o?.signal !== undefined ? { signal: o.signal } : {};

export function createGraphApi(client: ApiClient): GraphApi {
  return {
    async listSources(probeIds, o) {
      const list = joinList(probeIds, 'probeIds');
      return unwrap(
        'listSources',
        client.GET(OPS.listSources, {
          params: { query: { ...(list !== undefined && { probeIds: list }) } },
          ...signalInit(o),
        }),
      );
    },
    getSchema(sourceId, o) {
      return unwrap(
        'getSchema',
        client.GET(OPS.getSchema, { params: { query: { sourceId } }, ...signalInit(o) }),
      );
    },
    async getOverview(sourceId, q = {}, o) {
      const kinds = joinList(q.kinds, 'kinds');
      return unwrap(
        'getOverview',
        client.GET(OPS.getOverview, {
          params: {
            query: {
              sourceId,
              limit: q.limit ?? OVERVIEW_PAGE_SIZE,
              ...(kinds !== undefined && { kinds }),
              ...(q.cursor !== undefined && { cursor: q.cursor }),
            },
          },
          ...signalInit(o),
        }),
      );
    },
    getNode(sourceId, nodeId, o) {
      return unwrap(
        'getNode',
        client.GET(OPS.getNode, { params: { query: { sourceId, nodeId } }, ...signalInit(o) }),
      ).then(narrowNodeDetail);
    },
    async getNeighbourhood(sourceId, nodeId, q = {}, o) {
      const rels = joinList(q.rels, 'rels');
      const kinds = joinList(q.kinds, 'kinds');
      return unwrap(
        'getNeighbourhood',
        client.GET(OPS.getNeighbourhood, {
          params: {
            query: {
              sourceId,
              nodeId,
              depth: q.depth ?? 1,
              direction: q.direction ?? 'both',
              maxNodes: q.maxNodes ?? DEFAULT_MAX_NODES,
              maxPerNode: q.maxPerNode ?? DEFAULT_MAX_PER_NODE,
              ...(rels !== undefined && { rels }),
              ...(kinds !== undefined && { kinds }),
              ...(q.cursor !== undefined && { cursor: q.cursor }),
            },
          },
          ...signalInit(o),
        }),
      );
    },
    getCommunityMembers(sourceId, nodeId, q = {}, o) {
      return unwrap(
        'getCommunityMembers',
        client.GET(OPS.getCommunityMembers, {
          params: {
            query: {
              sourceId,
              nodeId,
              limit: q.limit ?? MEMBERS_PAGE_SIZE,
              ...(q.cursor !== undefined && { cursor: q.cursor }),
            },
          },
          ...signalInit(o),
        }),
      );
    },
    async getEdgesBetween(sourceId, fromIds, toIds, rels, o) {
      const from = joinList(fromIds, 'fromIds') ?? '';
      const to = joinList(toIds, 'toIds') ?? '';
      const relList = joinList(rels, 'rels');
      return unwrap(
        'getEdgesBetween',
        client.GET(OPS.getEdgesBetween, {
          params: { query: { sourceId, fromIds: from, toIds: to, ...(relList !== undefined && { rels: relList }) } },
          ...signalInit(o),
        }),
      );
    },
    listNodes(sourceId, q = {}, o) {
      return unwrap(
        'listNodes',
        client.GET(OPS.listNodes, {
          params: {
            query: {
              sourceId,
              limit: q.limit ?? NODE_LIST_PAGE_SIZE,
              ...(q.kind !== undefined && { kind: q.kind }),
              ...(q.cursor !== undefined && { cursor: q.cursor }),
            },
          },
          ...signalInit(o),
        }),
      );
    },
    async searchNodes(sourceId, text, q = {}, o) {
      const kinds = joinList(q.kinds, 'kinds');
      return unwrap(
        'searchNodes',
        client.GET(OPS.searchNodes, {
          params: {
            query: {
              sourceId,
              q: text,
              limit: q.limit ?? SEARCH_PAGE_SIZE,
              ...(kinds !== undefined && { kinds }),
              ...(q.cursor !== undefined && { cursor: q.cursor }),
            },
          },
          ...signalInit(o),
        }),
      );
    },
  };
}
