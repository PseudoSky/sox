# Graph Explorer — Work Items

Plan: **graph-explorer** (`part_of` root for all items). Edges: `blocked_by` = `blocks` inverse. Write scopes are
disjoint between any two items that may run in parallel; overlapping scope => a `blocked_by` edge.
Tiers: **T1** cheap/mechanical, **T2** standard, **T3** strongest (design-sensitive). Every AC is binary and observable;
"nx green" means `npx nx run-many -t lint,test,typecheck,build -p <project>` exits 0 (no `--skip-nx-cache`).
External input: `UI-SPEC.md` (ui-designer, from API-CONTRACT.md) gates G-8..G-10 — listed as `blocked_by: UI-SPEC`.

## Dependency summary

```
G-0 (spike) ─────────────────────────────┐
G-1 contract ─┬─ G-4 window ─┬─ G-2 store adapter ─┐
              │              └─ G-3 gitnexus ──────┤
              └─ G-1b apigen ─┬─ G-5 server (mock sources) ┼─ G-11 package/serve ─ G-12 e2e+live ─ G-13 docs
                              └─ G-6 web scaffold (needs G-0) ─┬─ G-8 canvas (needs UI-SPEC)
                                   ├─ G-9 panels (UI-SPEC)
                                   └─ G-10 live (UI-SPEC, needs G-5 event contract only)
```

## G-0 — Visualization spike: validate Sigma v4 (and decide v3/Cytoscape)
- **Goal:** measure, on a synthetic 5k-node/12k-edge, 8-kind graph with 200 meta-nodes, whether Sigma v4 + graphology + @react-sigma/core meets typed styling, meta-node expand-swap and frame-rate needs; record decision and exact pins.
- **AC:** AC-G1 `SPIKE-viz.md` records median fps for pan/zoom on the 5k window from a chrome-devtools performance trace, >= 30 fps. AC-G2 spike shows >= 6 node kinds distinguished by colour/shape/size and >= 4 edge rels by colour, and a meta-node click swapping one meta-node for 40 members without moving existing nodes (displacement 0). AC-G3 doc names the decision (`sigma@4` | `sigma@3` | `cytoscape`) with exact pinned versions and states the fallback trigger. AC-G4 total gzip JS of the spike bundle (incl. React) recorded and < 350 kB.
- **Write scope:** `docs/design/graph-explorer/SPIKE-viz.md`, `apps/graph-explorer-web/spike/**` (spike deps installed with `--no-save`-equivalent isolation: G-0 must not commit `pnpm-lock.yaml`/root `package.json` changes — the lockfile is owned by G-1/G-1b/G-6; deleted after G-6 adopts the result; never merged into G-6 scope concurrently — G-6 is blocked_by G-0).
- **blocked_by:** none. **Tier:** T2. **Agent:** `ui` (verified by `qa` with browser-testing).

## G-1 — `libs/graph-source`: contract, errors, conformance suite
- **Goal:** scaffold the lib and implement API-CONTRACT.md §A/§B exactly, plus `runGraphSourceConformance`.
- **AC:** AC-G5 `npx nx typecheck graph-source` exits 0 under strict + `exactOptionalPropertyTypes`; project has build/lint/test/typecheck targets, `private:true`, tag `area:platform`, subpaths `./wire` (type-only) `./store` `./gitnexus` exist (adapter entries are stubs throwing `NOT_IMPLEMENTED`). AC-G6 a type-level + runtime test fails if `GraphSource` gains any member whose name starts with `write|put|delete|update|create|invalidate|set` or any method with a `string` query parameter other than `search.text`. AC-G7 `runGraphSourceConformance` is exported and passes against an in-memory reference source (200 nodes, 3 kinds). AC-G8 every thrown error in the lib is a `GraphSourceError` whose `code` is in the closed `ErrorCode` union (test enumerates constructors). AC-G9 (api/ directory and generation are G-1b, not G-1) `./wire` compiled output contains no runtime import other than the constants (test reads emitted JS).
- **Write scope:** `libs/graph-source/**` (all files incl. stub adapter entry points, package.json, project.json, tsconfig*, vitest config), `tsconfig.base.json` (path entry), `pnpm-lock.yaml`.
- **blocked_by:** none. **Tier:** T3. **Agent:** `typescript`.

## G-1b — apigen contract pipeline (spike + generation + drift gate)
- **Goal:** make `libs/graph-source/src/api/graph-api.ts` (API-CONTRACT.md B0) the generated-from source of truth: run the OD-0 spike, add pinned apigen devDependencies, nx `generate` / `generate-check` targets, committed `openapi.json` + baked `ir-cache.json`.
- **AC:** AC-G65 `SPIKE-apigen.md` records evidence for OD-0 (a)-(f) with the commands run and exit statuses, and lists any `wire.ts` reshaping required (applied in this item). AC-G66 `npx nx run graph-source:generate` writes `generated/openapi.json` (via `toOpenApi` from `@adhd/apigen-codegen-openapi` 0.2.7 over the descriptor from `@adhd/apigen-core-client` 0.3.6 `extract()`) and the baked IR artifact `generated/ir-cache.json` (`apigen generate --type ir-cache --opt cache=artifact`, `@adhd/apigen-cli` 0.2.14 / `@adhd/apigen-plugin-ir-cache`), all exact-pinned with the lockfile committed; `npx nx run graph-source:generate-check` exits 0 on a clean tree and exits non-zero after any one-byte edit to a generated file (test runs both). AC-G67 the generated OpenAPI contains >= 8 operations and **zero** methods other than `get` (test). AC-G69 a domain error thrown in an operation (`E_SOURCE_BUSY`) reaches an HTTP client with canonical status 500 and recoverable `{code:'E_SOURCE_BUSY', retryable:true}` (integration test over the real apigen Fastify plugin, mock source).
- **Write scope:** `libs/graph-source/src/api/**`, `libs/graph-source/project.json` (generate targets only), `docs/design/graph-explorer/SPIKE-apigen.md`, `package.json`/`pnpm-lock.yaml` (devDependencies).
- **blocked_by:** G-1. **Tier:** T3. **Agent:** `typescript` (reviewed by `architect-decision` on OD-0 outcomes).

## G-4 — Shared windowing helpers
- **Goal:** implement budget/clamp, deterministic ranking, fan-out caps with exact stubs, opaque cursor encode/decode, edge-induced-subgraph filter, meta-node aggregation helpers, used by all adapters.
- **AC:** AC-G10 property test (>= 200 random graphs) shows returned node count <= min(maxNodes, 2000) and the seed is always present. AC-G11 for every anchor, `stub.hiddenCount` equals the true omitted neighbour count (property test). AC-G12 same input twice yields deep-equal output; ordering is (importance desc, degree desc, id asc). AC-G13 every returned edge has both endpoints in `nodes`. AC-G14 cursor pagination over a 12,000-item list visits each item exactly once (no duplicate, no gap), and a tampered cursor yields `E_BAD_REQUEST`.
- **Write scope:** `libs/graph-source/src/window/**`.
- **blocked_by:** G-1. **Tier:** T3. **Agent:** `typescript`.

## G-2 — StoreGraphSource (memory + backlog graph-store databases)
- **Goal:** implement `GraphSource` over `@adhd/sox-graph-store`/`store-adapter`, read-only, lazily opened, idle-released.
- **AC:** AC-G15 `runGraphSourceConformance` passes over a sqlite fixture store. AC-G16 with a spy adapter, a full conformance run issues zero `INSERT|UPDATE|DELETE|CREATE|DROP|ALTER` statements and opens with `readonly:true`; a forced write call throws. AC-G17 spy asserts every edge read is `getEdges({srcs|dsts|src|dst})` — never `rel`-only and never an unbounded query. AC-G18 on a synthetic 12k-node / 3k-community fixture `overview({limit:200})` returns <= 200 meta-nodes with aggregated edge weights in < 1500 ms (perf spec, repo perf-spec convention). AC-G19 with fake timers the adapter closes after `idleReleaseMs` of inactivity, `info()` then reports `idle` without reopening, and the next query reopens lazily. AC-G20 `schema()` reports per-kind and per-rel counts using `countBy` and bounded queries (spy: no full-table `SELECT *`). AC-G21 `watermark()` changes after a fixture write and not otherwise, or returns `null` with a documented reason if no index-backed marker exists. AC-G76 constructing the service with only a `gitnexus` source never imports `store-adapter`/driver modules (import-spy test; ADR-0019). AC-G70 ids on the wire are `node.uid`; a fixture rebuild that changes rowids leaves wire ids stable.
- **Write scope:** `libs/graph-source/src/adapters/store/**`.
- **blocked_by:** G-1, G-4. **Tier:** T3. **Agent:** `typescript`.

> **OD-1 gate:** G-2 is built and fully tested against sqlite fixtures through an injected `StoreOpener` seam (default: soft-readonly `store-adapter` open). Wiring G-2 to the real `memory`/`backlog` stores in G-11/G-12 requires the owner's decision on OD-1 (ADR). Until then AC-G58 is blocked and the service ships with the `gitnexus` source and fixture-configurable store sources only.

## G-3 — GitNexusGraphSource (code graph)
- **Goal:** implement `GraphSource` over `gitnexus cypher`, with the OD-3 transport spike first.
- **AC:** AC-G22 with `child_process.spawn` mocked, every call uses args `['cypher','-r',<repo>,<query>]`, `shell:false`; queries are built only from validated identifiers (injection test with `'; MATCH` payloads is rejected with `E_BAD_REQUEST`). AC-G23 a read-only allowlist rejects any query containing `CREATE|MERGE|DELETE|SET|DROP|COPY|CALL|LOAD|ALTER` before spawn (>= 8 cases). AC-G24 the result parser handles escaped pipes, empty cells, unicode and 0-row tables (>= 8 unit cases) — or, if the spike selects `gitnexus serve` JSON, the JSON mapper has the same case coverage. AC-G25 conformance passes against recorded-output fixtures. AC-G26 a hung child is killed after `queryTimeoutMs` and yields `E_SOURCE_TIMEOUT`; an aborted signal kills the child. AC-G27 `Community` nodes + `MEMBER_OF` rels produce meta-nodes in `overview`/`communityMembers`. AC-G71 a decision record (OD-3) is appended to this item's notes with measured latency of one `cypher` call.
- **Write scope:** `libs/graph-source/src/adapters/gitnexus/**`.
- **blocked_by:** G-1, G-4. **Tier:** T2. **Agent:** `typescript`.

## G-5 — Service: HTTP/WS server, auth, live watcher
- **Goal:** the supervised service: runs the apigen-generated Fastify routes (no hand-written REST router) over `GraphSource` instances via `createClient()`, plus front gate, static serving, `ws` event channel and watcher (tested with mock sources; real adapters wired by G-11).
- **AC:** AC-G28 default bind is `127.0.0.1` and the public bind goes through `listenGuarded` (already-running => exit 0) whether the listener is the front gate or apigen's (OD-0f decides which; the AC holds either way); `bind_address` non-loopback with empty `auth_token` exits non-zero before listening (test). AC-G29 every non-GET HTTP method on `/api/**` returns 405 `E_METHOD_NOT_ALLOWED` (front gate) and no route handler is reachable by it; WS messages other than `subscribe|unsubscribe|ping` close the socket with 1008. AC-G30 a request with a `Host` outside the allowlist gets 403 `E_FORBIDDEN_HOST`; a WS upgrade with a mismatched `Origin` gets 403; no `Access-Control-*` header is ever emitted. AC-G31 with `auth_token` set, missing/incorrect bearer => 401 and the comparison is constant-time (`crypto.timingSafeEqual`). AC-G32 every error response follows the canonical-status + domain-code mapping table in API-CONTRACT.md B0 (table-driven test over all `ErrorCode`s). AC-G33 watcher polls a source's `watermark()` only while >= 1 subscriber exists and emits `source-changed` within 2x `poll_ms` of a change (fake timers); zero subscribers => zero polls and the source is closed after `idle_release_ms`. AC-G34 `maxNodes` above 2000 is clamped and the response carries `clamped`. AC-G35 `/_meta/health` and `listSources` never open a store; an unopened source reports `idle`, never `ready`. AC-G36 no `process.env` read in `src` other than host-injected `SOX_CONFIG_*` (grep test; ADR-0013). AC-G72 `extension.json` validates (`scripts/validate-manifests.ts`), `lifecycle.singleton:true`, typed `config_schema` per ARCHITECTURE D10, unknown `flavor` => startup error. AC-G73 SIGTERM closes all sources and the listener within `stop_timeout_ms` (test).
- **Write scope:** `extensions/services/graph-explorer/**` except `web/**` and `README.md` (the generated route layer is NOT in this scope — it comes from G-1b output).
- **blocked_by:** G-1b. **Tier:** T3. **Agent:** `typescript` (reviewed by `security` for AC-G28..G31).

## G-6 — Web app scaffold, typed API client, state
- **Goal:** Vite + React + TS project, wire-type-only API client, window-merge state store, error handling, WebGL2 capability gate, system-font CSS baseline (no CDN).
- **AC:** AC-G37 `nx build graph-explorer-web` emits `dist/index.html` and a scan finds zero `http(s)://` URLs to non-loopback hosts in `dist`. AC-G38 the app talks to the API only through the `openapi-fetch` client typed by the generated `schema.d.ts` (G-1b): a grep/lint test fails on any `fetch(`/`XMLHttpRequest` outside `src/api/client.ts` (one generic factory, no per-endpoint functions) and on any import from `@adhd/sox-graph-source` other than `/wire` types. AC-G39 client maps every `ErrorCode`; retries only `retryable` errors with bounded backoff (unit). AC-G40 window merge is idempotent and order-independent: merging the same `GraphWindow` twice yields deep-equal state; removing a meta-node on expand drops its aggregated edges (unit). AC-G74 a missing WebGL2 context renders a visible message (jsdom test with stub). AC-G68 `npx nx run graph-explorer-web:generate` (`openapi-typescript`, exact-pinned) emits `src/api/generated/schema.d.ts` from the committed `openapi.json`; a `generate-check` target regenerates to a temp dir and fails on any byte difference (negative control: a one-byte edit => non-zero).
- **Write scope:** `apps/graph-explorer-web/**` (incl. `src/api/generated/**`) except `src/canvas/**`, `src/panels/**`, `src/live/**`; `tsconfig.base.json` untouched; `pnpm-lock.yaml`.
- **blocked_by:** G-0, G-1b. **Tier:** T2. **Agent:** `ui`.

## G-8 — GraphCanvas (rendering, LOD, expand/collapse)
- **Goal:** implement the `GraphCanvas` component per UI-SPEC using the library chosen in G-0.
- **AC:** AC-G41 on a 5k-node window the median pan/zoom frame rate is >= 30 fps (same method as AC-G1, trace attached). AC-G42 clicking a meta-node replaces it with its members; collapse restores the meta-node; existing node positions change by 0 (unit on the layout merge function). AC-G43 labels visible <= N (config constant) at any zoom and only above the zoom threshold or for top-N by degree (test on the reducer). AC-G44 hover shows a tooltip without re-rendering the whole graph (render-count assertion). AC-G75 `FrontierStub` renders as a "+N more" affordance whose click requests the next cursor page.
- **Write scope:** `apps/graph-explorer-web/src/canvas/**`.
- **blocked_by:** G-6, UI-SPEC. **Tier:** T3. **Agent:** `ui`.

## G-9 — Panels: source switcher, search, filters, inspector
- **Goal:** implement the non-canvas UI per UI-SPEC.
- **AC:** AC-G45 search is debounced 250 ms, keyboard navigable (arrow/enter/esc), selecting a hit centres the node and loads its neighbourhood. AC-G46 inspector renders every property of `NodeDetail` and axe reports 0 serious/critical violations on all panels. AC-G47 kind/rel filters change the request params exactly (`rels`, `kinds`) and are reflected in the URL. AC-G48 the source switcher lists `/sources` and shows `idle`/`unavailable` states distinctly.
- **Write scope:** `apps/graph-explorer-web/src/panels/**`.
- **blocked_by:** G-6, UI-SPEC. **Tier:** T2. **Agent:** `ui`.

## G-10 — Live updates client
- **Goal:** WebSocket client, resubscribe, refetch-and-merge on `source-changed`.
- **AC:** AC-G49 on `source-changed` the visible window is refetched and merged with selection and node positions preserved (unit with fake WS). AC-G50 on socket loss the UI shows a stale banner and reconnects with capped exponential backoff (fake timers); on reconnect it resubscribes. AC-G51 no full re-layout is triggered by an update that adds < 10% new nodes (spy on the layout function).
- **Write scope:** `apps/graph-explorer-web/src/live/**`.
- **blocked_by:** G-6, UI-SPEC. **Tier:** T2. **Agent:** `ui`.

## G-11 — Integration: real adapters wired, assets staged, packaged
- **Goal:** register `store` and `gitnexus` flavors in the service, stage web assets into the bundle (decide OD-4), nx build ordering, install defaults for sources.
- **AC:** AC-G52 `npx nx build graph-explorer` produces a bundle that serves `GET /` (200, `text/html`) and a hashed asset with `Cache-Control: ... immutable`; unknown non-API paths return `index.html`. AC-G53 install into a sandbox project scope succeeds and `soxe service status graph-explorer` reports loaded with exactly one live pid. AC-G54 `node scripts/smoke-test.mjs --extension graph-explorer` reports `summary.failed === 0`. AC-G55 OD-4 decision recorded (`sox.assets` vs copy) with the evidence (bundler log line `asset ... auto-discovered` or the copy step). AC-G55b `git diff --exit-code registry/index.json` is clean.
- **Write scope:** `extensions/services/graph-explorer/**` (incl. `web/`), `apps/graph-explorer-web/project.json`, `tools/guards-manifest.mjs` only if a guard needs it.
- **blocked_by:** G-2, G-3, G-5, G-6. **Tier:** T2. **Agent:** `typescript`.

## G-12 — Shared-scaffold e2e and live verification
- **Goal:** the single e2e and the executed live playbook (ARCHITECTURE §6).
- **AC:** AC-G56 `tools/e2e/graph-explorer.e2e.test.mjs` passes: fixture 12k nodes/3k communities, REST (schema, overview, neighbourhood clamp, search, members), WS (hello, subscribe, `source-changed` after a fixture write by the test), static `/`. AC-G57 sha256 of the fixture db file is identical before and after the read-only run. AC-G58 (requires OD-1 accepted) live run on the real `memory` source: `memory_ping` healthy before and after, no new `.tshm.stale-*`/`-wal` files attributable to the run, `idle` reported after `idle_release_ms`. AC-G59 browser trace: console errors 0, network requests only to `127.0.0.1`, >= 30 fps on a >= 2k-node window, a11y snapshot attached. AC-G60 PR-ready report in CONTRIBUTING §5.2 format committed under `docs/reporting/` with exit statuses pasted.
- **Write scope:** `tools/e2e/graph-explorer.e2e.test.mjs`, `tools/e2e/fixtures/graph-explorer/**`, `docs/reporting/graph-explorer-live-verification.md`.
- **blocked_by:** G-8, G-9, G-10, G-11. **Tier:** T2. **Agent:** `qa`.

## G-13 — Docs and routing
- **Goal:** user/dev documentation and discoverability.
- **AC:** AC-G61 `extensions/services/graph-explorer/README.md` documents install, config keys, auth stance, read-only guarantee, how to add a `GraphSource` flavor. AC-G62 `docs/routing/INDEX.md`/`ROUTER.md` regenerated by `scripts/build-routing-index.ts` list the three projects (no hand edit). AC-G63 `CONTRIBUTING.md` gains a "graph explorer" subsection in §2 pointing at ARCHITECTURE §6. AC-G64 ARCHITECTURE.md open decisions OD-0..OD-6 each carry a recorded outcome or a filed ADR proposal reference.
- **Write scope:** `extensions/services/graph-explorer/README.md`, `libs/graph-source/README.md`, `docs/routing/**` (generated), `CONTRIBUTING.md`, `docs/design/graph-explorer/ARCHITECTURE.md` (decision outcomes only).
- **blocked_by:** G-12. **Tier:** T1. **Agent:** `doc-steward`.

## Scope-disjointness check

Parallel-eligible sets (no shared write paths): {G-0, G-1} -> G-1b -> {G-4, G-5, G-6} -> {G-2, G-3, G-8, G-9, G-10}. Shared files serialised by edges: `tsconfig.base.json`/`pnpm-lock.yaml` (G-1 then G-1b then G-6 — each relocks in its own commit); `extensions/services/graph-explorer/**` (G-5 then G-11 then G-13 README only).
