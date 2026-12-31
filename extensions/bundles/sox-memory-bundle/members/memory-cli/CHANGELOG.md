# Changelog

## 0.4.4

### Patch Changes

- 5b21eb4: Carry the `sox-memory-core` fix for `Database snapshot is stale` while writing communities. These packages bundle
  `sox-memory-core`, so they need their own release to ship it.

## 0.4.3

### Patch Changes

- 18ca4f7: SIGHUP now shuts long-running processes down the way SIGTERM does, and an
  enrich child is killed when its parent dies from an unhandled TERM, INT or HUP.

## 0.4.2

### Patch Changes

- 3ba2e6b: Rebuilt with the fixed `@adhd/sox-embedding-provider` bundled: embed requests settle when the fastembed child dies by signal or never answers, and the ONNX session runs without the CPU memory arena.
- 2bb4c30: An embedding request that times out is now dropped by the dial layer, so it no longer keeps the process alive: memory-server exits when its client closes stdin even if the model warm-up never answered.
- 2dc0e08: Clients sharing one backend connection no longer collide on JSON-RPC request ids: a request whose id is already in flight goes to the backend under a unique alias, and the client's id is restored on the reply and in `notifications/cancelled`. Idle SSE streams now receive a comment heartbeat every 30s, so clients no longer drop them.

## 0.4.1

### Patch Changes

- 6c195ae: Fix connection poisoning after a reconnect. A reconnect opens a throwaway adapter and adopts its connection; that adapter stayed referenced (the deep verifier writes through it), so its idle flush re-armed and, one idle window later, closed the connection the long-lived adapter was still serving from. The next operation then failed with `connection N is closed` and logged `store_adapter.turso.connection.poisoned`, which forced another reconnect. The discarded adapter is now inert after adoption, on both the reconnect and the repair-reopen paths: it arms no idle flush or heartbeat and cannot release or checkpoint the shared connection.

  The repair reopen also keeps the survivor's WAL-ownership heartbeat running and hands the discarded adapter's deep-verify run to the survivor. Operations still issued on a discarded adapter (the deep verifier holds one) now run through the survivor instead of on a possibly released handle or a second connection, and closing it never closes the shared connection. The discarded adapter's driver handle is a live view of the survivor's current handle (also for `unwrap()`), not a copy, so an operation spanning a survivor reconnect keeps using the live connection.

  A poison reconnect also no longer leaves the discarded adapter's open marker behind. That stray marker became a dead-pid marker at the next clean exit, so the following open reported an unclean shutdown and ran a full deep verify.

  `warnIfStaleSidecar` now traces a failed sidecar probe instead of swallowing it.

## 0.4.0

### Minor Changes

- 2927f48: `memory_curate recluster` now runs as a background job. Filtered and whole-store requests both return a job handle within milliseconds instead of running inside the tool call, so a large store no longer hits the client timeout (-32001). The pass runs in the isolated enrichment child process; a filtered job computes its communities there too and keeps a bounded result on the job.

  Only one recluster job runs per store, no matter how many servers share it. A second request, from any process, returns the open job's handle instead of starting another pass, and only one server claims a job to run it. A job whose server died reads `failed` (`owner_lost`) as soon as its lease expires, in `recluster_status`, `latest: true` and `memory_ping`, without waiting for another server's tick (the next claim or request also persists it), and a failed full pass's retry backoff is recorded on the job so it applies to every server.

  Job state is queryable after the request returns: `recluster_status` (by `job_id`, or `latest: true`) reports `queued`, `running`, `completed`, `degraded` or `failed` with `created_at`, `started_at`, `finished_at` and a `reason` (`nodeCap`, `budget`, `child_failed`, `owner_lost`). `memory_ping` carries the latest job under `cluster.recluster_job`. Each server also checks every 10 seconds for a waiting request, so a job starts within seconds instead of waiting for the 5-minute tick.

  New `memory recluster` command: requests a whole-store or filtered job (`--project-path`, `--topic`, `--tag`, `--importance-min`, `--threshold`) and, with `--wait`, polls it to a terminal state. Exit codes: 0 completed (or queued without `--wait`), 1 usage or error, 2 failed, 3 degraded, 4 timeout. `--json` prints machine-readable output. The output always states `joined` and `job_scope`; when a request joined an open job that does not carry its filters (for example a filtered request joining a whole-store job) it prints a `NOTICE` and reports `filters_applied: false`, and `memory_curate` returns the same `filters_applied` flag. A flag with no value, or a non-numeric `--importance-min`, `--threshold`, `--timeout` or `--poll-ms`, is a usage error (exit 1) and enqueues nothing.

  Behaviour change: a filtered `recluster` no longer returns the communities inline. Read them from `recluster_status` once the job completes.

## 0.3.5

### Patch Changes

- Republish to pick up `@adhd/sox-memory-core` 0.13.0 and `@adhd/sox-install-engine` 0.6.1, which these packages bundle or depend on. No API changes.

## 0.3.4

### Patch Changes

- 34e958c: Pick up the batched `getEdges({ srcs, dsts, rels })` read from `@adhd/sox-graph-store` (89cc3a30).

  Extensions ship as self-contained esbuild bundles that inline `@adhd/sox-memory-core` and its `@adhd/sox-graph-store` dependency, so the new bounded, page-keyed edge read only reaches users when these bundles are republished. `memory-cli` and `memory-flush` inline `memory-core` identically to `memory-server`, so they are republished alongside it.

## 0.3.3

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

## 0.3.2

### Patch Changes

- 97e6b4a: Release identity on every durable telemetry record

  The shared log/span/event envelope now names the release that produced each
  record, so a production error or span can be attributed to a build.

  - `emitRecord` (the single envelope every `log.*` and every OTel span record
    passes through) stamps `release: { version, artifact_sha256, git_sha }`, read
    from the runtime's already-resolved release state. The contract matches the
    durable `metrics.snapshot`/`metrics.rollup` rows exactly: each field is a
    non-empty string or `null` — never `""` (BL-433). Unset ⇒ all three fields
    `null`.
  - `bringUpOtel` adds `service.version` and `sox.artifact_sha256` resource
    attributes, null-safe (an unresolved field is omitted — an OTel attribute
    cannot be `null`, and `""` would be the absent-field ambiguity), so the
    release rides every span and metric point by construction.
  - `memory-cli` and `memory-flush` now pass a `release` (their own declared
    semver, resolved from their sibling `package.json`), so their persisted
    snapshots and envelope records are no longer all-`null`.

  Additive only: no new environment variable (ADR-0013), no second resolution
  path, and an uninitialised process is unchanged.

## 0.3.1

### Patch Changes

- Re-version the `sox-memory-bundle` members whose bundled bytes drifted from their published
  `registry/index.json` pins, so a fresh-machine install from the registry receives exactly the bytes
  the local build produces.

  The drift is a build-inlining effect, not a source change: each member bundles workspace libraries
  (`@adhd/sox-store-adapter`, `@adhd/sox-memory-core`) declared as **devDependencies**
  `workspace:*`. Changesets' `updateInternalDependencies: "patch"` cascades only through
  `dependencies`/`peerDependencies`, so the `turso-driver-offthread` rework of those libraries rebuilt
  these three members' entrypoints without bumping their versions. `build-index.ts` correctly
  preserves a committed pin while its locator is unchanged, so the stale pins survived and the
  clean-room smoke's G2 compared the correct published bytes against unpublished local bytes —
  CHECKSUM MISMATCH.

  A patch bump moves each locator, so the release flow re-derives the checksum from the bytes it
  publishes. `memory-server` is intentionally not touched: its version is already ahead of its pin
  (1.4.2 vs the committed 1.4.1) and needs no re-version. `registry/index.json` is untouched
  (ADR-0021) — the registry is written by the release flow, not by this change.

## 0.3.0

### Minor Changes

- 5882e24: fix(store-adapter): the in-service FTS optimize pass no longer merges an unknown backlog at a fresh process's first idle point (4cd68c4e). The write counter starts at 0, so the idle pass only merges steady-state growth. The one-time backlog merge is the new offline entry point `optimizeFtsIndexes(dbPath)`, exposed as `memory fts-optimize --db <path>`. It refuses while any store-lease peer is live and reports duration per index. The idle pass now skips and logs, never runs unchecked, when the adapter holds no lease. It warns `fts.optimize.starved` once when live peers have kept it skipping past 4× the threshold, and backs off exponentially (capped at 1 h) after a failed pass.
- fdd9909: feat(store-adapter): a process-liveness "opener" registry (4cd68c4e-H1). Every `TursoAdapterImpl` that opens a local store now registers an opener entry, one file per process per store at `<db>.sox-lease.d/.openers/<pid>`. The entry lasts from `connect()` to the final `close()`, stays through idle-release and reconnects, is unlinked on process exit, and is swept once its pid is dead. `optimizeFtsIndexes(dbPath)` now also refuses with `reason: 'openers'` while any other live process or adapter has the store open. Before this, a running-but-idle memory-server, which drops its lease on idle-release, passed the lease-only check. New exports: `registerStoreOpener`, `storeOpeners`, `openerDirPath` and `FTS_OPTIMIZE_INSERVICE_MAX_MULTIPLE`. The in-service FTS optimize pass is now bounded (4cd68c4e-H2). Once live peers have starved it past 4× the threshold, it never runs in-service. It skips with `backlog_exceeds_bound`, warns `fts.optimize.starved` once, and leaves the backlog to the offline entry point. `memory fts-optimize` now tells you to run `soxe service disable memory-server` first, because under launchd KeepAlive a killed process respawns.

### Patch Changes

- 6251948: Rebuilt against `@adhd/sox-embedding-provider` 0.6.0 and
  `@adhd/sox-service-proxy` 0.4.4 (ADR-0022: the embedding host retires on work,
  keys on a content build id, owns its model init, and never inherits a
  service's identity env).

  The `workspace:^` ranges on embedding-provider do not admit a minor bump, so
  every direct and transitive dependent is republished here explicitly. The
  memory-server, memory-cli and memory-flush bundles inline the new embedding
  host sidecar, so their published artifacts carry the fix. No source change in
  these packages.

## 0.2.5

### Patch Changes

- 14265f0: Republishes the memory-cli and memory-flush bundles so their inlined
  `@adhd/sox-memory-core`, `@adhd/sox-store-adapter` and
  `@adhd/sox-embedding-provider` code matches this release. `dist/index.js`,
  the embed and enrich worker sidecars, and the new `embedHostMain.js` sidecar
  all differ from the published 0.2.4 / 0.2.2 tarballs. Every invalidation now
  records `meta.invalidatedReason`, and the Turso FTS quoted-query fix is
  included. These packages have no source changes of their own.

## 0.2.4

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

## 0.2.2

### Patch Changes

- Move `@adhd/sox-telemetry` from `dependencies` to `devDependencies`.

  The esbuild bundle already INLINES `sox-telemetry` (its `dist/index.js` carries the
  observability code inline; no external require), so declaring it as a runtime dep violated
  ADR-0006 Model A — an extension must ship zero `@adhd/sox-*` runtime deps. This kept
  `check-publishable` rule (3) red and shipped a published manifest whose `dependencies` still
  listed `@adhd/sox-telemetry`, making any consumer install pull a runtime dep that the bundle
  never actually loads. The edge now lives in `devDependencies` (`workspace:*`), matching the
  sibling `memory-server` / `memory-flush` members of `sox-memory-bundle`.

## 0.2.1

### Patch Changes

- Updated dependencies
  - @adhd/sox-telemetry@0.2.1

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

## 0.1.0

- Initial release
