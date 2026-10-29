/**
 * The operation map: the ONLY place an API path string is written down (9ff9ba0e AC-G82, AC-UI36).
 *
 * Every value is checked by the compiler against `keyof paths` of the generated schema, so an apigen rename or a
 * regenerated path format fails `typecheck`, never runtime. The nine operations are exactly API-CONTRACT.md B0.
 */
import type { paths } from './generated/schema';

/** The same-origin mount the launcher proxies to the apigen front (no host, no port, no auth). */
export const API_BASE = '/api';

export const GRAPH_API_FNS = [
  'listSources',
  'getSchema',
  'getOverview',
  'getNode',
  'getNeighbourhood',
  'getCommunityMembers',
  'getEdgesBetween',
  'listNodes',
  'searchNodes',
] as const;

/** The exported function names of `extensions/services/graph-explorer/src/client.ts` (API-CONTRACT B0). */
export type GraphApiFn = (typeof GRAPH_API_FNS)[number];

export const OPS = {
  listSources: '/client/client/list-sources',
  getSchema: '/client/client/get-schema',
  getOverview: '/client/client/get-overview',
  getNode: '/client/client/get-node',
  getNeighbourhood: '/client/client/get-neighbourhood',
  getCommunityMembers: '/client/client/get-community-members',
  getEdgesBetween: '/client/client/get-edges-between',
  listNodes: '/client/client/list-nodes',
  searchNodes: '/client/client/search-nodes',
} as const satisfies Record<GraphApiFn, keyof paths>;

/** Compile-time proof that no generated path is left without an operation name (and vice versa). */
type UncoveredPaths = Exclude<keyof paths, (typeof OPS)[GraphApiFn]>;
export const ALL_GENERATED_PATHS_COVERED: [UncoveredPaths] extends [never] ? true : never = true;
