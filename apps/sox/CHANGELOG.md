# @adhd/sox-cli

## 1.4.3

### Patch Changes

- e5e3525: On Linux, orphan and stray detection by `SOX_SERVICE_ID` now reads
  `/proc/<pid>/environ`. The `ps` probe it used before matched nothing.

## 1.4.2

### Patch Changes

- 3ba2e6b: Rebuilt with the fixed `@adhd/sox-embedding-provider` bundled: embed requests settle when the fastembed child dies by signal or never answers, and the ONNX session runs without the CPU memory arena.
- 2bb4c30: An embedding request that times out is now dropped by the dial layer, so it no longer keeps the process alive: memory-server exits when its client closes stdin even if the model warm-up never answered.
- 2dc0e08: Clients sharing one backend connection no longer collide on JSON-RPC request ids: a request whose id is already in flight goes to the backend under a unique alias, and the client's id is restored on the reply and in `notifications/cancelled`. Idle SSE streams now receive a comment heartbeat every 30s, so clients no longer drop them.

## 1.4.1

### Patch Changes

- Republish to pick up `@adhd/sox-memory-core` 0.13.0 and `@adhd/sox-install-engine` 0.6.1, which these packages bundle or depend on. No API changes.

## 1.4.0

### Minor Changes

- 50c2c65: Install/uninstall safety, host-attributed uninstall, and fail-closed agent-mcp web-tool rendering (tickets 6fd94192, 6c9fbf52, e46db6ed, e00c47bb).

  **manifest** — `validate` now rejects unknown keys in the `agent` block (closed key set `AGENT_IR_KEYS`, plus `AGENT_IR_TOOL_REF_KEYS` for symbolic tool refs); the JSON-schema `additionalProperties: false` was never executed before. `agent.steps` must be a positive integer. New exports: `AGENT_IR_KEYS`, `AGENT_IR_TOOL_REF_KEYS`.

  **install-engine** — install refuses an existing destination that no ledger entry owns, before any write (agent, skill and hook; BUG-028), and `--force` adopts it with a warning. Uninstall is host-attributed: `uninstall --host X` reverses only that host, shared targets survive until the last claiming host is removed (order-independent), and an unsafe uninstall raises `UninstallAbortedError`; project-scope ledger resolution is fixed. `ownership.json` saves are serialized with an O_EXCL lock file (`withFileLockSync`, `OwnershipLockTimeoutError`), fixing a lost-update race.

  **host-registry** — the agent-mcp renderer treats an explicit single web-tool deny with the sibling allowed as `nativeWebTools: false` (fail-closed) and records a `dropped` loss; an explicit `render.agent-mcp.nativeWebTools` override records `covered-by-override`. Both web tools denied with unspecified `tools` is closed too. Migration note: `docs/spec/agent-mcp-renderer-fidelity.md`.

  **cli** — `uninstall --host <h>` takes exactly one host; MCP project-sync and trust reversals use the host(s) actually being removed instead of the record's last writer; previously untraced catches now log, and `uninstall` reports aborts and any reversals already completed.

## 1.3.1

### Patch Changes

- fdd0566: Backend Unix sockets are only bound or dialed inside a verified-private directory
  (BL-4041c6e0). The tier-3 socket path for an over-long socket directory is now
  `/tmp/sox-<uid>/p-<16hex>.sock` — fixed and TMPDIR-independent, so every peer
  derives the same path — instead of `$TMPDIR/sox-uds/…` or `/tmp/s-<hex>.sock`.
  `serveBackend` creates the directory 0700 and refuses (`E_UDS_DIR_UNSAFE`, no
  bind) when it is a symlink, not a directory, owned by another uid, group/other
  writable, or — for the `/tmp/sox-<uid>` root — not exactly 0700. `dialBackend`,
  `probeSocketLive`, `handshakeBackend` and `ensureBackend` refuse to connect into
  such a directory; the refusal is non-retryable (no re-dial, `ensureBackend`
  returns `errorCode: 'E_UDS_DIR_UNSAFE'`, the embedding funnel raises a
  `PermanentEmbeddingError`). New exports: `udsFallbackRoot`,
  `ensurePrivateSocketDir`, `assertPrivateSocketDir`, `isUdsDirUnsafeError`.

  Data-root directories are now created 0700 (`mkdirDataDir`), so they are private
  even under umask 002. `soxe` and the embedding funnel repair their own run dirs
  at start with the new `tightenOwnedSocketDir`: it removes group/other write
  through a single O_NOFOLLOW descriptor and skips anything it cannot prove is
  yours. An `E_UDS_DIR_UNSAFE` refusal now carries a `reason` (`foreign`,
  `own-writable`, `fallback-mode`) with a matching remediation, and no message
  suggests a recursive delete (BL-6233c1c2).

## 1.3.0

### Minor Changes

- a742f23: A user-scope OS unit no longer bakes a git checkout's `soxe` into its argv. The
  front-shim (`soxe serve <id> --port <port>`) and doctor-tick units used
  `realpath(process.argv[1])` — the CLI that ran `service enable` — so prod's
  launchd unit ran the dev checkout's `bin/soxe` and every branch switch or build
  there changed production. New `resolveUnitCliPath` (host-runtime) resolves an
  explicit `--cli-path`, else the invoking soxe when it is not in a checkout, else
  a released `@adhd/sox-cli` install, else the checkout CLI marked volatile;
  `service enable|update` and `doctor --install-tick` refuse a volatile CLI at
  user scope unless `--allow-checkout-cli`. Also exports `isGitCheckoutPath` and
  `installedCliCandidates`. (27850011)

  A path only counts as a git checkout if the nearest `.git` is found BEFORE the
  walk crosses a `node_modules` segment — a released CLI installed under
  Homebrew's (`/opt/homebrew/.git`) or nvm's (`~/.nvm/.git`) own repo was
  previously misclassified as a checkout, so a correctly installed
  `@adhd/sox-cli` failed the user-scope gate with no way to pass it (the
  suggested `npm i -g @adhd/sox-cli` remedy could never succeed). The released-CLI
  candidate is now resolved via `npm root -g` run through the pinned node's own
  npm, falling back to the old `<prefix>/lib/node_modules` heuristic only when
  that call fails (it previously resolved to the Homebrew Cellar path, which
  Homebrew never populates, and to `~/.adhd/sox-ecosystem/cli`, which nothing
  ever populates — both dropped). `--cli-path` is now validated: a non-absolute
  or nonexistent value throws instead of silently baking in a broken path. This
  is a **behavior change** for `@adhd/sox-cli`: a user-scope `service
enable|update` / `doctor --install-tick` that previously silently accepted (or
  wrongly refused) a CLI path now resolves and gates it correctly, hence `minor`.

## 1.2.3

### Patch Changes

- 14265f0: - `soxe service restart` finds the backend the OS unit actually runs by reading
  the unit's argv on disk (dc6261c1). `--backend-only` respawns only the backend
  and never kickstarts the unit. When the unit's entrypoint
  differs from the resolved install, it reports `NOT DEPLOYED` instead of
  claiming success.
  - `cmdServe` forwards SIGTERM, SIGHUP and SIGINT to its grandchild when running
    without a proxy. A `--grace-ms` of 0 means an immediate SIGKILL, and death is
    verified after escalation.
  - The `cli_invoked` telemetry event now carries `subverb` and `target`
    (d5c01be3).
  - Picks up the unreleased `@adhd/sox-host-runtime`, `@adhd/sox-install-engine`
    and `@adhd/sox-host-registry` changes, which are bundled into the CLI.

## 1.2.2

### Patch Changes

- 06aa9e7: Refuse to publish a CLI that embeds a non-portable registry index.

  `@adhd/sox-cli@1.2.1` shipped to npm with an embedded registry
  (`dist/registry/index.json`) of 31 entries, zero `npm-package:` sources, 31
  `file://` sources pointing at absolute paths under a maintainer's home
  directory, `provisional: true`, and a `+dirty` build stamp. On a machine with no
  repo checkout the CLI falls back to that embedded copy, so every
  `soxe install` failed with `install: source file not found: /Users/…` — leaking
  the maintainer's path and never reaching the checksum gate.

  `embed-registry.cjs` copied whatever sat at `registry/index.json` with no
  validation; its header merely _assumed_ the publish flow had rewritten sources
  first. Two gates now enforce it:

  - **Build time** — `embed-registry.cjs` validates before writing whenever
    `SOX_REGISTRY_PUBLISH` is set, and leaves no artifact on refusal. `file://`
    remains valid for local dev builds, so developer workflow is unchanged.
  - **Publish time** — `check-bundled-registry.cjs` runs as `prepack` and
    `prepublishOnly`, reading the artifact as it sits on disk. This fires even
    when the build never ran and a stale `dist/` is packed wholesale.

  `release:prepared` now carries `SOX_REGISTRY_PUBLISH` into `nx build sox` (it
  previously set it only for `build-index:publish`, so the build that produces the
  published artifact skipped the build-time gate), and the variable is part of the
  build's nx cache key so a cache hit cannot replay a dev-shaped `dist/`.

  **Expected, and not a regression: this build embeds 6 registry entries where
  1.2.1 embedded 31, so `soxe search` lists fewer extensions.** The 25 that
  disappear are private/unpublished extensions that publish-mode `build-index`
  correctly omits — in 1.2.1 they were `file://` entries pointing at a
  maintainer's laptop, so no consumer could ever install them. A shorter list of
  entries that all work is the fix, not a loss.

## 1.2.1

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

## 1.1.1

### Patch Changes

- Embedded registry fix: the published CLI now embeds the **portable** registry
  (`npm-package:` locators for the 7 published extensions only), not checkout-bound
  `file://` dev paths. `build-index`/`check-registry-sync` now gate the `npm-package:`
  rewrite on `private !== true` and omit private/unpublished extensions from the
  published registry entirely — so a fresh `npm i -g @adhd/sox-cli` resolves
  `sox-memory-bundle` from npm with no `/Users` leak and no dangling locators.

## 1.1.0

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
