# Graph Explorer — Architecture Specification

**Status:** Proposed (spec only; no code), 2026-10-21. Plan branch `plan/graph-ui` off `73766855`.
**Companions:** [`API-CONTRACT.md`](./API-CONTRACT.md) (wire + `GraphSource` types — normative),
[`ITEMS.md`](./ITEMS.md) (work items with ACs). React component specs: `UI-SPEC.md` (ui-designer, authored from the contract).

## 1. Summary

Add a read-only web graph explorer that serves one UI over every sox graph database. Three layers:
(1) a private lib `libs/graph-source` defining the `GraphSource` adapter contract plus two adapters
(sox `graph-store` databases; GitNexus code graphs); (2) a singleton **service extension**
`extensions/services/graph-explorer` serving an **apigen-generated** HTTP API (code-first: the exported
functions in `libs/graph-source/src/api/graph-api.ts` are the contract), a WebSocket event channel and the
bundled static app on loopback; (3) a React app `apps/graph-explorer-web` rendered with **Sigma.js + graphology** (WebGL).
The server never returns more than a bounded window (neighbourhood, community meta-nodes); layout is
client-side in a worker; the stores are only ever opened read-only and released when idle.

## 2. Inventory — which graph databases exist (from `rg`/`ls`, 2026-10-21)

| Store | Location | Engine / schema | How it is owned | Adapter surface used here |
|---|---|---|---|---|
| Memory | `~/.memory/memory.db` (461 MB; siblings `memory-dev.db`, sandbox dbs) | `graph-store` `node`/`edge` tables on `store-adapter` (Turso `multiprocess_wal`, SQLite fallback); kinds `episode,entity,claim,community,session,generic`; `MEMBER_OF` edges to `community` nodes (`libs/data/graph/graph-store/src/index.ts:333`, `libs/memory-core/src/cluster.ts:521`) | `memory-server` service (ADR-0007, ADR-0012) | `GraphBackend`: `getNode(ByUid)`, `getNodesByIds`, `queryNodes` (keyset `after`), `searchNodes` (FTS), `countBy`, `getEdges({srcs,dsts,rels})` batched (`index.ts:555`), `getSubgraph`; precedent for read-only peers: `openDbReadOnly` (`libs/memory-core/src/db.ts:1204`; in-owner-process precedent — see OD-1) |
| Backlog (incl. plans) | `~/.adhd/backlog/production/data/backlog-v2.db` (1.5 GB) and legacy `backlog.db` | same `graph-store` schema; open `kind`/`rel` vocabulary (ADR-0010); code lives in the **external** repo `/Users/nix/dev/node/adhd` (`entrypoint/backlog`), which consumes `@adhd/sox-graph-store` | `backlog` CLI/MCP (single-writer tier proposed by ADR-0015, not shipped) | identical `GraphBackend`; kinds/rels discovered via `schema()`, never hard-coded |
| Code graph | `<repo>/.gitnexus/lbug` (LadybugDB; this repo: 48,660 nodes / 80,366 edges / 951 communities per `.gitnexus/meta.json`) | node tables `Function, Class, Method, Interface, File, Folder, Const, Community, Process, ...`; relations in one `CodeRelation` rel table typed by `r.type` (`CALLS, IMPORTS, DEFINES, MEMBER_OF, STEP_IN_PROCESS, ...` — verified via `gitnexus cypher -r sox`) | `gitnexus` CLI/MCP server | `gitnexus cypher -r <repo> <query>` (returns `{markdown,row_count}`); `gitnexus serve` exists (HTTP for GitNexus's own web UI) |
| Other `*.db` under `~/.adhd`, `~/.memory/sandbox` | agent registries, reaper, captures | not graph-store; non-graph | n/a | **Out of scope v1.** Any future store implements `GraphSource` and registers a flavor. |

Not found: a separate plan graph (plans live in the backlog graph — ADR-0011/0015 context) and no other
graph-store consumer database. `libs/data/search/semantic` and `libs/data/analysis` consume graph-store as
libraries, not as separate stores.

Volume facts used for design: GitNexus index above; memory/backlog node counts were **not measured** here
(file sizes only) — G-2 AC-G18 measures them on synthetic 12k-node / 3k-community fixtures and G-12 on the live stores.

## 3. Binding constraints and how the design meets them

| ADR / spec | Constraint | Design response |
|---|---|---|
| ADR-0006 | Public pkgs bundle private; live objects via DI | All new packages are **private** (no third party gains from installing them alone); the service bundles `libs/graph-source` via the Model-A esbuild bundler. Adapters receive their store handle by construction (DI), never via module singletons. |
| ADR-0007 (D4, D7 in force) / ADR-0012 | One writer process + N listeners, remote-first (D4); lease is not a writer lock (D7); Turso writers serialised across processes (ADR-0012). Do not reopen the write-serialisation debate | The explorer **never writes**. The default opener (behind the `StoreOpener` seam; **OD-1 must be accepted before it touches a live store**) opens `store-adapter` with `readonly:true, allowFtsInReadonly:true`. That open is a *soft* readonly: native handle is writable, guarded at app level, and it **still takes a lease + opener entry** (`turso-adapter.ts:1198-1202`). Therefore: lazy open, `idleReleaseMs` (default 30 s) close, and no held connection while idle, so offline rebuild/maintenance (`openOfflineExclusive` refuses on live openers) is not blocked for long. See Open Decision OD-1. |
| ADR-0019 | Native-chain deps load lazily via a non-literal specifier; absence => typed error naming the specifier | Turso/better-sqlite3 drivers reached through `store-adapter` are imported lazily inside `StoreOpener`, never at module load; a service started with only the `gitnexus` source never loads them (AC-G76). |
| ADR-0004 | Data root `SOX_ECOSYSTEM_HOME` (default `~/.adhd/sox-ecosystem/`), per-scope layout, ownership index | Any service logs/state live under `<data-root>/graph-explorer/`; v1 needs no persistent state (token is typed config). Install placement goes through the standard installer so the ownership index records it. |
| ADR-0010 | `node.kind`/`edge.rel` are open strings | Contract uses `string`; styling comes from `schema()` + `colorKey` palette slots, never an enum. |
| ADR-0013 | Feature switches are typed config, never env | `config_schema` in `extension.json` (port, bind_address, auth_token, sources[], idleReleaseMs, pollMs, limits). No `GRAPH_EXPLORER_*` env toggles; AC-G36 greps for `process.env` reads. Live updates, search, etc. are default-on. |
| ADR-0015 (proposed) | Backlog wants a daemon tier; direct opens are the current reality | Backlog source is a plain `graph-store` source; if ADR-0015 ships, only the factory swaps (OD-2). |
| apigen (sister repo `@adhd/apigen-*`, pre-1.0) | Contract is code-first; no apigen dependency exists in this repo today (`docs/reporting/memory/findings/2026-10-14-apigen-memory-swap-risk.md`) | New devDependency set pinned exactly (`apigen-cli 0.2.14`, `core-client 0.3.6`, `plugin-api-fastify 0.2.10`, `codegen-openapi 0.2.7`, `plugin-ir-cache` pinned at spike); generated artifacts committed + drift gate; explorer is a **new, additive** surface so the memory-swap risks (flat-arg stdio, tool renames, writer-peer bypass) do not apply. See §4 D11. |
| ADR-0021 + registry-release-only | Never write `registry/index.json` | No registry row; installs from the local dir (no checksum gate). |
| `extension-bundling.md` | CJS single-file bundles; static assets via `sox.assets` auto-discovery (`tools/bundle-extension.cjs:236-273`, `:493-502`) | Web assets are declared as an asset dir; G-11 first verifies auto-discovery honours the service's *own* `package.json` (the scanner iterates inlined packages) — if not, a staged copy step in the service `build` target (OD-4). |
| `service-lifecycle.md` `[inv:singleton]`, `[inv:list-never-lies]` | one instance per key; never report RUNNING unverified | `lifecycle.singleton:true`, `health: http-get /_graph-explorer/health`. Health reports per-source `ready|idle|unavailable` and opens nothing — an unopened store is `idle`, never `ready`. Port bind through `@adhd/sox-listen-guard` (`already-running` => exit 0). |
| `libs/data/CLAUDE.md` | data -> data only; data must not import platform | `graph-source` is `area:platform`-tagged (it imports data libs; nothing data imports it). Contract types are dependency-free. |
| AGENTS.md | nx targets only; typecheck mandatory; no empty catch; pnpm | every project gets `build, lint, test, typecheck`; all catches trace via `@adhd/sox-*` telemetry; new workspace edges => relock in same commit. |

## 4. Decisions

**D1 — Package shape: lib + service extension + app (not a single extension).** A service extension
(`type: service`, precedent `extensions/services/tokenguard`: singleton, background, `http-get` health,
`private:true`) is the only existing type that supervises a long-running HTTP listener with install/
upgrade/OS-unit support. The React app is a separate nx project so Vite tooling and React deps stay out
of the server bundle; its output is staged into the service. The adapter contract is a lib so a future
CLI/MCP consumer can reuse it. Alternatives rejected: (a) an `mcp-server` extension — MCP is a tool
channel, not a browser origin; (b) extending `gitnexus serve` — covers one store, outside this repo;
(c) one fat package — couples Vite/React toolchain to the supervised bundle.

**D2 — Layout.**

```
libs/graph-source/                     @adhd/sox-graph-source (private, area:platform)
  src/contract/{wire.ts,graph-source.ts,errors.ts}   # API-CONTRACT.md A+B; subpath ./wire is type-only
  src/api/graph-api.ts                 # THE contract: apigen source (exported functions, API-CONTRACT.md B0)
  src/api/generated/{openapi.json,ir-cache.json}    # committed apigen output; drift-gated
  src/window/                          # shared windowing/budget/stub/cursor helpers (G-4)
  src/adapters/store/                  # StoreGraphSource over graph-store (G-2)  subpath ./store
  src/adapters/gitnexus/               # GitNexusGraphSource over `gitnexus cypher` (G-3)  subpath ./gitnexus
  src/conformance/                     # runGraphSourceConformance (G-1)
extensions/services/graph-explorer/    @adhd/sox-extension-graph-explorer (private)
  extension.json  package.json  project.json  src/{server,gate,auth,live,config,index}.ts  web/ (staged build output)
apps/graph-explorer-web/               @adhd/sox-graph-explorer-web (private) Vite + React 18/19 + TS
  src/{api,state,canvas,panels,live}/   # api/ = generated schema.d.ts + a 1-file openapi-fetch factory; no per-endpoint code
```

**D3 — GraphSource contract:** `API-CONTRACT.md` §B. Read-only by construction: no write method, no
client-supplied query strings. Neighbourhood windows, community meta-nodes, keyset pagination, schema
introspection, abortable calls, cheap `watermark()`.

**D4 — Adapters.**
- *StoreGraphSource* (graph-store): one class for memory **and** backlog (they share the schema).
  Windows are assembled with batched `getEdges({srcs|dsts, rels})` (chunked at `EDGE_READ_CHUNK=500`,
  `index.ts:528`) and `getNodesByIds` — never a `rel`-only scan (the O(store) trap documented in
  `docs/spec/graph-store-batched-edge-read.md`; the backlog store is 1.5 GB). Ids on the wire are `node.uid`
  (stable), mapped to rowids inside the adapter. Overview = `kind='community'` nodes + aggregated
  `MEMBER_OF` counts; stores with no community nodes fall back to top-N by `importance`/degree.
  Search = `searchNodes` (FTS) with name-prefix fallback when `capabilities.fullTextSearch=false`.
  Watermark = composite of index-backed O(log n) maxima (node rowid, node updated-at, edge `t_created`); G-2 verifies the exact columns/indexes exist and returns `null` (no push) if any would need a scan.
  A *profile* (memory/backlog/generic) is chosen by the kinds present, only to pick `StyleHint`s and label
  fields; behaviour never branches on it.
- *GitNexusGraphSource*: spawns `gitnexus cypher -r <repoName> <query>` with `shell:false`, a fixed
  query-builder over validated identifiers, and a read-only allowlist (`MATCH/WHERE/RETURN/WITH/ORDER/LIMIT/SKIP`;
  any `CREATE|MERGE|DELETE|SET|DROP|COPY|CALL|LOAD|ALTER` rejected). Result parsing: the CLI emits a markdown
  table inside JSON — brittle; G-3 includes a time-boxed check of `gitnexus serve` for a JSON endpoint and
  chooses the parser accordingly (OD-3). Communities map to `Community` nodes + `MEMBER_OF`. Watermark =
  `.gitnexus/meta.json` `indexedAt`/`lastCommit`. Unit tests mock `child_process.spawn` (no real gitnexus).

**D5 — Serving layer.** Routes are **generated, not hand-written**: the service extracts `graph-api.ts`
and hands the descriptor to `@adhd/apigen-plugin-api-fastify` `run()` programmatically (the backlog
precedent builds its package this way rather than via `apigen generate`), with `createClient()` supplying
the `GraphApiCtx` (source registry + abort signal) and `plugin-health` mounting `/_meta/health`. Static
files and the `ws` (MIT) event channel are the only hand-written serving code. Host/Origin/auth/405 checks
run in a **front gate** (Fastify `onRequest` hook if the plugin exposes the instance; otherwise a thin
`node:http` gate in the same process that validates then forwards — spike G-1b/G-5 decides, OD-6). Loopback default `127.0.0.1`,
port default **3199** (3099 is memory-server), bound via `listenGuarded`. **Auth stance:** loopback-only is
the default and needs no token, but is defended against browser-borne attacks: `Host` header allowlist
(`127.0.0.1:<port>`, `localhost:<port>`) -> else 403 (DNS-rebinding), WS `Origin` must match, no CORS headers
at all (same-origin app). Non-loopback `bind_address` **requires** `auth_token` (constant-time bearer
compare) or the service refuses to start — same rule as memory-server TR-2. With a token set, only `/api/v1/**` and the WebSocket require it; the static app and `/_meta/health` (status only) do not, so the SPA can load and prompt (API-CONTRACT B0b; the WS token travels only as a `bearer.<token>` subprotocol, never in the URL). **Read-only enforcement is
layered:** (1) contract has no write verbs; (2) every apigen operation is primitive-param => `GET`, the generated OpenAPI is gated to contain zero non-GET methods (AC-G67), and the front gate answers 405 to any other method; (3) WS accepts only
`subscribe|unsubscribe|ping`; (4) store adapters are opened `readonly:true` and wrapped so any write call
throws; (5) conformance + spy tests (AC-G16). **Single-writer respect:** the service never opens a store for
writing, holds connections only while serving, and closes on idle/shutdown (`close()` in the service's
SIGTERM path, with grace-margin discipline per lifecycle spec §8.1a).

**D6 — Data volume strategy (stores ~12k nodes, thousands of communities).** The client never receives the
whole graph. (a) *Overview*: community meta-nodes (id, memberCount, memberKinds) with aggregated
inter-community edges (`weight` = underlying edge count), ranked by size, cursor-paged (<= 500). (b) *Click to
expand*: `communityMembers` swaps the meta-node for its members in place (budgeted, paged). (c) *Neighbourhood
windows*: depth 1..3, `maxNodes` default 400 / hard cap 2000 (server clamps and says so), per-node fan-out cap 25
with exact `FrontierStub{hiddenCount}`; deterministic ranking (importance, degree, id). (d) *LOD on the client*:
labels only above a zoom threshold or for top-N by degree; edges simplified when zoomed out; tooltips on hover
only. (e) *Layout never on the server*: ForceAtlas2 in a worker, seeded near the expanded parent; existing nodes
stay pinned during incremental merges (no full re-layout). (f) Budgeting: every query has `queryTimeoutMs`
(default 10 s) and an `AbortSignal` (killed on client disconnect).

**D6a — Window completeness (UI-SPEC §11 resolutions).** Every window node carries `communityId` and `validTo` when known; `getCommunityMembers` additionally returns `externalEdges` (aggregated edges to other collapsed meta-nodes) and the new `getEdgesBetween` operation lets the client reveal plain edges between new nodes and already-visible nodes (<= 200 ids per side, client-chunked). `GraphWindow.edges` stays strictly induced so budget accounting remains exact. Contract is now **9 operations**.

**D7 — Live updates (default-on, polling-based, no CDC).** Server polls each *subscribed* source's
`watermark()` every `pollMs` (default 3 s) — only while at least one WS client is subscribed to it, so idle =
no lease. On change it pushes `source-changed{watermark}`; the client refetches the *visible window* and
merges (selection and positions preserved). Sources whose watermark is `null` get no push; the UI shows a
manual refresh. Rejected: tailing the WAL / change-data-capture (engine-specific, fragile with Turso
`multiprocess_wal`), and DB triggers (would require a writer).

**D8 — Visualization library: Sigma.js (v4) + graphology + `@react-sigma/core`; fallback Cytoscape.js.**
Live evaluation by `researcher` (npm registry/bundlephobia 2026-10-21; scalability ceilings are NOT
benchmark-backed — a spike gates adoption, item G-0):

| Library | Ver / modified | gz size | Renderer | Verdict |
|---|---|---|---|---|
| sigma | 4.0.3 / 2026-10-15 (v4 released 2026-10-08) | 96.5 kB | WebGL2 | **Chosen** |
| graphology (+forceatlas2 worker, louvain) | 0.26.0 | 12.8 kB | data/layout | **Chosen (companion)** |
| @react-sigma/core | 6.0.0 / 2026-10-14 | 3.3 kB | React 18/19 wrapper | **Chosen** |
| cytoscape (+fcose, expand-collapse, react-cytoscapejs) | 3.34.4 | 136.8 kB | Canvas2D | **Fallback** (compound nodes/expand-collapse mature; ~1-5k node smooth, LOW-confidence) |
| @antv/g6 | 5.1.1 | 399.8 kB | Canvas/SVG/WebGL | Reserve only (heavy, no React wrapper) |
| react-force-graph(2d) | 1.29.2 | 59.8 kB | Canvas2D/three | Rejected: physics-first, no clustering/LOD |
| vis-network | 10.1.2 | 118 kB | Canvas | Rejected: low ceiling, no React wrapper |
| d3-force | 3.0.0 (2022) | 5.7 kB | none | Rejected as viewer (layout only) |
| @xyflow/react | 12.12.0 | 60 kB | DOM/SVG | Rejected: editor, chokes ~1k nodes |
| @cosmograph/cosmos(.react) | 3.4.1 | 163.8 kB | GPU WebGL | Rejected: **CC-BY-NC-4.0** non-permissive |
| reagraph | 4.32.0 | 385 kB | three.js | Rejected: heavy, low ceiling, 21 deps |
| ngraph.graph | 20.1.2 | - | none | Rejected: no viewer |

Rationale: only WebGL options give headroom for 2-5k visible nodes with typed styling; MIT throughout; React
wrapper tiny; layout/communities from graphology. **Risk:** sigma v4 is ~2 weeks old (programs rewritten,
WebGL2-only, declarative styles API; researcher did not read the migration guide). Mitigations: exact-version
pins; the canvas sits behind a `GraphCanvas` interface (UI-SPEC) so Cytoscape can replace it; **G-0 spike
decides v4 vs v3 (`sigma@3` + `@react-sigma/core@5`) vs Cytoscape before any canvas work** with measurable
gates (AC-G1..G4). Meta-nodes are server-aggregated ordinary nodes (sigma has no built-in compound nodes) — no
client-side clustering needed.

**D11 — apigen contract pipeline.** `graph-api.ts` (exported functions, primitive params only, `ctx` first
param) -> `nx run graph-source:generate` runs the pinned generators (`extract()` + `toOpenApi()` -> `generated/openapi.json`; `npx @adhd/apigen-cli generate --source libs/graph-source/src/api/graph-api.ts --type ir-cache --opt cache=artifact` -> baked `generated/ir-cache.json`, so the bundled service never needs the `.ts` source or the TypeScript compiler at runtime) -> `nx run graph-explorer-web:generate` runs `openapi-typescript` on that document into `src/api/generated/schema.d.ts`. All outputs are committed. `nx run graph-source:generate-check` (wired into `lint` via `dependsOn`) regenerates into a temp dir and fails on any byte difference (AC-G66). The React app consumes **only** the typed `openapi-fetch` client built from `schema.d.ts` (AC-G38); no `fetch(` appears outside that factory (lint/grep test). Because no apigen package emits a fetch client (verified by search of `packages/apigen`, `codegen`, `plugins`; `ts-types` is declarations only and is deliberately not generated since it would have no consumer), the generic `openapi-fetch` is the one third-party runtime piece of the client path; if apigen later ships a client emitter, swap it in behind the same factory (OD-0).

**D9 — Build and serve.** `apps/graph-explorer-web`: Vite production build (hashed assets, no CDN, no
external fonts; system font stack), output staged to the service's `web/` dir and served by the service with
`index.html` fallback. Build order via nx `dependsOn`. A test scans `dist` for external `http(s)://` URLs
(AC-G37). WebGL2 requirement is surfaced by a capability check with a visible error (not a blank page).

**D10 — Config (typed, in `extension.json` `config_schema`).** `port` (3199), `bind_address` ("127.0.0.1"),
`auth_token` (""; required iff non-loopback), `idle_release_ms` (30000), `poll_ms` (3000),
`query_timeout_ms` (10000), `sources[]`: `{id, label, flavor:'graph-store'|'gitnexus', dbPath?|repo?}` with install
defaults seeding `memory` (`~/.memory/memory.db`) and backlog (`~/.adhd/backlog/production/data/backlog-v2.db`) if the files exist.
Unknown `flavor` => startup error naming it.

## 5. Testing strategy

- **Unit (vitest via nx):** contract/window helpers (property tests: budget, stub accuracy, determinism,
  cursor exactness); StoreGraphSource over the repo's sqlite fixture and `mock-adapter.ts` with a *spy* that
  asserts read-only + batched edge reads; GitNexusGraphSource with **`child_process.spawn` mocked** (args,
  `shell:false`, allowlist, parser edge cases, timeout/kill); server with in-process listen on port 0 (auth,
  405, Host/Origin, clamping, WS control-only, watcher with fake timers); web with jsdom/Testing Library and
  the sigma canvas mocked behind `GraphCanvas`. No unit test touches a real store, network, or `gitnexus`.
- **Conformance:** every adapter runs `runGraphSourceConformance` (API-CONTRACT §B behavioural contract).
- **One shared-scaffold e2e (G-12):** `tools/e2e/graph-explorer.e2e.test.mjs` builds one throwaway sqlite
  graph-store fixture (12k nodes, 3k communities via the graph-store write API), boots the real service entry
  in-process on port 0, and walks REST + WS + static serving; the same scaffold optionally drives
  Chrome (browser-testing skill) for the live playbook. Asserts the fixture db sha256 is unchanged afterwards.
- Tests naming BL ids: none required (no backlog item is being resolved by a fix); AC ids are cited in test names.

## 6. Live verification playbook (per CONTRIBUTING.md §1, §2.3 service, §2.9 data lib, §2.10 platform lib)

1. Pre-ship §1: `npx nx run-many -t build,lint,test,typecheck -p graph-source,graph-explorer,graph-explorer-web`;
   `gx impact` on any touched shared symbol (none expected — all code is new); `git diff --exit-code registry/index.json`.
2. Tree-state quote: `node tools/check-suite-tree-state.mjs --project graph-explorer` with each suite result.
3. Smoke: `node scripts/smoke-test.mjs --extension graph-explorer` then full `node scripts/smoke-test.mjs` — `summary.failed === 0`.
4. Install in a *sandbox project scope*: `node bin/soxe install graph-explorer --scope project` (backup configs first per §1.5/§3);
   `node bin/soxe service enable graph-explorer`; `soxe service status graph-explorer` shows loaded, one live pid.
5. Error-log gate: `node tools/check-service-error-logs.mjs --service graph-explorer` exits 0.
6. Live store check (read-only proof): `memory_ping` healthy before/after; `ls ~/.memory/memory.db*` shows no new
   `-wal`/`.tshm.stale-*` files created by the run; open the UI, load overview of `memory`, expand a community,
   search, then wait `idle_release_ms` and confirm `/api/v1/sources` reports `idle`.
7. Browser (browser-testing skill, chrome-devtools MCP): navigate `http://127.0.0.1:3199/`, capture console (0 errors),
   network (only the loopback origin), a performance trace of pan/zoom on a >= 2k-node window, a11y snapshot.
8. Tear down: `soxe service disable graph-explorer`, `soxe uninstall`, restore host config backups; verify installed dir
   leftover-free. Record the report in the PR using CONTRIBUTING §5.2.

## 6a. Contract gap resolutions (from UI-SPEC §11; all closed, changes stated)

| Gap | Decision | Where |
|---|---|---|
| C-1 (blocker) | `GraphWindow.externalEdges?: WireEdge[]` on `getCommunityMembers`: aggregated edges (`aggregated:true`, `weight`=underlying count) from a returned member to a community meta-node not in `nodes`; top 200 by weight, `truncated` honest; client attaches iff target meta-node visible. `edges` stays induced. | API-CONTRACT A, B cases 11; AC-G79, AC-G83 |
| C-2 | New 9th operation `getEdgesBetween(sourceId, fromIds[], toIds[], rels?) -> EdgeSet`; <= 200 ids per side (client chunks), result <= 500, never a `rel`-only scan. A known-set param was rejected (URL size, cache-unfriendly). | B0, case 12; AC-G79, AC-G83 |
| C-3 | `WireNode.communityId?: NodeId` (one per node, lowest id if several), filled with one batched `MEMBER_OF` read per window. | A, case 13; AC-G79 |
| C-4 | No code builds URLs/op names; hooks call `client.GET(<typed path key>)`, `OPS satisfies Record<GraphApiFn, keyof paths>`. apigen facts read from source: `operationId = op.id` (`codegen/openapi/src/lib/to-openapi.ts:136`), route = `routePrefix + plan.http.route` identical to OpenAPI `paths` (`apigen-plugin-api-fastify/src/lib/run.ts:187`). Unconfirmed (apigen docs disagree on kebab vs camel path): G-1b records exact ids/paths for all 9 ops. UI-SPEC's assumed `/api/v1/graph/<operationId>` is superseded. | B0a; AC-G77, AC-G82 |
| C-5 | Error body is apigen's `{code, message, details}` (not `{result}`); `details = {domainCode, retryable, sourceId?, hint?}` (`DomainErrorDetails`). apigen carries `details?: unknown` (`apigen-base-errors/src/lib/errors.ts:94-118`), so no message-prefix hack. | A, B0; AC-G69 |
| C-6 | `getOverview(sourceId, kinds?, limit?, cursor?)`; `kinds` only affects the no-community fallback. | B0, case 14 |
| C-7 | **Dropped:** `capabilities.propertyFilter` removed from the contract; no property-filter operation in v1 (UI does not render one). | A |
| C-8 | `WireEdge.props?` (<= 8 keys, display subset) + `createdAt?`; no edge-detail operation in v1. | A |
| C-9 | Repeated-key arrays (`style: form, explode: true`) with `querySerializer`; verified by AC-G78; documented comma-joined-string fallback if apigen coercion forces it. | B0a; AC-G78 |
| C-10 | `WireNode.validTo?: IsoTime` for temporal sources. | A |
| C-11 | Static app and `/_meta/health` served without a token; `/api/v1/**` and WS require it when `auth_token` is set; `TokenGate` + `sessionStorage` + `Authorization: Bearer`; WS via `bearer.<token>` subprotocol; `?token=` **removed** from the contract (leaks via logs/Referer). | B0b; AC-G81, AC-G84, AC-UI35 |

Item-structure resolutions: AC-UI22/35-43 attach to **G-6** (hooks, URL state, shell, `TokenGate`, `LayoutEngine` interface file `src/state/layout-engine.ts`); **G-9** owns every status component (`StatusBar`, `BannerStack`, `LiveAnnouncer`, `LiveStatus`, `ErrorDetails`) under `src/panels/status/**`, rendering store slices that G-10 writes; **G-10** has no components and tests AC-G51 against an injected `LayoutEngine` spy (implementation lives in G-8's `src/canvas/layout/**`, so no cross-item dependency); the UI handoff is item **G-7** with AC-UIH1..UIH6. Changes forced by the gaps: 8 -> 9 operations, `propertyFilter` removed, `?token=` removed, error transport fixed to `details`.

## 7. Skeptical assessment (debt)

- **Surface area:** new React/Vite/sigma toolchain is the repo's first front-end app (no `react`/`vite` at root `package.json`).
  Debt: dependency upkeep and a second build pipeline. Contained by keeping it a leaf nx project, private, and behind `GraphCanvas`.
- **Soft-readonly opens are not free** (lease + opener entry on Turso). Idle release limits but does not remove the effect
  (OD-1). The alternative — a read API exposed by each owning daemon — is cleaner but needs changes in memory-server and the
  external backlog repo; deferred as the migration target, not built now.
- **GitNexus CLI parsing** is a brittle seam (OD-3). Isolated in one adapter with recorded fixtures.
- No env toggles introduced; no optional experimental paths. Live updates, windowing and idle release are always on.
- Sigma v4 age is the largest schedule risk; G-0 is deliberately first and cheap.

## 8. Open decisions (ADR candidates — propose before writing, per catalog process)

- **OD-0 (first, blocking G-1b/G-5/G-6):** you asked for an apigen-generated client over the API. Evidence from `/Users/nix/dev/node/adhd/packages/apigen`: it is code-first (`README.md`: "The source functions are the single source of truth"); output targets are `apigen-plugin-mcp`, `-api-fastify`, `-api-express`, `-cli-output`, `-jsonschema`, `-ts-types` (declarations only, `apigen-plugin-ts-types/README.md`), `-py-flask`, `-py-grpc`, `-java-javalin`, `-ir-cache`, and `codegen/openapi` (`toOpenApi`); `docs/apigen/SPEC.md` §6.1 labels `ts-types` "typed TS client codegen" but it emits type declarations only; **no package emits a fetch client** (searched `packages/apigen/*`, `codegen/`, `plugins/`, `tools/`), and `npm view @adhd/apigen` is 404 (the family is `@adhd/apigen-*`). Design: apigen generates the server routes and the OpenAPI document; the browser client is `openapi-typescript` + `openapi-fetch` over that document. Owner may instead require a custom apigen output plugin for a client (`nx g @adhd/apigen-generator-nx:plugin`, per `entrypoint/apigen-cli/README.md`) — larger, new maintained code. Remaining spike confirmations: (a) OpenAPI 3.1 can be emitted deterministically offline from `graph-api.ts`; (b) `ApiError` can carry structured details (domain code + retryable); (c) the Fastify plugin exposes a hook point for the front gate; (d) the extractor's JSON-Schema subset covers `wire.ts` (apigen's emitters reject `allOf/anyOf`, untagged `oneOf`, `additionalProperties` schemas; `PropValue` recursion and `Record<string,...>` may need reshaping); (e) **runtime shape:** `extract()` reads a `.ts` source file, which a bundled CJS service does not have — confirm the baked-IR path (`ir-cache` artifact mode + `createIrCacheLayer`) lets `plugin.run()` start with live `fns` passed in (not `importPath`), as `entrypoint/backlog` does; (f) **listener ownership:** does `api-fastify` `run()` accept a pre-bound server/fd or only a port? If only a port, `listenGuarded` and the `ws` upgrade attachment conflict with apigen owning the listener — then the front gate owns the public listener and proxies to apigen on an ephemeral loopback port (re-specify AC-G28/AC-G30 accordingly). Outcomes may force wire-type changes; this is why G-1b precedes everything else on the contract. ADR candidate: "apigen is the contract tool for sox web APIs".
- **OD-1 / ADR REQUIRED before live wiring (blocks real-store wiring in G-11 and AC-G58 in G-12, not G-2's fixture work):** may an out-of-process reader open the primary `~/.memory/memory.db` / backlog db as a soft-readonly Turso peer? ADR review: no in-force ADR *forbids* it — ADR-0012 permits multiple processes and ADR-0007 D7 says the lease "is not a writer exclusion lock" — but ADR-0007 D4 sets the target "one writer process, N listeners, remote-first", the apigen-swap finding's recommended path puts fronts "over the UDS backend", and the cited precedents (`openDbReadOnly`, `backup.ts` read-only source open) all run **inside** the owning process, not as a foreign peer. An out-of-process reader is a new topology (it adds `.tshm`/lease participants that offline maintenance must wait out; stale-`.tshm` churn is already visible beside `backlog-v2.db`). Options: (A) soft-readonly peer with idle release (default behind the `StoreOpener` seam); (B) daemon-owned read verbs (memory-server/backlog expose graph-window reads; the explorer is a client) — cleaner, but needs changes in memory-server and the external backlog repo. The seam makes (B) a one-class swap. Needs the owner's decision; ADR candidate touching ADR-0007/0012/0015.
- **OD-2:** Backlog source: direct soft-readonly open (this design) vs. via the ADR-0015 daemon tier when/if shipped.
- **OD-3:** GitNexus transport: `gitnexus cypher` markdown parse vs `gitnexus serve` JSON endpoint (decided in G-3 spike).
- **OD-4:** Asset staging: `sox.assets` on the service's own package vs. explicit copy in `build` (decided in G-11).
- **OD-5:** Sigma v4 vs v3 vs Cytoscape (decided by G-0 against AC-G1..G4).
- **OD-6:** new third-party runtime deps of a bundled service: `fastify` (via apigen plugin), `ws`, and the front-gate placement. Confirm acceptable under the externals policy (`extension-bundling.md` §2) — all pure JS, no native addons.
