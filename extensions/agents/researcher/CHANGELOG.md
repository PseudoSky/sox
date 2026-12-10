# Changelog

## 0.2.0

### Minor Changes

- 9be8260: Search moves from the retired `agent-browser` server to `@adhd/stealth-search`: the CLI is the primary route, the `search` MCP server is the second, and native `WebSearch` is the last resort for agents instructed to search. `researcher` may delegate large research scopes to haiku sub-agents.

  Dispatch companion verbs (`send_message`, `list_agents`, `task_stop`) are now declared on every dispatch-capable agent and map per host. Claude gets `SendMessage`, `ListAgents` and `TaskStop`. Opencode continues a child through the `subagent` tool, and reports list and stop as dropped. Agent-mcp maps list and stop to its dispatch family and reports send as dropped. Codex names `send_message`, `list_agents` and `close_agent` as built-ins the host must enable. The opencode renderer now returns a loss report.

## 0.1.7

- **Tiered `nativeTooling.shell.allowCommands`.** The agent's shell tool now carries an explicit command allow-list (read/search/edit utilities, `rg`, `gx`, `nx`/`pnpm`/`npx`, and the `sox-git-*`/`sox-rm` wrappers) instead of an open shell, rendered into the agent-mcp catalog row (faa8064b S3, commit 2c5d2375). This changes the agent's effective command surface: review the list in `extension.json` before relying on a command outside it. (df52e759)

## 0.1.6

- **All three install surfaces declared — claude, opencode, agent-mcp.** `install.hosts` gains `agent-mcp` and `render.agent-mcp` federates the uniform server set (agent, search, memory-server, gitnexus, backlog) into the catalog row, so a task dispatched through agent-mcp has the same tool surface as a native opencode run. `render.opencode` pins its model and `mode: all`.

## 0.1.5

- **Guardrails restated after the `"*": "allow"` catch-all — probe-proven shadowing.** The agent map merges AFTER the global `opencode.json` rules and wins on last-match-wins, so any global guardrail the map does not restate is overridden. A probe agent whose bash map was a bare `{"*": "allow"}` ran `rm -rf /tmp/...` to completion, while the same command under the config alone was auto-rejected. The tail now restates, appended AFTER the catch-all so each still wins: `git stash*` / `git add -A*` / `git add .` / `git add --all*` / `git reset --hard*` / `git clean *-f*` deny, `git push *--no-verify*` / `git checkout -- *` / `rm -rf *` ask, `*dot/secrets*` deny.

## 0.1.4

- **Fix: `git add .*` denied the `git add <path>` form that `AGENTS.md` mandates.** As a glob the
  pattern matches any dot-prefixed path, so `git add .changeset/…`, `git add .gitignore`,
  `git add .mcp.json` and `git add .githooks/…` were denied — **9 such denials** measured in the
  opencode transcript store (`~/.local/share/opencode/log/opencode.log`), every one of them the
  sanctioned pathspec form. Replaced with the exact-match `git add .`, which blocks only the
  stage-everything form; any pathspec — including a dot-prefixed one — now passes.

## 0.1.3

- **Memory MCP is a gate, not a capability to substitute.** `BLOCKED` when the tools are
  absent or `memory_ping()` errors — no disk fallback, no hand-rolled client or protocol
  shim, no spawned server, no `curl`/DB/`memory` CLI, no HTTP call to its endpoint. The
  `docs/research/fallback/` path is deleted: it produced findings no recall could reach
  while the report implied they were filed.
- Deleted the blanket "absent MCP → use the non-MCP equivalent" rule that induced an agent
  to rebuild the memory server's plumbing. Search keeps its sanctioned non-MCP paths.
- Search is **the `scratch-agent-search` CLI first**, with the search MCP as the fallback —
  verified live that the CLI returns the same `outcome`/`attempts`/`results[]` JSON the
  protocol keys on, so this is a surface change, not a protocol change. `WebSearch` is gone
  entirely: removed from the declared tools and the Claude render, `permission.websearch`
  is `deny`, and the three clauses that prescribed it now name the CLI. Also removed the
  stale `scratch-agent-search-mcp-cli` bin reference (not on PATH).
- Fixed `render.claude.version` drift (`v1.0.1` against `version: 0.1.2`).
- `agent.md` 913 → 913 lines (net 0). Tested by two fresh-subagent runs: the gate holds
  (blocks without improvising); the first pass surfaced the status-token conflict, the
  non-exhaustive route ban, and the trace-vs-findings clash, all fixed here.

## 0.1.2

- Pin the opencode model to the live provider id `deepseek/deepseek-flash` (the retired V4
  Flash id no longer resolves on the `deepseek` provider, so the pinned agent failed at dispatch
  time with "Model not found").

## 0.1.1

- Fixed entrypoint to `researcher.md` (BL-566 shape): the extension previously declared
  `agent.md`, which would install as `researcher.md` on opencode (ext-id filename) — a
  name mismatch with the declared entrypoint. The definition is unchanged.
- The live opencode `researcher.md` was a divergent legacy hand-placed file (Jul-16, 54KB);
  this release installs the current 56KB definition from the extension.

## 0.1.0

- Initial release
- Ported the `researcher` agent definition from `~/dev/ai/claude-agents/categories/10-research-analysis/researcher.md` (v1.0.1) into a born-conformant declarative agent extension.
- Multi-host: `install.hosts` = `claude`, `codex`, `opencode`.
- Tool naming made generic: MCP callables (search/memory/backlog) are resolved from the live tool list at runtime, not hardcoded to any host-specific prefix.
