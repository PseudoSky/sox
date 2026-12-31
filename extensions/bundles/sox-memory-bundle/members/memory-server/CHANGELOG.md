# Changelog

## 1.6.4

### Patch Changes

- 5b21eb4: Carry the `sox-memory-core` fix for `Database snapshot is stale` while writing communities. These packages bundle
  `sox-memory-core`, so they need their own release to ship it.

## 1.6.3

### Patch Changes

- 18ca4f7: SIGHUP now shuts long-running processes down the way SIGTERM does, and an
  enrich child is killed when its parent dies from an unhandled TERM, INT or HUP.

## 1.6.2

### Patch Changes

- 3ba2e6b: Rebuilt with the fixed `@adhd/sox-embedding-provider` bundled: embed requests settle when the fastembed child dies by signal or never answers, and the ONNX session runs without the CPU memory arena.
- 2bb4c30: An embedding request that times out is now dropped by the dial layer, so it no longer keeps the process alive: memory-server exits when its client closes stdin even if the model warm-up never answered.
- 2dc0e08: Clients sharing one backend connection no longer collide on JSON-RPC request ids: a request whose id is already in flight goes to the backend under a unique alias, and the client's id is restored on the reply and in `notifications/cancelled`. Idle SSE streams now receive a comment heartbeat every 30s, so clients no longer drop them.

## 1.6.1

### Patch Changes

- ffd47c6: The recluster request watcher now starts its enrichment tick through a small `fireAndTrace` helper, so a tick that rejects is always traced and can never surface as an unhandled rejection. Behavior is unchanged.
- 1602519: The enrich tick now passes `onChildLost` to the isolated enrich child, so a full clustering pass whose child is killed on timeout or crashes records `cluster.last_full_pass` as `failed` (via `recordClusterPassKilled`) instead of leaving the previous attempt's `ok` in place. Ledger-write failures in the hook are traced at error level and never thrown.
- 6c195ae: Fix connection poisoning after a reconnect. A reconnect opens a throwaway adapter and adopts its connection; that adapter stayed referenced (the deep verifier writes through it), so its idle flush re-armed and, one idle window later, closed the connection the long-lived adapter was still serving from. The next operation then failed with `connection N is closed` and logged `store_adapter.turso.connection.poisoned`, which forced another reconnect. The discarded adapter is now inert after adoption, on both the reconnect and the repair-reopen paths: it arms no idle flush or heartbeat and cannot release or checkpoint the shared connection.

  The repair reopen also keeps the survivor's WAL-ownership heartbeat running and hands the discarded adapter's deep-verify run to the survivor. Operations still issued on a discarded adapter (the deep verifier holds one) now run through the survivor instead of on a possibly released handle or a second connection, and closing it never closes the shared connection. The discarded adapter's driver handle is a live view of the survivor's current handle (also for `unwrap()`), not a copy, so an operation spanning a survivor reconnect keeps using the live connection.

  A poison reconnect also no longer leaves the discarded adapter's open marker behind. That stray marker became a dead-pid marker at the next clean exit, so the following open reported an unclean shutdown and ran a full deep verify.

  `warnIfStaleSidecar` now traces a failed sidecar probe instead of swallowing it.

## 1.6.0

### Minor Changes

- 2927f48: `memory_curate recluster` now runs as a background job. Filtered and whole-store requests both return a job handle within milliseconds instead of running inside the tool call, so a large store no longer hits the client timeout (-32001). The pass runs in the isolated enrichment child process; a filtered job computes its communities there too and keeps a bounded result on the job.

  Only one recluster job runs per store, no matter how many servers share it. A second request, from any process, returns the open job's handle instead of starting another pass, and only one server claims a job to run it. A job whose server died reads `failed` (`owner_lost`) as soon as its lease expires, in `recluster_status`, `latest: true` and `memory_ping`, without waiting for another server's tick (the next claim or request also persists it), and a failed full pass's retry backoff is recorded on the job so it applies to every server.

  Job state is queryable after the request returns: `recluster_status` (by `job_id`, or `latest: true`) reports `queued`, `running`, `completed`, `degraded` or `failed` with `created_at`, `started_at`, `finished_at` and a `reason` (`nodeCap`, `budget`, `child_failed`, `owner_lost`). `memory_ping` carries the latest job under `cluster.recluster_job`. Each server also checks every 10 seconds for a waiting request, so a job starts within seconds instead of waiting for the 5-minute tick.

  New `memory recluster` command: requests a whole-store or filtered job (`--project-path`, `--topic`, `--tag`, `--importance-min`, `--threshold`) and, with `--wait`, polls it to a terminal state. Exit codes: 0 completed (or queued without `--wait`), 1 usage or error, 2 failed, 3 degraded, 4 timeout. `--json` prints machine-readable output. The output always states `joined` and `job_scope`; when a request joined an open job that does not carry its filters (for example a filtered request joining a whole-store job) it prints a `NOTICE` and reports `filters_applied: false`, and `memory_curate` returns the same `filters_applied` flag. A flag with no value, or a non-numeric `--importance-min`, `--threshold`, `--timeout` or `--poll-ms`, is a usage error (exit 1) and enqueues nothing.

  Behaviour change: a filtered `recluster` no longer returns the communities inline. Read them from `recluster_status` once the job completes.

## 1.5.0

### Minor Changes

- 4fe407b: The project-scope default for `config.memory-server.db_path` changes from `~/.memory/memory-dev.db` to `~/.memory/memory.db`. `soxe install --scope project` now seeds the same store as user scope, so the separate dev store is no longer created by default. This is a behaviour change for new project-scope installs (hence `minor`); a `db_path` already set in any config scope is never overwritten, so existing installs keep their configured store until it is edited. The fail-closed rule is unchanged: the server still never infers a store path, and with no configured `db_path` every store tool returns `E_STORE_NOT_CONFIGURED`. Fixes e2302e94. To keep a separate dev store for project installs, set `config.memory-server.db_path` explicitly.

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

- ee83906: A requested global recluster that memory-core refused (`nodeCap`) or aborted (`budget`) now settles `skipped` with its reason, episode count and cap in `skip_reason`; one whose isolated child fails is retried a bounded number of times with backoff instead of re-forking every tick; and `memory_ping` reports both.

  - `recluster_status` for a refused or aborted job reads `status: "skipped"` with `skip_reason` such as `nodeCap: 20000 episodes exceed cap 16000; full pass not run`, never `completed`.
  - A requested full pass whose child fails or is killed at its wall-clock timeout (a requested full pass at 11,763 episodes can exceed the 600 s timeout under host load) used to leave its trigger row open, so every 5-minute tick re-forked it for up to 600 s of CPU each. It now keeps its jobs `pending`, retries after 15 min, 30 min, then 60 min, and gives up after 4 failed attempts: its jobs settle `failed` (`gave up`), every open enrich trigger row up to the pass's snapshot is completed so it never re-forks on its own (episodes still needing enrichment are picked up by later passes, which select them by node state, not by trigger row), and a new explicit `recluster` request starts a fresh budget. Inside a backoff window ticks still run incremental passes over the rows older than the full request. Retry state is per process: a restart restarts the attempt count.
  - `memory_ping` gains an additive `cluster.full_pass_degraded` field while the most recent requested full pass did not run: `{ reason, episodeCount, nodeCap, budgetMs, timedOut, attempts, error, nextRetryAt, since }`, `null` otherwise. `reason` is `nodeCap`, `budget`, or `child_failed` (`episodeCount` is `null` there; `timedOut`, `attempts`, `error` and `nextRetryAt` describe the failure, `nextRetryAt` is `null` once retries are exhausted). It clears when a later requested full pass completes un-degraded; a mixed-model skipped pass and incremental ticks leave it untouched. It does not change `status`.
  - The full pass's cluster budget is now 90% of the child timeout (`SOX_ENRICH_FULL_TIMEOUT_MS`, default 600 s, so 540 s) and is passed to the child, instead of an independent constant.
  - `memory_curate` subset `recluster` results carry the `degraded` marker through when the pass was refused or aborted.

## 1.4.5

### Patch Changes

- 34e958c: Pick up the batched `getEdges({ srcs, dsts, rels })` read from `@adhd/sox-graph-store` (89cc3a30).

  Extensions ship as self-contained esbuild bundles that inline `@adhd/sox-memory-core` and its `@adhd/sox-graph-store` dependency, so the new bounded, page-keyed edge read only reaches users when these bundles are republished. `memory-cli` and `memory-flush` inline `memory-core` identically to `memory-server`, so they are republished alongside it.

## 1.4.4

### Patch Changes

- Republish the memory-bundle members that inline `@adhd/sox-store-adapter`, so the `_adapter_meta`
  corruption-class repair (BL-336 / BL-341) reaches installed bundles:

  - **`614b8bbf`** — transactional, key-class-aware `_adapter_meta` rebuild (`330fff44`): the
    open-time repair can no longer leave the store with a half-built `_adapter_meta` shadow table, and
    it collapses duplicates by key write-class instead of "keep the first row".
  - **`59db6db4`** — sanitize `_adapter_meta` offline before `fts-rebuild` (`46748f3a`): a damaged
    store now rebuilds instead of aborting on `UNIQUE constraint failed: _adapter_meta.key`; memory-cli's
    `fts-rebuild` prints the pre-repair image path and the `memory restore` undo command.

  These members declare their inlined `@adhd/*` libs under `devDependencies` `workspace:*`, which
  neither the nx graph nor `.changeset/config.json`'s `updateInternalDependencies: "patch"` traverses
  (eb3d5c71) — so a store-adapter-only changeset would leave their registry locators
  (`npm-package:@adhd/sox-extension-memory-{server,cli}@<version>`) unchanged while the bundled bytes
  drift, and the clean-room smoke's checksum gate would fail. These explicit changesets are required,
  not optional.

## 1.4.3

### Patch Changes

- Ship the durable-metrics substrate the memory-server bundle now inlines

  The bundled `memory-server` entrypoint changed this release and must move with
  it, but Changesets cannot derive that: `@adhd/sox-telemetry` is declared under
  `devDependencies` (`workspace:*`), and `updateInternalDependencies: "patch"`
  cascades only through `dependencies`/`peerDependencies`. Without an explicit
  changeset the member's version — and therefore its `npm-package:` registry
  locator — would stay put while its inlined `dist` drifted, and the clean-room
  smoke would fail on a checksum mismatch (eb3d5c71).

  The bundle now inlines and registers the durable-metrics substrate:

  - **S1–S8** — wall-clock snapshot floor + startup snapshot, two-tier snapshot
    retention cap, release identity on persisted snapshots, the `store_metrics`
    snapshot section (`metrics-snapshot-section.ts` + its `index.ts`
    registration), persisted main-thread blocking golden, read-only metrics
    report/compare CLI, the substrate docs/ADR, and the library-owned continuous
    rollup.
  - **C1** — release tagging: the server resolves its own bundled release
    (version, `artifact_sha256`, git sha) from its sibling `package.json` and
    stamps it on the durable records it emits.

## 1.4.2

### Patch Changes

- 2bf37fe: Turso's native driver now runs on a process-wide off-thread worker, so a slow driver step no longer
  freezes the Node main thread.

  `@adhd/sox-store-adapter` — **public-surface change, hence MINOR (on 0.x).** `TursoAdapter.unwrap()`
  now returns a `TursoDriverConnection` (the off-thread connection proxy, async methods), **not** the
  native `@tursodatabase/database` `Database`. Callers must `await` its `run`/`get`/`all`/`exec`/
  `pragma`/`close`. `unwrap()` remains synchronous and still throws `[DEBT-003]` before the first real
  operation has opened the connection.

  The driver is loaded in exactly one place — the `turso-driver-worker.js` sidecar (a worker realm) — via
  a lazy, non-literal import (ADR-0019), so the native chain is absent from every main-thread module
  graph. All main-thread driver calls for a process are served FIFO from one worker held in a
  `globalThis` slot keyed on `Symbol.for('@adhd/sox-store-adapter/turso-driver-host')`; a copy of the
  package speaking a different protocol version throws `E_TURSO_DRIVER_PROTOCOL_MISMATCH` rather than
  spawning a second worker. An unexpected worker exit rejects every pending call with
  `E_TURSO_DRIVER_WORKER_EXITED` (recognized by `isFatalConnectionError`, so the existing
  reconnect path recovers) and the next open spawns a fresh worker. New public read surface:
  `TursoAdapter.driverStatus` and the typed `AdapterConfig.driverStallAfterMs` — a synchronous,
  zero-worker-touch snapshot that reports a `'stalled'` driver (deadline verdict) without cancelling it
  (a native call cannot be aborted).

  **Explicit non-guarantees:** this bounds main-thread blocking, not operation latency; one driver
  thread per process serializes all ops on that store; same-process writers still pay the full 5s busy
  timeout until upstream 0.8's `STEP_SLEEP` lands (BL `809153d1`); and recall reads still queue behind a
  store's writes pending a dedicated read connection (BL `56c72ccb`, deferred).

  `@adhd/sox-extension-memory-server` — consumes the new surface: a driver-stall watchdog reads
  `getTursoDriverStatus()` on an interval and force-exits the process once the oldest in-flight driver op
  exceeds its kill threshold, and `memory_ping` reports the driver status. No consumer-visible behavior
  change beyond added telemetry.

  > Release note: `registry/index.json` is untouched (ADR-0021) — the registry is written by the release
  > flow, not by this change.

## 1.4.1

### Patch Changes

- d215fc3: Nests DB-operation-level main-thread-stall attribution inside the existing tool-level attribution.
  Wires `@adhd/sox-memory-core`'s new `setDbOpHooks()` to `mainThreadMonitor`'s new `pushOp`/`popOp`
  pair, so a live `mainthread.stalled` event names the specific in-flight DB operation
  (`executeRun`, `transaction`, `idle_flush`, …) nested inside the MCP tool that dispatched it,
  rather than only the tool name.

  `mainThreadMonitor` gained a LIFO label stack: `setOp`/`clearOp` (the existing tool-dispatch call
  sites — unchanged) always reset the whole stack to a single tool-level frame; the new
  `pushOp`/`popOp` nest and unwind a more specific label on top without clobbering it. Before this,
  wiring a DB-level hook straight to `clearOp()` — the literal, naively-obvious wiring — would have
  erased the tool-level label the instant the first query inside a tool call finished, well before
  the tool itself returned; `pushOp`/`popOp` avoid that regression entirely.

  Registered once at startup (`setDbOpHooks({ onOpStart: (label) => mainThreadMonitor.pushOp(label),
onOpEnd: () => mainThreadMonitor.popOp() })`, arrow-wrapped since `pushOp`/`popOp` are declared
  with method syntax), right after `mainThreadMonitor.start()` and before the first store open.

## 1.4.0

### Minor Changes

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

## 1.3.6

### Patch Changes

- 09a8beb: Recall's query-embed budget now follows the embed host, not only this process's last-success stamp (819a416b). `FunneledFastembedClient.warm` is true only while a live host connection has served an init/embed since connecting, and `FastembedProvider.readiness()` reports `{ warm, pending }`. Recall gives the 12 s cold budget when the host is not warm (retired, died, reset, never spawned) or when embeds are already queued ahead of the query (the 2026-09-26 first-recall-after-restart degradation: warm host, query queued behind a write and a heal embed, lost the 3 s race by 212 ms). A single cold-start timeout (no success yet, idle exit, host not warm) no longer opens the vec breaker (two consecutive ones do); a contended timeout still opens it at once, and the timeout guard settles after the poll phase so a reply already delivered during a main-thread stall is not reported as a timeout.

## 1.3.5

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

- e8592b9: A non-ENOENT failure statting a turso store's `-shm` sidecar (e.g. EACCES) no
  longer escalates into `EForeignSqliteSidecar` through the open path's bounded
  retry loop. `reconcileForeignSqliteShm` now tags every decline with a
  `declineKind` (`stat_unprovable` | `locked` | `in_use` | `rename_failed`) and the
  open path routes through the new `foreignShmOpenAction()`: a `stat_unprovable`
  decline proceeds with the open (traced as
  `store_adapter.foreign_shm.open_proceeds_stat_unprovable`), while a proven live
  classic holder still refuses exactly as before. (25af34c2)
- 8d601a9: Turso FTS (Tantivy) index segments are now bounded. Every committed write that
  touches an `USING fts`-indexed table adds a segment and nothing merged them, so
  insert cost and `fts_match` latency grew linearly with a store's write history
  (prod: 5,001 segments, fts_match 601 ms). The turso adapter now runs
  `OPTIMIZE INDEX` on every index-method index at its idle point once
  `DEFAULT_FTS_OPTIMIZE_WRITE_THRESHOLD` (256) writes have landed since the last
  pass — only when the store is quiescent (a live peer lease skips the pass and
  keeps the counter), never on a request path. A fresh process runs one catch-up
  pass at its first quiescent idle point (a 14 ms no-op on a merged index).
  Telemetry: `fts.optimize.start` / `fts.optimize.finish{index, duration_ms}` /
  `fts.optimize.skipped{reason, peer_count}` / `fts.optimize.failed`. New typed
  test-only connect option `ftsOptimizeWriteThreshold`; new read-only
  `ftsMaintenance` getter. (4cd68c4e)
- 68e4338: **Behaviour change (ranking).** `normalize(scores, 'min_max')` no longer maps a
  channel whose every value is `0` to `1.0`. A degenerate (constant) channel now
  normalises to `0` when that constant is `0` (the channel supplied no signal) and
  to `1.0` only for a genuine non-zero tie — the same rule memory-core adopted in
  f2237d6d. `fuse()`, `fuseWithBreakdown()` and `search()` inherit it: e.g.
  `A{text 0.2, vec 0}` no longer ties a real winner via a fabricated full-weight
  vec contribution. `TOPIC_BOOST_FLOOR` keeps its intended behaviour — an all-zero
  result set floors uniformly and is still reordered by topic. (2c49d74d)
- 74cc494: An integrity verdict's detail now agrees with the verdict. A row filtered as the
  documented Turso FTS false positive (`wrong # of entries in index
__turso_internal_fts_dir_*_key`, upstream turso#7611) is labelled as filtered
  and cites the new `KNOWN_FALSE_POSITIVE_RULE_ID` in the `pragma_integrity_check`
  probe detail (surfaced by `memory_ping`), and the new
  `formatIntegrityVerdictDetail()` gives callers one verdict-consistent detail
  string instead of the raw rows (which printed `integrity_ok=true` next to what
  read as a defect). (8c93d821)
- 2657cb4: Main-thread observability for memory-server. Every Turso step runs
  synchronously on the Node main thread, so a slow step froze the whole server
  with nothing in telemetry (diagnosable only via `sample <pid>`). memory-server
  now starts a `MainThreadMonitor` at boot: `mainthread.lag` per interval
  (event-loop delay p50/p99/max/mean + CPU% + RSS), `mainthread.blocked{duration_ms}`
  after any block ≥ 1 s, and an off-thread worker that writes
  `mainthread.stalled{blocked_for_ms}` straight to fd 2 WHILE a stall is still
  live. `@adhd/sox-telemetry`'s `metrics.snapshot` now always carries a `process`
  block (RSS, heap, CPU user/system ms, uptime) and any registered `sections`
  (new `registerSnapshotSection`); memory-server registers `mainthread`. (5b58b189)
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

## 1.3.4

### Patch Changes

- 14265f0: Republishes the memory-server bundle with the `@adhd/sox-memory-core` and
  `@adhd/sox-store-adapter` changes it inlines. The previous published bytes
  (1.3.3) date from 2026-09-05.

  - `memory_curate` declares the new `backfill_invalidation_reason` op (503cdc2b)
    and passes the store's `dbPath` into `memoryCurate`. Every invalidation now
    records `meta.invalidatedReason` (f7461993).
  - Also includes: the `restore_neardup` curate op; live-only counting and
    pagination for `memory_entity_episodes` and `memory_related`
    (`invalidated_count`); recall degradations propagated across the MCP boundary
    (BL-391); auto-chunks inheriting topic, tags, importance and `t_occurred`;
    failing closed when no store is configured; the Turso FTS quoted-query fix.

## 1.3.3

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

## 1.3.1

### Patch Changes

- `memory_recall` no longer pads results with null-content entity/community/session/generic node
  rows (BUG-MEMORY-003). Two SQL candidate-admission points in `@adhd/sox-memory-core`'s
  `memoryRecall()` had no `node.kind` predicate — the temporal channel, and the depth-1
  graph-expansion neighbor fetch that runs on every default-parameter call (tagged episodes have
  live `MENTIONS` edges to their own tag-created entity nodes). Results now default to
  `kind = 'episode'` only. Additive opt-in: `filters.kinds` (e.g.
  `filters: { kinds: ["episode", "entity"] }`) restores non-episode rows for callers that want
  them — both the tool schema (`filters.kinds`, array of strings) and `handleToolCall`'s filter-
  forwarding loop now thread the field through to `memoryRecall()`.

## 1.3.0

### Minor Changes

- `memory_update` two-phase by default (BL-189/BL-191): content/summary updates commit columns +
  FTS and delete the stale vector inside the queue slot, then re-embed OFF-slot via the
  instrumented Phase-B pipeline (`time_to_vector_ms`/`embed_duration_ms` now cover updates too).
  Response shape unchanged (`reembedded: true` = vector refresh triggered; it lands async —
  same eventual-consistency window as `memory_write`). `SOX_SYNC_EMBED=1` restores the fully
  synchronous behaviour. Behavioural delta: updated nodes now participate in deferred near-dup
  detection.

- `memory_write` chunking routed through the canonical `@adhd/sox-ingest` sentence chunker
  (S11/BL-165) — chunk boundaries byte-identical to the deleted local implementation
  (parity-spec'd in memory-core).

- Two-phase write observability (follow-on): `memory_ping.store` gains an additive
  `embed_pipeline` block — `{ backlog, backlog_oldest_at, metrics }` where `metrics` carries
  `time_to_vector_ms` (Phase-A commit → vec applied; how long a fresh write is BM25-only),
  `embed_duration_ms`, wall-clock `heal_lag_ms`, and monotonic Phase-B counters
  (`embeds_completed/failed`, `applies_applied/exists/gone`, `heals_applied/failed`);
  `metrics` is `null` until the first Phase-B activity for the store in this process. The
  existing top-level `embed_backlog`/`embed_backlog_oldest_at` fields are kept as-is and
  mirrored into the block (HF-3 additive rule). `store.write_queue` gains an additive
  `apply_latency_ms` block plus `write_tasks_completed`/`apply_tasks_completed` counters;
  `write_latency_ms` is now write-kind only (Phase-B apply tasks no longer dilute it — more
  honest, refinement noted per the WRITEQ metrics conventions).

- Two-phase write (2026-07-04 incident fix): `memory_write`/`memory_write_batch` hold the serial
  WriteQueue slot only for a synchronous, embedding-free Phase A; the ONNX embedding + vec insert
  - near-dup run asynchronously off-slot moments later. Caller-visible: `enrichment.near_dup` is
    `null` in write responses (SAME_AS edges land async); fresh episodes are keyword/temporal-
    recallable immediately and vector-recallable once Phase B lands; `memory_ping.store` gains
    additive `embed_backlog`/`embed_backlog_oldest_at` folded into the `enrichment` verdict
    (dead Phase-B pipeline reads `stalled`). The periodic enrich tick heals missing vectors
    (crash-between-phases recovery). Kill-switch: `SOX_SYNC_EMBED=1` restores the fully
    synchronous pre-split behaviour. BL-186: `memory_curate recluster` (global) now enqueues a
    full-pass trigger row consumed by the tick — `{enqueued: true, seq}` is honest and the tool
    call no longer blocks writes for the whole cluster pass. BL-188: `memory_write` now forwards
    `client_request_id` (WP-4 replay worked only through `memory_write_batch` before).

## 1.2.1

### Patch Changes

- Real embeddings repair (BL-87/89): ship `fastembed`+`onnxruntime-node` as real runtime deps and bundle the embed worker (`embedWorker.js` was never emitted by esbuild — the root cause of the silent hash fallback). Adds loud-fail observability (`getEmbedHealth`/`warmupEmbed`/`last_embed_error` in `memory_ping`/`memory_stats`; FATAL on real-backend failure). Fresh installs now resolve real `bge-base-en-v1.5` embeddings (`embed_on_hash_fallback:false`).

## 1.2.0

### Minor Changes

- de48db2: Slice 1.6 — M3→M4 default flip: front-shim proxy is now the DEFAULT for `mcp-server`
  services, and memory-server is flipped onto it with an auto-managed, singleton-guarded
  UDS backend.

  - `service-proxy`: new `ensureBackend` primitive — probe-then-spawn the backend detached,
    serialized by an O_EXCL spawn lock keyed on `[def:singleton-key]` (one backend per store,
    single-writer across many sessions' shims). `runFrontShim` gains an `ensure` hook (called
    on start + re-called on a dropped backend connection); `dialBackend` gains `onDisconnect`.
  - `memory-server`: runs as a persistent UDS backend under `SOX_PROXY_BACKEND=1` (`runBackend`
    wrapping the existing `TOOLS`+`handleToolCall` with `serveBackend`); publishes
    `dist/schema.json` (generated postbuild) so the shim serves `initialize`/`tools/list`
    instantly during a backend restart. Direct-stdio `serve()` stays as the opt-out hatch.
  - `cmdServe`: proxy default for `type: mcp-server`; explicit opt-out via `--no-proxy` /
    `lifecycle.serve_mode:"direct"` / `lifecycle.proxy:false` (CLI flag overrides manifest).
  - Upgrade: a proxy-mode `mcp-server` upgrade rolling-restarts the BACKEND (verified-stop +
    re-ensure on new code) and reports `backend-restarted` — the shims re-dial, NO client
    reconnect. Migration: exactly ONE final reconnect to swap the direct server for the shim.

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

## 0.1.0

- Initial release
