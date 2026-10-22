# Graph Explorer — Wire Contract and GraphSource Contract

**Status:** Proposed (spec, 2026-10-21). Consumers: `ui-designer` (React component specs), the
`graph-source` lib (G-1), the server (G-5), the web client (G-6+).

## 0. Source of truth and generation (apigen)

**The source of truth is code, not a hand-maintained schema document.** The tool is **apigen**
(`@adhd/apigen-*`, sister repo `/Users/nix/dev/node/adhd/packages/apigen`, published to npm; verified
2026-10-21: `@adhd/apigen-cli` 0.2.14, `-core-client` 0.3.6, `-plugin-api-fastify` 0.2.10,
`-codegen-openapi` 0.2.7, `-plugin-ts-types` 0.0.4 (unused); all pre-1.0; note there is no package literally named
`@adhd/apigen`). apigen is **code-first**: the exported TypeScript functions of a source file are the
single source of truth; apigen extracts a JSON-Schema operation descriptor and projects it to Fastify HTTP,
MCP, CLI, JSON Schema, an OpenAPI document and `ts-types` (type declarations only).
Safe operations (all-primitive params) become `GET /<prefix>/<namespace>/<fn>?...`; operations with
object params become `POST` with a `{data:{...}}` body; responses are wrapped `{ "result": ... }`.
apigen's `ctx` first-parameter convention injects a per-process context (`createClient()` in the apigen
package record) — this is how the `GraphSource` registry reaches the functions without the browser
supplying it (precedent: `entrypoint/backlog/src/server.ts` `buildBacklogApigenPackage(ctx)` in the sister repo).

Therefore the contract is **`libs/graph-source/src/api/graph-api.ts`** (section B0 below, normative), plus the
shared data types in `wire.ts` (section A). Everything else is generated from it:

| Artifact | Generator (pinned exact versions) | Committed? |
|---|---|---|
| HTTP routes (server) | `@adhd/apigen-plugin-api-fastify` `run()` over the extracted descriptor — no hand-written router | n/a (runtime) |
| OpenAPI 3.1 `openapi.json` | `extract()` (`@adhd/apigen-core-client` 0.3.6) -> `toOpenApi(descriptor, opts)` (`@adhd/apigen-codegen-openapi` 0.2.7; pure, offline, deterministic) | **yes**, `libs/graph-source/src/api/generated/openapi.json` |
| Baked descriptor (runtime) | `npx @adhd/apigen-cli generate --source libs/graph-source/src/api/graph-api.ts --type ir-cache --opt cache=artifact` (`@adhd/apigen-plugin-ir-cache`) — lets the bundled service start without the TypeScript compiler or the `.ts` source (backlog precedent: `writeBakedIrArtifact`, `EXPECTED_EXTRACTOR_VERSION`) | **yes**, `generated/ir-cache.json` |
| Typed browser client | `openapi-typescript` (types from `openapi.json`) + `openapi-fetch` (generic, MIT). **Verified 2026-10-21: no apigen package emits a fetch client** — searched `packages/apigen/*`, `codegen/`, `plugins/` (targets: mcp, api-fastify/express, cli-output, jsonschema, openapi, ts-types = declarations only, py-flask/py-grpc/java-javalin, ir-cache; batch/health/logger/tracing mounts/layers). `ts-types` is not used (it would have no consumer). The browser has no hand-written per-endpoint fetch code. | schema `.d.ts` **yes** |

Generated output is **committed** (not build-time) because: apigen is a pre-1.0 sister-repo tool and a build
must not depend on its availability/version drift; generated diffs are reviewable evidence that a contract
change was intentional; the drift gate (AC-G66) makes staleness a hard failure. The live-event WebSocket
channel is outside apigen (it is not request/response); its message types are the hand-written, type-only
`ServerEvent`/`ClientControl` below.

Safety property that falls out of apigen: **every operation takes primitives only, so every route is a
`GET`; the generated OpenAPI must contain zero non-GET methods** (AC-G67). A write operation cannot be added
without that check failing.

---

## A. Wire types (browser <-> server)

```typescript
// libs/graph-source/src/contract/wire.ts — TYPE-ONLY (no runtime exports except constants below)

export const API_VERSION = 'v1' as const;
export const HARD_MAX_NODES = 2000;        // server clamps any request above this
export const DEFAULT_MAX_NODES = 400;
export const DEFAULT_MAX_PER_NODE = 25;    // fan-out cap per expanded node
export const HARD_MAX_PAGE = 500;

/** Opaque, source-scoped. Clients never parse it. Stable across restarts (uid-based, never rowid). */
export type NodeId = string;
export type EdgeId = string;               // `${src}|${rel}|${dst}` is NOT guaranteed; treat as opaque
export type SourceId = string;             // e.g. 'memory', 'backlog', 'code:sox-ecosystem'
export type Cursor = string;               // opaque; absent => first page
export type IsoTime = string;

export type PropValue = string | number | boolean | null | PropValue[] | { [k: string]: PropValue };

// ---------- Sources ----------
export type SourceFlavor = 'graph-store' | 'gitnexus' | (string & {});

export type SourceHealth =
  | { state: 'ready' }                       // opened and answered a probe within this process lifetime
  | { state: 'idle' }                        // intentionally closed (idle release); will lazily reopen
  | { state: 'unavailable'; code: ErrorCode; message: string };

export interface SourceInfo {
  id: SourceId;
  label: string;
  flavor: SourceFlavor;
  readOnly: true;                            // literal: the API cannot represent a writable source
  health: SourceHealth;
  /** Cheap monotonic change marker; changes iff the underlying graph changed. */
  watermark: string | null;
  capabilities: SourceCapabilities;
}

export interface SourceCapabilities {
  search: boolean;
  communities: boolean;                      // source can produce meta-nodes (overview + members)
  temporal: boolean;                         // nodes carry validFrom/validTo (bitemporal graph-store)
  propertyFilter: boolean;
}

// ---------- Schema introspection ----------
export interface KindInfo {
  kind: string;                              // open string (ADR-0010: node.kind is open)
  count: number;
  /** Property keys observed on a sample; used to build filter UIs. */
  propertyKeys: string[];
  /** Server-suggested presentation; the client MAY override. Never required for correctness. */
  style: StyleHint;
}
export interface RelInfo {
  rel: string;                               // open string (ADR-0010 D4)
  count: number;
  directed: true;
  style: StyleHint;
}
export interface StyleHint {
  colorKey: number;                          // 0..11 palette slot, stable per kind/rel within a source
  shape?: 'circle' | 'square' | 'diamond' | 'triangle';
  sizeBy?: 'importance' | 'degree' | 'memberCount' | 'fixed';
}
export interface GraphSchema {
  sourceId: SourceId;
  nodeCount: number;
  edgeCount: number;
  kinds: KindInfo[];
  rels: RelInfo[];
  generatedAt: IsoTime;
}

// ---------- Graph payload ----------
export interface WireNode {
  id: NodeId;
  kind: string;
  label: string;                             // short display text (<= 120 chars, server-truncated)
  /** Meta-node: stands for `memberCount` real nodes; expand via /communities/:id/members. */
  meta?: { memberCount: number; memberKinds: Record<string, number> };
  importance?: number;                       // 0..1 normalised; drives size
  degree?: number;                           // total live degree in the full graph (not the window)
  /** Layout seed; undefined => client lays out. Server NEVER computes layout. */
  x?: number;
  y?: number;
  /** Small, display-relevant subset. Full detail via /nodes/:id. */
  props?: Record<string, PropValue>;
}
export interface WireEdge {
  id: EdgeId;
  source: NodeId;
  target: NodeId;
  rel: string;
  weight?: number;                           // for aggregated edges: number of underlying edges
  aggregated?: boolean;                      // true between meta-nodes
}
/** A node that was NOT returned because of fan-out/budget caps; render as a "+N more" affordance. */
export interface FrontierStub {
  anchor: NodeId;                            // the returned node that has hidden neighbours
  hiddenCount: number;                       // exact number of omitted neighbours
  direction: 'in' | 'out' | 'both';
  byRel: Record<string, number>;
  next?: Cursor;                             // page the hidden neighbours via the neighbourhood endpoint
}
export interface GraphWindow {
  sourceId: SourceId;
  nodes: WireNode[];
  edges: WireEdge[];                         // only edges whose both endpoints are in `nodes`
  stubs: FrontierStub[];
  truncated: boolean;                        // any budget/cap applied
  clamped?: { requestedMaxNodes: number; appliedMaxNodes: number };
  watermark: string | null;                  // source watermark at read time
  next?: Cursor;                             // more of the same window (overview / members)
}

export interface NodeDetail {
  node: WireNode;
  content?: string;                          // full text body if the source has one (truncated to 64 KiB)
  contentTruncated?: boolean;
  props: Record<string, PropValue>;          // full property bag
  temporal?: { validFrom?: IsoTime; validTo?: IsoTime; createdAt?: IsoTime };
  degree: { in: number; out: number; byRel: Record<string, { in: number; out: number }> };
  /** Free-form links the UI can render (e.g. supersession chain head, community). */
  related?: Array<{ label: string; nodeId: NodeId }>;
}

export interface SearchHit { node: WireNode; score: number; snippet?: string }
export interface SearchPage { hits: SearchHit[]; next?: Cursor; total?: number }
export interface NodePage { nodes: WireNode[]; next?: Cursor; total?: number }

// ---------- Errors (domain codes; mapped onto apigen's canonical set, see B0) ----------
export type ErrorCode =
  | 'E_BAD_REQUEST'        // malformed/invalid params (not retryable)
  | 'E_NOT_FOUND'          // unknown source or node
  | 'E_UNAUTHORIZED'       // missing/invalid bearer token
  | 'E_FORBIDDEN_HOST'     // Host/Origin not allowlisted
  | 'E_METHOD_NOT_ALLOWED' // any non-GET
  | 'E_SOURCE_UNAVAILABLE' // store/CLI cannot be opened right now (retryable)
  | 'E_SOURCE_BUSY'        // store lease/busy; retry later (retryable)
  | 'E_SOURCE_TIMEOUT'     // query exceeded budget (retryable with smaller window)
  | 'E_UNSUPPORTED'        // capability absent for this source
  | 'E_INTERNAL';
/** Carried in apigen's error details (see mapping table under B0). */
export interface DomainErrorInfo { code: ErrorCode; message: string; retryable: boolean; sourceId?: SourceId }

// ---------- Live events (WS) ----------
export type ServerEvent =
  | { type: 'hello'; apiVersion: typeof API_VERSION; sources: SourceInfo[] }
  | { type: 'source-changed'; sourceId: SourceId; watermark: string }
  | { type: 'source-health'; sourceId: SourceId; health: SourceHealth }
  | { type: 'pong'; t: number };
export type ClientControl =                  // control messages only; there is no data-mutating message
  | { type: 'subscribe'; sourceId: SourceId }
  | { type: 'unsubscribe'; sourceId: SourceId }
  | { type: 'ping'; t: number };
```

### B0. The API (apigen source) — `libs/graph-source/src/api/graph-api.ts`

Normative. Every parameter is a primitive or array of primitives (so apigen classifies each operation as
safe => `GET`); every return type is a `wire.ts` type. The first `ctx` parameter is injected by apigen
(not part of the HTTP schema); `GraphApiCtx` is supplied by the package's `createClient()` in the service.
The service mounts the routes at `routePrefix=/api/v1`, namespace `graph`, i.e. `GET /api/v1/graph/<fn>?...`;
responses are apigen's `{ "result": <return type> }`.

```typescript
import type {
  SourceInfo, GraphSchema, GraphWindow, NodeDetail, NodePage, SearchPage,
} from './wire';

/** Injected by apigen at dispatch; invisible to clients. */
export interface GraphApiCtx { readonly sources: ReadonlyMap<string, import('../contract/graph-source').GraphSource>; readonly signal: AbortSignal }

export async function listSources(ctx: GraphApiCtx): Promise<SourceInfo[]>;            // never opens a store
export async function getSchema(ctx: GraphApiCtx, sourceId: string): Promise<GraphSchema>;
export async function getOverview(ctx: GraphApiCtx, sourceId: string, limit?: number, cursor?: string): Promise<GraphWindow>;
export async function getNode(ctx: GraphApiCtx, sourceId: string, nodeId: string): Promise<NodeDetail>;
export async function getNeighbourhood(
  ctx: GraphApiCtx, sourceId: string, nodeId: string,
  depth?: 1 | 2 | 3, direction?: 'in' | 'out' | 'both', rels?: string[], kinds?: string[],
  maxNodes?: number, maxPerNode?: number, cursor?: string,
): Promise<GraphWindow>;
export async function getCommunityMembers(ctx: GraphApiCtx, sourceId: string, nodeId: string, limit?: number, cursor?: string): Promise<GraphWindow>;
export async function listNodes(ctx: GraphApiCtx, sourceId: string, kind?: string, limit?: number, cursor?: string): Promise<NodePage>;
export async function searchNodes(ctx: GraphApiCtx, sourceId: string, q: string, kinds?: string[], limit?: number, cursor?: string): Promise<SearchPage>;
```

Semantics (unchanged from the prior REST draft): `getOverview` returns community meta-nodes + aggregated
inter-community edges ranked by `memberCount` desc then id (`limit` <= 500; sources without communities return
top-`limit` by importance with `truncated:true`); `getNeighbourhood` always includes the seed and ranks
importance desc, degree desc, id asc, reporting exactly what it omitted as `stubs`; `maxNodes` is clamped to
`HARD_MAX_NODES` and the clamp is reported in `GraphWindow.clamped`; `searchNodes` needs `q.length >= 2`,
`limit` <= 50; `listNodes` is keyset-paged.

Other routes (not part of the apigen source): `GET /_meta/health` (apigen health mount; opens no store),
`GET /_meta/openapi` (live doc, same bytes as the committed `openapi.json`), static `GET /` and `/assets/*`
(hashed, `Cache-Control: immutable`, SPA fallback to `index.html`), and `WS /api/v1/events` carrying
`ServerEvent`/`ClientControl` (bearer via `Sec-WebSocket-Protocol` or `?token=`).

Error mapping. apigen has five canonical error codes (`invalid_argument` 400, `unauthenticated` 401,
`permission_denied` 403, `not_found` 404, `internal` 500 — `@adhd/apigen-base-errors`). The `ErrorCode` union
below is the **domain** code; the adapter/`GraphSourceError` code maps to a canonical code, and the domain
code + `retryable` travel in the error details (whether `ApiError` carries structured details is verified by
spike G-1b; fallback: a stable `E_*:` message prefix parsed by the generated client wrapper, recorded in the
spike note):

| Domain `ErrorCode` | apigen canonical | `retryable` |
|---|---|---|
| `E_BAD_REQUEST` | `invalid_argument` | no |
| `E_NOT_FOUND` | `not_found` | no |
| `E_UNAUTHORIZED` | `unauthenticated` | no |
| `E_FORBIDDEN_HOST` | `permission_denied` | no |
| `E_UNSUPPORTED` | `invalid_argument` | no |
| `E_SOURCE_UNAVAILABLE`, `E_SOURCE_BUSY`, `E_SOURCE_TIMEOUT`, `E_INTERNAL` | `internal` | yes / yes / yes / no |

`E_METHOD_NOT_ALLOWED` is produced by the front gate (not apigen) for any non-GET to `/api/**`.

---

## B. GraphSource (server-side adapter contract)

```typescript
// libs/graph-source/src/contract/graph-source.ts — NOT exported to the browser
import type {
  SourceInfo, GraphSchema, GraphWindow, NodeDetail, NodePage, SearchPage, NodeId, Cursor, ErrorCode,
} from './wire';

export interface NeighbourhoodQuery {
  depth: 1 | 2 | 3;
  direction: 'in' | 'out' | 'both';
  rels?: readonly string[];
  kinds?: readonly string[];
  maxNodes: number;          // already clamped to HARD_MAX_NODES by the server
  maxPerNode: number;
  cursor?: Cursor;
  signal: AbortSignal;       // every call is abortable; adapters MUST honour it (kill child / skip further queries)
}

/**
 * READ-ONLY by construction: there is intentionally no write/put/delete/update/create/invalidate method,
 * and no method accepting a free-form query string from a client. Adapters build every query themselves
 * from validated identifiers and bound parameters.
 */
export interface GraphSource {
  readonly id: string;
  readonly flavor: string;
  info(signal: AbortSignal): Promise<SourceInfo>;             // must not open the store if currently idle
  schema(signal: AbortSignal): Promise<GraphSchema>;
  overview(q: { limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<GraphWindow>;
  node(id: NodeId, signal: AbortSignal): Promise<NodeDetail>;
  neighbourhood(id: NodeId, q: NeighbourhoodQuery): Promise<GraphWindow>;
  communityMembers(id: NodeId, q: { limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<GraphWindow>;
  listNodes(q: { kind?: string; limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<NodePage>;
  search(q: { text: string; kinds?: readonly string[]; limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<SearchPage>;
  /** Cheap change marker (O(1)/O(log n)); MUST NOT scan. null => source cannot tell (client polls via refetch). */
  watermark(signal: AbortSignal): Promise<string | null>;
  /** Release any held connection/process/lease. Idempotent. Called on idle and on shutdown. */
  close(): Promise<void>;
}

export class GraphSourceError extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly retryable: boolean, options?: { cause?: unknown }) {
    super(message, options);
  }
}

export interface GraphSourceFactoryConfig {
  id: string;
  label: string;
  /** Typed, validated config (ADR-0013); no behaviour is toggled by env. */
  idleReleaseMs: number;     // default 30_000
  queryTimeoutMs: number;    // default 10_000
}

/** Closed registry: flavor -> factory. Unknown flavor in config => startup error. */
export type GraphSourceFactory<C extends GraphSourceFactoryConfig> = (config: C) => GraphSource;

/** Exported by G-1; every adapter's spec calls it. Asserts the behavioural contract below. */
export declare function runGraphSourceConformance(
  makeSource: () => Promise<{ source: GraphSource; fixture: ConformanceFixtureExpectations; dispose(): Promise<void> }>,
): void;
export interface ConformanceFixtureExpectations {
  nodeCount: number; edgeCount: number; knownNodeId: NodeId; knownHubId: NodeId; hubDegree: number;
  searchTerm: string; searchHitId: NodeId; hasCommunities: boolean;
}
```

### Behavioural contract (checked by `runGraphSourceConformance`)

1. `neighbourhood` never returns more than `min(maxNodes, HARD_MAX_NODES)` nodes; the seed is always included.
2. Any omitted neighbour is accounted for: for each anchor, `sum(stub.hiddenCount)` equals the real number omitted.
3. Every returned edge has both endpoints in the returned `nodes`.
4. Same inputs on an unchanged source give byte-identical output (deterministic ranking).
5. Cursor pagination over `listNodes`/`overview`/`communityMembers` visits every item exactly once.
6. An aborted `signal` rejects promptly and releases resources; no further queries are issued.
7. `info()` on an idle source reports `health.state:'idle'` without opening it.
8. `watermark()` changes after a write to the fixture and stays equal otherwise.
9. No method issues a write: adapters are exercised against a spy/read-only backend that throws on any write.
10. All failures are `GraphSourceError` with a code from `ErrorCode`.
