# Graph Explorer — UI Spec: Client State, LOD, States, Interactions

Part of [`UI-SPEC.md`](./UI-SPEC.md). Types from `@adhd/sox-graph-source/wire`; component props in
[`UI-SPEC-components.md`](./UI-SPEC-components.md).

## 1. Client-state model

Two layers. **Server cache** = TanStack Query (dedupe, abort, retry, per-query status) for `listSources`,
`getSchema`, `getNode`, `searchNodes`, `listNodes`. **Graph store** = one Zustand store (`src/state/store.ts`)
holding the merged, windowed graph; window responses are pushed into it by `mergeWindow` and are not kept in the
query cache (gcTime 0) so there is a single copy.

```ts
export interface GraphStoreState {
  // ---- source ----
  activeSourceId: SourceId | null;
  seqCounter: number;                         // monotonically increasing request seq (client-assigned)
  // ---- merged graph (the only copy of window data) ----
  nodes: Record<NodeId, StoredNode>;          // StoredNode = WireNode & { seq: number; owners: RootKey[]; lastTouched: number }
  edges: Record<EdgeId, StoredEdge>;          // WireEdge & { seq: number; owners: RootKey[] }
  stubs: Record<string /* anchor|direction */, FrontierStub & { seq: number; root: RootKey }>;
  roots: Record<RootKey, RootRecord>;         // what was asked, to allow refetch + reconcile
  expansions: Record<NodeId /* community */, { memberIds: NodeId[]; next?: Cursor; hidMeta: NodeId; seq: number }>;
  windowMeta: { truncated: boolean; clamped?: { requestedMaxNodes: number; appliedMaxNodes: number }; watermark: string | null };
  // ---- selection ----
  selectedId: NodeId | null; hoveredId: NodeId | null; keyboardFocusId: NodeId | null;
  pinned: Record<NodeId, { x: number; y: number }>;
  // ---- filters ----
  hiddenKinds: string[]; hiddenRels: string[];       // arrays (serialisable); selectors build Sets
  // ---- view ----
  view: 'graph' | 'table'; inspectorOpen: boolean; railOpen: boolean;
  camera: CameraState; lod: LodLevel;
  // ---- live ----
  live: { state: LiveState; staleSince?: number; staleRoots: number; lastWatermark: string | null; retryAttempt: number };
  // ---- errors surfaced to banners ----
  errors: Record<string /* scope */, UiError>;       // 'sources'|'overview'|'root:<key>'|'socket'
}
export type RootKey = string;   // `overview` | `nbr:${nodeId}:${depth}:${dir}:${rels}:${kinds}` | `mem:${communityId}`
export interface RootRecord {
  key: RootKey; kind: 'overview' | 'neighbourhood' | 'members';
  params: Record<string, unknown>; next?: Cursor; seq: number; lastUsed: number;
}
```

Actions (all pure reducers except `*Async`, which call the client): `setSource`, `mergeWindow(win, root, seq)`,
`reconcileRoot(key, win, seq)`, `expandCommunity(id)`, `collapseCommunity(id)`, `expandNeighbourhood(id, opts)`,
`pageStub(stub)`, `select`, `hover`, `focus`, `pin`, `toggleKind`, `toggleRel`, `resetFilters`,
`setCamera`, `setView`, `setLive`, `evictLru`.

### Selectors (memoised, `src/state/selectors.ts`)

| Selector | Returns | Notes |
|---|---|---|
| `selectVisibleGraph` | `{nodes: WireNode[]; edges: WireEdge[]; stubs: FrontierStub[]}` | drops collapsed-away meta-nodes' counterparts, filtered kinds/rels, edges with a hidden endpoint, stubs whose anchor is hidden |
| `selectVisibleCounts` | `{shown, loaded, filteredOut, storeTotal}` | `storeTotal` from `getSchema.nodeCount` |
| `selectKindCounts` / `selectRelCounts` | `Record<string, number>` | for FilterPanel/Legend |
| `selectNeighborIds(id)` | `Set<NodeId>` | focus+context dimming |
| `selectExpandedCommunities` | `NodeId[]` | for URL + CommunityOverview |
| `selectCanExpand(id)` | `{can: boolean; reason?: 'cap'\|'unsupported'\|'leaf'}` | leaf = `degree === 0` or no stub and degree <= shown neighbours |
| `selectLod` | `LodLevel` | `lodFor(camera.ratio, visibleCount)` |
| `selectHulls` | `RenderHull[]` | one per expanded community with >= 3 members |
| `selectTruncationNotice` | `{truncated, clamped?, hiddenAnchors}` | |

### mergeWindow semantics (G-6, AC-UI38)

* Every request is assigned `seq = ++seqCounter` at **issue** time. A merge applies field-wise last-writer-wins
  by `seq`, so arrival order never matters. Merging the same `(win, seq)` twice is a no-op (deep-equal state).
* Nodes/edges: union by id; `owners` adds the root key. Positions are not in the store (see canvas PositionBook).
* Stubs: keyed `anchor|direction`; a window replaces the stub set **for the anchors it contains** (a returned
  anchor with no stub clears its stub). `FrontierStub.next` is passed back as `cursor` to `getNeighbourhood`
  with the same `nodeId=anchor` and params.
* `expandCommunity(id)`: fetch `getCommunityMembers` (limit 200, paged by `next`); on first page mark the meta-node
  hidden (kept in store as `hidMeta`), insert members, drop aggregated edges incident to the meta-node (they are
  retained in `edges` under `hidden` and restored on collapse). Collapse removes members that have no other
  owner/expansion and are not selected/pinned, and restores the meta-node at its saved position.
* Visible-cap guard (limits in UI-SPEC §7): before an expansion would exceed `VISIBLE_SOFT_CAP`, the least
  recently touched expansion is auto-collapsed (`evictLru`) and announced with an Undo; above `VISIBLE_HARD_CAP`
  the expansion is refused with a banner.
* `reconcileRoot(key, win, seq)` (live refetch): merge, then remove nodes owned **only** by `key` that are absent
  from `win`. A removed node that is selected stays selected as a "removed from source" ghost (inspector banner)
  until the user navigates away.

### Camera and positions

`PositionBook` (`src/canvas/positions.ts`, a plain `Map`, **not** React state) is the source of positions and
survives merges. `camera` in the store is a throttled mirror (100 ms) used for LOD and URL only. The store never
triggers a re-render of `GraphCanvas` for camera or hover changes: `GraphCanvas` subscribes to
`selectVisibleGraph` and `selection` only; hover goes renderer -> tooltip component directly (AC-UI7).

## 2. Request orchestration

* Switching source: abort every in-flight request (shared `AbortController` per source epoch), clear graph
  state, reset filters, fetch `getSchema` + first `getOverview` page in parallel; results tagged with the old
  epoch are discarded (AC-UI43).
* First paint: `getOverview(limit=200)`; if `capabilities.communities` is false the same call returns the top
  nodes by importance with `truncated:true` and the UI labels the view "Top nodes" instead of "Communities".
* Search pick: `getNeighbourhood(nodeId, depth=1, direction='both', maxNodes=DEFAULT_MAX_NODES)`; if the hit is
  a meta-node use `getCommunityMembers`.
* Concurrency: at most 3 window requests in flight; a newer request for the same `RootKey` aborts the older one.
* Server filters: FilterPanel toggles are applied instantly client-side (hidden via reducer) **and**, when
  `applyToServer` is on (default), sent as `kinds` (visible kinds, only if some kind is hidden) and `rels`
  (visible rels, only if some rel is hidden) on subsequent `getNeighbourhood` calls. Existing roots are not
  refetched on a filter change; a "Refresh with filters" button in the panel re-runs them.

## 3. LOD (level of detail)

`lodFor(ratio, visibleNodes)` is a pure function (table-tested, AC-UI9). `ratio` is the sigma camera ratio
(smaller = closer). Z = 1/ratio.

| Level | Condition | Nodes | Edges | Labels |
|---|---|---|---|---|
| 0 Overview | `Z < 0.5` or `visibleNodes > 1500` | dots (min radius 2), meta-nodes keep count badge | only edges incident to selection/hover; `hideEdgesOnMove` | selection + hover + top `LABEL_BUDGET_L0 = 12` by degree |
| 1 Cluster | `0.5 <= Z < 1.5` | full size | all edges at alpha 0.35, aggregated edges by weight | top `LABEL_BUDGET_L1 = 40` by degree/importance + selection neighbours |
| 2 Detail | `1.5 <= Z < 4` | full size, shapes | all edges, arrowheads if edges < 500 | top `LABEL_BUDGET_L2 = 80` |
| 3 Focus | `Z >= 4` | full | all, arrowheads, rel names on hover | all labels in viewport up to `LABEL_BUDGET_L3 = 150` |

Label budget is the config constant of AC-UI6: **at no zoom level are more than 150 labels drawn**; selected,
hovered and keyboard-focused nodes are always labelled and count toward the budget. Labels are chosen in the
`labelReducer` (pure): rank by `(selected, hovered, focused, match, degree desc, id asc)`; collision culling is
left to the renderer.

## 4. Component states

Legend: L loading, E empty, X error, T truncated/windowed, D disconnected/live.

| Component | L | E | X | T | D |
|---|---|---|---|---|---|
| SourcePicker | skeleton button, `aria-busy` | "No graph sources configured" + docs link | inline error row with `code`, `message`, Retry (retryable only) | n/a | per-source badge: `ready` (green dot + text), `idle` (hollow dot + "idle - opens on use"), `unavailable` (warning icon + `code`) |
| GraphCanvas | centered spinner + "Loading overview"; canvas not mounted until first window | "This source has no nodes" (nodeCount 0) or "Everything is filtered out - Reset filters" | full-area error card for overview failure: structured details (below) + Retry; renderer failure: message + "Switch to table view" | banner "Showing N of M nodes" + per-anchor "+N more" stubs; clamp banner "Requested X, limited to Y" | stale ribbon on canvas edge, graph stays interactive |
| SearchBox | spinner in input after debounce | "No matches for 'q'" (live region) | inline error under input with code + Retry | "Showing first 20 - refine your search" when `next` present | disabled with tooltip when offline and request fails |
| NodeInspector | skeleton from `preview` (label/kind shown immediately) | "Select a node" placeholder | error card with code/message/Retry; `E_NOT_FOUND` -> "This node no longer exists" and clears selection | `contentTruncated` -> "Content truncated at 64 KiB" | read-only snapshot with "may be out of date" tag |
| NeighborhoodExpander | button spinner, `aria-busy` | disabled "No more neighbours" when leaf | inline error with code; `E_SOURCE_TIMEOUT` offers "Retry with fewer nodes" (maxNodes halved, min 50) | shows `hiddenCount` per stub and per-rel counts | disabled while offline |
| FilterPanel | skeleton rows | "No kinds reported" | error row + Retry (schema) | n/a | n/a |
| CommunityOverview | skeleton rows | hidden if unsupported; "No communities" | error row | "Load more (N of total)" | n/a |
| Legend | skeleton | hidden | falls back to client-derived palette from kinds present | n/a | n/a |
| LiveStatus | "Connecting..." | n/a | "Unauthorized - enter token" / "Live updates unavailable" | n/a | "Reconnecting in 4 s (attempt 3)" with "Retry now"; "Manual refresh only" when watermark null |
| NodeTableView | skeleton rows | "No nodes in view" | error row | footer "Showing loaded N nodes. Browse all of kind X" | n/a |

### Structured error presentation

Every `UiError` renders through one `<ErrorDetails error retry>` component: headline by code, then
`code` (monospace), `message`, `sourceId`, canonical `status`, and `retryable`. Behaviour by code:

| Code | Headline | Action |
|---|---|---|
| `E_BAD_REQUEST` | "The request was rejected" | none (bug) - "Copy details" |
| `E_NOT_FOUND` | "Not found" | source: refresh sources; node: drop from selection/URL |
| `E_UNAUTHORIZED` | "Access token required" | opens `TokenGate` dialog; token kept in `sessionStorage`, sent as Bearer by the client middleware and as WS subprotocol |
| `E_FORBIDDEN_HOST` | "This host name is not allowed" | none; page-level blocking error (misconfiguration) |
| `E_METHOD_NOT_ALLOWED` | "Unexpected method" | none (bug) |
| `E_SOURCE_UNAVAILABLE` | "Source cannot be opened right now" | auto-retry w/ backoff then manual Retry |
| `E_SOURCE_BUSY` | "Source is busy" | auto-retry w/ backoff, manual Retry |
| `E_SOURCE_TIMEOUT` | "The query took too long" | Retry with smaller window |
| `E_UNSUPPORTED` | "Not supported by this source" | hides the affordance for the session |
| `E_INTERNAL` | "Server error" | manual Retry |
| `E_NETWORK` (client) | "Cannot reach the server" | auto-retry, switches LiveStatus to offline |
| `E_ABORTED` (client) | not shown | ignored |
| `E_SCHEMA_MISMATCH` (client) | "Server and app versions differ" | Reload |

Retry policy (AC-UI40): only `retryable` codes and `E_NETWORK`; delays 500 ms * 2^n, cap 8 s, max 3 attempts, with
jitter; user-initiated Retry resets the count.

## 5. Interactions

| Gesture | Target | Result |
|---|---|---|
| Click | node | select (updates `n`), opens inspector, highlights neighbours, dims others to alpha 0.15 |
| Click | stage | clear selection |
| Shift/Cmd-click | node | add to focus set (v1: pins the node, no multi-select) |
| Double-click | meta-node | `expandCommunity` |
| Double-click | regular node | `expandNeighbourhood` with defaults (depth 1, both) |
| Click | "+N more" stub | `pageStub` -> `getNeighbourhood(cursor=stub.next)` |
| Hover | node | tooltip (label, kind, degree) after 120 ms; no React re-render of the canvas tree |
| Drag | node | moves and pins it; `onDragEnd` stores the pin; "Unpin" in inspector |
| Wheel / pinch / drag stage | stage | zoom / pan; camera mirrored to store at 100 ms |
| Right-click / long-press | node | context menu: Expand, Collapse, Pin/Unpin, Copy id, Open in table |
| Click | row in CommunityOverview | focus meta-node; chevron toggles expansion |
| Esc | anywhere | closes tooltip/menu, then clears selection, then closes inspector |

### Keyboard

| Key | Context | Action |
|---|---|---|
| `/` | global | focus SearchBox (not when typing in an input) |
| `Tab` / `Shift+Tab` | global | header -> rail -> canvas -> inspector landmarks |
| Arrow keys | canvas focused | move keyboard focus to `nearestInDirection` |
| `n` / `p` | canvas | next / previous neighbour of the selected node (degree order) |
| `Enter` / `Space` | canvas on focused node | select; on a meta-node: expand |
| `e` / `x` | canvas on focused node | expand / collapse |
| `+` `-` `0` | canvas | zoom in / out / fit |
| `Shift+Arrows` | canvas | pan |
| `t` | global | toggle graph / table view |
| `?` | global | shortcut help dialog |
| Arrows / `Home` / `End` / `Enter` / `Esc` | SearchBox list | combobox pattern (aria-activedescendant) |
| Arrows / `PageUp` / `PageDown` / `Enter` / `e` | NodeTableView | grid navigation, Enter selects, `e` expands |

Search focus rule: `/` focuses the input and selects its text; `Esc` in the input clears it, a second `Esc`
returns focus to the canvas (or table).

## 6. Live updates (G-10)

* `src/live/socket.ts`: opens `WS /api/v1/events` (token via `Sec-WebSocket-Protocol`), sends
  `subscribe{sourceId}` for the active source after `hello`, `unsubscribe` on switch, `ping` every 25 s.
* Reconnect: delays 1 s, 2 s, 4 s ... capped 30 s with jitter; on reopen resubscribe, then refetch roots.
* `source-changed{watermark}`: if equal to `windowMeta.watermark` ignore; else schedule a refetch of roots in
  priority order (overview, selected node's root, then up to 10 most recently used) with concurrency 2,
  debounced 500 ms; roots beyond the limit increment `staleRoots`. Refetch uses `reconcileRoot` and
  `LayoutEngine.place` only (never `layoutAll`) when new nodes < 10% of loaded; otherwise new nodes are still
  placed incrementally and a "Re-layout" button is offered.
* `source-health`: updates SourcePicker badges; `unavailable` for the active source shows the error card but
  keeps the last graph visible and dimmed.
* A polite `LiveAnnouncer` message ("Graph updated: 3 nodes added, 1 removed") at most once per 5 s.
* Sources with `watermark === null`: LiveStatus reads "Manual refresh only" with a Refresh button
  (refetches roots the same way).
