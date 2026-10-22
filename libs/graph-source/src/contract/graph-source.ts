/**
 * GraphSource: the server-side adapter contract (API-CONTRACT.md section B). NOT exported to the browser.
 */
import type { Cursor, EdgeSet, ErrorCode, GraphSchema, GraphWindow, NodeDetail, NodeId, NodePage, SearchPage, SourceInfo } from './wire';

export { GraphSourceError } from './errors';

export interface NeighbourhoodQuery {
  depth: 1 | 2 | 3;
  direction: 'in' | 'out' | 'both';
  rels?: readonly string[];
  kinds?: readonly string[];
  maxNodes: number; // already clamped to HARD_MAX_NODES by the server
  maxPerNode: number;
  cursor?: Cursor;
  signal: AbortSignal; // every call is abortable; adapters MUST honour it (kill child / skip further queries)
}

/**
 * READ-ONLY by construction: there is intentionally no write/put/delete/update/create/invalidate method,
 * and no method accepting a free-form query string from a client. Adapters build every query themselves
 * from validated identifiers and bound parameters.
 */
export interface GraphSource {
  readonly id: string;
  readonly flavor: string;
  info(signal: AbortSignal): Promise<SourceInfo>; // must not open the store if currently idle
  schema(signal: AbortSignal): Promise<GraphSchema>;
  overview(q: { kinds?: readonly string[]; limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<GraphWindow>;
  node(id: NodeId, signal: AbortSignal): Promise<NodeDetail>;
  neighbourhood(id: NodeId, q: NeighbourhoodQuery): Promise<GraphWindow>;
  communityMembers(id: NodeId, q: { limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<GraphWindow>;
  /** Plain live edges between two id sets (either direction); <= MAX_IDS_PER_EDGE_QUERY ids per side, result <= HARD_MAX_PAGE. */
  edgesBetween(q: { fromIds: readonly NodeId[]; toIds: readonly NodeId[]; rels?: readonly string[]; signal: AbortSignal }): Promise<EdgeSet>;
  listNodes(q: { kind?: string; limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<NodePage>;
  search(q: { text: string; kinds?: readonly string[]; limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<SearchPage>;
  /** Cheap change marker (O(1)/O(log n)); MUST NOT scan. null => source cannot tell (Refresh always refetches). */
  watermark(signal: AbortSignal): Promise<string | null>;
  /** Release any held connection/process/lease. Idempotent. Called on idle and on shutdown. */
  close(): Promise<void>;
}

export interface GraphSourceFactoryConfig {
  id: string;
  label: string;
  /** Typed, validated config (ADR-0013); no behaviour is toggled by env. */
  idleReleaseMs: number; // default 30_000
  queryTimeoutMs: number; // default 10_000
}

/** Closed registry: flavor -> factory. Unknown flavor in config => startup error. */
export type GraphSourceFactory<C extends GraphSourceFactoryConfig> = (config: C) => GraphSource;

/**
 * What a conformance fixture declares about itself. All counts are over the model the suite uses:
 *  - the node set N is everything `listNodes` enumerates (no kind filter); community meta-nodes are NOT members of N;
 *  - the edge set E is every live edge `edgesBetween` reports between members of N; community membership is not an edge in E;
 *  - `nodeCount` = |N| (also `schema().nodeCount`), `edgeCount` = |E| (also `schema().edgeCount`);
 *  - `hubDegree` = in-degree + out-degree of `knownHubId` in E (also `node(knownHubId).degree.in + .out`);
 *  - `knownHubId` has at least 8 distinct neighbours; `knownNodeId` is any node of N;
 *  - `searchTerm` (>= 2 chars) matches `searchHitId`'s label, and `searchHitId` ranks first for it;
 *  - `hasCommunities` = the source supplies community meta-nodes (`capabilities.communities`).
 */
export interface ConformanceFixtureExpectations {
  nodeCount: number;
  edgeCount: number;
  knownNodeId: NodeId;
  knownHubId: NodeId;
  hubDegree: number;
  searchTerm: string;
  searchHitId: NodeId;
  hasCommunities: boolean;
}

/**
 * Optional observation hooks an adapter spec hands the suite. A hook that is absent never silently skips an
 * assertion: the suite substitutes the strongest check it can make without the hook (see each case).
 */
export interface ConformanceProbes {
  /** Writes to the fixture behind the source's back (never through the GraphSource). Required to prove case 8 for a non-null watermark. */
  mutate?(): Promise<void>;
  /** Number of backend queries issued so far (case 6: no further queries after an abort; case 7: info() issues none). */
  queryCount?(): number;
  /** Throws if the backend saw any write (case 9: the spy/read-only backend half). */
  assertNoWrites?(): void | Promise<void>;
}

export interface ConformanceHarness {
  source: GraphSource;
  fixture: ConformanceFixtureExpectations;
  probes?: ConformanceProbes;
  dispose(): Promise<void>;
}

/** Builds a fresh, isolated source per case (cases mutate fixtures and close sources). */
export type MakeConformanceHarness = () => Promise<ConformanceHarness>;

/** Re-exported so adapter specs need a single import for the contract vocabulary. */
export type { ErrorCode };
