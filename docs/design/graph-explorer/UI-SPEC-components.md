# Graph Explorer — UI Spec: Components, Adapter, Hooks, URL State

Part of [`UI-SPEC.md`](./UI-SPEC.md). Wire types are imported from `@adhd/sox-graph-source/wire` (type-only) —
never redefined here. Directory ownership follows ITEMS.md write scopes:
`src/api/**`, `src/state/**` (incl. `layout-engine.ts`), `src/app/**` (shell, theme; no auth UI) = G-6; `src/canvas/**`
(incl. `src/canvas/layout/**`, the `LayoutEngine` implementation) = G-8; `src/panels/**` (incl. every status component
under `src/panels/status/**`) = G-9; `src/live/**` (refresh/refocus logic only: no components, no socket, no timers) = G-10.

```ts
import type {
  SourceInfo, GraphSchema, GraphWindow, NodeDetail, NodePage, SearchPage, SearchHit, WireNode, WireEdge,
  FrontierStub, KindInfo, RelInfo, StyleHint, NodeId, EdgeId, SourceId, Cursor, ErrorCode, SourceHealth,
  PropValue, EdgeSet, ApiErrorBody, DomainErrorDetails,
} from '@adhd/sox-graph-source/wire';
```

## 1. Component tree

```
<GraphExplorerApp>                         src/app      (G-6)
 ├─ <UrlStateBridge/>                      src/app      (G-6)  URL <-> store, no DOM
 ├─ <QueryClientProvider>/<ThemeProvider>                (src/app, G-6)
 ├─ <AppHeader>
 │   ├─ <SourcePicker/>                    src/panels   (G-9)
 │   ├─ <SearchBox/>                       src/panels   (G-9)
 │   ├─ <ViewToggle/>  (graph | table)     src/panels   (G-9)
 │   ├─ <ThemeToggle/>                     src/panels   (G-9)
 │   └─ <RefreshControl/>                  src/panels/status (G-9; button + "Updated <time>", logic in G-10)
 ├─ <BannerStack/>  (offline, truncation, clamp, evicted)  src/panels/status (G-9)
 ├─ <LeftRail>
 │   ├─ <FilterPanel/>                     src/panels   (G-9)
 │   ├─ <CommunityOverview/>               src/panels   (G-9)
 │   └─ <Legend/>                          src/panels   (G-9)
 ├─ <MainStage>
 │   ├─ <GraphCanvas/>  + RendererAdapter  src/canvas   (G-8)
 │   │    ├─ <StubAffordances/>  (+N more) src/canvas
 │   │    ├─ <NodeTooltip/>                src/canvas
 │   │    └─ <CanvasKeyboardLayer/>        src/canvas
 │   └─ <NodeTableView/>  (non-canvas)     src/panels   (G-9)
 ├─ <NodeInspector>                        src/panels   (G-9)
 │   └─ <NeighborhoodExpander/>            src/panels   (G-9)
 ├─ <StatusBar/>                           src/panels/status (G-9)
 ├─ <LiveAnnouncer/>  (aria-live)          src/panels/status (G-9; renders store `announcements`)
 └─ <ErrorDetails/>   (shared)             src/panels/status (G-9)
 (G-10 `src/live/**` contains no components, no socket and no timers: `refreshRoots`/`reconcileRoot` and the focus-refetch
  rule, writing `lastFetchedAt`, `banners` and `announcements`)
```

## 2. Props interfaces

```ts
// ---------- shell ----------
export interface GraphExplorerAppProps {
  /** Same-origin `/api` mount; default '/api'. Injected for tests (msw). */
  apiBase?: string;
  /** Test seam. Default: createSigmaAdapter (or cytoscape per G-0). */
  createRenderer?: () => RendererAdapter;
  initialUrl?: string;                      // tests; default window.location
}

// ---------- SourcePicker ----------
export interface SourcePickerProps {
  sources: readonly SourceInfo[];
  status: 'loading' | 'ready' | 'error';
  error?: UiError;
  activeSourceId: SourceId | null;
  onSelect(id: SourceId): void;
  onRetry(): void;
}

// ---------- GraphCanvas ----------
export interface GraphCanvasProps {
  renderer: RendererAdapter;                // injected; mock in tests
  graph: VisibleGraph;                      // selector output (nodes/edges/stubs after filters)
  styleBook: StyleBook;                     // kind/rel -> resolved visual
  theme: 'light' | 'dark';
  selection: { selectedId: NodeId | null; hoveredId: NodeId | null; keyboardFocusId: NodeId | null };
  searchMatchIds: ReadonlySet<NodeId>;
  camera: CameraState;                      // controlled initial; adapter owns live camera
  reducedMotion: boolean;
  lod: LodLevel;
  onSelect(id: NodeId | null, via: 'pointer' | 'keyboard' | 'search'): void;
  onHover(id: NodeId | null): void;
  onExpandRequest(id: NodeId): void;        // dblclick / Enter-on-meta / `e`
  onCollapseRequest(id: NodeId): void;      // `x`
  onStubActivate(stub: FrontierStub): void; // "+N more"
  onCameraChange(c: CameraState): void;     // throttled 100 ms
  onDragEnd(id: NodeId, pos: { x: number; y: number }): void; // pins node
  onRendererError(e: UiError): void;
}

// ---------- SearchBox ----------
export interface SearchBoxProps {
  sourceId: SourceId | null;
  supported: boolean;                       // capabilities.search
  kinds: readonly KindInfo[];
  value: string;
  onValueChange(q: string): void;
  onPick(hit: SearchHit): void;             // centres node + loads neighbourhood
  autoFocusShortcut?: string;               // default '/'
}

// ---------- NodeInspector ----------
export interface NodeInspectorProps {
  sourceId: SourceId;
  nodeId: NodeId | null;
  /** The in-window WireNode (instant paint before detail arrives). */
  preview: WireNode | null;
  query: { status: 'idle' | 'loading' | 'error' | 'success'; data?: NodeDetail; error?: UiError };
  /** Label of `preview.communityId` / `detail.node.communityId` when that meta-node is loaded; else the raw id is shown. */
  community?: { id: NodeId; label: string; expanded: boolean };
  /** Edge selected on the canvas/table; shows rel, weight, `createdAt` and `props` (no edge-detail operation exists). */
  selectedEdge?: WireEdge | null;
  styleBook: StyleBook;
  onNavigate(id: NodeId): void;             // related[] links and the community link
  onExpand(id: NodeId, opts: ExpandOptions): void;
  onCollapse(id: NodeId): void;
  onClose(): void;
  onRetry(): void;
}

// ---------- NeighborhoodExpander ----------
export interface ExpandOptions {
  depth: 1 | 2 | 3;
  direction: 'in' | 'out' | 'both';
  rels?: readonly string[];                 // undefined = no server filter
  kinds?: readonly string[];
  maxNodes?: number;                        // default DEFAULT_MAX_NODES
}
export interface NeighborhoodExpanderProps {
  node: WireNode;
  degree?: NodeDetail['degree'];            // per-rel counts for the rel picker
  isMeta: boolean;
  isExpanded: boolean;
  pending: boolean;
  defaults: ExpandOptions;
  hiddenRels: ReadonlySet<string>;          // from FilterPanel; pre-fills `rels`
  onExpand(o: ExpandOptions): void;
  onCollapse(): void;
}

// ---------- FilterPanel ----------
export interface FilterPanelProps {
  schema: { status: 'loading' | 'error' | 'success'; data?: GraphSchema; error?: UiError };
  visibleKindCounts: Readonly<Record<string, number>>;   // in current window
  visibleRelCounts: Readonly<Record<string, number>>;
  hiddenKinds: ReadonlySet<string>;
  hiddenRels: ReadonlySet<string>;
  onToggleKind(kind: string): void;
  onToggleRel(rel: string): void;
  onSoloKind(kind: string): void;
  onReset(): void;
  applyToServer: boolean;                   // true: refetch roots with kinds/rels params
}

// ---------- CommunityOverview ----------
export interface CommunityOverviewProps {
  supported: boolean;                       // capabilities.communities
  communities: readonly WireNode[];         // meta-nodes loaded so far, memberCount desc
  expandedIds: ReadonlySet<NodeId>;
  total?: number;
  hasMore: boolean;
  loadingMore: boolean;
  error?: UiError;
  onToggle(id: NodeId): void;               // expand / collapse
  onFocus(id: NodeId): void;                // camera to meta-node
  onLoadMore(): void;
}

// ---------- Legend ----------
export interface LegendProps {
  kinds: readonly KindInfo[];
  rels: readonly RelInfo[];
  styleBook: StyleBook;
  theme: 'light' | 'dark';
  presentKinds: ReadonlySet<string>;        // dims entries absent from the window
  presentRels: ReadonlySet<string>;
}

// ---------- RefreshControl ----------
export interface RefreshControlProps {          // pure view; the action is G-10's refreshRoots
  lastFetchedAt: number | null;                 // epoch ms of the last completed root fetch; null before first load
  refreshing: boolean;
  disabled: boolean;                            // no active source
  onRefresh(): void;                            // refetches the root windows of the ACTIVE source (reconcileRoot)
}

export interface BannerStackProps { banners: readonly Banner[]; onDismiss(id: string): void; onAction(id: string, action: string): void }
export interface Banner {
  id: string;
  kind: 'offline' | 'source-unavailable' | 'truncated' | 'clamped' | 'evicted' | 'info';
  severity: 'error' | 'warning' | 'info';
  text: string;                             // already composed, e.g. "Requested 5,000, limited to 2,000"
  actions?: Array<{ id: string; label: string }>;     // e.g. 'retry' (offline), 'undo', 'reset-filters'
  dismissible: boolean;
}
export interface LiveAnnouncerProps { announcements: readonly { id: string; text: string; politeness: 'polite' | 'assertive' }[] }
export interface StatusBarProps { shown: number; loaded: number; storeTotal?: number; truncatedAnchors: number; lod: LodLevel; renderer: string }
export interface ErrorDetailsProps { error: UiError; onRetry?(): void; onAction?(action: 'reload' | 'copy' | 'smaller-window'): void }

// ---------- NodeTableView ----------
export interface NodeTableViewProps {
  rows: readonly WireNode[];                // all visible nodes
  selectedId: NodeId | null;
  styleBook: StyleBook;
  sortBy: 'label' | 'kind' | 'degree' | 'importance';
  sortDir: 'asc' | 'desc';
  onSort(by: NodeTableViewProps['sortBy']): void;
  onSelect(id: NodeId): void;
  onExpand(id: NodeId): void;
  /** Browse beyond the window: listNodes keyset pages for one kind. */
  browse?: { kind: string; hasMore: boolean; loading: boolean; onLoadMore(): void };
}

// ---------- shared ----------
export interface CameraState { x: number; y: number; ratio: number; angle: number }   // sigma semantics; ratio<1 = zoomed in
export type LodLevel = 0 | 1 | 2 | 3;      // see UI-SPEC-states.md §3
export interface UiError {
  code: ErrorCode | 'E_NETWORK' | 'E_ABORTED' | 'E_SCHEMA_MISMATCH';
  message: string;
  retryable: boolean;
  status?: number;                          // canonical HTTP status
  sourceId?: SourceId;
  operationId?: string;
  hint?: string;                            // DomainErrorDetails.hint
}
/**
 * Normalisation (src/api/errors.ts): non-2xx body = ApiErrorBody { code, message, details? }.
 *   details present  -> code = details.domainCode, retryable = details.retryable, sourceId, hint from details.
 *   details absent   -> framework-level failure (e.g. malformed query): code = 'E_BAD_REQUEST' for 400,
 *                       'E_FORBIDDEN_HOST' 403, 'E_NOT_FOUND' 404, 'E_METHOD_NOT_ALLOWED' 405, else 'E_INTERNAL'; retryable=false.
 *   no HTTP response -> 'E_NETWORK' (retryable); AbortError -> 'E_ABORTED'; body fails shape check -> 'E_SCHEMA_MISMATCH'.
 * There is no message-prefix parsing.
 */
export interface StyleBook {
  node(kind: string): { colorSlot: number; shape: NodeShape; sizeBy: NonNullable<StyleHint['sizeBy']> };
  rel(rel: string): { colorSlot: number; dashed: boolean };
  hullSlot(communityId: NodeId): number;
}
export type NodeShape = 'circle' | 'square' | 'diamond' | 'triangle';
```

## 3. RendererAdapter (the only module that imports sigma/cytoscape)

The adapter is dumb: it draws resolved visuals and emits events. Selection logic, LOD decisions, layout and
data live outside it. Either library implements it; a `MockRendererAdapter` (records calls, emits scripted
events, no WebGL) is part of G-8 and is what every vitest suite uses.

```ts
export interface RenderNode {
  id: NodeId; x: number; y: number;
  size: number;                    // px radius, resolved by styleBook + importance/memberCount
  colorSlot: number; shape: NodeShape;
  label: string | null;            // null = LOD says hide (adapter never decides)
  meta: boolean;                   // ring + count badge
  state: 'default' | 'selected' | 'neighbor' | 'dimmed' | 'match' | 'focused';
  expired: boolean;                // WireNode.validTo is in the past: drawn at alpha 0.45 with a hollow centre
  pinned: boolean;
}
export interface RenderEdge {
  id: EdgeId; source: NodeId; target: NodeId;
  colorSlot: number; width: number; dashed: boolean;
  arrow: boolean; hidden: boolean; dimmed: boolean;
}
export interface RenderHull { id: NodeId; label: string; slot: number; memberIds: NodeId[] }
export interface GraphDelta {
  addNodes?: RenderNode[]; updateNodes?: Array<Partial<RenderNode> & { id: NodeId }>; removeNodes?: NodeId[];
  addEdges?: RenderEdge[]; updateEdges?: Array<Partial<RenderEdge> & { id: EdgeId }>; removeEdges?: EdgeId[];
}
export interface RendererCapabilities {
  id: 'sigma' | 'cytoscape' | 'mock';
  maxComfortableNodes: number;     // informs LOD soft cap
  edgeDash: boolean; hulls: boolean; nodeShapes: readonly NodeShape[]; webgl2Required: boolean;
}
/**
 * Pointer hit-testing (CPU, not sigma's WebGL picking buffer: measured GPU-picking hit rate for small nodes is 1-33% at
 * dpr 1). `MIN_HIT_RADIUS_PX = 6` (UI-SPEC §7). Pure, exported for unit tests:
 *   hitTest(points: readonly HitPoint[], px, py, radius = MIN_HIT_RADIUS_PX): NodeId | null
 *   HitPoint = { id, x, y, drawnRadius, zIndex, order, meta }  (screen css px)
 * hitRadius(p) = max(p.drawnRadius, radius); a point is a candidate when dist <= hitRadius(p). The winner has the minimum
 * dist / hitRadius; ties break in this order: higher zIndex, then a meta-node over a regular node, then higher draw order,
 * then smaller id. Draw order is unique per node, so a meta rule placed after it could never decide anything; meta never
 * overrides an explicit zIndex. Drawing still uses the min radius 2 at LOD 0.
 * `pickNode` queries a uniform-grid spatial index over the screen-projected visible nodes, rebuilt on camera change
 * (the existing 100 ms throttle) and whenever the node set or positions change. Hover never triggers a React render.
 * `nearestInDirection` stays the accessibility path and does not replace pointer hit-testing.
 */
export interface RendererEvents {
  onNodeClick(id: NodeId, e: { shift: boolean; meta: boolean }): void;
  onNodeDoubleClick(id: NodeId): void;
  /** Fired from `pickNode`, never from sigma's WebGL picking buffer; bypasses React (AC-UI7). */
  onNodeHover(id: NodeId | null, clientX: number, clientY: number): void;
  onNodeDragEnd(id: NodeId, pos: { x: number; y: number }): void;
  onStageClick(): void;
  onCameraChange(c: CameraState): void;
  onContextLost(): void;
}
export interface RendererAdapter {
  readonly capabilities: RendererCapabilities;
  /** Throws UiError{code:'E_INTERNAL'} message 'WEBGL2_UNAVAILABLE' if the context cannot be created. */
  mount(el: HTMLElement, events: RendererEvents, theme: ThemeTokens): void;
  destroy(): void;                                   // idempotent; frees GL context
  apply(delta: GraphDelta): void;                    // batched; one repaint
  setTheme(t: ThemeTokens): void;
  setHulls(h: readonly RenderHull[]): void;
  setCamera(c: Partial<CameraState>, opts: { animate: boolean; durationMs?: number }): void;
  getCamera(): CameraState;
  fitTo(ids: readonly NodeId[] | 'all', opts: { animate: boolean }): void;
  graphToClient(p: { x: number; y: number }): { x: number; y: number };
  nodePositions(): ReadonlyMap<NodeId, { x: number; y: number }>;
  setPositions(p: ReadonlyMap<NodeId, { x: number; y: number }>): void;
  nearestInDirection(from: NodeId, dir: 'up' | 'down' | 'left' | 'right'): NodeId | null; // keyboard nav
  /** Single source of truth for pointer targets: feeds hover, click, double-click, drag-start and context menu. */
  pickNode(x: number, y: number): NodeId | null;     // x, y in css px relative to the canvas element
  screenshot?(): Promise<Blob>;                      // optional
}
export interface ThemeTokens { bg: string; text: string; edge: string; focus: string; palette: readonly string[] }
```

### LayoutEngine (separate from the renderer; both adapters share it)

The **interface**, a `NoopLayoutEngine` and the `XY` type live in `src/state/layout-engine.ts` (G-6). The store
holds an injected `layoutEngine` (default `NoopLayoutEngine` until G-8 provides the worker implementation in
`src/canvas/layout/**`). G-10's reconcile code and its tests depend only on the interface: AC-G51 injects a spy
implementing it, so G-10 does not depend on G-8.

```ts
export interface LayoutEngine {
  /** Place only `incoming`; every id in `pinned` has displacement 0. Resolves with positions for incoming. */
  place(req: { incoming: readonly WireNode[]; edges: readonly WireEdge[]; pinned: ReadonlyMap<NodeId, XY>;
               anchor?: XY; signal: AbortSignal; budgetMs: number; animate: boolean }): Promise<ReadonlyMap<NodeId, XY>>;
  /** Full relayout. Only user-triggered ("Re-layout") or first paint; spy target for AC-G51. */
  layoutAll(req: { nodes: readonly WireNode[]; edges: readonly WireEdge[]; signal: AbortSignal }): Promise<ReadonlyMap<NodeId, XY>>;
}
type XY = { x: number; y: number };
```
Default implementation: `graphology-layout-forceatlas2/worker` (supervisor in a Web Worker), with incoming nodes
seeded by `seedAround(anchor, n, seed=hash(id))` (deterministic ring/spiral) and existing nodes `fixed`.
Server-provided `WireNode.x/y` are used as seeds when present. The pure functions `seedAround` and
`mergePositions(existing, incoming)` live in `src/canvas/layout/merge.ts` and are the unit under AC-UI4.

## 4. Data-fetching hooks (1:1 with generated client operations)

All calls go through the single `openapi-fetch` factory in `src/api/client.ts`, created with the same-origin base
URL `/api` (the service's public mount; no host, no port, no auth). No code builds a URL or an operation name:
every hook calls `client.GET(OPS.<fn>, { params: { query: ... } })` where `OPS` is the typed map in `src/api/ops.ts`
(API-CONTRACT B0a):

```ts
export const OPS = { listSources: '<paths key>', /* ... all 9 ... */ } as const satisfies Record<GraphApiFn, keyof paths>;
```

The literal keys come from the generated `schema.d.ts` (G-1b records the exact `operationId`/path strings in
`SPIKE-apigen.md`; this spec deliberately does not assume them, so a rename fails `typecheck`, not runtime).
The client sets `querySerializer: { array: { style: 'form', explode: true } }` (repeated keys: `rels=a&rels=b`;
or the comma-joined fallback of AC-G78 if G-1b forces it) and a middleware that (1) unwraps success bodies from apigen's `{ result }` envelope, (2) turns every non-2xx into a
`UiError` (components spec §2 normalisation), (3) applies the retry policy. There is no auth header and no token
storage. Error bodies are `ApiErrorBody`, not wrapped in `{ result }`.

| Hook (src/api/hooks.ts, G-6) | Operation (`OPS` key) | Params (exact names) | Cache policy |
|---|---|---|---|
| `useSources(probeIds?)` | `listSources` | `probeIds` (optional `string[]`) | staleTime 5 s; **no** refetch-on-window-focus default (`refetchOnWindowFocus: false`); without `probeIds` it never opens a store; with `probeIds=[sourceId]` the server gives that source a cheap watermark probe (used by the focus-refetch rule, states §6) |
| `useSchema(sourceId)` | `getSchema` | `sourceId` | key includes source `watermark`; staleTime 60 s |
| `useOverviewPages(sourceId, {kinds?, limit=200})` | `getOverview` | `sourceId, kinds, limit, cursor` | infinite query (cursor = `GraphWindow.next`); merged to store as root `overview`; `kinds` sent only when a kind is hidden AND the source reports no communities (it is ignored by the server otherwise) |
| `fetchNeighbourhood(sourceId, nodeId, o: ExpandOptions & {cursor?})` (imperative via `queryClient.fetchQuery`) | `getNeighbourhood` | `sourceId, nodeId, depth, direction, rels, kinds, maxNodes, maxPerNode, cursor` | gcTime 0 (result lives in the store); abort on supersede |
| `fetchCommunityMembers(sourceId, nodeId, cursor?)` (imperative) | `getCommunityMembers` | `sourceId, nodeId, limit=200, cursor` | same; response also carries `externalEdges` |
| `fetchEdgesBetween(sourceId, fromIds, toIds, rels?)` (imperative, chunked) | `getEdgesBetween` | `sourceId, fromIds, toIds, rels` | gcTime 0; each side <= `MAX_IDS_PER_EDGE_QUERY` (200): the hook splits larger sets into chunks (cross product of chunks, max 3 in flight); result `EdgeSet.truncated` is merged as a "some edges not shown" flag |
| `useNode(sourceId, nodeId)` | `getNode` | `sourceId, nodeId` | staleTime Infinity, invalidated by Refresh and by a watermark-changed focus refetch (states §6) |
| `useNodeList(sourceId, kind)` | `listNodes` | `sourceId, kind, limit=100, cursor` | infinite; table "browse" mode only |
| `useSearch(sourceId, q, kinds)` | `searchNodes` | `sourceId, q, kinds, limit=20, cursor` | enabled iff `q.trim().length >= 2` and `capabilities.search`; staleTime 30 s; keepPreviousData |

Exactly **nine** operations (matching API-CONTRACT B0: `listSources`, `getSchema`, `getOverview`, `getNode`,
`getNeighbourhood`, `getCommunityMembers`, `getEdgesBetween`, `listNodes`, `searchNodes`); a test enumerates
`Object.keys(OPS)` against the B0 list (AC-UI36). `SourceCapabilities` has three flags (`search`, `communities`,
`temporal`); there is no property filter and the UI renders none. There is no authentication, no token, no WebSocket and no push
channel (owner decision 2026-10-22); the only browser-to-server traffic is these nine `GET` operations under `/api`.
Freshness is request/response only: the Refresh control and the focus-refetch rule (states §6).

## 5. URL state

Single module `src/state/url.ts` (pure `parseUrl(search): UrlState`, `serializeUrl(state): string`) plus
`UrlStateBridge`. No router library (one route, query-string state only; `nuqs` rejected: framework adapters
we do not need).

| Param | Meaning | Default (omitted) | History |
|---|---|---|---|
| `s` | active sourceId | first `ready`/`idle` source | push |
| `n` | selected node id | none | push |
| `q` | search text | empty | replace |
| `hk` / `hr` | hidden kinds / rels, comma-separated, percent-encoded | none | replace |
| `x` | expanded community ids (max 20, then oldest dropped with a banner) | none | replace |
| `f` | neighbourhood roots (`id:depth:dir`, max 10) | none | replace |
| `v` | `graph` or `table` | `graph` | replace |
| `cam` | `x,y,ratio` (3 decimals) | fit-all | replace, throttled 500 ms |

Rules: unknown params preserved; invalid values dropped with no error; `serialize(parse(u)) === normalize(u)`
(idempotent, AC-UI22). On load, state is applied in order: source -> overview -> `x` expansions -> `f` roots ->
selection -> camera; any id that returns `E_NOT_FOUND` is dropped from the URL and announced.
Theme (`light|dark|system`) is stored in `localStorage`, not the URL.
