# Changelog

## 0.2.0

### Minor Changes

- 9be8260: Search moves from the retired `agent-browser` server to `@adhd/stealth-search`: the CLI is the primary route, the `search` MCP server is the second, and native `WebSearch` is the last resort for agents instructed to search. `researcher` may delegate large research scopes to haiku sub-agents.

  Dispatch companion verbs (`send_message`, `list_agents`, `task_stop`) are now declared on every dispatch-capable agent and map per host. Claude gets `SendMessage`, `ListAgents` and `TaskStop`. Opencode continues a child through the `subagent` tool, and reports list and stop as dropped. Agent-mcp maps list and stop to its dispatch family and reports send as dropped. Codex names `send_message`, `list_agents` and `close_agent` as built-ins the host must enable. The opencode renderer now returns a loss report.

## 0.1.2

- **Tiered `nativeTooling.shell.allowCommands`.** The agent's shell tool now carries an explicit command allow-list (read/search/edit utilities, `rg`, `gx`, `nx`/`pnpm`/`npx`, and the `sox-git-*`/`sox-rm` wrappers) instead of an open shell, rendered into the agent-mcp catalog row (faa8064b S3, commit 2c5d2375). This changes the agent's effective command surface: review the list in `extension.json` before relying on a command outside it. (df52e759)

## 0.1.1

- **All three install surfaces declared — claude, opencode, agent-mcp.** `install.hosts` gains `agent-mcp` and `render.agent-mcp` federates the uniform server set (agent, search, memory-server, gitnexus, backlog) into the catalog row, so a task dispatched through agent-mcp has the same tool surface as a native opencode run. `render.opencode` pins its model and `mode: all`.

## 0.1.0

- **Initial release.** Framework-agnostic UI engineer agent harvested from seven
  claude-agents sources (`frontend-developer`, `ui-designer`, `design-bridge`,
  `react-specialist`, `vue-expert`, `angular-architect`, `expo-react-native-expert`)
  and the agency-agents design + engineering catalogues; capabilities and process kept,
  frameworks separated into the `ui-playbooks` skill.
- **Core system prompt selected by blind A/B.** Three core-SP variants (capability-first,
  workflow-first, contract-first) were judged blind by three independent reviewers;
  the capability-first variant won 2 of 3 firsts, and the final prompt synthesises the
  panel's merge guidance (front-loaded non-negotiable contracts, enumerated capability
  domains with named CVW metrics and a11y tooling, an actionable verified process, and a
  "what done means" acceptance checklist).
- **Judge-flagged fixes applied:** WCAG 2.2 AA (2.1 AA as legacy floor); i18n/RTL and
  SSR/SSG-hydration added as platform concerns; Angular's DI/observables paradigm
  pointed to; the coverage floor resolved to one explicit default with a playbook-may-raise
  clause; duplicated reuse/a11y/coverage rules stated once each.
- **`browser-testing` dependency.** The Playbooks section and `dependencies` now route
  live-browser verification to the `browser-testing` skill (Chrome DevTools MCP).
