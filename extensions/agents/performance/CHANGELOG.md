# Changelog

## 0.2.0

### Minor Changes

- 9be8260: Search moves from the retired `agent-browser` server to `@adhd/stealth-search`: the CLI is the primary route, the `search` MCP server is the second, and native `WebSearch` is the last resort for agents instructed to search. `researcher` may delegate large research scopes to haiku sub-agents.

  Dispatch companion verbs (`send_message`, `list_agents`, `task_stop`) are now declared on every dispatch-capable agent and map per host. Claude gets `SendMessage`, `ListAgents` and `TaskStop`. Opencode continues a child through the `subagent` tool, and reports list and stop as dropped. Agent-mcp maps list and stop to its dispatch family and reports send as dropped. Codex names `send_message`, `list_agents` and `close_agent` as built-ins the host must enable. The opencode renderer now returns a loss report.

## 0.1.8

- **Tiered `nativeTooling.shell.allowCommands`.** The agent's shell tool now carries an explicit command allow-list (read/search/edit utilities, `rg`, `gx`, `nx`/`pnpm`/`npx`, and the `sox-git-*`/`sox-rm` wrappers) instead of an open shell, rendered into the agent-mcp catalog row (faa8064b S3, commit 2c5d2375). This changes the agent's effective command surface: review the list in `extension.json` before relying on a command outside it. (df52e759)

## 0.1.7

- **All three install surfaces declared — claude, opencode, agent-mcp.** `install.hosts` gains `agent-mcp` and `render.agent-mcp` federates the uniform server set (agent, search, memory-server, gitnexus, backlog) into the catalog row, so a task dispatched through agent-mcp has the same tool surface as a native opencode run. `render.opencode` pins its model and `mode: all`.

## 0.1.6

- **Guardrails restated after the `"*": "allow"` catch-all — probe-proven shadowing.** The agent map merges AFTER the global `opencode.json` rules and wins on last-match-wins, so any global guardrail the map does not restate is overridden. A probe agent whose bash map was a bare `{"*": "allow"}` ran `rm -rf /tmp/...` to completion, while the same command under the config alone was auto-rejected. The tail now restates, appended AFTER the catch-all so each still wins: `git stash*` / `git add -A*` / `git add .` / `git add --all*` / `git reset --hard*` / `git clean *-f*` deny, `git push *--no-verify*` / `git checkout -- *` / `rm -rf *` ask, `*dot/secrets*` deny.

## 0.1.5

- **Fix: `git add .*` denied the `git add <path>` form that `AGENTS.md` mandates.** As a glob the
  pattern matches any dot-prefixed path, so `git add .changeset/…`, `git add .gitignore`,
  `git add .mcp.json` and `git add .githooks/…` were denied — **9 such denials** measured in the
  opencode transcript store (`~/.local/share/opencode/log/opencode.log`), every one of them the
  sanctioned pathspec form. Replaced with the exact-match `git add .`, which blocks only the
  stage-everything form; any pathspec — including a dot-prefixed one — now passes.

## 0.1.4

- **Fixed a mis-mapped capability: `gitnexus` resolved to the `agent-mcp` server.** The IR
  declared `{"logical":"gitnexus","server":"agent-mcp"}`, so the rendered header granted
  `mcp__agent-mcp__*` (orchestration tools) under a gitnexus label, and the appendix printed
  `gitnexus → tools["agent-mcp"].*`. Now `gitnexus → gitnexus`, matching `typescript` and
  `product`, which had it right. Also realigned `render.claude.version` (was `v0.1.2`
  against `version: 0.1.3`).
- **Not installed — deliberately.** The live copy is a revision behind, and re-installing
  would also apply the pending bash-permission block, the description reword and the
  ADR-catalog paragraph. Deployment is left to the owner's decision rather than folded in
  with this fix.

## 0.1.3

- **Fix:** `render.claude.model` was `opus`, contradicting both the IR's `agent.model: "haiku"` and the agent's original opencode frontmatter (`model: deepseek/deepseek-flash`, never edited to intend a Claude-specific tier — `git log -p` on this agent shows no commit that ever set or discussed a Claude model). `performance` is a haiku-tier deepseek-flash agent, matching the `agent-manager` / `backlog-operator` / `doc-cartographer` / `doc-consumer` / `doc-reviewer` pairing (`agent.model: "haiku"` ↔ `render.claude.model: "haiku"` ↔ `render.opencode.model: "deepseek/deepseek-flash"`). Set `render.claude.model` to `haiku` to match.

## 0.1.2

- refactor: cross-platform IR — move agent config to extension.json agent/render blocks, strip frontmatter from .md

## 0.1.1

- Pin the opencode model to the live provider id `deepseek/deepseek-flash` (the retired V4
  Flash id no longer resolves on the `deepseek` provider, so the pinned agent failed at dispatch
  time with "Model not found").

## 0.1.0

- Initial release.
- Migrated the `performance` agent definition from `/Users/nix/.config/opencode/agents/performance.md` into a born-conformant
  declarative agent extension.
