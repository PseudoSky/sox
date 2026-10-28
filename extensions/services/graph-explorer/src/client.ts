/**
 * THE CONTRACT (API-CONTRACT.md B0): the "client ts" that `apigen-cli serve --source <this file>` serves and that
 * `nx run graph-explorer:generate` projects to `src/generated/openapi.json`.
 *
 * Rules that keep the contract safe (checked by AC-G67/AC-G77):
 *  - Export ONLY the nine operations below: apigen turns every export into an operation, so helpers, constants and
 *    error classes live in `./runtime`.
 *  - Every parameter is a plain `string` or `number`, so apigen classifies each operation as safe => `GET`. apigen
 *    0.2.14 projects any array, object or literal-union parameter to POST, and it does not coerce a `number | undefined`
 *    query value from the query string (SPIKE-apigen.md), so: lists travel comma-joined (`rels=A,B`), enumerations are
 *    validated in `./runtime`, and numeric options carry LITERAL defaults (`limit: number = 200`), which apigen
 *    documents in the OpenAPI. `client.spec.ts` pins the literals to the `wire` constants.
 *  - There is no write operation; the generated OpenAPI is gated to contain zero non-GET methods.
 *  - Every return type is a `@adhd/sox-graph-source/wire` type. Responses are the bare JSON value (apigen 0.2.14 does
 *    not wrap them in `{ result }`).
 *
 * This module delegates to `@adhd/sox-graph-source` through a lazily built registry (`./runtime`); nothing runs at
 * import time, and the stores are touched only inside the apigen child process that loads this file.
 */
import type { EdgeSet, GraphSchema, GraphWindow, NodeDetail, NodePage, SearchPage, SourceInfo } from '@adhd/sox-graph-source/wire';
import {
  LIMITS,
  MAX_SEARCH_LIMIT,
  MIN_QUERY_LENGTH,
  badRequest,
  clampMaxNodes,
  idList,
  intParam,
  present,
  registry,
  reportClamp,
  requireString,
  stringList,
  toApiError,
  unavailableInfo,
  withSource,
} from './runtime';

/**
 * Never opens a store unless `probeIds` (comma-joined source ids) names a source, which then gets a cheap watermark
 * probe. A source that cannot answer is reported with `health.state: 'unavailable'` instead of failing the list.
 */
export async function listSources(probeIds?: string): Promise<SourceInfo[]> {
  try {
    const probe = new Set(stringList(probeIds, 'probeIds') ?? []);
    const reg = await registry();
    for (const id of probe) {
      if (!reg.ids().includes(id)) await reg.get(id); // rejects with E_NOT_FOUND
    }
    const signal = AbortSignal.timeout(reg.config.queryTimeoutMs);
    return await Promise.all(
      reg.config.sources.map(async (cfg): Promise<SourceInfo> => {
        try {
          const source = await reg.get(cfg.id);
          const info = await source.info(signal);
          return probe.has(cfg.id) ? { ...info, watermark: await source.watermark(signal) } : info;
        } catch (error) {
          return unavailableInfo(cfg, error);
        }
      }),
    );
  } catch (error) {
    throw toApiError(error);
  }
}

export async function getSchema(sourceId: string): Promise<GraphSchema> {
  return withSource(sourceId, (source, signal) => source.schema(signal));
}

/** Community meta-nodes (or the top-N fallback for sources without communities), ranked by size, cursor-paged. */
export async function getOverview(sourceId: string, kinds?: string, limit: number = 200, cursor?: string): Promise<GraphWindow> {
  return withSource(sourceId, (source, signal) => {
    const k = stringList(kinds, 'kinds');
    return source.overview({
      ...(k === undefined ? {} : { kinds: k }),
      limit: intParam(limit, 'limit', LIMITS.HARD_MAX_PAGE),
      ...(present(cursor) ? { cursor } : {}),
      signal,
    });
  });
}

export async function getNode(sourceId: string, nodeId: string): Promise<NodeDetail> {
  return withSource(sourceId, (source, signal) => source.node(requireString(nodeId, 'nodeId'), signal));
}

/**
 * `depth` is 1, 2 or 3; `direction` is `in`, `out` or `both`. `maxNodes` above the hard cap is clamped and the clamp is
 * reported in `GraphWindow.clamped`. `rels`/`kinds` are comma-joined lists.
 */
export async function getNeighbourhood(
  sourceId: string,
  nodeId: string,
  depth: number = 1,
  direction: string = 'both',
  rels?: string,
  kinds?: string,
  maxNodes: number = 400,
  maxPerNode: number = 25,
  cursor?: string,
): Promise<GraphWindow> {
  return withSource(sourceId, async (source, signal) => {
    const id = requireString(nodeId, 'nodeId');
    if (depth !== 1 && depth !== 2 && depth !== 3) badRequest('depth must be 1, 2 or 3');
    if (direction !== 'in' && direction !== 'out' && direction !== 'both') badRequest("direction must be 'in', 'out' or 'both'");
    const clamp = clampMaxNodes(maxNodes);
    const r = stringList(rels, 'rels');
    const k = stringList(kinds, 'kinds');
    const window = await source.neighbourhood(id, {
      depth,
      direction,
      ...(r === undefined ? {} : { rels: r }),
      ...(k === undefined ? {} : { kinds: k }),
      maxNodes: clamp.applied,
      maxPerNode: intParam(maxPerNode, 'maxPerNode', LIMITS.HARD_MAX_NODES),
      ...(present(cursor) ? { cursor } : {}),
      signal,
    });
    return reportClamp(window, clamp);
  });
}

/** Expands a community meta-node into its members; the window carries `externalEdges`. */
export async function getCommunityMembers(sourceId: string, nodeId: string, limit: number = 200, cursor?: string): Promise<GraphWindow> {
  return withSource(sourceId, (source, signal) =>
    source.communityMembers(requireString(nodeId, 'nodeId'), {
      limit: intParam(limit, 'limit', LIMITS.HARD_MAX_PAGE),
      ...(present(cursor) ? { cursor } : {}),
      signal,
    }),
  );
}

/**
 * Plain (non-aggregated) live edges between two id sets, in either direction, for revealing edges between a window's
 * new nodes and nodes already on screen. `fromIds`/`toIds`/`rels` are comma-joined; at most 200 ids per side (the
 * client chunks); result capped at 500 edges with `truncated`. Ids not in the source are ignored.
 */
export async function getEdgesBetween(sourceId: string, fromIds: string, toIds: string, rels?: string): Promise<EdgeSet> {
  return withSource(sourceId, async (source, signal) => {
    const from = idList(fromIds, 'fromIds');
    const to = idList(toIds, 'toIds');
    if (from.length === 0 || to.length === 0) return { edges: [], truncated: false };
    const r = stringList(rels, 'rels');
    return source.edgesBetween({ fromIds: from, toIds: to, ...(r === undefined ? {} : { rels: r }), signal });
  });
}

/** Keyset-paged node listing. */
export async function listNodes(sourceId: string, kind?: string, limit: number = 100, cursor?: string): Promise<NodePage> {
  return withSource(sourceId, (source, signal) =>
    source.listNodes({
      ...(present(kind) ? { kind } : {}),
      limit: intParam(limit, 'limit', LIMITS.HARD_MAX_PAGE),
      ...(present(cursor) ? { cursor } : {}),
      signal,
    }),
  );
}

/** Full-text search; `q` needs at least two characters, `limit` is capped at 50. */
export async function searchNodes(sourceId: string, q: string, kinds?: string, limit: number = 20, cursor?: string): Promise<SearchPage> {
  return withSource(sourceId, (source, signal) => {
    if (typeof q !== 'string' || q.length < MIN_QUERY_LENGTH) badRequest(`q must be at least ${MIN_QUERY_LENGTH} characters`);
    const k = stringList(kinds, 'kinds');
    return source.search({
      text: q,
      ...(k === undefined ? {} : { kinds: k }),
      limit: intParam(limit, 'limit', MAX_SEARCH_LIMIT),
      ...(present(cursor) ? { cursor } : {}),
      signal,
    });
  });
}
