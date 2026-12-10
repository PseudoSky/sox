---
'@adhd/sox-host-registry': minor
'@adhd/sox-extension-agent-manager': minor
'@adhd/sox-extension-architect': minor
'@adhd/sox-extension-architect-decision': minor
'@adhd/sox-extension-backlog-operator': minor
'@adhd/sox-extension-debug': minor
'@adhd/sox-extension-devops': minor
'@adhd/sox-extension-doc-cartographer': minor
'@adhd/sox-extension-doc-consumer': minor
'@adhd/sox-extension-doc-evangelist': minor
'@adhd/sox-extension-doc-reviewer': minor
'@adhd/sox-extension-doc-steward': minor
'@adhd/sox-extension-git-manager': minor
'@adhd/sox-extension-performance': minor
'@adhd/sox-extension-performance-engineer': minor
'@adhd/sox-extension-product': minor
'@adhd/sox-extension-qa': minor
'@adhd/sox-extension-researcher': minor
'@adhd/sox-extension-review': minor
'@adhd/sox-extension-security': minor
'@adhd/sox-extension-test-author': minor
'@adhd/sox-extension-typescript': minor
'@adhd/sox-extension-ui': minor
---

Search moves from the retired `agent-browser` server to `@adhd/stealth-search`: the CLI is the primary route, the `search` MCP server is the second, and native `WebSearch` is the last resort for agents instructed to search. `researcher` may delegate large research scopes to haiku sub-agents.

Dispatch companion verbs (`send_message`, `list_agents`, `task_stop`) are now declared on every dispatch-capable agent and map per host. Claude gets `SendMessage`, `ListAgents` and `TaskStop`. Opencode continues a child through the `subagent` tool, and reports list and stop as dropped. Agent-mcp maps list and stop to its dispatch family and reports send as dropped. Codex names `send_message`, `list_agents` and `close_agent` as built-ins the host must enable. The opencode renderer now returns a loss report.
