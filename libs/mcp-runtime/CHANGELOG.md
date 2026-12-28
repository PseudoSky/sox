# @adhd/sox-mcp-runtime

## 0.3.8

### Patch Changes

- 18ca4f7: SIGHUP now shuts long-running processes down the way SIGTERM does, and an
  enrich child is killed when its parent dies from an unhandled TERM, INT or HUP.
- Updated dependencies [e5e3525]
- Updated dependencies [927d126]
  - @adhd/sox-host-runtime@0.6.5
  - @adhd/sox-service-proxy@0.6.3

## 0.3.7

### Patch Changes

- 2dc0e08: Clients sharing one backend connection no longer collide on JSON-RPC request ids: a request whose id is already in flight goes to the backend under a unique alias, and the client's id is restored on the reply and in `notifications/cancelled`. Idle SSE streams now receive a comment heartbeat every 30s, so clients no longer drop them.
- Updated dependencies [2bb4c30]
- Updated dependencies [1b0cece]
- Updated dependencies [2dc0e08]
  - @adhd/sox-service-proxy@0.6.2
  - @adhd/sox-host-runtime@0.6.4

## 0.3.6

### Patch Changes

- Updated dependencies [bcd8be4]
  - @adhd/sox-service-proxy@0.6.0

## 0.3.5

### Patch Changes

- Updated dependencies [97e6b4a]
  - @adhd/sox-telemetry@0.4.0

## 0.3.4

### Patch Changes

- Updated dependencies [ba7a546]
- Updated dependencies [fdd0566]
  - @adhd/sox-service-proxy@0.5.0
  - @adhd/sox-host-runtime@0.6.2

## 0.3.3

### Patch Changes

- 14265f0: Accepts `@adhd/sox-host-runtime` 0.6. mcp-runtime declares host-runtime as a
  `workspace:^` runtime dependency, and `^0.5.0` does not admit the 0.6.0 minor,
  so this release moves the published range to `^0.6.0`. There is no source
  change. mcp-runtime imports only `Policy` and `compilePolicyFromEnv` from
  host-runtime, and neither changed in 0.6.0.
- Updated dependencies [14265f0]
  - @adhd/sox-host-runtime@0.6.0

## 0.3.2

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
- Updated dependencies [884e3e7]
  - @adhd/sox-listen-guard@0.1.1
  - @adhd/sox-host-runtime@0.5.0
  - @adhd/sox-telemetry@0.3.0
  - @adhd/sox-service-proxy@0.4.0

## 0.3.1

### Patch Changes

- **telemetry**: the emitting role is derived structurally rather than from a literal (BL-577), so a process can no longer mislabel its own population.

  **install-engine**: refuses to overwrite host files it does not own unless `--force` (BL-569), and honors `--dry-run` on the declarative install path.

  **service-proxy**: a dead proxy backend can no longer let the smoke harness report success — the socket path is validated against the macOS `sun_path` 104-byte limit, which a nested scratch path silently exceeded.

  **mcp-runtime**, **host-registry**: path containment hardening and bounded wire buffers, plus floating internal dependency ranges (`workspace:^`).

- Updated dependencies
- Updated dependencies
  - @adhd/sox-host-runtime@0.4.0
  - @adhd/sox-telemetry@0.2.1
  - @adhd/sox-service-proxy@0.3.1

## 0.3.0

### Minor Changes

- 32275f7: Additive: multi-transport support (stdio/uds/http/sse).

  `serves` tuple widened `readonly ["stdio", "sse"]` → `readonly ["stdio", "sse", "http"]`.
  `TransportMode` union widened `'stdio' | 'sse'` → `'stdio' | 'uds' | 'http' | 'sse'`.
  `TransportOptions` gains 4 optional fields (`transports?`, `bindAddress?`, `socketPath?`,
  `authToken?`); `mode?`/`port?`/`host?` retained unchanged. `TransportHandle` gains optional
  `socketPath?`. New exports: `buildToolDispatch`, `connectStreamableHttp`, `connectUds`,
  `connectStdioTransport`, `resolveTransports`, `validateBindAuth`, `authMiddleware`, `isLoopback`,
  `resolveBindHost`, new type `ToolDispatch`.

  `connectSse` changes from `export declare function connectSse(server: Server, opts?:
TransportOptions): Promise<TransportHandle>;` to `export declare const connectSse: typeof
connectStreamableHttp;` — `connectStreamableHttp`'s own declared signature is structurally
  identical (`(server: Server, opts?: TransportOptions): Promise<TransportHandle>`), so `import {
connectSse } from '@adhd/sox-mcp-runtime'; connectSse(server, opts)` compiles unchanged before and
  after. Not a breaking change; correctly marked `@deprecated` in the new JSDoc rather than removed.

  **Behavior note, does not change the bump:** the documented default HTTP port changed ("then 0
  (random)" → "then 3000") and the wire protocol served on that port changed from raw SSE (`GET /sse`,
  `POST /message`) to StreamableHTTP session framing. This is a real runtime behavior change for
  anything depending on the old literal SSE endpoint shape, but it is invisible to a `.d.ts` diff (same
  declared function signature, different implementation) and is out of this gate's detection scope.
  Flagged here so dependents on the old SSE endpoint shape know to check before upgrading.

### Patch Changes

- Updated dependencies [32275f7]
- Updated dependencies [32275f7]
  - @adhd/sox-host-runtime@0.3.0
  - @adhd/sox-service-proxy@0.3.0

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
  - @adhd/sox-host-runtime@0.2.0
