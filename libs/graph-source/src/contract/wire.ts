/**
 * Wire types shared by the browser and the server (API-CONTRACT.md section A).
 *
 * TYPE-ONLY apart from the constants below: this module has no imports and no runtime exports other
 * than those constants, so the `./wire` subpath is safe to bundle into the browser app (AC-G9).
 */
export const API_VERSION = 'v1' as const;
export const HARD_MAX_NODES = 2000;        // server clamps any request above this
export const DEFAULT_MAX_NODES = 400;
export const DEFAULT_MAX_PER_NODE = 25;    // fan-out cap per expanded node
export const HARD_MAX_PAGE = 500;
export const MAX_IDS_PER_EDGE_QUERY = 200;   // getEdgesBetween: max ids per side
export const MAX_EXTERNAL_EDGES = 200;       // getCommunityMembers: max aggregated external edges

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
  /** Containing community meta-node id, when the source knows membership (one per node; if several, the lowest id). Enables hulls and inspector text for nodes loaded by any operation. */
  communityId?: NodeId;
  /** End of validity (ISO) for temporal sources; absent => currently valid. Lets the canvas dim expired nodes. */
  validTo?: IsoTime;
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
  createdAt?: IsoTime;
  /** Display subset (<= 8 keys, values truncated to 200 chars) of the edge's metadata; there is no edge-detail operation. */
  props?: Record<string, PropValue>;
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
  /**
   * Only from getCommunityMembers: aggregated edges from a returned member to a community meta-node that is
   * NOT in `nodes` (`target` is that meta-node id, `aggregated:true`, `weight` = number of underlying edges).
   * Top MAX_EXTERNAL_EDGES by weight (ties: target id asc); `truncated` is set if more existed. The client
   * attaches an external edge iff its target meta-node is currently visible. `edges` itself stays induced.
   */
  externalEdges?: WireEdge[];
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
export interface EdgeSet { edges: WireEdge[]; truncated: boolean }

// ---------- Errors (domain codes; mapped onto apigen's canonical set, see B0) ----------
export type ErrorCode =
  | 'E_BAD_REQUEST'        // malformed/invalid params (not retryable)
  | 'E_NOT_FOUND'          // unknown source or node
  | 'E_FORBIDDEN_HOST'     // Host header not allowlisted (DNS-rebinding defence, not authentication)
  | 'E_METHOD_NOT_ALLOWED' // any non-GET
  | 'E_SOURCE_UNAVAILABLE' // store/CLI cannot be opened right now (retryable)
  | 'E_SOURCE_BUSY'        // store lease/busy; retry later (retryable)
  | 'E_SOURCE_TIMEOUT'     // query exceeded budget (retryable with smaller window)
  | 'E_UNSUPPORTED'        // capability absent for this source
  | 'E_INTERNAL';
/**
 * Exact shape of `details` inside apigen's error body. apigen's `ApiError(code, message, details?: unknown)`
 * serialises (`toJSON`) to the HTTP body `{ code, message, details? }` with the status from `HTTP_STATUS`
 * (verified in `@adhd/apigen-base-errors` `errors.ts`; error bodies are NOT wrapped in `{result}`). We always
 * set `details` to this object.
 */
export interface DomainErrorDetails {
  domainCode: ErrorCode;                     // the specific code; `code` (canonical) alone is too coarse
  retryable: boolean;
  sourceId?: SourceId;
  hint?: string;                             // short operator-facing remedy, e.g. "wait idle_release_ms or retry"
}
/** The complete JSON body of any non-2xx response from an apigen operation. */
export interface ApiErrorBody {
  code: 'invalid_argument' | 'permission_denied' | 'not_found' | 'internal';
  message: string;
  details?: DomainErrorDetails;              // absent only for framework-level failures (e.g. malformed query)
}
