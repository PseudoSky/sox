# Changelog

## 0.2.13

### Patch Changes

- 5b21eb4: Carry the `sox-memory-core` fix for `Database snapshot is stale` while writing communities. These packages bundle
  `sox-memory-core`, so they need their own release to ship it.

## 0.2.12

### Patch Changes

- 18ca4f7: SIGHUP now shuts long-running processes down the way SIGTERM does, and an
  enrich child is killed when its parent dies from an unhandled TERM, INT or HUP.

## 0.2.11

### Patch Changes

- caca017: Rebuilt with the fixed `@adhd/sox-embedding-provider` bundled: embed requests settle when the fastembed child dies by signal or never answers, and the ONNX session runs without the CPU memory arena.
- 2bb4c30: An embedding request that times out is now dropped by the dial layer, so it no longer keeps the process alive: memory-server exits when its client closes stdin even if the model warm-up never answered.
- 2dc0e08: Clients sharing one backend connection no longer collide on JSON-RPC request ids: a request whose id is already in flight goes to the backend under a unique alias, and the client's id is restored on the reply and in `notifications/cancelled`. Idle SSE streams now receive a comment heartbeat every 30s, so clients no longer drop them.

## 0.2.10

### Patch Changes

- 6c195ae: Fix connection poisoning after a reconnect. A reconnect opens a throwaway adapter and adopts its connection; that adapter stayed referenced (the deep verifier writes through it), so its idle flush re-armed and, one idle window later, closed the connection the long-lived adapter was still serving from. The next operation then failed with `connection N is closed` and logged `store_adapter.turso.connection.poisoned`, which forced another reconnect. The discarded adapter is now inert after adoption, on both the reconnect and the repair-reopen paths: it arms no idle flush or heartbeat and cannot release or checkpoint the shared connection.

  The repair reopen also keeps the survivor's WAL-ownership heartbeat running and hands the discarded adapter's deep-verify run to the survivor. Operations still issued on a discarded adapter (the deep verifier holds one) now run through the survivor instead of on a possibly released handle or a second connection, and closing it never closes the shared connection. The discarded adapter's driver handle is a live view of the survivor's current handle (also for `unwrap()`), not a copy, so an operation spanning a survivor reconnect keeps using the live connection.

  A poison reconnect also no longer leaves the discarded adapter's open marker behind. That stray marker became a dead-pid marker at the next clean exit, so the following open reported an unclean shutdown and ran a full deep verify.

  `warnIfStaleSidecar` now traces a failed sidecar probe instead of swallowing it.

## 0.2.9

### Patch Changes

- Republish to pick up `@adhd/sox-memory-core` 0.13.0 and `@adhd/sox-install-engine` 0.6.1, which these packages bundle or depend on. No API changes.

## 0.2.8

### Patch Changes

- 34e958c: Pick up the batched `getEdges({ srcs, dsts, rels })` read from `@adhd/sox-graph-store` (89cc3a30).

  Extensions ship as self-contained esbuild bundles that inline `@adhd/sox-memory-core` and its `@adhd/sox-graph-store` dependency, so the new bounded, page-keyed edge read only reaches users when these bundles are republished. `memory-cli` and `memory-flush` inline `memory-core` identically to `memory-server`, so they are republished alongside it.

## 0.2.7

### Patch Changes

- Republish to carry the `_adapter_meta` corruption fix (commits 614b8bbf, 59db6db4); store-adapter is inlined via `devDependencies`, outside the `updateInternalDependencies: "patch"` cascade.

## 0.2.6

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

## 0.2.5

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

## 0.2.4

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

## 0.2.3

### Patch Changes

- 14265f0: Republishes the memory-cli and memory-flush bundles so their inlined
  `@adhd/sox-memory-core`, `@adhd/sox-store-adapter` and
  `@adhd/sox-embedding-provider` code matches this release. `dist/index.js`,
  the embed and enrich worker sidecars, and the new `embedHostMain.js` sidecar
  all differ from the published 0.2.4 / 0.2.2 tarballs. Every invalidation now
  records `meta.invalidatedReason`, and the Turso FTS quoted-query fix is
  included. These packages have no source changes of their own.

## 0.2.2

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
