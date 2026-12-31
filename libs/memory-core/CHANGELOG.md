# @adhd/sox-memory-core

## 0.15.3

### Patch Changes

- 85b6629: A clustering pass no longer fails with "Database snapshot is stale" when another
  connection commits while the pass writes its communities.
- Updated dependencies [9b1f3fe]
  - @adhd/sox-store-adapter@0.13.8
  - @adhd/sox-graph-store@0.12.5
  - @adhd/sox-hybrid-search@0.6.1

## 0.15.2

### Patch Changes

- 16573f7: The store registry path follows HOME at call time instead of being fixed when
  the module is first imported.
- 18ca4f7: SIGHUP now shuts long-running processes down the way SIGTERM does, and an
  enrich child is killed when its parent dies from an unhandled TERM, INT or HUP.
- Updated dependencies [6e58ff7]
- Updated dependencies [18ca4f7]
- Updated dependencies [08f36cd]
  - @adhd/sox-embedding-provider@0.6.6
  - @adhd/sox-store-adapter@0.13.7

## 0.15.1

### Patch Changes

- cda711e: A mandated `-tshm` coordinator that did not appear after open no longer surfaces as a permanent `retryable:false` refusal (d4f8312e). `EWalModeUnverified` now carries `retryable: true` / `retry_after_ms: 250`; the open performs one bounded recovery (extra wait + re-poll) before refusing, and a refused open closes its driver handle, timers and open marker so the next operation re-attempts a clean open. memory-core's `wrapDbError` maps `E_WAL_MODE_UNVERIFIED` to a retryable `E_IO` (`retry_after_ms: 250`) ahead of the StorageError pass-through.
- Updated dependencies [0d1f450]
- Updated dependencies [cda711e]
  - @adhd/sox-store-adapter@0.13.6

## 0.15.0

### Minor Changes

- b90c193: Full clustering passes now persist `cluster.last_full_pass` in `sox_store_meta` (latest attempt time, duration and outcome; last good pass tau, n, calibration reason and largest-cluster ratio), readable from any process via `readClusterPassLedger`. The incremental join admits at the ledger tau, never below the 0.87 floor, instead of the floor constant; degraded and failed passes record their outcome and keep the last good tau. Invalidating an episode (`memory_invalidate`, near-duplicate supersession, merge_duplicates, restore reversal) now recomputes the stored `meta.member_count` of every live community it belonged to from live MEMBER_OF edges, so `memory_get_community` no longer reports a stale count. The ledger tau the incremental join admits at is clamped to [0.87, 0.99], so a hand-written or explicit tau above 1 can no longer disable joins; a failed ledger read is retried once and traced at error level instead of silently loosening to the floor; the good pass writes its ledger row in the same transaction as the partition; repeated nodeCap refusals no longer restamp the row. `runEnrichIsolated` accepts an `onChildLost` hook and `recordClusterPassKilled` records a full pass whose child was killed or crashed. The parent's live `cluster.join.batch` line now carries `db_path` instead of a mislabelled `store_key`, and a throwing sink can no longer hang the isolation promise.
- 82cf360: Every incremental join batch now logs one `cluster.join.batch` event (episodes joined, communities touched, duration_ms), and the enrich parent re-emits it through the telemetry substrate so it reaches the live-service log; the child's `cluster.*` lines only ever reached memory-core's own log file. Community labels now come from the members' dominant topic (held by at least 60% of members), else from the terms they share, instead of the centroid-nearest member's topic alone, so one stray tag no longer names a community. Labels are a pure function of the member set: a revived community keeps its label and an incremental join never renames one. Topic votes ignore case and whitespace, and content terms are read as Unicode letters so non-ASCII text labels correctly.

### Patch Changes

- Updated dependencies [6c195ae]
  - @adhd/sox-store-adapter@0.13.5

## 0.14.0

### Minor Changes

- 2927f48: `memory_curate recluster` now runs as a background job. Filtered and whole-store requests both return a job handle within milliseconds instead of running inside the tool call, so a large store no longer hits the client timeout (-32001). The pass runs in the isolated enrichment child process; a filtered job computes its communities there too and keeps a bounded result on the job.

  Only one recluster job runs per store, no matter how many servers share it. A second request, from any process, returns the open job's handle instead of starting another pass, and only one server claims a job to run it. A job whose server died reads `failed` (`owner_lost`) as soon as its lease expires, in `recluster_status`, `latest: true` and `memory_ping`, without waiting for another server's tick (the next claim or request also persists it), and a failed full pass's retry backoff is recorded on the job so it applies to every server.

  Job state is queryable after the request returns: `recluster_status` (by `job_id`, or `latest: true`) reports `queued`, `running`, `completed`, `degraded` or `failed` with `created_at`, `started_at`, `finished_at` and a `reason` (`nodeCap`, `budget`, `child_failed`, `owner_lost`). `memory_ping` carries the latest job under `cluster.recluster_job`. Each server also checks every 10 seconds for a waiting request, so a job starts within seconds instead of waiting for the 5-minute tick.

  New `memory recluster` command: requests a whole-store or filtered job (`--project-path`, `--topic`, `--tag`, `--importance-min`, `--threshold`) and, with `--wait`, polls it to a terminal state. Exit codes: 0 completed (or queued without `--wait`), 1 usage or error, 2 failed, 3 degraded, 4 timeout. `--json` prints machine-readable output. The output always states `joined` and `job_scope`; when a request joined an open job that does not carry its filters (for example a filtered request joining a whole-store job) it prints a `NOTICE` and reports `filters_applied: false`, and `memory_curate` returns the same `filters_applied` flag. A flag with no value, or a non-numeric `--importance-min`, `--threshold`, `--timeout` or `--poll-ms`, is a usage error (exit 1) and enqueues nothing.

  Behaviour change: a filtered `recluster` no longer returns the communities inline. Read them from `recluster_status` once the job completes.

### Patch Changes

- 4077dad: Incremental community joins now refresh the community's stored `meta.member_count` to its live MEMBER_OF count, so `memory_get_community` no longer under-reports communities that grew by join. The first-minted community uid is unchanged by a join, and the per-join outcome counters keep advancing.

## 0.13.0

### Minor Changes

- 8d338ee: `memoryCurate({ op: 'recluster', filters })` and the package root now carry the degradation surface through.

  - The result of a subset recluster includes `degraded` (`{ reason: 'nodeCap' | 'budget', ... }`) when `clusterSubset` refused or aborted the pass, instead of reading as an ordinary empty result. Un-degraded results are unchanged and have no `degraded` key.
  - `DEFAULT_CLUSTER_NODE_CAP` and the `ClusterDegradation` type are exported from the package root so consumers branch on the same shape and cap memory-core uses rather than redeclaring them.
  - Together with the `clusterSubset` contract change in the nodecap entry, a degraded `persist: true` subset recluster now reports `persisted: false` and leaves the previous lens in place.

- 68b637b: A requested full recluster over a corpus above `nodeCap` is no longer reported as a completed pass, and the default cap changes. This is a behaviour change (hence `minor`), not an additive API.

  - `clusterStore` returns `degraded: { reason: 'nodeCap', episodeCount, nodeCap }` when it refuses the full pass. Previously it fell back to the incremental join, which can never create a community, and looked like success.
  - A full pass whose time budget is spent returns `degraded: { reason: 'budget', ... }` and writes nothing, leaving the previous partition untouched. The budget is checked before each run of the all-pairs pass, never inside one. In practice it fires in two cases: vector loading and calibration alone consumed the budget, or the degenerate-cluster guard rejected a finished pass and a retry is predicted not to fit. In the second case the rejected pass is discarded (`clusters: []`) and the previous partition stays.
  - `runBatchEnrich` reports both cases as `cluster_pass_skipped` with a `nodeCap:` / `budget:` `cluster_skip_reason` and the structured `cluster_degraded`.
  - The default full-pass cap is derived from measurement and raised from 10,000 to 16,000 episodes (`DEFAULT_CLUSTER_NODE_CAP`). A store between 10,001 and 16,000 episodes that was previously refused now runs a real full pass.
  - `budgetMs` and a `now` clock are new optional `clusterStore` and `clusterSubset` options.
  - A budget-aborted pass is no longer counted in `passes_full` or the full-pass quality gauges.

  Contract change for `clusterSubset({ persist: true })`: a degraded pass (over `nodeCap` or budget-aborted) no longer persists. Before, it wrote an empty lens plus a marker and returned `persisted: true`, replacing any existing lens for that filter with nothing. Now it leaves the existing lens untouched and returns `persisted: false` together with `degraded`. Callers that treated `persisted: true` as always true on a `persist: true` call must check `degraded`/`persisted`.

### Patch Changes

- fc773bb: Stop re-scoring rejected candidates on every incremental clustering pass.

  - The incremental join persists a rejection watermark in `sox_store_meta` and evaluates only candidates above it, so a steady-state tick no longer rescans every unassigned episode against every community member.
  - The watermark resets on a threshold change, a membership change, growth of the unassigned set below the watermark (un-invalidation), or a 6 hour full-rescan backstop. Candidates with no vector, or rejected by the degenerate-ratio guard, hold it below them.
  - Enrich passes with no backlog no longer time out inside the clustering step.

- f329a56: Fix memory store contention and enrich-child churn.

  - Enrich passes run in a child process that is refused while a prior child for the same store is still alive, so one store never has two holders.
  - Enrich children exit when their parent disconnects, and the parent SIGKILLs live children on exit, so no orphan holds the store.
  - SIGKILL escalation after SIGTERM is armed independently of settle, so a SIGTERM-ignoring child cannot survive a timeout.
  - Idle enrich ticks (no open trigger and an unchanged store) skip the fork, with a forced real pass every 13 ticks.
  - Replace two untraced catch blocks with traced warnings and trace the enrich child lifecycle.

## 0.12.4

### Patch Changes

- 34e958c: Release unreleased public `.d.ts` surface changes that landed without a changeset (dispatch-2026-10-04-b7d4, item cbf985e1). Shipped as patches under the owner-accepted additive-API exception in PUBLISHING.md, so no dependent's range is invalidated and the cascade stays empty.

  - `@adhd/sox-memory-core` (0.12.3): global-guard no longer flags the live store's sidecar churn; the known-false-positive suppression is dropped; turso FTS migration out-of-band orphan destroy lands (d5cd461f, 437f3f28, 0bb7b7ee, 0c4bb76f, ac2d4afe).
  - `@adhd/sox-store-adapter` (0.13.2): offline Turso FTS v1-to-v2 format migration engine plus the `fts-migrate` CLI verb, out-of-band orphan destroy, and a hardened rollback image and restore contract that reports the restored format (3df09bc5, 0bb7b7ee, 337fd4f7, 660be41a, f13c8912).
  - `@adhd/sox-host-registry` (0.6.0): skill headers are rendered from the manifest; stale `version` field dropped and invalid agent tools pruned (40647109, 2f4638c9).
  - `@adhd/sox-host-runtime` (0.6.2): the extension-config cascade is now scope-deterministic (ae033317).
  - `@adhd/sox-authoring` (0.2.2): skill headers are rendered from the manifest (40647109).

- Updated dependencies [60892e9]
- Updated dependencies [34e958c]
  - @adhd/sox-graph-store@0.12.4
  - @adhd/sox-store-adapter@0.13.3

## 0.12.3

### Patch Changes

- Updated dependencies [97e6b4a]
  - @adhd/sox-telemetry@0.4.0
  - @adhd/sox-embedding-provider@0.6.3
  - @adhd/sox-graph-store@0.12.3
  - @adhd/sox-store-adapter@0.13.1

## 0.12.2

### Patch Changes

- Updated dependencies [2bf37fe]
  - @adhd/sox-store-adapter@0.13.0
  - @adhd/sox-graph-store@0.12.2

## 0.12.1

### Patch Changes

- d215fc3: New `setDbOpHooks()` — a process-wide, typed hook registration (mirrors `setDeepVerifySchedule`)
  that forwards `@adhd/sox-store-adapter`'s new per-call DB-op-tracing config
  (`onOpStart`/`onOpEnd`/`slowOpThresholdMs`) into every `createStoreAdapter()` call this module
  makes, via a new `dbOpHooksOpts()` helper spread into each config-object literal (same pattern as
  the existing `deepVerifyStoreOpts()`).

  This exists because `getDb`/`openDb` take only a bare `dbPath: string` — there was no way for a
  consumer (memory-server) to reach the adapter-construction call site otherwise, since it lives
  here (`db.ts`'s 5 call sites) and in `backup.ts`'s 2 call sites, not in the consuming extension.
  Call `setDbOpHooks()` once, before the first `getDb`/`openDb`; existing cached adapters are
  unaffected. Applies to every open — writable, readonly, and `backup.ts`'s — not just the writable
  path `deepVerifyStoreOpts()` targets, since a stall inside a readonly recall query or a backup
  `VACUUM INTO` is exactly the kind of event a consumer's main-thread-stall attribution wants
  visibility into.

- Updated dependencies [d215fc3]
  - @adhd/sox-store-adapter@0.12.0
  - @adhd/sox-graph-store@0.12.1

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

- a37ca25: Opening a store never blocks on `deep` integrity verification any more, and a
  failed clean-shutdown write is no longer read as a crash (BL-fc5ab895).

  `@adhd/sox-store-adapter` — `runOpenTimeIntegrity` blocks only on the `fast`
  tier. When `deep` is owed (unclean shutdown, `SOX_STORE_VERIFY=deep`, or an
  outstanding obligation) it runs `PRAGMA integrity_check` in a background,
  non-detached, SIGKILL-able child process (`deep-verify-child.js`, a declared
  sidecar) that opens its own `readonly` + `query_only` connection, never repairs,
  and reaps itself off-thread if its parent dies or its hard deadline passes. The
  bound is typed config (`AdapterConfig.deepVerify.timeoutMs`, default 30 min,
  rejected loudly with `EInvalidDeepVerifyConfig`). On timeout/failure the child
  is killed, the probe is recorded `unknown`, and a loud event is emitted. The
  obligation lives in `_adapter_meta.deep_verify_owed`, separate from any
  clean-shutdown signal, and is cleared only by a deep pass that completes `ok`;
  the latest attempt is in `_adapter_meta.deep_verify_state`. At most one verifier
  runs per store across processes (`.deep-verify.lock` in the lease dir).
  Behaviour change: damage found by `deep` is reported but no longer REINDEXed at
  open. Both adapters now take their crash signal from the dead-pid per-connection
  open marker instead of `_adapter_meta.clean_shutdown`, and no longer write that
  flag at close — it was set to '0' by every concurrent open and its close-time
  write failed with `database is locked` under a peer's write lock.

  `@adhd/sox-memory-core` — `computePingHealthVerdict` accepts `deepVerify` and
  reports `degraded` while a deep pass is owed and its last attempt ended
  `timed_out`/`failed`/`damaged`/`inconclusive`. `resolveStoreVerifyConfig` carries
  the bound from the `deep_verify_timeout_ms` config key into every writable open.

  `@adhd/sox-extension-memory-server` — `memory_ping` reports `store.deep_verify`
  and degrades on it. The off-thread main-thread watcher now SIGKILLs the process
  after `mainthread_kill_after_ms` (default 5 min) of main-thread silence, writing
  a raw fd-2 FATAL line first; the heartbeat uses the monotonic clock.

- 929515c: SR-7 (`memory_claim_upsert` + a memory-side, queryable claim) and SR-9 (an
  observable global `recluster`) — the two substrate capabilities D-C's knowledge
  layer consumes.

  **SR-7 — `claim.ts` (new).** `memoryClaimUpsert(adapter, {uid, caller, patch?})`
  claims a node for a caller, or updates it if that caller already holds it, as one
  atomic compare-and-swap — a conditional `UPDATE` inside an `IMMEDIATE`
  transaction, whose `rowsAffected` is the verdict. Correctness is the store
  primitive, never an advisory lock (ADR-0012): two callers racing for one node
  yield exactly one winner; a distinct caller is refused with a typed
  `E_CLAIM_HELD` (naming the holder); the same caller re-claiming is idempotent.
  `memoryClaimGet` / `memoryClaimList` read it back — the claim is a first-class,
  queryable record stored at `node.meta.claim`, durable across a store reopen.
  No graph-store change was needed — SR-6's node-level `revision`/CAS does not
  exist yet, so the claim degrades to conflict-on-`E_CLAIM_HELD` per the D-C
  migration note.

  **SR-9 — `recluster-job.ts` (new).** A global `memory_curate {op:'recluster'}`
  now returns an observable job handle (`{job_id, status:'pending', seq}`) instead
  of the bare `{enqueued:true, seq}` claim-with-no-check. The job state lives on
  the full-pass `organizer_queue` trigger row it describes (under
  `payload.job`) — deliberately **no new table**, so a store that never reclusters
  keeps its post-open WAL baseline byte-for-byte (the adapter idle-flush tests
  BL-586/BL-572 measure that baseline, and BL-625 records schema growth breaking
  them). The in-process enrich tick settles the job in place via
  `settleReclusterJobs` — `completed` (with the resulting partition), `failed`
  (with the error), or `skipped` (when the pass ran but the cluster step was
  skipped by the mixed-model / incremental-no-neighbour guard, carrying
  `skip_reason`) — terminal, snapshot-disciplined to `seq <= maxSeq`. A new
  `memory_curate {op:'recluster_status', job_id}` op polls it to that terminal
  state; "enqueued" is never the final answer, and a skipped pass is never
  reported `completed`.

  **MCP surface — `@adhd/sox-extension-memory-server`.** The three new
  `memory_*` tools (`memory_claim_upsert`, `memory_claim_get`, `memory_claim_list`)
  and the new `memory_curate {op:'recluster_status'}` op live in the memory-server
  bundle, whose `dist/index.js` inlines `@adhd/sox-memory-core` (the bundle build
  treats it as an inlined workspace dep, and memory-server lists it only as a
  devDependency). `changeset version` bumps only named packages and
  `updateInternalDependencies: "patch"` follows only dependencies/peerDependencies,
  so naming `sox-memory-core` alone would leave the published bundle surfacing the
  old 20-tool set while the release reports green. The bundle is therefore
  republished explicitly here — the same reason the 1.3.5 entry republished it when
  its inlined deps changed. The surface gate no longer depends on a `.changeset`
  file existing for this: `scripts/check-changeset-surface.ts` now falls back to a
  bundle's `dist/schema.json` tool list when its `dist/` has no `.d.ts`.

  Tests: `claim.spec.ts`, `recluster-job.spec.ts`, and the memory-server
  `sr7-sr9-substrate.spec.ts` drive each capability through the real entrypoints,
  with negative controls (SR7_NEGATIVE / SR9_NEGATIVE) proven red→green and the
  claim race proved under two real connections (sqlite `BEGIN IMMEDIATE`).

### Patch Changes

- ba7a546: Fix a torn-backup-published and a VACUUM-on-shutdown defect in the store backup
  path (BL-ff7d9e24).

  `backupStore` now stages the backup under a temp name, runs
  `verifyStagedBackupIsNotTorn` against the staged file, and only then publishes
  it (atomic rename) to its final rotated name — a backup that fails verification
  is never published under a name a restore path would pick up. Shutdown no
  longer runs `VACUUM INTO` as part of its backup: VACUUM INTO on a live,
  possibly-still-writing store could itself produce a torn/inconsistent copy,
  and the shutdown path's job is a safe snapshot, not compaction.

  Tests (red→green, each naming BL-ff7d9e24):
  `libs/memory-core/src/bl-ff7d9e24-torn-backup-not-published.spec.ts`,
  `extensions/bundles/sox-memory-bundle/members/memory-server/src/bl-ff7d9e24-no-vacuum-on-shutdown.spec.ts`.

- Updated dependencies [0f02825]
- Updated dependencies [a37ca25]
- Updated dependencies [ac4b8a6]
- Updated dependencies [e5b712d]
- Updated dependencies [fdd0566]
  - @adhd/sox-graph-store@0.12.0
  - @adhd/sox-store-adapter@0.11.0
  - @adhd/sox-hybrid-search@0.6.0
  - @adhd/sox-embedding-provider@0.6.2
  - @adhd/sox-analysis@0.1.15

## 0.11.2

### Patch Changes

- 09a8beb: Recall's query-embed budget now follows the embed host, not only this process's last-success stamp (819a416b). `FunneledFastembedClient.warm` is true only while a live host connection has served an init/embed since connecting, and `FastembedProvider.readiness()` reports `{ warm, pending }`. Recall gives the 12 s cold budget when the host is not warm (retired, died, reset, never spawned) or when embeds are already queued ahead of the query (the 2026-09-26 first-recall-after-restart degradation: warm host, query queued behind a write and a heal embed, lost the 3 s race by 212 ms). A single cold-start timeout (no success yet, idle exit, host not warm) no longer opens the vec breaker (two consecutive ones do); a contended timeout still opens it at once, and the timeout guard settles after the poll phase so a reply already delivered during a main-thread stall is not reported as a timeout.
- Updated dependencies [09a8beb]
  - @adhd/sox-embedding-provider@0.6.1

## 0.11.1

### Patch Changes

- b0fc808: A store inside the backup directory is never enlisted into memory-server's
  background maintenance. Any tool call resolving a `db_path` (including
  `memory_ping`'s store block) used to add it to the set the enrich, drain and
  compaction loops iterate for the life of the process, so one
  `memory_ping db_path=<backup>` kept a backfill backup open, idle-flushed and
  BUG-026-reconciled indefinitely — and eligible for heal writes. Such a store is
  now refused (`store.background_enlist_refused`) and closed + evicted when the
  call that touched it finishes (`store.transient_backup_released`). New
  memory-core exports: `isBackupStorePath`, `closeCachedAdapter`,
  `WriteQueue.closeForPath`. (98fe54a3)
- 17fdbc0: `memory_ping`'s `enrichment.progress.last_successful_embed_at` now advances on
  write-path (funnel) embeds. The field was written only by `recordEnrichPass`,
  fed by the periodic heal count, so a healthy pipeline that left the heal nothing
  to repair froze the stamp. `schedulePendingEmbeds` now stamps the ledger after
  an apply lands (new `stampSuccessfulEmbed`, monotonic; throttled to one stamp
  per `EMBED_SUCCESS_STAMP_INTERVAL_MS` = 30 s per queue, as its own short queue
  task). (324da3a8)
- 6251948: Rebuilt against `@adhd/sox-embedding-provider` 0.6.0 and
  `@adhd/sox-service-proxy` 0.4.4 (ADR-0022: the embedding host retires on work,
  keys on a content build id, owns its model init, and never inherits a
  service's identity env).

  The `workspace:^` ranges on embedding-provider do not admit a minor bump, so
  every direct and transitive dependent is republished here explicitly. The
  memory-server, memory-cli and memory-flush bundles inline the new embedding
  host sidecar, so their published artifacts carry the fix. No source change in
  these packages.

- 68e4338: **Behaviour change (ranking).** `normalize(scores, 'min_max')` no longer maps a
  channel whose every value is `0` to `1.0`. A degenerate (constant) channel now
  normalises to `0` when that constant is `0` (the channel supplied no signal) and
  to `1.0` only for a genuine non-zero tie — the same rule memory-core adopted in
  f2237d6d. `fuse()`, `fuseWithBreakdown()` and `search()` inherit it: e.g.
  `A{text 0.2, vec 0}` no longer ties a real winner via a fabricated full-weight
  vec contribution. `TOPIC_BOOST_FLOOR` keeps its intended behaviour — an all-zero
  result set floors uniformly and is still reordered by topic. (2c49d74d)
- 913f543: `memory_recall`'s query-embed budget is now cold-start aware. With the embedding
  funnel's host exiting after 60 s idle, the first recall after any idle period
  paid a host respawn + model load against a flat 3 s budget, always timed out,
  opened the vec breaker and served BM25-only. A cold path (no successful embed
  yet in this process, or none within `EMBED_HOST_IDLE_EXIT_MS`) now gets
  `RECALL_EMBED_TIMEOUT_COLD_MS` (12 s, from embed-host telemetry: cold p95 3.4 s /
  max 12.2 s host-side plus spawn); a warm recall keeps the 3 s read budget. The
  explicit `SOX_RECALL_EMBED_TIMEOUT_MS` override still governs both. New exports:
  `recallEmbedTimeoutMsFor`, `getLastEmbedSuccessAtMs`. (819a416b)
- a4891ed: Fixes `memory_recall`'s `score_breakdown` fabricating a non-zero contribution
  for a channel (vec/bm25/temporal) that never actually contributed to a
  result. `minMaxNorm()`'s degenerate-range branch collapsed ANY constant
  per-channel array to `1.0`, including an all-zero array (the vec channel
  skipped for the whole recall — embed timeout/circuit breaker open — or a
  single candidate that never matched a given channel). It now distinguishes a
  genuine non-zero tie (still collapses to `1.0`) from a channel that
  contributed nothing (`0`), so `score_breakdown[channel] === 0` whenever that
  channel is absent from `provenance`. Ranking (`score`, sort order) is
  unchanged — it is driven by raw RRF magnitudes, never by the normalised
  breakdown values. (f2237d6d)
- Updated dependencies [f6cbbb5]
- Updated dependencies [6251948]
- Updated dependencies [69e9915]
- Updated dependencies [af9a5bc]
- Updated dependencies [c7cb336]
- Updated dependencies [0c31031]
- Updated dependencies [0317e72]
- Updated dependencies [73474ba]
- Updated dependencies [4e6d92e]
- Updated dependencies [7b42583]
- Updated dependencies [e8592b9]
- Updated dependencies [8d601a9]
- Updated dependencies [5882e24]
- Updated dependencies [b7aebf5]
- Updated dependencies [68e4338]
- Updated dependencies [74cc494]
- Updated dependencies [2657cb4]
- Updated dependencies [fdd9909]
- Updated dependencies [20c97c9]
  - @adhd/sox-store-adapter@0.10.0
  - @adhd/sox-hybrid-search@0.5.0
  - @adhd/sox-embedding-provider@0.6.0
  - @adhd/sox-graph-store@0.11.1
  - @adhd/sox-telemetry@0.3.2

## 0.11.0

### Minor Changes

- 14265f0: Every episode invalidation now records why it happened, and a new
  `memory_curate { op: 'backfill_invalidation_reason' }` gives legacy rows an
  explicit reason.

  - **`meta.invalidatedReason` on every invalidation (f7461993).** Every writer
    of `t_invalid` goes through the shared `invalidateEpisodeInTx` helper in
    `invalidation-meta.ts`: `memory_invalidate`, `merge_duplicates`, and
    `restore_neardup` reverse. The helper stamps `invalidatedReason`,
    `invalidatedVia` and `invalidatedAt` into `node.meta` in the same
    transaction that sets `t_invalid`.
  - **`backfill_invalidation_reason` (503cdc2b).** Targets invalidated episodes
    that predate f7461993: no `SAME_AS`/`SUPERSEDES` edge in either direction and
    no `invalidated*` meta key. It writes only `node.meta`
    (`invalidatedReason = "unknown-legacy: …"`, `invalidatedVia =
"backfill_503cdc2b"`, `invalidatedAt = t_invalid`,
    `invalidatedReasonBackfilledAt = now`) and never writes `t_invalid`. The scope
    predicate is re-checked per row inside one immediate transaction, so a second
    run touches 0 rows. `dry_run` defaults to TRUE. Apply and reverse first run the
    shared integrity gate and take a verified store backup, and abort without
    mutating if either fails. `reverse: true` removes exactly the four keys where
    `invalidatedVia == "backfill_503cdc2b"`. `memoryCurate` gains an optional
    `ctx` parameter that carries the store's `dbPath`.

  **Minor, not patch.** The public type surface published since 0.10.2 narrows
  in ways that PUBLISHING.md's patch-for-additive-API exception excludes:
  `NearDupResult.should_invalidate: boolean` is replaced by
  `status: 'near_dup' | 'candidate'`, and `SupersessionChainResult.canonical_uid`
  is now optional. Code that reads either field must be updated.

### Patch Changes

- a5d4f70: Fix `memoryGetEntityEpisodes` counting invalid episodes in `total` while paginating short pages.

  `total` was computed as `edges.length` over the RAW `MENTIONS` edge set with no
  validity predicate, and the page was produced by slicing that same raw array
  _before_ `t_invalid IS NULL` was applied to the episode nodes. Two consequences,
  both observed live: `total` overcounted, and pages came back shorter than the
  requested `limit` whenever an invalidated episode fell inside the slice
  (`total: 3` with 2 episodes; `total: 118` with 99 episodes at an explicit high
  limit, so pagination could not explain the gap). Offsets also shifted meaning
  between calls as invalidated rows landed in different slices.

  `total`, the page, and the new count now read one identical live-filtered
  `MENTIONS`→episode join (`e.t_invalid IS NULL AND n.kind = 'episode' AND
n.t_invalid IS NULL`), with `LIMIT`/`OFFSET` bound in SQL rather than applied by
  `Array.slice`.

  Observable contract changes for callers of `memory_entity_episodes`:

  - **`total`** now counts only live episodes, so it matches `episodes.length` on
    an unpaginated call. It previously included invalidated ones.
  - **`invalidated_count`** is a new additive response field: live `MENTIONS`
    edges whose episode has been invalidated. Shipping as a patch under
    PUBLISHING.md's patch-for-additive-API exception.
  - **Ordering** is now `ORDER BY n.importance DESC, n.rowid ASC`, making the
    tool's documented "ranked by importance" true and pagination stable. Results
    were previously returned in unspecified edge-row order.
  - `limit`/`offset` are coerced and clamped before binding: a non-integer or
    out-of-int64-range value no longer throws a SQLite datatype mismatch, and
    `limit: -1` no longer reaches SQL as `LIMIT -1` ("no limit").

- 8584449: Fix `memoryRecall`'s empty-corpus early return hardcoding `provider_call_count: 0`
  regardless of whether a query embed was actually attempted.

  `provider_call_count` counts local embed calls **attempted** on this recall
  (incremented in `embed.ts` before the provider promise is awaited — BL-254),
  not calls that returned a vector; `degradations` is the field that reports
  whether an attempted vec embed actually succeeded. The non-empty-results
  return path already computed this from the real `getProviderCallCount()`
  before/after delta. The empty-corpus early return (`allRowids.size === 0`)
  did not — it hardcoded `0` even when the query embed above it had already
  been attempted and timed out under the read-path guard
  (`SOX_RECALL_EMBED_TIMEOUT_MS`, default 3000ms), producing a response where
  `provider_call_count: 0` sat directly beside
  `degradations: ["vec: embed() timed out after …"]` — the caller-visible
  counter and the degradation string told opposite stories about whether a
  provider call happened.

  Both return paths now compute `provider_call_count` from the same
  before/after delta, so the two fields can never contradict each other in the
  same response: a `vec: …` degradation is proof an embed call was attempted,
  and `provider_call_count` will reflect that regardless of which branch
  returns. No change to the counter's meaning (attempted, not succeeded) —
  this closes a hardcoding gap on one branch, it is not a redefinition of the
  field.

- e1fbc53: Fix `memoryGetRelated` letting invalidated neighbours consume `limit` slots, returning short lists.

  Out-edges and in-edges were each `.slice(0, limit)`-ed from the raw `getEdges()`
  result, and `t_invalid IS NULL` was applied to the neighbour _nodes_ only
  afterward. The defect was the ORDER of those operations, not their absence —
  edge-level validity was always applied (`getEdges` prepends it) and node-level
  validity was applied too, just after the truncation. An invalidated neighbour
  falling inside the limit window therefore consumed a slot and was then dropped,
  so callers silently received fewer than `limit` neighbours while live ones that
  would have filled those slots sat just past the cut. This is the same pathology
  fixed in `memoryGetEntityEpisodes`.

  The two slices are replaced by one bidirectional `UNION ALL` — out-edges keyed
  on `e.src`, in-edges on `e.dst` — filtering `e.t_invalid IS NULL AND
n.t_invalid IS NULL` in the same statement that binds `LIMIT`.

  Observable contract changes for callers of `memory_related`:

  - **`edges`** is now short only when the neighbourhood is genuinely exhausted.
  - **`invalidated_count`** is a new additive response field: live edges (both
    directions, after the `rel` filter) whose neighbour node has been
    invalidated. Deliberately NOT bounded by `limit` and not a paging denominator
    — this function has no `total` and no `offset` — so it is a neighbourhood
    diagnostic only. Declared OPTIONAL on the exported `RelatedResult`, matching
    `EntityEpisodesResult`: the type is re-exported from the package root, and a
    REQUIRED property would break any external site constructing the literal, so
    it would not qualify for PUBLISHING.md's patch-for-additive-API exception on
    a patch bump. Always populated in practice, including on `E_NOT_FOUND`.
  - **Ordering** is now explicitly `outbound-then-inbound, edge-creation order`
    rather than whatever an unordered `SELECT * FROM edge` happened to yield. No
    importance ranking is imposed: unlike `memory_entity_episodes`, this tool
    documents no ranking contract, so adding one would be an unrequested change.
  - `limit` is coerced and clamped before binding: a non-integer no longer throws
    a SQLite datatype mismatch, and `limit: -1` no longer reaches SQL as
    `LIMIT -1` ("no limit"), which would have returned the entire neighbourhood.

  `UNION ALL` (not `UNION`) and the absence of any `n.kind` predicate are both
  deliberate preservations of existing behaviour: a reciprocal A→B/B→A pair is
  two entries, and a `MENTIONS` edge to an entity node is still returned.

- 4903f76: Add `memory_curate { op: 'restore_neardup' }` — a reversible, auditable restore for
  episodes invalidated by an automatic near-duplicate pass.

  An automatic near-dup pass invalidated 852 episodes, 689 of which sit on a live
  INFERRED `SAME_AS` edge. A separate read-only triage classified those 689
  component-wise on **lexical** measures only (Jaccard / LCS / containment / length
  ratio). Embedding cosine sat at 0.95–1.00 across every class and does not
  discriminate, and an _age_ rule is what selected the parent documents for
  destruction in the first place — so neither signal appears anywhere in this code
  path. The op consumes the triage report; it never re-derives the decision.

  Restore scope is an explicit **policy choice**, not a measured recoverable count:
  the floor plus the whole ambiguous band, on the asymmetry argument that a wrongly
  restored duplicate stays re-mergeable through its retained `SAME_AS` edge while a
  wrongly withheld false positive is lost permanently. TRUE-DUPLICATE components
  stay collapsed. A `SAME_AS` edge is never deleted.

  Safety properties:

  - **`dry_run` defaults to TRUE for this op only.** It is destructive by omission,
    so a caller must pass `dry_run: false` to mutate. The default is decided in
    `curate.ts`; the MCP input schema deliberately carries **no** JSON-Schema
    `default` on `dry_run`, because a client that materialises schema defaults
    would send `false` and mutate. Every other op still treats an absent value as
    `false`, unchanged.
  - **Apply verifies authorship, not state.** `rowsAffected !== 1` pushes to
    `notWritten`, and the verification query requires
    `json_extract(meta,'$.restoredFrom.at')` to equal _this_ run's timestamp — a
    row made live by someone else between plan and apply is not counted, since
    counting it would make it silently un-reversible.
  - `meta` is re-read **inside** the transaction rather than merged from a
    plan-time snapshot, so a concurrent `meta` write is not clobbered.
  - `report_path` is a guarded read: absolute, `.json`, realpath-checked on both
    sides, ≤32 MB, confined to `~/.memory/**` unless `SOX_RESTORE_REPORT_ROOTS`
    grants more. The parser never echoes file contents into an error.
  - `reverse: true` undoes a run, re-invalidating to the exact recorded
    `prior_t_invalid` **and** GCing orphaned community state in the same
    transaction (the raw SQL alternative leaks zero-member communities).
  - Integrity is gated on the shared `classifyIntegrityMessages` classifier, so the
    known turso FTS false positive does not force an operator to pass
    `allow_integrity_failure` as routine.
  - Guard order is load-bearing: `not_found` → `already_live` →
    `no_live_inferred_same_as` → `skipped_membership_divergence` →
    `withheld_true_duplicate`.

  34 acceptance tests. Dry run against a copy of the live store plans 604 of 607
  policy-scope members (435 floor + 169 policy-ambiguous), withholds 3 carrying a
  live `SUPERSEDES` edge, leaves 82 TRUE-DUPLICATE members collapsed, and reports
  163 edge-less invalidated episodes as out of scope.

- Updated dependencies [9ffd5a8]
  - @adhd/sox-store-adapter@0.9.3

## 0.10.2

### Patch Changes

- Updated dependencies [b730340]
  - @adhd/sox-graph-store@0.11.0
  - @adhd/sox-analysis@0.1.13
  - @adhd/sox-hybrid-search@0.4.7

## 0.10.1

### Patch Changes

- Updated dependencies [1bc47e2]
  - @adhd/sox-graph-store@0.10.0
  - @adhd/sox-analysis@0.1.12
  - @adhd/sox-hybrid-search@0.4.5

## 0.10.0

### Minor Changes

- 884e3e7: Public API surface changed since the last publish.

  Each of these packages has `dist/*.d.ts` differing from the version currently on
  npm, with no changeset recording it — the drift the `check-changeset-surface` gate
  exists to catch. This changeset records it and ships the accumulated surface.

  The READMEs shipped alongside are rewritten and verified: every documented symbol
  is checked against that package's own built declarations, and every example is one
  that was executed against the built artifact.

  `@adhd/sox-memory-core` also corrects three source comments that asserted ADR-0007's
  single-writer architecture as current fact. ADR-0012 supersedes it — the default
  Turso backend runs `multiprocess-wal`, where multiple processes hold concurrent
  write connections to one store file, serialized through a `-tshm` coordinator, with
  no opt-out. Because those comments are emitted into the shipped `.d.ts`, the false
  claim was visible in consumers' editor tooltips.

### Patch Changes

- Updated dependencies [884e3e7]
- Updated dependencies [884e3e7]
  - @adhd/sox-analysis@0.1.11
  - @adhd/sox-graph-store@0.9.2
  - @adhd/sox-hybrid-search@0.4.3
  - @adhd/sox-ingest@0.1.1
  - @adhd/sox-embedding-provider@0.5.0
  - @adhd/sox-store-adapter@0.9.0
  - @adhd/sox-telemetry@0.3.0

## 0.9.2

### Patch Changes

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

- Updated dependencies [d9a5023]
- Updated dependencies
  - @adhd/sox-graph-store@0.9.0
  - @adhd/sox-store-adapter@0.8.0
  - @adhd/sox-hybrid-search@0.4.0
  - @adhd/sox-analysis@0.1.10
  - @adhd/sox-embedding-provider@0.4.1

## 0.9.1

### Patch Changes

- Updated dependencies
  - @adhd/sox-store-adapter@0.7.0
  - @adhd/sox-graph-store@0.8.6

## 0.9.0

### Minor Changes

- WAL checkpointing is now owned exclusively by the store adapter (DEBT-004).

  `WriteQueue` previously carried its own debounced idle-checkpoint timer that fired an **ungated** `wal_checkpoint(TRUNCATE)` with no quiescence coordination — a second mechanism competing with the adapter's own flush. That private implementation is deleted rather than coordinated with, so memory and backlog share one underlying flush and only one debounced checkpoint can ever be in flight per store.

  `closeAllForShutdown()` routes its end-of-life flush through `adapter.close()` instead of a second raw PRAGMA.

  `memory_ping.store.last_checkpoint_at` no longer reports null for a server's whole lifetime (BL-572): it is derived from the observed flush via `observedLastCheckpointAt()`, combining the queue's own record with the main db file's mtime.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @adhd/sox-graph-store@0.8.5
  - @adhd/sox-embedding-provider@0.4.0
  - @adhd/sox-telemetry@0.2.1
  - @adhd/sox-store-adapter@0.6.0
  - @adhd/sox-hybrid-search@0.3.8

## 0.8.1

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @adhd/sox-graph-store@0.8.3
  - @adhd/sox-store-adapter@0.5.3
  - @adhd/sox-analysis@0.1.8
  - @adhd/sox-hybrid-search@0.3.7

## 0.8.0

### Minor Changes

- 379b03b: Instrument the clustering subsystem, which previously had no observability of any kind.

  Before this change `telemetry_self_check` declared two stages (`memory-core.write_queue`,
  `memory-core.embed`), and grepping every log file for `cluster_count`, `community`, or
  `communities_invalidated` returned zero matches. Four concrete consequences, each addressed by a
  specific instrument:

  - **A mass community invalidation left no trace.** `buildCommunities` invalidates every
    `level = 0` community in one statement without invalidating their `MEMBER_OF` edges; the only
    evidence would have been the absence of rows. Now `communities_created` /
    `communities_invalidated` / `communities_revived` / `member_edges_invalidated` are recorded per
    materialize pass. `created` climbing while `revived` stays flat is the community-identity-churn
    signature.
  - **Time-to-community had to be hand-measured** off `memory_recall`. Now `time_to_community_ms`
    (p50/p99/mean/max). The clock stops at the `MEMBER_OF` insert — the moment
    `memory_get_community` starts returning the community — so it measures user-visible latency, not
    pass duration. It is **wall-clock** (the write happened in an earlier tick/process, so no
    monotonic start stamp survives) and carries the same BL-369 caveats as `heal_lag_ms`.
  - **The join rate was only derivable from a defect.** The incremental join does not update
    `meta.member_count`, so the drift accidentally acted as a join ledger. Fixing that defect would
    have made the join rate unobservable again; `joins_joined` now records it directly.
  - **"Considered and rejected" was indistinguishable from "never considered."** The new
    `JoinOutcome` taxonomy is deliberately finer than the join loop's two `continue` statements:
    `below_threshold` (compared and rejected — a τ signal) is separated from `no_vector` (no
    embedding, an embed-backlog symptom τ cannot fix), `no_target` (no live community in scope), and
    `degenerate_guard` (cleared τ, refused by the 50% blob guard).

  **The headline metric is deliberately shaped so the <600ms target stays falsifiable.** The
  write→visible distribution is right-censored — ~29% of episodes never join — so a bare percentile
  would be computed over survivors only, and would look BEST exactly when exclusion is worst.
  Percentiles are therefore named `time_to_community_ms_among_joined`, the censored population is
  reported as `never_clustered` and as the terminal `never` bucket of a log-scale histogram, and
  `join_rate` accompanies every percentile. `join_rate` is `null`, never a fabricated `1.0`, when
  nothing has been censused.

  Cluster-quality gauges are reported in the same breath as latency, because the measured path to
  the budget runs through a smaller embedding model that produces 49% more edges at the same τ
  (jaccard 0.498 against the current neighbour graph) — a swap that would pass a latency-only test
  while reshaping every community. `quality` carries coverage, `mean_intra_sim`, `mean_inter_sim`,
  `largest_cluster_size`, `community_count`, and `single_member_clusters`. The last exists because
  `meanIntraSim()` returns 1.0 for a single-member cluster, so adopting singletons would drag the
  store-wide mean toward 1.0 — a quality metric improving because the store got less informative.
  Quality is measured on full passes only (it costs one query per community); coverage and the
  censored census are plain COUNTs and run every pass.

  Also adds an unclustered-backlog gauge (count + age of the oldest unclustered episode), measured
  off `edge` rows rather than the pass's own return value so a pass that never compared anything
  cannot report an empty backlog.

  New public exports: `getClusterMetrics`, `_resetClusterMetrics`, and the `ClusterMetrics`,
  `JoinOutcome`, `ClusterPassPath` types. The `record*` functions are deliberately NOT exported —
  `cluster.ts` is the only writer, and a second one would make the counters unattributable.

  `stages_declared` becomes **3**: a `cluster` stage with `full` / `incremental` / `subset` paths,
  all three wired at real call sites in this same change per `stages.ts`'s rule against aspirational
  declarations.

  **Cross-process note, because it would otherwise be rediscovered as a bug:** the periodic tick runs
  enrichment in an isolated child process (`runEnrichIsolated`, BL-348), so the in-memory counters
  accumulate in that child and `memory_ping`'s `cluster.metrics` will normally read `null` on the
  live server. That is expected, not a fault. The authoritative cross-process record is the
  `cluster.pass` event written to the durable JSONL log by whichever process runs the pass; the
  in-memory surface serves in-process callers (`memory_curate`, tests).

  `ClusterStoreOptions`, `ClusterSubsetOptions`, `MaterializeOptions`, and `BatchEnrichOptions` each
  gain an optional `storeKey` — the metrics bucket, matching `memory_ping`'s resolved path. Omitting
  it is safe: unkeyed callers record into a named `(unkeyed)` bucket rather than merging into an
  unrelated store's numbers. No existing signature changed incompatibly and no existing behavior
  changed; every added field is additive.

- 51fcf05: Fold Phase-A enrichment into the INSERT, eliminating a redundant FTS-index rewrite (PERF-MEMORY-003).

  Before this change `memoryWritePhaseA` INSERTed the node row and then issued a SECOND UPDATE over the
  same row to store enrichment columns (topic, project_path, summary, tags, importance, enrich_ver).
  Because `summary` and `tags` are covered by `idx_fts_node` — a native Turso FTS index maintained inside
  the statement itself, not a trigger — that second write redid FTS maintenance the INSERT had already
  completed, costing ~134ms (~56% of Phase A). The enrichment computation itself is pure (~3.7ms) and
  reorders freely, so the fold is safe.

  - `memoryWritePhaseA` now runs `computeWriteEnrichment()` BEFORE the INSERT and folds its values
    directly into the column list, going from 4→3 SQL calls and 2→1 transactions per write.
  - `computeWriteEnrichment()` (new export) is the pure, zero-DB resolver for E1/E2/E4/E5/E7/E10/E12.
    It is the SINGLE SOURCE OF TRUTH: `enrichOnWrite` delegates to it too, so the folded-INSERT path
    and the legacy UPDATE path cannot drift apart.
  - `detectAndApplyNearDup()` (new export) is E8 near-dup detection + SAME_AS edge persistence, split
    out of `enrichOnWrite` so the folded-INSERT path can run it post-insert without also paying for the
    now-redundant column UPDATE.
  - Measured −50.1% Phase-A wall on a store copy (241ms→120ms p50).

### Patch Changes

- OpenDb FTS delegation (DEBT-SOXGRAPH-002) + ping-honesty verdict + proactive stale-sidecar reconcile + env-toggle purge + BackupConfig skeleton.

  - **FTS delegation:** `openDb` routes FTS setup through `adapter.ensureFtsIndex` (capability-gated pre-check; sqliteDDL as data) instead of hand-rolled CREATE INDEX — the reference ordering the FTS incident fix adopted (debt-soxgraph-002).
  - **Ping honesty (BL-373 family, owner directive #2):** `computePingHealthVerdict` — status ok/degraded/unhealthy; ok ONLY when store opened AND embed real; store-failed-to-open ⇒ unhealthy + store_error; dimensions never collapse.
  - **Proactive stale-sidecar reconcile (BL-373):** the sidecar is reconciled BEFORE `openOnce()` when mtime-proven stale — the failed-open path is never taken; the catch stays as backstop.
  - **ADR-0013 env purge (owner directive #3):** `SOX_DISABLE_PERIODIC_ENRICH` deleted (periodic enrich already automatic, ADR-0007); `SOX_HEAL_STALE_VECTORS` gate deleted (`memory_curate reheal_stale` is the interface); `SOX_DISABLE_EMBED_HEAL` deleted (dead on arrival, BL-344); `SOX_SYNC_EMBED` converted to typed `embed.sync` config with documented purpose; `SOX_MEMORY_LOG_DISABLE` deleted (rotation caps handle space).
  - **BackupConfig skeleton:** typed `BackupConfig` (`enabled: true` literal — report-only, un-disablable; intervalMs 6h; retentionCount 24; dir precedence config → `SOX_AUTO_BACKUP_DIR` → `~/.memory/backups`) — landing pad for the backup feature.
  - `openDb` FTS pre-check + repair-intent engine recording (BL-508 telemetry).

- Updated dependencies
- Updated dependencies
- Updated dependencies [659a9d7]
  - @adhd/sox-store-adapter@0.5.2
  - @adhd/sox-graph-store@0.8.2
  - @adhd/sox-analysis@0.1.7
  - @adhd/sox-hybrid-search@0.3.6

## 0.7.0

### Minor Changes

- 94929d1: `memoryInvalidate` (`memory_invalidate`) now distinguishes three cases that were previously all collapsed into `E_NOT_FOUND` (BUG-MEMORY-002): a `claim_uid` that never existed still returns `E_NOT_FOUND` (message text corrected: `"No node found for uid: <uid>"`, code unchanged); a `claim_uid` that resolves to an already-invalid node now returns idempotent success (`{ok:true, already_invalid:true, t_invalid}`) instead of an error — the dominant real-world case, since the async near-dup pipeline can auto-invalidate a near-duplicate episode moments after write, racing a caller's own manual invalidate; a `claim_uid` that resolves to a live node of the wrong `kind` (entity/community/session) now returns a new `E_WRONG_KIND` error naming the actual kind, instead of silently mutating a structural node the operation was never meant to touch. `replacement_uid` is intentionally not processed on the already-invalid idempotent path — no `SUPERSEDES` edge is written even if it is itself valid, to keep the idempotency guarantee real. This is additive at the TypeScript level (`InvalidateResult` gains two optional fields, `InvalidateError` gains one new discriminant) but is a runtime behavior change: some previously-error calls now succeed.

### Patch Changes

- d5131db: `memoryRecall()` no longer pads results with null-content entity/community/session/generic nodes
  (BUG-MEMORY-003).

  Previously two of the four SQL candidate-admission points had no `node.kind` predicate: the temporal
  channel (`recall.ts` §1a) and the depth-1 graph-expansion neighbor fetch (`recall.ts` §1b, which runs
  on every default-parameter call since `DEFAULT_DEPTH = 1` and every tagged episode has a live
  `MENTIONS` edge to its own tag-created entity nodes). Every live node in the store — not just
  episodes — was therefore eligible to be returned, and entity/community/session/generic nodes carry
  no readable `content`, so callers silently received `content: null` rows counted against `limit` and
  `token_budget`.

  `memoryRecall()` now defaults to `kind = 'episode'` at all four candidate-admission SQL statements
  (temporal, vec KNN, FTS — both SQLite-shadow-table and Turso branches — and the graph-expansion
  neighbor fetch).

  Additive: `RecallParams.filters` accepts an optional `kinds: string[]` key (e.g.
  `filters: { kinds: ['episode', 'entity'] }`) for callers who explicitly want non-episode nodes back.
  Unrecognized kind strings simply match nothing — no validation error, same trust level as `tags`/
  `topic`. This is a bug fix, not a new capability being widened — the previous unfiltered behavior was
  defective, and the `filters.kinds` opt-in exists to make the fix non-breaking for the (structurally
  impossible, since those channels never populated non-episode rows) case of a caller who somehow
  depended on it.

- Updated dependencies [62c72a9]
- Updated dependencies [0a588bf]
- Updated dependencies [d0644be]
- Updated dependencies
  - @adhd/sox-store-adapter@0.4.0
  - @adhd/sox-embedding-provider@0.3.0
  - @adhd/sox-graph-store@0.7.0
  - @adhd/sox-analysis@0.1.6
  - @adhd/sox-hybrid-search@0.3.5

## 0.6.0

### Minor Changes

- Additive: memory-core takes ownership of its own ontology through one composition point (BL-441).

  New `ontology.js` module, re-exported from `index.d.ts`: `MemoryOntologyPolicy` (a `TypePolicy`
  implementation constructed from memory's own six node kinds / ten edge rels, with an optional
  `OntologyExtension` for consumer-registered kinds/rels), `MEMORY_NODE_KINDS`, `MEMORY_EDGE_RELS`,
  and `translateStoreVocabularyError` (rewrites a raw SQLite CHECK-constraint failure into an
  operator-facing message naming the BL-442 migration command). New `graph-backend.js` module,
  also re-exported: `getMemoryGraphBackend`, `registerOntologyExtension`, `getOntologySnapshot` — the
  single composition point through which all nine of memory-core's `createGraphBackend` call sites
  now route (`d64175f5`), replacing nine independent injections with one, so a tenth call site added
  later cannot silently skip the policy.

  No removed or narrowed export. Every existing export in `index.d.ts` is untouched — this changeset
  adds three new export lines and nothing else changes shape. Treated as additive/minor per the
  standard ecosystem convention used elsewhere in this same release train (see
  `bl460-sox-host-registry-opencode.md`, `bl460-sox-service-proxy-sa3-sa4.md`).

  Filed by PKT-63 (BL-444) after `scripts/check-changeset-surface.ts` (BL-460) correctly FAILed the
  gate: memory-core's built `dist/*.d.ts` differs from the published `0.5.0` tarball (verified via
  `npm pack @adhd/sox-memory-core@0.5.0` and a direct diff against `libs/memory-core/dist/index.d.ts`
  in this worktree — `ontology.d.ts` and `graph-backend.d.ts` do not exist in the published tarball at
  all) and no `.changeset/*.md` in the tree named this package — this was previously covered only by
  the `updateInternalDependencies: "patch"` cascade from the `@adhd/sox-graph-store` bump, which is
  correct for the _dependency_ pin but does not account for memory-core's _own_ new surface. This
  changeset closes that gap; memory-core now bumps `0.5.0` → `0.6.0` (minor, its own additive surface)
  rather than `0.5.1` (patch, cascade-only).

### Patch Changes

- Updated dependencies [32275f7]
- Updated dependencies [7f46e96]
- Updated dependencies [32275f7]
  - @adhd/sox-embedding-provider@0.2.0
  - @adhd/sox-graph-store@0.6.0
  - @adhd/sox-store-adapter@0.3.0
  - @adhd/sox-hybrid-search@0.3.4
  - @adhd/sox-analysis@0.1.5

## 0.5.0

### Minor Changes

- `WriteQueueMetrics` tells the truth about the path it is reporting on (BL-445, BL-394).

  Turso handles concurrent writes natively, so `WriteQueue` bypasses its own FIFO on that adapter — and the bypass returned before either admission check, while `memory_ping` went on reporting `queue_max_size: 100`, `deadline_budget_ms: 20000` and `deadline_guard_enabled: true`. Guards that structurally cannot fire were being advertised as active, and eight metric fields were structurally unreachable zeros that read as "nothing has gone wrong".

  - New `mode: 'fifo' | 'bypass'` discriminator, and `admission_control: 'active' | 'inactive — adapter handles concurrency natively'`.
  - On the bypass path `queue_depth`, `queue_high_watermark`, `saturated`, `queue_max_size` and `deadline_budget_ms` are **`null`**, and `deadline_guard_enabled` is `false`. "There is no queue" is not "the queue is empty".
  - `in_flight` becomes a **real** concurrent-operation count on the bypass path, and completions there now feed the latency ring and the task counters at all four settle points, including both error branches.

  **No admission control was added.** The owner's ruling was honest reporting only: the live store shows `queue_depth: 0` with zero rejections and no evidence a bound is warranted. If one is ever needed it will be sized from measurement, and `in_flight` is now the instrument that would size it.

  Breaking for anyone reading those five fields as `number`; additive for everyone else. Nothing in-repo outside tests consumed them.

### Patch Changes

- Updated dependencies
  - @adhd/sox-store-adapter@0.2.0
  - @adhd/sox-analysis@0.1.4
  - @adhd/sox-graph-store@0.5.3
  - @adhd/sox-hybrid-search@0.3.3

## 0.4.1

### Patch Changes

- Updated dependencies [1291af4]
  - @adhd/sox-telemetry@0.2.0
  - @adhd/sox-store-adapter@0.1.1
  - @adhd/sox-analysis@0.1.2
  - @adhd/sox-graph-store@0.5.1
  - @adhd/sox-hybrid-search@0.3.1

## 0.3.1

### Patch Changes

- Updated dependencies [0f63dfe]
  - @adhd/sox-graph-store@0.4.0
  - @adhd/sox-hybrid-search@0.3.0
  - @adhd/sox-analysis@0.1.1

## 0.3.0

### Minor Changes

- Two-phase update (BL-189): `memoryUpdatePhaseA` splits `memory_update` like the write path —
  Phase A is fully synchronous (columns + FTS + stale `vec_node` delete in one transaction) and
  returns a `PendingEmbed`; `memoryUpdate` remains the synchronous-embed composition (Phase A +
  inline `embed` + `applyEmbedding`). A crashed Phase B leaves the node vectorless and
  heal-eligible. Side-effect delta: the re-embed now flows through `applyEmbedding`, so an
  updated node participates in deferred near-dup detection (it previously did not).

- Ingestion consolidation (S11/BL-165): the SHA-256 dedup fingerprint is routed through
  `@adhd/sox-ingest`'s `hexSha256` (normalization unchanged — byte-identical fingerprints), and
  `splitIntoChunksSentence` (byte-identical to memory-server's deleted local chunker) lives in
  ingest; both re-exported here. Permanent parity regression spec: `ingest-parity.spec.ts`.

- BL-183 closeout: deleted the never-wired outbox consumer surface (`createMemoryOutboxQueue`,
  `memoryFlush`, `migrateOutboxQueueSchema` + types). The wired producers (`enqueueIngest`,
  `enqueueEnrichFull`, `hasPendingFullEnrich`) are unchanged and now directly spec'd.

- Two-phase write observability (follow-on to the split below): `embed-pipeline.ts` now keeps
  per-store metrics (`getEmbedPipelineMetrics(storeKey)`, keyed identically to
  `WriteQueue.metricsForPath`) — `time_to_vector_ms` (Phase-A commit → vec_node applied, from a
  monotonic `PendingEmbed.startedAtMs` stamp minted by `memoryWritePhaseA`; the user-facing
  eventual-consistency window), `embed_duration_ms` (the embed call itself), wall-clock
  `heal_lag_ms` for heal-path applies (which are deliberately EXCLUDED from time_to_vector —
  no in-process stamp survives a crash), and monotonic counters
  (`embeds_completed/failed`, `applies_applied/exists/gone`, `heals_applied/failed`).
  `WriteQueue.enqueue` gains an optional task `kind` (`'write'` default | `'apply'`); Phase-B
  apply tasks are labeled `'apply'`. **Refinement:** `write_latency_ms` in `WriteQueueMetrics`
  now summarizes WRITE-kind tasks only (previously it blended Phase-B applies in); a new
  additive `apply_latency_ms` block covers apply-kind, and counters gain
  `write_tasks_completed`/`apply_tasks_completed` (`tasks_completed` keeps the all-kind
  semantic). The deadline-admission estimator input is UNCHANGED (blended all-kind ring + raw
  depth — apply tasks occupy the slot too); the E_BUSY contract is untouched.

- Two-phase write split (2026-07-04 incident: "expensive compute must not block writes").
  `memoryWritePhaseA`/`memoryWriteBatchPhaseA` run the entire write EXCEPT the embedding as a
  synchronous, ONNX-free body for the serial WriteQueue slot; the new `embed-pipeline.ts`
  (`schedulePendingEmbeds`, `applyEmbedding`) computes embeddings off-slot (worker thread) and
  applies `vec_node` + the deferred E8 near-dup in short follow-up queue tasks. Crash between
  phases is detected (`embedBacklogStats`) and healed (`healMissingVectors`, consumed by the
  memory-server periodic tick). `memoryWrite`/`memoryWriteBatch` remain as the synchronous
  composition (kill-switch `SOX_SYNC_EMBED=1`, read per call via `syncEmbedEnabled`).
  `enrichOnWrite.embedding` is now optional — when absent, near-dup is deferred and
  `near_dup: null` is returned. BL-186: `memoryCurate` global recluster now enqueues a full-pass
  `enrich` trigger row (`enqueueEnrichFull`/`hasPendingFullEnrich`) instead of running the full
  cluster pass synchronously on the queue slot; the return `{enqueued: true, seq}` is honest.
  Outbox producers/consumers (`enqueueIngest` et al.) and the BL-161 deterministic test provider
  are now exported from the package index.

## 0.2.1

### Patch Changes

- Real embeddings repair (BL-87/89): ship `fastembed`+`onnxruntime-node` as real runtime deps and bundle the embed worker (`embedWorker.js` was never emitted by esbuild — the root cause of the silent hash fallback). Adds loud-fail observability (`getEmbedHealth`/`warmupEmbed`/`last_embed_error` in `memory_ping`/`memory_stats`; FATAL on real-backend failure). Fresh installs now resolve real `bge-base-en-v1.5` embeddings (`embed_on_hash_fallback:false`).

## 0.2.0

### Minor Changes

- 05430d9: Publishing & distribution refactor — the system is now publishable, consumable, and reusable purely
  from `npm install`, and new bundles install the same way (BL-42/BL-43/BL-65/BL-34/BL-33/BL-38).

  - **All 12 `@adhd/sox-*` libs publish public** (`private:false` + `publishConfig.access:public`,
    `engines.node>=20`, `files:["dist"]`) so third parties can `npm i` and import the engine SDK (G3).
    API stability tiers documented in `docs/publishing/api-stability.md` (ADR-0005 / Q2).
  - **CLI is a self-contained esbuild bundle** with an in-package `bin` (`@adhd/sox-cli` →
    `soxe`), in-package `dist`/`files`/`engines`/`publishConfig`, and a bundled registry copy, so
    `npm i -g @adhd/sox-cli` works on a fresh machine with no checkout (G1; fixes BL-34).
  - **Extensions are self-contained bundles (Model A)** carrying zero `@adhd/sox-*` runtime deps;
    `memory-server`/`memory-cli`/`memory-flush`/`memory-daemon` migrated off bare `tsc` to esbuild
    (closes BL-38). Native addons (`better-sqlite3`, `sqlite-vec`) are declared as real runtime
    `dependencies` and installed via a new `npm-package:` install mode (tarball + `npm install`),
    the only path that can deliver transitive native deps to a fresh machine (G2).
  - **Registry portability:** `build-index` emits portable `npm-package:` locators under the
    `SOX_REGISTRY_PUBLISH` signal (was a dormant CDN branch); `check-registry-sync` mirrors it
    (BL-33). The content checksum remains the sole extension identity/integrity authority — the npm
    version only selects which bytes to fetch (ADR-0003 intact; ADR-0005 ratifies the coexistence).
  - **Born-publishable golden path:** `soxe init` scaffolds publish + fresh-machine-install-ready
    packages; a `check-publishable` gate forbids the `workspace:*`/`@adhd`-runtime-dep 404 class.

### Patch Changes

- Updated dependencies [05430d9]
  - @adhd/sox-memory-enrich@1.1.0
