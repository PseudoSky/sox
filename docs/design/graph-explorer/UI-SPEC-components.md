# Graph Explorer — UI Spec: Components, Adapter, Hooks, URL State

Part of [`UI-SPEC.md`](./UI-SPEC.md). Wire types are imported from `@adhd/sox-graph-source/wire` (type-only) —
never redefined here. Directory ownership follows ITEMS.md write scopes:
`src/api/**`, `src/state/**`, `src/app/**` = G-6; `src/canvas/**` = G-8; `src/panels/**` = G-9; `src/live/**` = G-10.

```ts
import type {
  SourceInfo, GraphSchema, GraphWindow, NodeDetail, NodePage, SearchPage, SearchHit, WireNode, WireEdge,
  FrontierStub, KindInfo, RelInfo, StyleHint, NodeId, EdgeId, SourceId, Cursor, ErrorCode, SourceHealth,
  ServerEvent, ClientControl, PropValue,
} from '@adhd/sox-graph-source/wire';
```

## 1. Component tree

```
<GraphExplorerApp>                         src/app      (G-6)
 ├─ <UrlStateBridge/>                      src/app      (G-6)  URL <-> store, no DOM
 ├─ <QueryClientProvider>/<ThemeProvider>/<TokenGate>
 ├─ <AppHeader>
 │   ├─ <SourcePicker/>                    src/panels   (G-9)
 │   ├─ <SearchBox/>                       src/panels   (G-9)
 │   ├─ <ViewToggle/>  (graph | table)     src/panels   (G-9)
 │   ├─ <ThemeToggle/>                     src/panels   (G-9)
 │   └─ <LiveStatus/>                      src/live     (G-10)
 ├─ <BannerStack/>  (connection, truncation, clamp, stale) src/live + src/panels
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
 ├─ <StatusBar/>                           src/panels   (G-9)
 └─ <LiveAnnouncer/>  (aria-live)          src/live     (G-10)
```

## 2. Props interfaces

```ts
// ---------- shell ----------
export interface GraphExplorerAppProps {
  /** Same-origin base; default ''. Injected for tests (msw). */
  apiBase?: string;
  /** Test seam. Default: createSigmaAdapter (or cytoscape per G-0). */
  createRenderer?: () => RendererAdapter;
  /** Test seam. Default: browser WebSocket. */
  createSocket?: (url: string, protocols?: string[]) => LiveSocket;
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
  styleBook: StyleBook;
  onNavigate(id: NodeId): void;             // related[] links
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

// ---------- LiveStatus ----------
export type LiveState = 'connecting' | 'live' | 'reconnecting' | 'offline' | 'unsupported' | 'unauthorized';
export interface LiveStatusProps {
  state: LiveState;
  sourceWatermarkNull: boolean;             // no push for this source
  staleSince?: number;                      // epoch ms
  staleRoots: number;                       // expansions not refetched
  retryInMs?: number;
  refreshing: boolean;
  onRefresh(): void;
  onReconnectNow(): void;
}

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
  detailsFrom: 'details' | 'message-prefix' | 'transport';  // how the client recovered the domain code
}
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
export interface RendererEvents {
  onNodeClick(id: NodeId, e: { shift: boolean; meta: boolean }): void;
  onNodeDoubleClick(id: NodeId): void;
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
  screenshot?(): Promise<Blob>;                      // optional
}
export interface ThemeTokens { bg: string; text: string; edge: string; focus: string; palette: readonly string[] }
```

### LayoutEngine (separate from the renderer; both adapters share it)

```ts
export interface LayoutEngine {
  /** Place only `incoming`; every id in `pinned` has displacement 0. Resolves with positions for incoming. */
  place(req: { incoming: readonly WireNode[]; edges: readonly WireEdge[]; pinned: ReadonlyMap<NodeId, XY>;
               anchor?: XY; signal: AbortSignal; budgetMs: number; animate: boolean }): Promise<ReadonlyMap<NodeId, XY>>;
  /** Full relayout. Only user-triggered ("Re-layout") or first paint; spy target for AC-UI31. */
  layoutAll(req: { nodes: readonly WireNode[]; edges: readonly WireEdge[]; signal: AbortSignal }): Promise<ReadonlyMap<NodeId, XY>>;
}
type XY = { x: number; y: number };
```
Default implementation: `graphology-layout-forceatlas2/worker` (supervisor in a Web Worker), with incoming nodes
seeded by `seedAround(anchor, n, seed=hash(id))` (deterministic ring/spiral) and existing nodes `fixed`.
Server-provided `WireNode.x/y` are used as seeds when present. The pure functions `seedAround` and
`mergePositions(existing, incoming)` live in `src/canvas/layout/merge.ts` and are the unit under AC-UI4.

## 4. Data-fetching hooks (1:1 with generated client operations)

All calls go through `api.GET(path, ...)` from the single `openapi-fetch` factory in `src/api/client.ts`; the
factory unwraps apigen's `{result}` envelope and normalises errors to `UiError`. Path = `/api/v1/graph/<operationId>`.
Array params (`rels`, `kinds`) use the serializer `form`/explode:true (`rels=a&rels=b`); the exact style is
confirmed by G-1b (Contract gaps C-9). Retry/backoff and abort are in the factory middleware, not in hooks.

| Hook (src/api/hooks.ts, G-6) | operationId | Params (exact names) | Cache policy |
|---|---|---|---|
| `useSources()` | `listSources` | none | staleTime 5 s; refetch on window focus; never opens a store |
| `useSchema(sourceId)` | `getSchema` | `sourceId` | key includes source `watermark`; staleTime 60 s |
| `useOverviewPages(sourceId, limit=200)` | `getOverview` | `sourceId, limit, cursor` | infinite query (cursor = `GraphWindow.next`); merged to store as root `{kind:'overview'}` |
| `fetchNeighbourhood(sourceId, nodeId, o: ExpandOptions & {cursor?})` (imperative via `queryClient.fetchQuery`) | `getNeighbourhood` | `sourceId, nodeId, depth, direction, rels, kinds, maxNodes, maxPerNode, cursor` | gcTime 0 (result lives in the store); abort on supersede |
| `fetchCommunityMembers(sourceId, nodeId, cursor?)` (imperative) | `getCommunityMembers` | `sourceId, nodeId, limit=200, cursor` | same |
| `useNode(sourceId, nodeId)` | `getNode` | `sourceId, nodeId` | staleTime Infinity, invalidated by `source-changed` for the selected node |
| `useNodeList(sourceId, kind)` | `listNodes` | `sourceId, kind, limit=100, cursor` | infinite; table "browse" mode only |
| `useSearch(sourceId, q, kinds)` | `searchNodes` | `sourceId, q, kinds, limit=20, cursor` | enabled iff `q.trim().length >= 2` and `capabilities.search`; staleTime 30 s; keepPreviousData |

Exactly eight operations (matching API-CONTRACT B0); a test enumerates `Object.keys(ops)` against the B0 list
(AC-UI36). WebSocket `/api/v1/events` is not an apigen operation and is owned by `src/live/socket.ts`.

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
