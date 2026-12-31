# @adhd/sox-graph-store

## 0.12.5

### Patch Changes

- 9b1f3fe: The published manifest names the external consumer's repository as `PseudoSky/adhd`
  instead of a path on one machine.
- Updated dependencies [9b1f3fe]
  - @adhd/sox-store-adapter@0.13.8

## 0.12.4

### Patch Changes

- 60892e9: Add a bounded, page-keyed edge read: `getEdges({ srcs, dsts, rels })` (also on the tx-scoped `tx.getEdges`), plus the exported `IEdgeQuery` type and `EDGE_READ_CHUNK` / `EDGE_READ_MAX_RELS` constants (89cc3a30).

  `getEdges({ rel })` scans every live edge of the relation (no `rel`-leading index). The new batch forms read only the
  edges incident to a page of node ids via `ix_edge_src_live` / `ix_edge_dst_live`, ordered `(src|dst, rel, rowid)`, chunked so no statement
  binds more than 500 variables in total (ids, `rels` and filters; `rels` is capped at 64 distinct values). `srcs` + `dsts` is linear (one axis chunked), ordered `(src, rel, rowid)`; NaN / non-finite / non-integer / negative ids throw `ConstraintError`. Existing single-key forms are byte-for-byte unchanged. No schema change.

  Shipped as a patch under the PUBLISHING.md "Patch-for-additive-API exception (owner-accepted)": the change is purely additive (new optional query keys, one new exported type and two new constants; no existing call site or exported type changes), and a minor bump on this 0.x package would break every `workspace:^` dependent range and cascade a republish.

- Updated dependencies [34e958c]
  - @adhd/sox-store-adapter@0.13.3

## 0.12.3

### Patch Changes

- Updated dependencies [97e6b4a]
  - @adhd/sox-telemetry@0.4.0
  - @adhd/sox-store-adapter@0.13.1

## 0.12.2

### Patch Changes

- Updated dependencies [2bf37fe]
  - @adhd/sox-store-adapter@0.13.0

## 0.12.1

### Patch Changes

- Updated dependencies [d215fc3]
  - @adhd/sox-store-adapter@0.12.0

## 0.12.0

### Minor Changes

- 0f02825: D-C — the knowledge layer: outcome-gated records, an open facet vocabulary, and
  coverage-aware retrieval.

  **Outcome-gated records.** A knowledge record splits into an IMMUTABLE claim (a
  native `claim` node carrying `meta.facet` + `meta.expectation`, frozen at first
  write — K-I1) and APPEND-ONLY outcomes (each a NEW `episode` node with a
  `meta.outcome` envelope, `DERIVED_FROM` the claim — K-I2). `memoryClaimAssert`
  mints a claim; `memoryOutcomeAppend` appends an outcome; `memoryBack` reads the
  record as decision-backing. The verdict is DERIVED on read (never stored — K-I3)
  and TIERED, not a boolean: `unverified | self-reproduced | independently-reproduced
| replicated | stale | refuted | unknown`, splitting Repeatability (self) from
  Reproducibility (independent) from Replicability (two independent agreeing
  outcomes). `deriveVerdict` is pure and unit-tested, with a negative control that
  collapses it to a boolean and goes RED. No new node kind — so no ADR-0010 D3
  migration for the split.

  **Open facets.** `memoryFacetAdmit` / `memoryFacetPromote` / `memoryFacetList`
  back a governed, open vocabulary stored on `generic` nodes at `meta.facet_term`
  (no new kind). A term is minted `unpromoted`; promotion is a demand gate
  (≥ `config.facetPromotion.minDistinctClaims` distinct claims + a non-empty
  origin). A term is NEVER redefined in place — a changed meaning is a new id
  (`E_TERM_REDEFINED`, K-I5).

  **Coverage-aware retrieval.** `memory_recall` now carries a `CoverageEnvelope`
  and an SR-3 `count` (`eq`/`gte`). It ABSTAINS (returns no results and logs a
  `recall.coverage_gap`) when the candidate set shows no coverage, rather than
  returning the nearest held row (K-I6). Thresholds are typed config
  (`KnowledgeConfig`, ADR-0013) with permissive defaults, reported by `memory_stats`;
  every envelope names the `threshold_source` that decided it.

  **SR-3 / SR-8.** `filters.metadata` adds a store-side `meta.*` predicate
  (`{path, in?, eq?}`). `memory_write_batch` now verifies every supplied structured
  field (topic/tags/importance/summary) — a field that did not persist FAILS the
  item with `E_VERIFY_FAILED` naming it, never a success envelope over a partial
  record (SR-8).

  **graph-store.** `REFUTES` joins `EdgeRel` / `DEFAULT_EDGE_RELS` — additive to
  the already-widened `(string & {})` union, so not a further source break.
  Writing a `REFUTES` edge on an EXISTING store still requires the ADR-0010 D3
  operator-invoked migration; fresh stores accept it from the CHECK-free DDL, and
  reads are unaffected either way.

  New MCP tools: `memory_claim_assert`, `memory_outcome_append`, `memory_back`,
  `memory_facet_admit`, `memory_facet_promote`, `memory_facet_list`; `memory_recall`
  / `memory_update` extended. Tests: `knowledge.spec.ts`, `coverage`/facet/outcome
  coverage in `dc-knowledge.spec.ts` (each capability with a negative control proven
  red→green), the memory-server `dc-knowledge-host.spec.ts` driving the real MCP
  tools, and a two-connection latch race for K-I7. `docs/decisions/0023` is a
  PROPOSED ADR (not ratified).

  **Dependencies (recorded, not silently assumed).** SR-6 (documented per-node CAS)
  does not exist, so `memoryClaimUpsert` degrades to `E_CLAIM_HELD`-on-conflict;
  `REFUTES` on a live store needs the ADR-0010 D3 migration.

### Patch Changes

- Updated dependencies [a37ca25]
- Updated dependencies [e5b712d]
  - @adhd/sox-store-adapter@0.11.0

## 0.11.1

### Patch Changes

- b7aebf5: Tests and a doc comment for BUG-040 / FEAT-023 — **no behaviour change**.

  - `WriteNodeOpts.skipDedupe`'s doc comment no longer cites FEAT-012's reverted
    global `(kind, name)` index as "the real uniqueness guard". It now states the
    real model: identity is the DB-generated `uid`, uniqueness is consumer-declared
    via `NodeUniquenessPolicy` (FEAT-023, ADR-0010 D2), and FEAT-012's index was
    **reverted**.
  - `bug-040-content-hash-collapse.spec.ts` pins the `skipDedupe` opt-out — distinct
    cross-kind docs with identical content stay distinct (`project`/`unknown` vs
    `status`/`unknown` → 2 rows), 7 identical-title issues stay 7 rows,
    `findOrCreateNode` cross-kind stays distinct — and that the DEFAULT `writeNode`
    still content-dedupes (idempotency preserved).
  - `feat-023-policy-tx-scope.spec.ts` pins that a `NodeUniquenessPolicy.check`
    reading through its `tx` argument observes an uncommitted sibling row, rejects
    the second same-key write inside `transaction()`, and rolls the transaction back
    to zero.

  Both suites are default-running (no env gates, ADR-0013) and carry recorded
  negative controls (unconditional-dedupe flip; commented-out `check` call).

- Updated dependencies [f6cbbb5]
- Updated dependencies [7b42583]
- Updated dependencies [e8592b9]
- Updated dependencies [8d601a9]
- Updated dependencies [5882e24]
- Updated dependencies [74cc494]
- Updated dependencies [2657cb4]
- Updated dependencies [fdd9909]
- Updated dependencies [20c97c9]
  - @adhd/sox-store-adapter@0.10.0
  - @adhd/sox-telemetry@0.3.2

## 0.11.0

### Minor Changes

- b730340: feat(graph-store): tx-scoped write primitives — `GraphBackend.transaction()` now hands the callback a
  `GraphTransaction` (FEAT-SOXGRAPH-001 / G1).

  `transaction<T>(fn, opts?)`'s callback used to receive the raw `AdapterTransaction` only, so a
  consumer composing an atomic multi-op write had to hand-compose the library's own INSERT/UPDATE
  column lists against the tx handle — coupling every consumer to the schema. The callback now
  receives a `GraphTransaction`: a structural **superset** of `AdapterTransaction` (the raw
  `executeGet`/`executeAll`/`executeRun`/`exec` surface is preserved verbatim, so existing callbacks
  keep compiling and behaving identically) that ADDS typed, transaction-bound graph primitives:

  ```ts
  await graph.transaction(
    async (tx) => {
      const issue = await tx.writeNode("content", {
        kind: "episode",
        name: "i1",
      });
      const open = await tx.findOrCreateNode("status", "OPEN");
      await tx.writeEdge(issue, open, "MEMBER_OF");
      const seen = await tx.getEdges({ src: issue }); // reads the uncommitted tx state
    },
    { mode: "immediate" }
  ); // BEGIN IMMEDIATE — the ADR-0012 §1 CAS primitive
  ```

  New on the callback: `writeNode`, `findOrCreateNode`, `supersede`, `invalidate`, `touch`,
  `writeEdge`, `invalidateEdge`, `writeNodeBatch`, `writeGraph`, `writeEdges`, `getNode`,
  `getNodeByUid`, `getEdges`, `getNodesByIds`. Each delegates to the same policy-validating internals
  the bare backend uses (`writeNodeInTx` → `typePolicy.validateKind` + `uniquenessPolicy.check`;
  `writeEdgeInTx` → `typePolicy.validateEdge`/`validateRel`), so the ADR-0010 D2 write-boundary policy
  still runs — the tx path is not a raw-SQL bypass.

  `opts?: TransactionOptions` is passed straight through to `adapter.transaction(fn, opts)`;
  `{ mode: 'immediate' }` is `BEGIN IMMEDIATE`, already in production use for cross-process CAS.
  Default remains `'deferred'`.

  Also fixed: `writeGraph` and `writeEdges` opened a transaction but then read/wrote through
  `this.adapter` inside it; both now run their endpoint-kind lookup and edge writes on the
  transaction handle. The bare `writeGraph`/`writeEdges`/`writeNodeBatch`/`supersede` methods open
  their own transaction as before — call `tx.writeGraph(...)` etc. from inside a `transaction()`
  callback to avoid a nested transaction.

  Additive and source-compatible: no existing exported type or method signature changes meaning.

## 0.10.1

### Patch Changes

- 14b917e: fix: a present-but-empty scoped filter (`ids: []`, `kind: []`, `tags: []`, metadata `in: []`) now
  matches nothing instead of silently degrading into an unfiltered scan (BUG-032 / ADR-0017).

  `@adhd/sox-graph-store`'s `buildNodeFilterClause` dropped each set-membership clause when its array
  was empty, so `queryNodes({ ids: [] })` returned the whole store. `@adhd/sox-vector-store` did the
  same in every backend — `BruteForceBackend.search`, `SqliteVectorBackend.iter`, `TursoVectorBackend`
  `knn` (which compiled the empty id filter to the tautology `1=1`) and `iter`, and the LanceDB
  worker's `knn`/`iter`. `@adhd/sox-hybrid-search` could not compensate: its `matchingIds.length === 0`
  guard never fired because the graph layer had already widened the empty scope back to the full set.

  A filter that is present but empty is a scope that resolves to zero candidates, and it must yield
  zero results at every layer. Absent ids still applies no constraint; non-empty ids still selects
  exactly that set. `sox-hybrid-search` additionally now short-circuits a present-but-empty resolved
  `NodeFilter` to zero results itself, rather than depending on the injected graph backend to compile
  the empty scope correctly. The stale "an empty `VecFilter.ids` means no filter" wording in the
  hybrid-search package invariant, README, and `COMPILED_INTERFACES.md` is corrected.

## 0.10.0

### Minor Changes

- 1bc47e2: Add `NodeFilter.isSuperseded`, so a consumer can exclude superseded rows from a read.

  `is_superseded` is an axis INDEPENDENT of `t_invalid`. `supersede()` mints a new node, points
  a `SUPERSEDES` edge at the old one and sets `is_superseded = 1`, but deliberately leaves
  `t_invalid` NULL — so the superseded row is still "live" by `liveOnly`, which was the only
  predicate `NodeFilter` could express. A consumer listing current records therefore kept
  getting the superseded row back alongside its replacement: one content edit turned one logical
  record into two rows carrying the same name, permanently, and every further edit added another.

  Filtering those rows out above the store is not an equivalent workaround, which is why the
  predicate is pushed down rather than left to callers. `countNodes`/`countNodesFts` are computed
  in SQL and never see a caller's post-filter, so the reported total stays inflated regardless;
  and keyset paging fetches `limit + 1` and slices, so dropping rows after the fetch yields short
  pages and breaks the page-size invariant.

  The clause is emitted by the shared `buildNodeFilterClause`, so it applies uniformly to
  `queryNodes`, `searchNodes`, `countNodes`, `countBy` and `countNodesFts`. It matches on
  `is_superseded IS NOT 1` rather than `= 0`, because the column is nullable in the shipped DDL
  and a row written before it existed carries NULL — such a row has not been superseded and must
  be kept.

  **This is additive and opt-in, exactly as `isStale` is: omit the field and no clause is
  emitted, so existing behaviour — including every supersession-chain reader — is unchanged.**
  Pass `{ liveOnly: true, isSuperseded: false }` to select only current rows.

## 0.9.2

### Patch Changes

- 884e3e7: Rewrite the package README against real, executed behaviour.

  These packages published to npm with READMEs that were missing, wrong, or unusable:
  no install line, no runnable example, and in several cases relative links pointing
  outside the package directory — dead for every npm reader, since a tarball carries
  only the package's own directory plus a force-included README and LICENSE.

  Every README now has an install line and at least one example that was actually run
  against the built artifact, with real output. Every documented symbol is verified to
  exist in that package's own declarations.

  Packages built on `@adhd/sox-store-adapter` now state the concurrency properties they
  inherit from it: the default Turso backend mandates `multiprocess-wal`, so multiple
  processes hold concurrent write connections to one store file. The claim is scoped
  per package rather than asserted blanket-wide — packages whose default path is
  single-writer by construction say so.

  Corrections found by reading and running the code rather than trusting the prose:
  `sox-graph-store` described itself as a store "over SQLite" when it has no
  better-sqlite3 dependency and is built on StoreAdapter; `sox-hybrid-search` described
  itself as an unimplemented skeleton when its implementation is complete;
  `sox-embedding-provider` advertised a hash provider that exists in no factory branch;
  and `sox-tokenguard-core` documented `detectFqdn` as returning `<FQDN_1>` when it
  returns `<HOST_1>`.

- Updated dependencies [884e3e7]
  - @adhd/sox-store-adapter@0.9.0
  - @adhd/sox-telemetry@0.3.0

## 0.9.1

### Patch Changes

- 0bbf11e: Surface the stable node UUID as first-class identity. `NodeRecord` gains a
  required `uid` field (the `node.uid` UUID column, previously generated but never
  read back), and `GraphBackend` gains `getNodeByUid(uid)` to resolve a node by that
  UUID. This makes the UUID the exportable, cross-store-stable identity a consumer
  can expose — `id` (rowid) is per-store and changes across a rebuild/export, so it
  is not a safe external reference. Additive: no existing write/read path changes.

## 0.9.0

### Minor Changes

- d9a5023: Backlog-v2 library layer: decoupling, uniqueness policy, surface completion, N-signal ranker.

  ## Breaking changes (renames — no deprecated aliases)

  - **graph-store** — `SqliteGraphBackend` → `StoreGraphBackend`.
  - **hybrid-search** — `SqliteSearchBackend` → `StoreSearchBackend`, `SqliteSearchOpts` → `StoreSearchOpts`.

  The `Sqlite*` prefix was a misnomer — these backends are `StoreAdapter`-backed (sqlite _or_ turso), not SQLite-specific. Update import sites; there are no back-compat re-exports.

  - **graph-store** — `NodeUniquenessPolicy` seam (injectable `check(meta, tx)` run inside `writeNode` before the INSERT) replaces the reverted global `(kind,name)` unique index; surface primitives: `transaction`, `invalidateEdge`, `writeEdges`, `getNodesByIds`, `countBy`, edge-metadata filtering, keyset pagination (`NodeFilter.after`); bi-temporal content immutability enforced (supersede is the sole content mutation).
  - **store-adapter** — vector dialect no longer joins the graph `node` table; `topKQuery` is a pure WHERE-predicate seam and each dialect owns its own LIMIT.
  - **vector-store** — `VecFilter` is now pure `{ids}` (the graph-coupled `nodeFilter`/`liveOnly` are removed); `pruneInvalidatedVectors` → `deleteMany`; the graph-store dependency is dropped.
  - **hybrid-search** — N-signal reciprocal-rank fusion (`rrfFuse`, `temporalRescore`, `StoreSearchBackend.searchRanked`) alongside the existing min-max fusion.
  - **semantic** — first publish of the RAG composition facade (ADR-0016); delegates search fusion, no longer vector-only.
  - **memory-core** — `recall` consumes the shared `rrfScore` from hybrid-search (the hand-rolled duplicate is deleted).
  - **analysis** — `await writeEdge` at three call sites (fixes un-awaited writes).

### Patch Changes

- Updated dependencies [d9a5023]
  - @adhd/sox-store-adapter@0.8.0

## 0.8.6

### Patch Changes

- Updated dependencies
  - @adhd/sox-store-adapter@0.7.0

## 0.8.5

### Patch Changes

- **graph-store**: `engineIdentity` and `supportsRecursiveCte` now resolve correctly under the adapter's lazy-connect (BL-580/BL-581) — both previously snapshotted at construction, so `engineIdentity` cached `null` permanently and `supportsRecursiveCte` read a value captured before any connection existed. Backup residue is now reclaimed with a bounded sweep. A semicolon inside a SQL comment was being split into a phantom statement. Indexed the predicate the hot queries actually use, across all three DDL surfaces — a 11.9s delete became 15ms.

  **embedding-provider**: fastembed child pooling is concurrency-adaptive with abort plumbing (BL-575/576), breaking embed head-of-line blocking. The pool's grow trigger now has a real time dimension rather than firing on instantaneous depth, and auto-sizing accounts for macOS reclaimable memory — `os.freemem()` excludes inactive/speculative/purgeable pages, so the pool previously sized itself against a number far below the memory actually available.

  **blob-store**: internal workspace dependency ranges float (`workspace:^`) so published consumers are not pinned to an exact internal version.

- Updated dependencies
- Updated dependencies
  - @adhd/sox-telemetry@0.2.1
  - @adhd/sox-store-adapter@0.6.0

## 0.8.4

### Patch Changes

- **BUG-017 (call site B) + BL-563: `dropFts5ResidueBeforeRebuild` defers under live peers and
  never drops on a readonly connection.**

  The FTS5-residue drop opens the store through store-adapter's classic-engine escape hatch — the
  proven BUG-014 poisoner when a live turso multiprocess peer holds the store (writable
  better-sqlite3 open+close checkpoints/deletes the WAL the engine needs). Now the drop is
  deferred (logged `graph_store.heal.fts5_residue_drop_deferred_live_peers`, rebuild proceeds
  without it — the pre-BL-506 degradation, which is safe) whenever `storeQuiescence` reports live
  peers, via the adapter's typed `RepairDeclinedLivePeersError`; the unguarded foreign-adapter
  fallback is deleted. On `readonly: true` connections the drop never runs at all (BL-563).
  Requires `@adhd/sox-store-adapter@^0.5.8`.

## 0.8.3

### Patch Changes

- **FK-heal drops fts5 residue before rebuild — fixes the catalog-abort class (BL-506/507/508).**

  `ensureCheckConstraints`' self-heal rebuilds `edge` via ALTER-RENAME when it detects the
  legacy explicit-rowid FK form (`REFERENCES node(rowid)`) or a missing `'DEPENDS_ON'` CHECK.
  On a store carrying Drizzle-era fts5 residue (`fts_node` VIRTUAL TABLE + shadow tables +
  triggers — the 2026-07-11 `0000_sad_onslaught.sql` shape), the rebuilt `edge` sqlite_master
  row lands AFTER the residue rows; the Turso engine's catalog build aborts silently at the
  first unparseable row (no fts5 module), so `edge` + all indexes never register on the next
  open: `no such table: edge` — the store ends up WORSE than the FK defect it healed (proven
  on the live backlog store 2026-08-11).

  Fix: before any rebuild, `dropFts5ResidueBeforeRebuild()` detects the dead fts5 stack via
  `FTSDialect.legacyResidueNames` and deletes the rows through store-adapter's shared
  `deleteSchemaRowsViaBetterSqlite3` escape hatch under `withConnectionClosedForRepair`
  (close → drop → reopen on the same instance — cross-engine WAL coordination forbids a
  concurrent better-sqlite3 write, BL-508). Name-based delete also removes duplicate
  `fts_node_ai` triggers (BL-507). Turso-only; sqlite stores keep residue (their engine parses
  it). A failed presence probe skips the drop; a failed drop logs loudly and the reopen still
  runs — the heal can never be worse than before.

  New specs: `fk-heal-fts-residue.bl506.spec.ts` (RED→GREEN: healed store opens via the Turso
  driver with edge readable + all 16 indexes registered + zero fts5 residue; sqlite arm pins
  residue preservation) and `schema-row-delete.bl506.spec.ts`.

- Updated dependencies
  - @adhd/sox-store-adapter@0.5.3

## 0.8.2

### Patch Changes

- Fix Turso explicit-rowid FK self-heal (BL-507) + engine-identity guard (BL-508).

  - **FK mismatch (production outage):** live Drizzle-era edge DDL `REFERENCES node(rowid)` fails on Turso with `foreign_keys=ON`. `hasExplicitRowidForeignKey` (index.ts:1012) detects the form; `ensureCheckConstraints` (index.ts:1137-1148) rebuilds the edge constraint gated on turso — stock SQLite resolves the form and stays byte-identical (BL-448 AC-3).
  - **Engine guard (BL-508):** `engineIdentity` getter (lazy per-adapter); guard fails closed on a sqlite marker for a turso adapter; eager touch in `createGraphBackend` — a mismatched-engine open is refused at construction rather than corrupting the store.
  - `createGraphBackend` guard inherits the store-adapter engine marker machinery (`application_id` / `_sox_engine`).

- 659a9d7: Fix `getSupersessionChain` iterative head-selection divergence on multi-root components (reviewer finding, 0.8.1 patch).

  The recursive `head` CTE is `LIMIT 1` over the connected scan, which SQLite produces in BFS discovery order from the seed — the FIRST no-outbound node in that order. The iterative fallback selected the LOWEST-ROWID no-outbound node instead. On a component with two roots — chain v1←v2←v3 plus `writeEdge(v2, v9, 'SUPERSEDES')` — `getSupersessionChain(v9)` returned `[v1, v2, v3]` on the iterative path (Turso Database Rust < 0.8.0, `capabilities.recursiveCte: false`) versus `[v9, v2, v3]` on the recursive SQL path.

  - `getSupersessionChainIterative` now discovers `connected` FIFO (BFS), expanding the incoming arm (`e.dst = current`) before the outgoing arm (`e.src = current`) to mirror the CTE's two UNION arms, and selects the head as the first no-outbound node in that discovery order (Set insertion order) instead of rowid-sorting.
  - New two-root parity test (v9 case) on both real paths (sqlite recursive SQL + turso iterative fallback) and a forced-fallback variant on sqlite — asserting the same set AND order (`[v9, v2, v3]`) on both paths. Red→green proven: both iterative tests failed with `[v1, v2, v3]` before the fix and pass after.
  - The now-refuted "SQLite scans connected in rowid order" comment (and the stale `lowest-rowid` test name) updated to describe BFS-scan-order semantics.

- Updated dependencies
  - @adhd/sox-store-adapter@0.5.2

## 0.8.1

### Patch Changes

- Fix `getSupersessionChain` iterative head-selection divergence on multi-root
  components. The recursive `head` CTE (`LIMIT 1` over the connected scan)
  picks the FIRST no-outbound node in BFS discovery order from the seed; the
  iterative fallback picked the LOWEST-ROWID no-outbound node. On a component
  with two roots (e.g. chain v1←v2←v3 plus `writeEdge(v2, v9, 'SUPERSEDES')`),
  `getSupersessionChain(v9)` returned `[v1, v2, v3]` on the iterative path
  (Turso Database Rust < 0.8.0) versus `[v9, v2, v3]` on the recursive SQL
  path. The fallback now discovers `connected` FIFO (BFS, incoming arm before
  outgoing arm — mirroring the CTE's UNION arm order) and selects the head as
  the first no-outbound node in that discovery order, matching the recursive
  scan on both linear chains and multi-root components. Pinned by a two-root
  parity test on both real paths (sqlite + turso) and a forced-fallback test.

## 0.8.0

### Minor Changes

- Iterative fallbacks for the five recursive-graph methods + A2 FTS delegation + two capability bugs.

  ## Recursive-CTE iterative fallback (SOXGRAPH-001)

  `WITH RECURSIVE` is rejected at prepare by Turso Database Rust < 0.8.0, so the
  five methods that used it now switch per-call to iterative BFS fallbacks when
  the adapter reports `capabilities.recursiveCte: false` (SQLite and Turso

  > = 0.8.0 keep the byte-identical recursive SQL):

  - `getSupersessionChain` — connected-set BFS, lowest-rowid no-outbound head,
    level-tracked chain walk, (depth, rowid) sort. Same oldest-first ordering on
    linear chains ([v1, v2, v3] pinned by tests).
  - `getNeighborsRecursive` (depth >= 2) — budgeted BFS. Empirically, the
    recursive `LIMIT depth*100` is a TOTAL row budget INCLUDING the seed row
    (not per-step), and the walk is depth-UNBOUNDED — the iterative counter
    mirrors exactly (verified: budget 200 over a 15×15 fan-out → 199 live
    neighbors on both paths).
  - `isReachable` — unbounded BFS with early exit, no node-liveness filter.
  - `getSubgraph` — level-by-level BFS; `maxDepth >= 0` stops at depth ===
    maxDepth, `-1` unbounded; edges via the same non-recursive query as the
    recursive path; no node-liveness filter (invalidated node behind a live edge
    is part of the subgraph — pinned).
  - `getNeighborsWithEdges` inherits the fallback through `getNeighbors`.

  ## A2 delegation (FEAT-SOXGRAPH-001)

  - `searchNodes` / `countNodesFts` delegate to `adapter.ftsSearch` /
    `adapter.ftsCount` — the adapter owns the per-backend SQL, the BL-367
    `"tok1" OR "tok2"` normalization, and the empty-query guards. The A1
    `buildFtsSearchSql` shape is deleted (AC-6: zero `MATCH`/`fts_match`/
    `fts_score`/`.rank` hits remain in graph-store source).
  - `applyFtsSchema` delegates to `adapter.ensureFtsIndex('node',
['content','name','summary'], { weights, sqliteDDL: [FTS_DDL, FTS_TRIGGERS],
backfill: true })` — the adapter owns BL-461 index adoption, per-dialect DDL,
    and residue cleanup. `reapplyFtsInTx` is unchanged.

  ## Bugs

  - **BUG-SOXGRAPH-001:** `capabilities.fullTextSearch` now derives from
    `adapter.capabilities.fts` instead of being hardcoded `true` — an fts:false
    adapter no longer advertises an FTS surface that would throw.
  - **BUG-SOXGRAPH-002:** `PRAGMA busy_timeout = 5000` removed from graph-store's
    PRAGMAS. The write-contention contract is adapter-owned: `SqliteAdapter`
    sets `busy_timeout = 3000` at connect; Turso no-ops unknown PRAGMAs and the
    driver default applies. A graph-store-level busy_timeout split the knob
    between two owners and clobbered the adapter's value on every applySchema.

### Patch Changes

- Updated dependencies
  - @adhd/sox-store-adapter@0.5.0

## 0.7.0

### Minor Changes

- Add `NodeFilter.tUpdatedAfter` / `tUpdatedBefore` range predicates (over the `t_updated` column), `searchNodes` `offset` parameter (pushed into FTS LIMIT/OFFSET), and `countNodesFts(query, filter?)` for counting FTS matches. All additive — existing callers and signatures are unaffected.

### Patch Changes

- Updated dependencies [62c72a9]
- Updated dependencies [0a588bf]
  - @adhd/sox-store-adapter@0.4.0

## 0.6.0

### Minor Changes

- 7f46e96: Breaking: `EdgeRel` widened to accept arbitrary strings; the SQL `rel` CHECK constraint is gone
  from fresh-store DDL.

  `dist/index.d.ts`'s `EdgeRel` declaration (BL-448/PKT-74) changed from a closed 10-member union to
  a branded-string widening:

  ```
  -export type EdgeRel = 'MENTIONS' | 'SUPPORTS' | 'RELATES_TO' | 'DERIVED_FROM' | 'SUPERSEDES' | 'SAME_AS' | 'ASSIGNED_TO' | 'MEMBER_OF' | 'PART_OF' | 'DEPENDS_ON';
  +export type EdgeRel = 'MENTIONS' | 'SUPPORTS' | 'RELATES_TO' | 'DERIVED_FROM' | 'SUPERSEDES' | 'SAME_AS' | 'ASSIGNED_TO' | 'MEMBER_OF' | 'PART_OF' | 'DEPENDS_ON' | (string & {});
  ```

  The package's own in-tree JSDoc directly above this declaration states this is "source-breaking
  in RETURN position, not additive: a consumer that exhaustively `switch`es on `EdgeRecord.rel` (or
  otherwise narrows `EdgeRel` to `never` in a default arm) stops compiling once this widens, because
  the `default` arm's type is no longer `never` — it is `string & {}`" and cites
  `open-rel-check.bl448.spec.ts`'s `AC-Type` as having demonstrated the compile break, not merely
  asserted it. A consumer exhaustively switching on `EdgeRecord.rel`'s ten known members with a
  `default: assertNever(rel)` idiom will no longer compile against this release.

  Additive, not independently bump-worthy (subsumed by the major above): `GraphBackendOpts` (new
  optional interface, `typePolicy?: TypePolicy`), and both `constructor(adapter: StoreAdapter, opts?:
GraphBackendOpts)` and `createGraphBackend(adapter, opts?)` gaining an optional trailing parameter
  — existing single-argument call sites still compile.

  Not reflected in this bump, named for changelog completeness: the inline SQL
  `CHECK ("rel" IN (...))` / `CHECK ("kind" IN (...))` constraints were dropped from
  `INLINE_MIGRATION_DDL` (BL-439/BL-448's DDL-open work). Fresh stores no longer enforce the closed
  vocabulary at the SQL layer — a `TypePolicy` (see `DEFAULT_TYPE_POLICY`'s new docstring) is the
  sole remaining gate. This is a real behavioral change but is invisible to a `.d.ts` diff:
  `INLINE_MIGRATION_DDL`'s declared type stays `string` before and after (only its literal value
  changed), and the DDL is inline SQL text, not a TS type.

### Patch Changes

- Updated dependencies [32275f7]
  - @adhd/sox-store-adapter@0.3.0

## 0.5.3

### Patch Changes

- Updated dependencies
  - @adhd/sox-store-adapter@0.2.0

## 0.5.1

### Patch Changes

- @adhd/sox-store-adapter@0.1.1

## 0.4.0

### Minor Changes

- 0f63dfe: Filtered-KNN pushdown (additive, backward-compatible):

  - `@adhd/sox-graph-store`: export `buildNodeFilterClause` (and its `FilterClause` return
    type) — previously a private helper used only internally by `queryNodes`/`countNodes`/
    `searchNodes`. No behavior change.
  - `@adhd/sox-vector-store`: `VecFilter` gains an optional `nodeFilter?: NodeFilter` field,
    ANDed with `ids` when both are given. `BruteForceBackend.search` now pushes
    `nodeFilter` down into the candidate-selection SQL via a `JOIN node n ON n.rowid =
v.node_id` + the reused `buildNodeFilterClause`, replacing the two-step
    `queryNodes(...).map(id)` -> `{ids}` workaround (which could exceed
    `SQLITE_LIMIT_VARIABLE_NUMBER` for large matched-id sets). `knn`'s signature is
    unchanged; existing `{ids}`-only and unfiltered callers are unaffected. New dependency
    on `@adhd/sox-graph-store` (no cycle).
  - `@adhd/sox-hybrid-search`: `SqliteSearchBackend`'s vector channel now passes
    `{ nodeFilter }` directly to `knn` instead of resolving matching ids through the graph
    store first — same fix, same BL-294 zero-match invariant, fewer round-trips.

## 0.3.0

### Minor Changes

- `writeNode()`'s `kind` parameter is now actually reachable through the public API: `NodeMeta.kind`, `NodeRecord.kind`, and `NodeFilter.kind` are first-class (previously `kind` was hardcoded to `'episode'` on every write, so a caller could never write `kind:'generic'` even though that value already sat in the `node.kind` CHECK constraint's enum). `kind` defaults to `'episode'` and is validated against the fixed `DEFAULT_NODE_KINDS` enum (`episode`/`entity`/`claim`/`community`/`session`/`generic`) — an out-of-enum kind throws `ConstraintError`. The CHECK constraint itself is never extended per consumer; non-memory reuse (e.g. a component registry) writes `kind:'generic'` and carries its own sub-kind in `tags`/`metadata` (BL-295). `NodeFilter` also gained `projectPath`/`agentId` for filtering on those previously-unfilterable indexed columns.
