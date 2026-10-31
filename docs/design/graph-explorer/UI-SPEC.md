# Graph Explorer — UI Spec (React)

**Status:** Proposed (spec only; no code), 2026-10-22; amended for the contract gap resolutions (ARCHITECTURE §6a)
and the owner decisions of 2026-10-22 (§6b, AC-UIH6): nine operations under the same-origin `/api` mount, typed path
keys, `communityId`/`validTo`/edge `props`, `details.domainCode` errors, no authentication and no WebSocket
(Refresh control + focus refetch instead), status components in G-9. Author: ui-designer. Plan branch `plan/graph-ui`.
**Inputs:** [`ARCHITECTURE.md`](./ARCHITECTURE.md), [`API-CONTRACT.md`](./API-CONTRACT.md), [`ITEMS.md`](./ITEMS.md).
**Split files:** [`UI-SPEC-components.md`](./UI-SPEC-components.md) (component tree, props, `RendererAdapter`,
`LayoutEngine`, hooks, URL state) · [`UI-SPEC-states.md`](./UI-SPEC-states.md) (store, selectors, merge, LOD,
per-component states, interactions, keyboard, refresh/refocus). This file holds scope, libraries, layout, visual
language, accessibility, budgets, tests, acceptance criteria, handoff ACs and contract gaps.

## 1. Scope and principles

A read-only explorer over any registered `GraphSource` (memory, backlog, code graphs). Stores are ~12k nodes and
1k+ communities; the server window-caps every response and the client lays out. Principles:

1. **Overview first, expand on demand.** First paint is the community overview; nothing loads the whole graph.
2. **One data path.** Every request goes through the generated `openapi-fetch` client (`src/api/client.ts`);
   components never call `fetch`. Hooks call `client.GET(OPS.<fn>)` through the typed `OPS` map (`src/api/ops.ts`),
   one hook per each of the **nine** operations (components spec §4); no code writes a URL or an operation name.
3. **Renderer is replaceable.** Sigma.js v4 + graphology + `@react-sigma/core` is the default; Cytoscape.js + fcose
   is the fallback chosen by G-0. Only `src/canvas/adapter/*` imports either library (`RendererAdapter`).
4. **Canvas is supplementary, the table is equivalent.** Every capability reachable on the canvas is reachable in
   `NodeTableView` with a keyboard and a screen reader.
5. **Never lie about what is shown.** Truncation, clamping, hidden-by-filter and stale data are always visible.

## 2. Third-party libraries (beyond the renderer choice)

Existence, version and licence confirmed 2026-10-21 with `npm view <pkg> version license` (all exited 0). Versions
below are the `latest` at that time and are exact-pin candidates; G-6 pins exactly and G-0 may revise the renderer rows.

| Role | Package | Version | License | Why |
|---|---|---|---|---|
| Renderer (default) | `sigma` | 4.0.3 | MIT | WebGL2 renderer, fixed by architect |
| React binding | `@react-sigma/core` | 6.0.0 | MIT | peers: react ^18 \|\| ^19, sigma ^4, graphology ^0.26 |
| Graph model | `graphology` | 0.26.0 | MIT | in-renderer graph structure |
| Types | `graphology-types` | 0.24.8 | MIT | |
| Layout | `graphology-layout-forceatlas2` | 0.10.1 | MIT | worker supervisor, incremental with `fixed` nodes |
| Layout helpers | `graphology-layout` | 0.6.1 | MIT | circular/random seeds |
| Overlap removal | `graphology-layout-noverlap` | 0.4.2 | MIT | optional post-pass for small windows |
| Layout (React wrapper) | `@react-sigma/layout-forceatlas2` | 6.0.0 | MIT | evaluated; adapter calls the worker directly to keep the pinned-node contract |
| Communities / metrics | `graphology-communities-louvain` | 2.0.2 | MIT | only for sources without server communities and a client-side "colour by cluster" toggle on <= 2k nodes |
| Metrics | `graphology-metrics` | 2.4.2 | MIT | degree/centrality for label ranking in windows lacking `degree` |
| Utils | `graphology-utils` | 2.5.2 | MIT | |
| Fallback renderer | `cytoscape` | 3.34.4 | MIT | fallback per ARCHITECTURE D8 |
| Fallback layout | `cytoscape-fcose` | 2.2.0 | MIT | |
| Fallback React | `react-cytoscapejs` | 2.0.0 | MIT | thin wrapper (adapter may mount cytoscape directly) |
| Hulls | `d3-polygon` | 3.0.1 | ISC | `polygonHull`, `polygonCentroid` for community hulls |
| Server state | `@tanstack/react-query` | 5.104.5 | MIT | dedupe, abort, retry, status |
| Client state | `zustand` | 5.0.15 | MIT | graph store with selector subscriptions |
| Table virtualisation | `@tanstack/react-virtual` | 3.14.21 | MIT | `NodeTableView` rows |
| API client | `openapi-fetch` | 0.17.0 | MIT | runtime of the typed client |
| API types | `openapi-typescript` | 7.13.0 | MIT | generates `schema.d.ts` (G-6 `generate`) |
| UI primitives | `@radix-ui/react-dialog` 1.3.1, `-popover` 1.3.1, `-tooltip` 1.4.1, `-tabs` 1.2.1, `-select` 2.4.1, `-switch` 1.4.1, `-checkbox` 1.4.1, `-toggle-group` 1.2.1, `-scroll-area` 1.4.0, `-visually-hidden` 1.2.13 | as listed | MIT | unstyled, accessible primitives; styling is our CSS variables (no CDN, no external fonts) |
| Combobox | `cmdk` | 1.1.1 | MIT | search list with `shouldFilter={false}` (server ranks) |
| Colour maths (tests) | `culori` | 4.0.2 | MIT | contrast + CVD checks in the palette test |
| Unit/UI test | `vitest` 5.0.5, `@testing-library/react` 16.3.3, `@testing-library/user-event` 14.6.8, `@testing-library/jest-dom` 7.0.1, `jsdom` 30.1.3, `msw` 3.0.3 | as listed | MIT | |
| a11y (unit) | `jest-axe` | 11.0.0 | MIT | `vitest-axe` 0.1.0 exists; jest-axe preferred (more mature) |
| a11y (e2e) / e2e | `axe-core` 4.14.0, `@axe-core/playwright` 4.14.0 (MPL-2.0, dev-only), `@playwright/test` 1.64.1 (Apache-2.0) | as listed | see col. | dev dependencies only, never bundled |
| Build | `vite` 8.3.5, `@vitejs/plugin-react` 6.1.2, `react`/`react-dom` 19.3.1 | as listed | MIT | |

Licence review: nothing non-permissive in the shipped bundle (MPL-2.0 `axe-*` and Apache-2.0 Playwright are dev-only).
Considered and rejected: `nuqs` (framework adapters not needed; `src/state/url.ts` is ~60 lines), `use-debounce`
(one 250 ms hook is trivial), `react-router` (single route).

Recorded command outputs (2026-10-21, `npm view <pkg> version license`):

```
sigma => 4.0.3 MIT                      graphology => 0.26.0 MIT                graphology-types => 0.24.8 MIT
@react-sigma/core => 6.0.0 MIT          @react-sigma/layout-forceatlas2 => 6.0.0 MIT
graphology-layout-forceatlas2 => 0.10.1 MIT   graphology-layout-noverlap => 0.4.2 MIT   graphology-layout => 0.6.1 MIT
graphology-communities-louvain => 2.0.2 MIT   graphology-metrics => 2.4.2 MIT   graphology-utils => 2.5.2 MIT
cytoscape => 3.34.4 MIT   cytoscape-fcose => 2.2.0 MIT   react-cytoscapejs => 2.0.0 MIT
zustand => 5.0.15 MIT   @tanstack/react-query => 5.104.5 MIT   @tanstack/react-virtual => 3.14.21 MIT
openapi-fetch => 0.17.0 MIT   openapi-typescript => 7.13.0 MIT
@radix-ui/react-dialog 1.3.1, -tabs 1.2.1, -popover 1.3.1, -tooltip 1.4.1, -select 2.4.1, -switch 1.4.1,
  -checkbox 1.4.1, -toggle-group 1.2.1, -scroll-area 1.4.0, -visually-hidden 1.2.13   (all MIT)
cmdk => 1.1.1 MIT   d3-polygon => 3.0.1 ISC   d3-scale-chromatic => 3.1.0 ISC (not used)   culori => 4.0.2 MIT
nuqs => 2.10.2 MIT (rejected)   use-debounce => 10.1.1 MIT (rejected)
react => 19.3.1 MIT   react-dom => 19.3.1 MIT   vite => 8.3.5 MIT   @vitejs/plugin-react => 6.1.2 MIT
vitest => 5.0.5 MIT   @testing-library/react => 16.3.3 MIT   @testing-library/user-event => 14.6.8 MIT
@testing-library/jest-dom => 7.0.1 MIT   jest-axe => 11.0.0 MIT   vitest-axe => 0.1.0 MIT   jsdom => 30.1.3 MIT
msw => 3.0.3 MIT   @playwright/test => 1.64.1 Apache-2.0   @axe-core/playwright => 4.14.0 MPL-2.0   axe-core => 4.14.0 MPL-2.0
peerDependencies: @react-sigma/core 6.0.0 -> react ^18||^19, sigma ^4.0.0, graphology ^0.26.0
```

The renderer rows are pinned by the architect (sigma 4.0.3, @react-sigma/core 6.0.0, cytoscape 3.34.4 + fcose 2.2.0)
and verified above to exist at those versions.

Re-run 2026-10-28 (`npm view <pkg> version license`, every package in the table above, all exited 0): existence and licence
are unchanged for every package; `latest` has moved for four packages and the table keeps the 2026-10-21 pins (G-6
pins exactly and owns any bump; the sigma row is architect-pinned and G-0 may revise it):

```
sigma                    4.0.3  -> 4.0.4   (patch; architect pin stays 4.0.3 until G-0 decides)
@tanstack/react-query    5.104.5 -> 5.105.0
zustand                  5.0.15 -> 5.0.16
@tanstack/react-virtual  3.14.21 -> 3.14.23
```

## 3. Information architecture and layout

Single route `/`; all state in the query string (components spec §5). Landmarks: `banner` (header),
`navigation` (left rail, "Filters"), `main` (stage), `complementary` (inspector), `contentinfo` (status bar).

```
Desktop >= 1024 px
+--------------------------------------------------------------------------------------------+
| [Source: memory v] [ / Search nodes...                 ] [Graph|Table] [Theme] [Refresh] Updated 14:02:11 [?] |  banner
+--------------------------------------------------------------------------------------------+
| ! Showing 412 of 12,034 nodes. Requested 5,000, limited to 2,000.            [Dismiss]     |  banners
+------------------+-------------------------------------------------+-----------------------+
| FILTERS          |                                                 | INSPECTOR             |
| Node kinds       |                                                 | (o) Function  validate|
|  [x] entity  812 |        .  o--o     [+14 more]                   | id  mem:ab12...       |
|  [x] claim   340 |      o--(o)--o        O 1,204  <- community     | Degree in 4 / out 9   |
|  [ ] episode 100 |        \  |  \      meta-node                  | [Expand v] depth 1 v  |
| Relations        |   O 880 --+-- O 410                             |  direction both v     |
|  [x] MEMBER_OF   |        (selected node has focus ring)           |  [Expand neighbours]  |
|  [x] RELATES_TO  |                                                 | Properties            |
| [Reset filters]  |                                                 |  name   ...           |
| COMMUNITIES      |                              +--------------+   |  content (truncated)  |
|  1 Auth    1,204 |                              | minimap: n/a |   | Related               |
|  2 Search    880 |                              +--------------+   |  > Community: Auth    |
|  [Load more]     |  zoom - + fit        LOD 2                      |                       |
| LEGEND           |                                                 |                       |
|  o entity  [] claim <> ...                                         |                       |
+------------------+-------------------------------------------------+-----------------------+
| 412 shown / 12,034 total - 3 truncated anchors - LOD 2 - renderer: sigma 4          status   |
+--------------------------------------------------------------------------------------------+

Table view (Graph|Table toggle, key t) replaces the stage; inspector stays.
+---------------------------------------------------------------+
| Label            | Kind   | Degree | Importance | in window     |   role="grid", virtualised
| validateUser     | entity |   13   |   0.82     | yes   [Expand]|
| ...                                                            |
| Showing 412 loaded nodes.  Browse all "entity" (listNodes)  >  |
+---------------------------------------------------------------+

Tablet 640-1023 px: rail and inspector become drawers (Radix Dialog, non-modal rail / modal inspector);
header collapses Search to an icon that expands over the header.
Mobile < 640 px: table view is default; inspector is a bottom sheet; canvas available via the toggle.
```

Banner stack priority (max 2 visible, rest collapsed into "+N notices"): offline (with Retry) > source
unavailable > clamped/truncated > evicted.

## 4. Component tree

See components spec §1 for the tree with owning directories and §2 for exact props. Components: `GraphExplorerApp`,
`UrlStateBridge`, `SourcePicker`, `SearchBox`, `ViewToggle`, `ThemeToggle`, `RefreshControl`, `BannerStack`,
`FilterPanel`, `CommunityOverview`, `Legend`, `GraphCanvas` (+ `StubAffordances`, `NodeTooltip`,
`CanvasKeyboardLayer`), `RendererAdapter`/`LayoutEngine` (interfaces), `NodeTableView`, `NodeInspector`,
`NeighborhoodExpander`, `StatusBar`, `LiveAnnouncer`, `ErrorDetails`. Ownership: shell (no auth UI) G-6;
canvas, adapter, layout implementation G-8; panels and all status components (`src/panels/status/**`) G-9; `src/live/**`
(refresh/refocus logic only: no components, no socket, no timers) G-10.

## 5. Visual language

### Tokens (CSS variables, `[data-theme]`; `system` follows `prefers-color-scheme`)

Contrast ratios measured with `culori` 4.0.2 `wcagContrast` (a computation, not an axe run):

| Token | Light | Dark | Contrast vs `--gx-bg` / noted surface |
|---|---|---|---|
| `--gx-bg` | `#ffffff` | `#0f1419` | - |
| `--gx-surface` | `#f3f5f8` | `#1a212b` | - |
| `--gx-text` | `#14181d` | `#e6e9ee` | 17.82 / 15.21 |
| `--gx-muted` | `#4b5563` | `#9aa4b2` | 7.56 / 7.34 (on surface 6.92 / 6.42) |
| `--gx-accent` / `--gx-focus` | `#0b57d0` | `#8ab4f8` | 6.39 / 8.78 |
| `--gx-danger` | `#b3261e` | `#f28b82` | 6.54 / 7.75 |
| `--gx-warn-bg` / `--gx-warn-text` | `#fff4d6` / `#7a4b00` | `#3a2e0c` / `#f5d27a` | 6.76 / 9.13 |
| `--gx-edge` | `#7b8794` | `#6b7787` | 3.66 / 4.07 |
| `--gx-border` | `#6b7280` | `#7d8896` | 4.83 / 5.14 |

System font stack only (`system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`; `ui-monospace` for ids);
base 14 px, 1.45 line-height, spacing scale 4/8/12/16/24, radius 6 px.

### Node encoding

Kind is encoded by **three redundant channels**: colour slot, shape, and (on hover/legend/inspector/table) text.
The palette has 12 slots (the contract's `colorKey` 0..11). Measured against `--gx-bg` (WCAG 1.4.11 needs >= 3:1):

| Slot | Light | Contrast | Dark | Contrast |
|---|---|---|---|---|
| 0 | `#0b6cb5` | 5.49 | `#5aa9f0` | 7.38 |
| 1 | `#b85c00` | 4.60 | `#f0a04a` | 8.67 |
| 2 | `#1b7f4b` | 5.02 | `#4fc98a` | 8.86 |
| 3 | `#b3265f` | 6.25 | `#f06a9e` | 6.40 |
| 4 | `#6b4fb8` | 6.11 | `#a994f2` | 7.23 |
| 5 | `#8a6d00` | 4.92 | `#d8bc3a` | 9.85 |
| 6 | `#00798c` | 5.10 | `#3cc4d8` | 8.89 |
| 7 | `#b0331f` | 6.29 | `#f07a62` | 6.76 |
| 8 | `#4a5f78` | 6.56 | `#9db1c9` | 8.43 |
| 9 | `#7a8b00` | 3.80 | `#b6cf3a` | 10.56 |
| 10 | `#9c2fa8` | 6.20 | `#d98be6` | 7.75 |
| 11 | `#5b6770` | 5.80 | `#a3adb8` | 8.13 |

Honest limit: twelve hues cannot all be separated under colour-vision deficiency. Measured minimum CIEDE2000
between any two slots: light 7.5 normal / 0.7 deuteranopia / 3.4 protanopia / 3.9 tritanopia; dark 5.2 / 0.9 / 1.7 /
4.1. That is why **shape is mandatory**: `shapeFor(colorKey) = ['circle','square','diamond','triangle'][floor(colorKey/3)]`
(slots 0-2 circle, 3-5 square, 6-8 diamond, 9-11 triangle). Every pair that was confusable in the measurement
((1,5) deut/prot light, (5,9) deut dark, (4,10) prot dark, (3,7) trit, (8,11) normal) lands on different shapes.
A server `StyleHint.shape` is honoured only when it keeps `(colorSlot, shape)` unique within the schema; otherwise
the derived shape is used. Colour is never the only channel (AC-UI28 tests contrast, pair distinctness and shape
uniqueness).

* **Size:** radius px = `3 + 15 * sqrt(importance)` for `sizeBy: importance`; `3 + 15 * clamp(log10(degree+1)/3)`
  for `degree`; fixed 6 for `fixed`; **meta-nodes** `10 + 4*log10(memberCount)` capped 28.
* **Meta-node:** double ring (outer ring 2 px in the kind colour, inner fill at 35% alpha) and a count badge
  label like `1.2k` at LOD >= 1; always shape circle, so it is never mistaken for a regular node of a kind.
* **States:** default; hover (+2 px ring); selected (3 px `--gx-focus` ring + label); neighbour of selection
  (full alpha); dimmed (alpha 0.15 when something is selected); search match (outline `--gx-accent` 2 px dashed);
  keyboard-focused (4 px `--gx-focus` ring with 2 px bg-coloured gap, so it is visible on any node colour);
  pinned (small filled square badge top right).

### Edge encoding

Colour = rel's palette slot at 55% alpha over `--gx-edge`; width `1` (regular) or `1 + log2(weight)` capped 4
(aggregated); aggregated edges between meta-nodes are straight with the weight shown on hover. Direction: arrowheads
at LOD >= 2 and fewer than 500 edges. Dash style by rel (`stylebook.rel().dashed`, rels with index >= 6 in the
schema ordering) only where `capabilities.edgeDash` (cytoscape); WebGL sigma relies on colour + hover label +
legend, and that is acceptable because edge rel is also text in the inspector and table. A selected edge shows rel,
`weight`, `createdAt` and its display `props` (<= 8 keys) in the inspector; there is no edge-detail operation.

### Communities

Hulls are grouped by `WireNode.communityId` over every visible node (whichever operation loaded it); a community with
>= 3 visible members draws a **hull**: `polygonHull` of member positions padded 14 px, fill
`slot` colour at 8% alpha, 1.5 px stroke at 60%; label at the centroid ("Auth - 1,204 members"). Hull slot =
`fnv1a(communityId) % 12`; hulls are labelled, so colour is not the sole channel. Hulls are drawn in an overlay 2D
canvas below the WebGL layer (adapter capability `hulls`); where unsupported, members show a leading community chip
in the tooltip instead.

### Temporal nodes

When `capabilities.temporal` is true, a node whose `validTo` is in the past is drawn at alpha 0.45 with a hollow
centre (`RenderNode.expired`) and its inspector shows "Valid until <date>" as text (not colour alone).

### Motion and theme

Camera moves 250 ms ease-out; expansion fades nodes in over 150 ms; FA2 settling animates positions. With
`prefers-reduced-motion: reduce`: camera moves are instant (`animate:false`), no fades, and layout runs to
convergence off-screen and applies once. Theme toggle cycles light / dark / system; the choice is stored in
`localStorage` and pushed to the renderer via `setTheme`. Switching theme must not relayout or refetch.

## 6. Accessibility

Target: WCAG 2.2 AA. What is verified is stated in the AC list; no claim is made that it has already been run.

* **Landmarks and headings:** one `h1` (visually hidden "Graph explorer"), panel headings `h2`.
* **Canvas:** container `role="group"`, `aria-roledescription="graph canvas"`, `tabIndex=0`,
  `aria-describedby` pointing to hidden instructions (arrows move, Enter selects, e expands, t opens table).
  A virtual cursor (`keyboardFocusId`) is drawn with the 4 px focus ring and announced through `LiveAnnouncer`:
  "validateUser, entity, 13 connections, selected". Canvas pixels are `aria-hidden`; they are never the only
  route to information.
* **Non-canvas equivalent:** `NodeTableView` (`role="grid"`, `aria-rowcount`/`aria-rowindex` for the virtualised
  window, sortable headers with `aria-sort`) lists every visible node with kind, degree, importance and an
  Expand/Inspect action. WebGL2 failure or `renderer.onContextLost` switches to it automatically.
* **Live regions:** `LiveAnnouncer` polite: window loaded ("Loaded 200 communities, truncated"), expansion done
  ("Expanded Auth: 40 members added"), eviction ("Collapsed Search to stay under the node limit. Undo"), refresh result
  ("Refreshed: 3 nodes added"), search result count; at most one message per 5 s. Assertive only for blocking errors
  (`E_FORBIDDEN_HOST`).
* **SearchBox:** WAI-ARIA combobox (`role="combobox"`, `aria-expanded`, `aria-controls`, `aria-activedescendant`);
  result count announced; Esc closes.
* **Focus management:** opening the inspector from the keyboard moves focus to its heading, closing returns focus
  to the previously focused node/row; dialogs trap focus (Radix); focus ring never removed.
* **Targets and zoom:** interactive controls >= 24x24 CSS px; layout reflows at 320 px width and 400% zoom;
  no information by hover alone (tooltip content is in inspector and table).
* **Contrast:** token and palette values in section 5 (text >= 4.5:1, non-text >= 3:1).
* **Reduced motion:** section 5.

## 7. Performance budgets and limits

All limits are named constants in `src/state/limits.ts` (single source; tests import them).

| Budget | Value | Verified by |
|---|---|---|
| Median pan/zoom frame rate on 5k nodes / 12k edges (chrome-devtools trace) | >= 30 fps | AC-UI12 (= AC-G41) |
| Target frame rate on <= 2k visible nodes | >= 55 fps (informational, recorded) | G-12 trace |
| `DEFAULT_MAX_NODES` per window | 400 (server clamps at `HARD_MAX_NODES` 2000) | contract |
| `VISIBLE_SOFT_CAP` (auto-collapse LRU above) | 1,500 nodes | AC-UI10 |
| `VISIBLE_HARD_CAP` (refuse expansion above) | 2,500 nodes | AC-UI10 |
| Overview page size | 200 communities, `HARD_MAX_PAGE` 500 | contract |
| Concurrent window requests | <= 3 | AC-UI43 |
| Search debounce / min length / page | 250 ms / 2 chars / 20 hits | AC-UI13, UI16 |
| Camera -> store mirror, hover tooltip delay | 100 ms throttle, 120 ms | AC-UI7 |
| Label budgets (`LABEL_BUDGET_L0..L3`) | 12 / 40 / 80 / 150 | AC-UI6 |
| `MIN_HIT_RADIUS_PX` (pointer hit radius floor, css px; hit radius = max(drawn radius, this)) | 6 | AC-UI54 |
| Hit-test time per pointermove, 5k-node fixture | median < 1 ms | AC-UI54 |
| Main-thread task while merging a 2,000-node window | each task < 50 ms (merge chunked, 500 items per chunk via `scheduler.postTask`/`setTimeout` fallback) | G-12 trace, informational |
| Incremental layout budget for one expansion | <= 1,500 ms wall, in worker; existing nodes displacement 0 | AC-UI4 |
| React renders on hover | 0 renders of `GraphCanvas`/store subscribers (tooltip only) | AC-UI7 |
| Gzip JS for initial route including React and the default renderer | < 350 kB (matches AC-G4); cytoscape fallback is a separate lazy chunk | G-6 build check |
| Request timeout | follows server `query_timeout_ms` (10 s); client aborts at 15 s | AC-UI40 |

## 8. Testing plan

Vitest + React Testing Library + `msw` (HTTP) in jsdom; the renderer is always `MockRendererAdapter`; `LayoutEngine` is a spy/`StubLayoutEngine` injected through the store (interface in
`src/state/layout-engine.ts`) except in the pure layout tests.
Playwright is only used for the shared e2e (G-12) and the real-renderer/fps/axe checks.

| Component / module | Unit/RTL tests (vitest) | Playwright |
|---|---|---|
| `src/api/client.ts` | msw table over every `ErrorCode` (body `{code, message, details:{domainCode, retryable, sourceId?, hint?}}` -> `UiError`; body without `details` -> status-derived code; no prefix parsing), success `{result}` unwrap, retry only retryable with fake timers, abort, base URL `/api` and no auth header; `rg` test: no `fetch(` elsewhere | - |
| hooks (`src/api/hooks.ts`, `ops.ts`) | one test per hook asserting the `OPS` key + exact param names (incl. `getOverview.kinds`, `getEdgesBetween` chunking <= 200 ids per side); `Object.keys(OPS)` equals the 9 B0 operations; typecheck proves `OPS satisfies Record<GraphApiFn, keyof paths>` | - |
| store / `mergeWindow` | idempotence, order independence via seq, stub replace, expand/collapse round trip, `externalEdges` attach iff target meta-node visible (and re-attach on re-collapse), `revealEdgesBetween` chunking and idempotence, LRU eviction, reconcile removal, ghost selection | - |
| `url.ts` / `UrlStateBridge` | parse/serialize round trip, unknown params preserved, invalid dropped, restore order, `E_NOT_FOUND` pruning | reload restores selection/filters |
| `lodFor`, `labelReducer`, `mergePositions` | tables (every level boundary), budget <= 150 at all zooms, displacement 0 for pinned | - |
| `GraphCanvas` | renders deltas to mock adapter; select/hover/expand/collapse/stub events; render-count on hover; reduced motion; keyboard layer using mock `nearestInDirection` | real sigma: fps trace on 5k, WebGL2 absent path |
| `RendererAdapter` contract | `runRendererAdapterContract(makeAdapter)` shared suite (apply idempotence, destroy idempotence, camera round trip, events) run on the mock in vitest | the same suite on the real sigma adapter (and cytoscape if chosen) |
| `SourcePicker` | ready/idle/unavailable rendering, selection, retry | - |
| `SearchBox` | debounce (fake timers), min length, combobox keys, no-results, error, pick | `/` shortcut focus |
| `NodeInspector` | every `props` key incl. nested rendered, truncated content, related navigation, community line from `communityId`, selected-edge `props`/`createdAt`, `validTo` text, error/not-found, ghost node | axe |
| `NeighborhoodExpander` | param building (`depth`,`direction`,`rels`,`kinds`,`maxNodes`), timeout retry halves maxNodes | - |
| `FilterPanel` | toggles update request params exactly, URL reflection, reset, solo | - |
| `CommunityOverview` | rank order, load more with cursor, toggle expand | - |
| `Legend` | same style-book function as canvas (snapshot of slots/shapes), dims absent entries | - |
| `src/live/**` (G-10, no components) | fake client + fake store + injected `LayoutEngine` spy: Refresh refetches roots via `reconcileRoot` with selection and positions unchanged; `place` called, `layoutAll` never; focus after >= 30 s calls `listSources` with `probeIds=[active]`, refetches only if `watermark` changed, does nothing for `null` or < 30 s; grep test: no `WebSocket`/`setInterval`/`setTimeout` in `src/live/**` | focus event against the real service |
| status components (`StatusBar`, `BannerStack`, `LiveAnnouncer`, `RefreshControl`, `ErrorDetails`; G-9, `src/panels/status/**`) | rendered from a fake store (`lastFetchedAt`, `refreshing`, `banners[]`, `announcements`), no client: Refresh button + "Updated <time>", disabled/loading states, offline banner with Retry, announcer 5 s throttle, every error code | axe |
| `NodeTableView` | virtual rows, sort, grid keys, expand, browse via `listNodes` | axe |
| palette (`styleBook`) | culori: each slot >= 3:1 vs bg both themes, min pair distance, shape uniqueness | - |
| a11y | `jest-axe` on each component in each state of the states table: 0 serious/critical | `@axe-core/playwright` on whole page, 0 serious/critical |

Test names embed the AC id (`AC-UI13 debounces search at 250 ms`). No unit test touches the network, a real WebGL
context, or the sigma/cytoscape libraries.

## 9. Acceptance criteria

Every AC is binary and observable. "Maps to" lists the ITEMS.md item(s) whose own ACs it refines or satisfies; where
an item has no AC covering the area, that is flagged in section 11 (G-1).

### Canvas and adapter (G-8)

| ID | Criterion | Maps to |
|---|---|---|
| AC-UI1 | An `rg` test finds zero imports of `sigma`, `@react-sigma/*`, `graphology*` render code or `cytoscape*` outside `src/canvas/adapter/**` (layout engine may import `graphology-layout-forceatlas2` from `src/canvas/layout/**`). | G-8 (supports AC-G41) |
| AC-UI2 | `MockRendererAdapter` implements `RendererAdapter` and every `GraphCanvas` vitest runs with it (no WebGL in jsdom). | G-8 |
| AC-UI3 | `runRendererAdapterContract` passes for the mock (vitest) and for the real adapter selected by G-0 (Playwright). | G-8 |
| AC-UI4 | Expanding a meta-node with 40 members swaps it for the members; `mergePositions` leaves every pre-existing node displacement exactly 0 (unit on the pure function). | G-8 AC-G42 |
| AC-UI5 | Collapsing an expanded community removes its members (unless owned elsewhere/selected/pinned) and restores the meta-node at its saved position. | G-8 AC-G42 |
| AC-UI6 | `labelReducer` never yields more than `LABEL_BUDGET_L3 = 150` labels at any zoom, and no more than the level budget at each LOD; selected/hovered/focused are always labelled. | G-8 AC-G43 |
| AC-UI7 | Hover shows the tooltip with 0 additional renders of `GraphCanvas` (render-count assertion). | G-8 AC-G44 |
| AC-UI8 | Each `FrontierStub` renders a "+N more" control with `N = hiddenCount`; activating it calls `getNeighbourhood` with `cursor = stub.next` and the same params. | G-8 AC-G75 |
| AC-UI9 | `lodFor(ratio, visibleNodes)` matches the LOD table at every boundary (table test). | G-8 |
| AC-UI10 | Expanding past `VISIBLE_SOFT_CAP` auto-collapses the LRU expansion with an Undo and announcement; past `VISIBLE_HARD_CAP` the expansion is refused with a banner. | G-8 |
| AC-UI11 | With `prefers-reduced-motion: reduce` no camera call uses `animate:true` and no fade classes are applied (matchMedia mock). | G-8 |
| AC-UI12 | Median pan/zoom frame rate on the 5k-node window is >= 30 fps (chrome-devtools trace attached). | G-8 AC-G41 |
| AC-UI45 | Canvas keyboard layer: arrows call `nearestInDirection` and move the focus ring; Enter selects; `e`/`x` expand/collapse; the announcer receives the focus text. | G-8 |

### Panels (G-9)

| ID | Criterion | Maps to |
|---|---|---|
| AC-UI13 | Typing issues exactly one `searchNodes` request 250 ms after the last keystroke (fake timers; intermediate keystrokes issue none). | G-9 AC-G45 |
| AC-UI14 | SearchBox follows the combobox pattern: Arrow/Home/End/Enter/Esc work and `aria-activedescendant` tracks the option. | G-9 AC-G45 |
| AC-UI15 | Picking a hit selects it, centres the camera on it and calls `getNeighbourhood(depth=1, direction='both')` (or `getCommunityMembers` for meta-nodes). | G-9 AC-G45 |
| AC-UI16 | Fewer than 2 characters issue no request. | G-9 AC-G45 |
| AC-UI17 | NodeInspector renders every key of `NodeDetail.props` (nested objects/arrays included), `content` with the truncation notice, `degree.byRel`, `temporal`, and `related` links. | G-9 AC-G46 |
| AC-UI18 | `jest-axe` reports 0 serious/critical violations for every component in every state listed in the states table, and `@axe-core/playwright` reports 0 on the loaded page. | G-9 AC-G46 |
| AC-UI19 | Toggling kinds/rels changes the next `getNeighbourhood` request's `kinds`/`rels` params exactly (omitted when nothing is hidden) and updates `hk`/`hr` in the URL. | G-9 AC-G47 |
| AC-UI20 | SourcePicker lists `listSources` results and renders `ready`, `idle`, `unavailable` with distinct icon + text (not colour alone). | G-9 AC-G48 |
| AC-UI21 | Selecting an `idle` source proceeds (lazy open); an `unavailable` source shows `code`, `message` and Retry, and does not clear the current graph. | G-9 AC-G48 |
| AC-UI23 | NodeTableView lists every visible node, shares selection with the canvas, and is fully operable by keyboard (grid keys, Enter, `e`). | G-9 AC-G46 |
| AC-UI24 | `ErrorDetails` renders headline, `code`, `message`, `status`, `retryable` and the specified action for every `ErrorCode` plus `E_NETWORK`, `E_ABORTED`, `E_SCHEMA_MISMATCH` (table-driven). | G-9 (and G-6 AC-G39) |
| AC-UI25 | Inspector `related` links select that node and load its neighbourhood. | G-9 |
| AC-UI26 | CommunityOverview lists meta-nodes by `memberCount` desc and "Load more" requests `getOverview` with the last `next` cursor. | G-9 |
| AC-UI27 | Legend entries derive from the same `StyleBook` as the canvas (identical slot and shape per kind/rel). | G-9 |
| AC-UI28 | Palette test: all 12 slots >= 3:1 against `--gx-bg` in both themes; `(colorSlot, shape)` unique across slots; token text pairs meet 4.5:1. | G-9 |

### Refresh and refocus (G-10, `src/live/**`; no socket, no timers)

| ID | Criterion | Maps to |
|---|---|---|
| AC-UI51 | Pressing Refresh refetches the root windows and merges them via `reconcileRoot`; selection and every existing node position are unchanged (fake client). | G-10 AC-G49 |
| AC-UI52 | On window focus, if >= 30 s have passed since the last fetch/probe, the client calls `listSources(probeIds=[activeSource])`, compares `watermark`, and refetches only if it changed; with `watermark: null` or < 30 s it does nothing (fake timers + fake client). | G-10 AC-G85b |
| AC-UI53 | No `WebSocket`, `setInterval` or `setTimeout` exists in `src/live/**` (grep test); a refresh that adds < 10% new nodes calls `place` and never `layoutAll` on an injected `LayoutEngine` spy. | G-10 AC-G85c, AC-G51 |

### Removed by owner decision 2026-10-22 (no auth, no WebSockets; ids are kept, never reused)

| ID | Was | Replaced by |
|---|---|---|
| AC-UI29 | `source-changed` refetch via `reconcileRoot` | AC-UI51 (manual Refresh) |
| AC-UI30 | socket loss: stale flag, reconnect backoff, resubscribe | none (no socket) |
| AC-UI31 | layout-spy half of live updates | AC-UI53 (spy half) / G-10 AC-G51 |
| AC-UI34 | stale banner while disconnected | none (no connection state) |
| AC-UI35 (token half) | `TokenGate`, bearer middleware, `sessionStorage` token | none (no auth) |

### Status surfaces (G-9, `src/panels/status/**`; rendered from store slices written by G-10 and store actions)

| ID | Criterion | Maps to |
|---|---|---|
| AC-UI32 | A visible `RefreshControl` (button + "Updated <time>" text) is rendered; activating it refetches the active source's root windows (it replaces the removed watermark-null "Manual refresh only" text, which is now the default state), shows a busy state while `refreshing`, and is disabled with no active source. | G-9 AC-G46 |
| AC-UI33 | `LiveAnnouncer` renders `announcements` (selection, expansion, eviction, search results, refresh result) politely, and the store action emits at most one message per 5 s (fake clock, no timer). | G-9 AC-G46 |

### Client, state and shell (G-6)

| ID | Criterion | Maps to |
|---|---|---|
| AC-UI22 | `serializeUrl(parseUrl(u))` is idempotent; reload restores source, selection, filters, expansions, view, camera. | G-6 AC-G38 (shell), G-9 AC-G47 (filter params) |
| AC-UI35 | Removed by owner decision 2026-10-22 (see the removed-ACs table above); id kept, not reused. | - |
| AC-UI36 | Each hook calls exactly one generated operation via `client.GET(OPS.<fn>)` with the exact param names; `Object.keys(OPS)` equals the **9** B0 operations; `OPS satisfies Record<GraphApiFn, keyof paths>` compiles. | G-6 AC-G38, AC-G82 |
| AC-UI37 | An `rg` test finds no `fetch(`/`XMLHttpRequest` outside `src/api/client.ts` and no hand-written `/api/` path literal outside `src/api/ops.ts`. | G-6 AC-G38 |
| AC-UI38 | `mergeWindow` is idempotent and order independent (same set of `(win, seq)` in any order yields deep-equal state). | G-6 AC-G40 |
| AC-UI39 | A window with `truncated` or `clamped` makes the store expose a banner (`banners[]`) naming requested and applied `maxNodes`; G-9 renders it. | G-6 AC-G40 (data), G-9 AC-G46 (render) |
| AC-UI40 | Only `retryable` codes (from `details.retryable`) and `E_NETWORK` retry (500 ms * 2^n, cap 8 s, max 3, fake timers); others never retry; an exhausted `E_NETWORK` produces the `offline` banner with a Retry action. Error bodies map via `details.domainCode`; a body without `details` maps from the HTTP status. | G-6 AC-G39 |
| AC-UI41 | Missing WebGL2 shows a visible message and switches to table view. | G-6 AC-G74 |
| AC-UI42 | Theme toggle cycles light/dark/system, persists, and does not trigger layout or fetch. | G-6 AC-G37 |
| AC-UI43 | Switching source aborts in-flight requests and no response tagged with the old epoch changes state; <= 3 concurrent window requests. | G-6 AC-G40 |
| AC-UI47 | `getCommunityMembers.externalEdges` are attached iff their target meta-node is visible, detached when that target expands, re-attached when it collapses again. | G-6 AC-G83 |
| AC-UI48 | After a merge that adds nodes the store calls `getEdgesBetween(new, visible)` in chunks of <= 200 ids per side and merges the result idempotently; `EdgeSet.truncated` sets a visible note. | G-6 AC-G83 |

### Shared e2e and test ids (G-12 consumes G-8/9/10)

| ID | Criterion | Maps to |
|---|---|---|
| AC-UI44 | Stable `data-testid`s exist: `source-picker`, `search-input`, `graph-canvas`, `node-inspector`, `filter-panel`, `community-overview`, `legend`, `refresh-control`, `node-table`, `status-bar`, `error-details`, `stub-<anchor>`. | G-12 AC-G59 |
| AC-UI46 | Shared e2e (Playwright): load overview, expand a community, search, select, filter, switch to table, reload from URL; 0 console errors and only loopback requests. | G-12 AC-G59 |

### Contract-gap ACs added with the amendment (owners are proposals; ITEMS.md currently lists AC-UI1..46 only)

| ID | Criterion | Owner |
|---|---|---|
| AC-UI49 | Hulls are built from `WireNode.communityId` over all visible nodes (a node loaded by search gets its hull); nodes with a past `validTo` are drawn expired (`RenderNode.expired`). | G-8 |
| AC-UI50 | NodeInspector shows the community line (link when the meta-node is loaded), `validTo` text, and for a selected edge its rel, `weight`, `createdAt` and `props`. | G-9 |
| AC-UI54 | Pointer picking of individual nodes via the CPU `pickNode`. In real Chrome load a 5k-node fixture at LOD 0; for dpr 1 and dpr 2 and sigma `pickingDownSizingRatio` 2 and 1 (four combinations) take 100 randomly chosen individual nodes drawn at size <= 3 and not occluded by a higher-zIndex node; move the pointer to each node's centre and to a point 3 css px away, then click. PASS iff `onNodeHover(id)` fires for the chosen node and the click selects it in 100/100 cases in all four combinations. Additionally the median hit-test time per pointermove is < 1 ms on the 5k fixture and `GraphCanvas` render count is 0 during hover. Plus a unit test of the pure `hitTest` covering occlusion and the tie-break order (min distance/radius, then higher zIndex, then meta-node over regular node, then higher draw order, then smaller id; draw order is unique, so a meta rule after it could never decide anything, and meta never overrides an explicit zIndex). | G-8 (defect 736d9428) |

## 10. Handoff ACs

These are the G-7 ACs in ITEMS.md (the architect added them there; they are reproduced for traceability).

| ID | Criterion |
|---|---|
| AC-UIH1 | `UI-SPEC.md` and the two split files exist in `docs/design/graph-explorer/` and contain: layout wireframes, component tree with TypeScript props, store model, hooks table, state tables, interaction/keyboard tables, visual language, accessibility, budgets, test plan, AC list, contract gaps. |
| AC-UIH2 | Every operation of API-CONTRACT.md B0 (**9**: `listSources`, `getSchema`, `getOverview`, `getNode`, `getNeighbourhood`, `getCommunityMembers`, `getEdgesBetween`, `listNodes`, `searchNodes`) appears in the hooks table. |
| AC-UIH3 | Every AC id of G-8 (AC-G41..44, AC-G75), G-9 (AC-G45..48) and G-10 (AC-G49, AC-G51, AC-G85b, AC-G85c) is cited in the Maps-to column of at least one AC-UI. |
| AC-UIH4 | Each third-party package named in section 2 has a recorded `npm view` result. |
| AC-UIH5 | Contract gaps are listed in section 11 and the handoff commit did not modify `API-CONTRACT.md`, `ARCHITECTURE.md`, `ITEMS.md`. |
| AC-UIH6 | The three UI-SPEC files are amended for the gap resolutions and the 2026-10-22 owner decisions: 9-operation hooks table incl. `getEdgesBetween` and `getOverview.kinds`; `listSources(probeIds?)`; typed `OPS` path keys under the same-origin `/api` mount (no `/api/v1/graph/<operationId>` string); `communityId`, `validTo`, `WireEdge.props`/`createdAt`, `externalEdges` consumed; `propertyFilter` removed; `details.domainCode` error normalisation; no `TokenGate`, auth, `E_UNAUTHORIZED` handling, WebSocket, `LiveStatus`, connection/stale state or 4401/stale banners; `RefreshControl` + focus refetch (AC-UI32, AC-UI51..53); `src/live/**` is refresh/refocus logic only; status components `StatusBar`, `BannerStack`, `LiveAnnouncer`, `RefreshControl`, `ErrorDetails` under `src/panels/status/**` (G-9); `LayoutEngine` interface in `src/state/layout-engine.ts` (G-6) tested through an injected spy. |

## 11. Contract gaps for the architect

All eleven gaps raised in the first revision were closed by the architect (ARCHITECTURE §6a, API-CONTRACT.md,
ITEMS.md G-7) and are reflected in this spec:

| # | Resolution (contract) | Where consumed in this spec |
|---|---|---|
| C-1 | `GraphWindow.externalEdges` on `getCommunityMembers` | states §1 `mergeWindow`, AC-UI47 |
| C-2 | 9th operation `getEdgesBetween(sourceId, fromIds[], toIds[], rels?)`, <= 200 ids per side | components §4, states §1 `revealEdgesBetween`, AC-UI48 |
| C-3 | `WireNode.communityId` | hulls (section 5, `selectHulls`), inspector, AC-UI49/50 |
| C-4 | Typed path keys; `OPS satisfies Record<GraphApiFn, keyof paths>` | components §4, AC-UI36/37 |
| C-5 | Error body `{code, message, details:{domainCode, retryable, sourceId?, hint?}}` | components §2 `UiError`, states §4, AC-UI40 |
| C-6 | `getOverview(sourceId, kinds?, limit?, cursor?)` | components §4, states §2 |
| C-7 | `propertyFilter` removed | components §4 (no property filter rendered) |
| C-8 | `WireEdge.props`, `createdAt` | section 5 edge encoding, AC-UI50 |
| C-9 | Repeated-key array serialisation (fallback in AC-G78) | components §4 |
| C-10 | `WireNode.validTo` | section 5 temporal nodes, AC-UI49 |
| C-11 | Withdrawn by owner decision 2026-10-22 (no auth, no WebSockets); the row and everything that consumed it are removed | - |

Item-structure resolutions applied: AC-UI22/36-43/47/48 on G-6 (hooks, URL state, shell, `LayoutEngine` interface
file); status components (`StatusBar`, `BannerStack`, `LiveAnnouncer`, `RefreshControl`, `ErrorDetails`) on G-9 under
`src/panels/status/**`; G-10 (`src/live/**`) has no components, no socket and no timers and uses an injected
`LayoutEngine` spy; AC-UI47..50 and AC-UI54 are owned by G-6/G-8/G-9 as listed in ITEMS.md; AC-UI51..53 by G-10.

**Open points for the architect (new):**

1. G-1b must still record the exact generated `operationId`/path strings and the array-parameter behaviour (AC-G77/G-78);
   this spec is independent of the answer because of the `OPS` typing.
2. `getEdgesBetween` has no `maxPerNode`/budget interplay with the visible-node caps: the client's soft/hard caps (section 7)
   bound the `toIds` set, so the cross product of 200-id chunks is acceptable, but the server's `HARD_MAX_PAGE` (500) truncation
   means dense windows will often show the "some edges not shown" note.

## 12. Deviations and decisions to confirm

1. No router or URL-state library; custom `src/state/url.ts`.
2. `@react-sigma/layout-forceatlas2` is listed but not used; the adapter drives the ForceAtlas2 worker directly to
   guarantee pinned nodes (displacement 0).
3. Sigma v4 API specifics (declarative styles) were not read; adapter semantics assume node/edge reducers or the v4
   equivalent. G-0 outcome may change adapter internals, not the interface.
4. Palette contrast and CVD distances were computed with `culori`; no axe or browser run has happened (no code exists).
5. Reduced-motion and keyboard behaviours are specified, not yet verified.
6. "Refresh refetches the roots for every source" (§6b) is implemented as: the active source's roots are refetched and
   `listSources`/`getSchema` are invalidated for all sources, because the store only holds one source's windows.
7. The focus-refetch 30 s window is measured from `max(lastFetchedAt, lastProbedAt)` so an unchanged probe does not
   re-probe on every focus; ITEMS.md words it as "since the last fetch".
