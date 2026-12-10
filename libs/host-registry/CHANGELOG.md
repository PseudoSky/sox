# @adhd/sox-host-registry

## 0.8.0

### Minor Changes

- 9be8260: Search moves from the retired `agent-browser` server to `@adhd/stealth-search`: the CLI is the primary route, the `search` MCP server is the second, and native `WebSearch` is the last resort for agents instructed to search. `researcher` may delegate large research scopes to haiku sub-agents.

  Dispatch companion verbs (`send_message`, `list_agents`, `task_stop`) are now declared on every dispatch-capable agent and map per host. Claude gets `SendMessage`, `ListAgents` and `TaskStop`. Opencode continues a child through the `subagent` tool, and reports list and stop as dropped. Agent-mcp maps list and stop to its dispatch family and reports send as dropped. Codex names `send_message`, `list_agents` and `close_agent` as built-ins the host must enable. The opencode renderer now returns a loss report.

## 0.7.0

### Minor Changes

- 93371ce: agent-mcp renderer fidelity (ticket 7ef0ee2c; `docs/spec/agent-mcp-renderer-fidelity.md`): the catalog row now carries what the agent IR actually declares instead of a bare `{provider, mcpServers: {}, permissions: {}}`.

  **host-registry** — the agent-mcp renderer emits `nativeTooling.{fs,shell,dispatch,hitl}` explicitly (least privilege: a built-in the IR `tools` omit is disabled; IR `permission` read/edit/write/glob/grep rules become server-qualified `fs.<tool>` gate rules; `task` -> `dispatch`/`allowedAgents`; `question` -> `hitl`), selects `mcpServers` from the IR `tools` via `render.agent-mcp.toolMap` (a stdio entry that launches agent-mcp is dropped; literal secrets fail the render; `~/` and `${HOME}` expand), replaces the substring provider heuristic with a typed `deepseek|openai|anthropic` profile table (unknown vendor throws, `provider: null` = unbound row, `claudecli` gets `allowedBuiltinTools`, `temperature` is emitted, env values must be `ADHD_AGENT_` pointers), and returns an `AgentRenderReport` (`lost[]`, `warnings`) alongside the payload. **Behavior change:** a bash `permission` map with command-pattern rules cannot be enforced (the gate matches tool names only, ADR-0008 D5), so shell is disabled fail-closed unless the manifest sets `render.agent-mcp.nativeTooling.shell` or `acceptLoss: true`. New exports: `AgentRenderError`, `PROVIDER_PROFILES`, `CatalogProvider`, `CatalogNativeTooling`, `AgentRenderReport`, `AgentRenderLoss`.

  **install-engine** — one agent-mcp server per command (`AgentMcpSession` / `withAgentMcpSession`; previously one spawn per tool call), `fullDefinition` reads, `catalogUpsert` returns `{outcome: created|updated|unchanged, row, nulledMcpKeys}` and makes **no write call** when the stored managed fields already equal the render, nulls owned `mcpServers` keys the render no longer carries (and the welded `agent` launcher on pre-existing rows), and the ledger records `ownedMcpKeys`/`managedFields`/`rowDigest`. `reconcile-agent-mcp` compares every managed field of every row with a local manifest (the anthropic-only default is retired) from a single `agent_list fullDefinition:true`; `--dry-run` lists the changed fields and loss report, apply over a lossy row needs `--accept-loss`, `--include-missing` creates absent local agents, pre-apply row snapshots are written, and the resolved catalog DB path is printed first. New exports: `renderAgentCatalogRow`, `renderAgentMcpRow`, `listLocalAgentMcpExtensions`, `describeAgentMcpCatalog`.

  **manifest** — `validate` checks `render.agent-mcp` against a closed key set: provider shape (per-type keys, `ADHD_AGENT_` env pointers, temperature in [0,1]), native-tooling root hints (absolute fs/shell roots rejected), `mcpServers` hygiene (no literal secrets, no absolute host paths, no welded catalog DB env, no stdio entry that launches agent-mcp).

  The 21 `extensions/agents/*` manifests are migrated to the new `render.agent-mcp` shape (portable launch configs, `toolMap`, no welded `agent` server or absolute `/Users/` path).

- 50c2c65: Install/uninstall safety, host-attributed uninstall, and fail-closed agent-mcp web-tool rendering (tickets 6fd94192, 6c9fbf52, e46db6ed, e00c47bb).

  **manifest** — `validate` now rejects unknown keys in the `agent` block (closed key set `AGENT_IR_KEYS`, plus `AGENT_IR_TOOL_REF_KEYS` for symbolic tool refs); the JSON-schema `additionalProperties: false` was never executed before. `agent.steps` must be a positive integer. New exports: `AGENT_IR_KEYS`, `AGENT_IR_TOOL_REF_KEYS`.

  **install-engine** — install refuses an existing destination that no ledger entry owns, before any write (agent, skill and hook; BUG-028), and `--force` adopts it with a warning. Uninstall is host-attributed: `uninstall --host X` reverses only that host, shared targets survive until the last claiming host is removed (order-independent), and an unsafe uninstall raises `UninstallAbortedError`; project-scope ledger resolution is fixed. `ownership.json` saves are serialized with an O_EXCL lock file (`withFileLockSync`, `OwnershipLockTimeoutError`), fixing a lost-update race.

  **host-registry** — the agent-mcp renderer treats an explicit single web-tool deny with the sibling allowed as `nativeWebTools: false` (fail-closed) and records a `dropped` loss; an explicit `render.agent-mcp.nativeWebTools` override records `covered-by-override`. Both web tools denied with unspecified `tools` is closed too. Migration note: `docs/spec/agent-mcp-renderer-fidelity.md`.

  **cli** — `uninstall --host <h>` takes exactly one host; MCP project-sync and trust reversals use the host(s) actually being removed instead of the record's last writer; previously untraced catches now log, and `uninstall` reports aborts and any reversals already completed.

## 0.6.1

### Patch Changes

- 34e958c: Release unreleased public `.d.ts` surface changes that landed without a changeset (dispatch-2026-10-04-b7d4, item cbf985e1). Shipped as patches under the owner-accepted additive-API exception in PUBLISHING.md, so no dependent's range is invalidated and the cascade stays empty.

  - `@adhd/sox-memory-core` (0.12.3): global-guard no longer flags the live store's sidecar churn; the known-false-positive suppression is dropped; turso FTS migration out-of-band orphan destroy lands (d5cd461f, 437f3f28, 0bb7b7ee, 0c4bb76f, ac2d4afe).
  - `@adhd/sox-store-adapter` (0.13.2): offline Turso FTS v1-to-v2 format migration engine plus the `fts-migrate` CLI verb, out-of-band orphan destroy, and a hardened rollback image and restore contract that reports the restored format (3df09bc5, 0bb7b7ee, 337fd4f7, 660be41a, f13c8912).
  - `@adhd/sox-host-registry` (0.6.0): skill headers are rendered from the manifest; stale `version` field dropped and invalid agent tools pruned (40647109, 2f4638c9).
  - `@adhd/sox-host-runtime` (0.6.2): the extension-config cascade is now scope-deterministic (ae033317).
  - `@adhd/sox-authoring` (0.2.2): skill headers are rendered from the manifest (40647109).

## 0.6.0

### Minor Changes

- 54cc80c: Derive an agent-mcp catalog row's provider from the host surface it serves, never
  from the agent IR's logical Claude tier.

  `@adhd/sox-host-registry` — new `agentMcpHost` surface (`agent-mcp`, capability
  `agent-catalog`). `HostRenderer` gains an optional `providerFrom`, naming a sibling
  `render.<host>` whose `{provider, model}` a row inherits when its own render supplies
  neither — so agent-mcp serves whatever host actually runs the agent instead of
  minting a vendor default. `deriveProvider` no longer reads the agent IR's `model`
  tier, so a row can never silently become `type: 'anthropic'`; with no explicit render
  model/provider it now throws `AgentProviderUnderivableError` rather than defaulting
  to `claude-sonnet-4-5`. Codex drops its `?? ir.model` fallback to match.

  `@adhd/sox-install-engine` — `readAgentRenderInputs` (exported) resolves the host
  render override including `providerFrom` inheritance. New `renderAgentCatalogPayload`
  renders an `agent` into a catalog payload behind a single renderability gate, and new
  `AgentNotRenderableError` names the raw-passthrough case (no `agent` IR, no `render`):
  the apply branch and `--dry-run` both reach the renderer only when it is renderable,
  so a dry run cannot promise a rewrite apply would reject. New `reconcileAgentMcpCatalog`
  one-shot (`soxe reconcile-agent-mcp`) re-renders existing rows through the same
  `declarativeInstall` path — agent-catalog rows are not lockfile consumers, so
  `upgrade --all` cannot reach them — reporting non-renderable rows as
  `skipped: not-renderable` (never a failure) and manifestless rows as
  `skipped: no-local-manifest` (never deleted).

  `@adhd/sox-manifest` — **BREAKING**: `validate()` now requires that an `agent` with
  any entry in `install.hosts` declares a non-null object `render.<host>` for each of
  those hosts; a manifest listing a host it has no render for previously inherited
  another host's model silently and now fails validation. `agent-mcp` is added to the
  known hosts and the manifest schema.

## 0.5.0

### Minor Changes

- ac8bd94: opencode renderer emits `model:` from the per-host render override (`render.opencode.model`, a host model id such as `deepseek/deepseek-v4-flash`). Previously the opencode header never carried a model, so every rendered agent inherited the parent session's model at `task()` time — running the dispatcher on a pro model silently promoted all flash-tier subagents. The IR's logical tier (`sonnet`) is still never emitted for opencode, since opencode cannot resolve it.

## 0.4.0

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

## 0.3.1

### Patch Changes

- **telemetry**: the emitting role is derived structurally rather than from a literal (BL-577), so a process can no longer mislabel its own population.

  **install-engine**: refuses to overwrite host files it does not own unless `--force` (BL-569), and honors `--dry-run` on the declarative install path.

  **service-proxy**: a dead proxy backend can no longer let the smoke harness report success — the socket path is validated against the macOS `sun_path` 104-byte limit, which a nested scratch path silently exceeded.

  **mcp-runtime**, **host-registry**: path containment hardening and bounded wire buffers, plus floating internal dependency ranges (`workspace:^`).

## 0.3.0

### Minor Changes

- 32275f7: Additive: new opencode host surface.

  New `opencodeHost` export from a new `opencode.d.ts` module. New `McpConfig` interface (`keyPath`,
  `value` methods) re-exported as a type. `Surface` interface gains two optional fields
  (`mcpConfig?: McpConfig`, `postInstallHint?: string`). `CapabilityId` union widened with
  `'object-array-merge'` — treated as additive/minor per the standard ecosystem convention for
  widening a string-literal union that consumers write data into rather than exhaustively switch over;
  verified no in-repo exhaustive switch over `CapabilityId` breaks. `claude.d.ts`/`codex.d.ts`/
  `internal.d.ts` carry only `sox`→`soxe` comment rebrands plus documentation of the
  mcp-trust-sync behavior shipped elsewhere. No removed or narrowed export.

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
