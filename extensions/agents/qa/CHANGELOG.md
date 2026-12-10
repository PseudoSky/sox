# Changelog

## 0.3.0

### Minor Changes

- 9be8260: Search moves from the retired `agent-browser` server to `@adhd/stealth-search`: the CLI is the primary route, the `search` MCP server is the second, and native `WebSearch` is the last resort for agents instructed to search. `researcher` may delegate large research scopes to haiku sub-agents.

  Dispatch companion verbs (`send_message`, `list_agents`, `task_stop`) are now declared on every dispatch-capable agent and map per host. Claude gets `SendMessage`, `ListAgents` and `TaskStop`. Opencode continues a child through the `subagent` tool, and reports list and stop as dropped. Agent-mcp maps list and stop to its dispatch family and reports send as dropped. Codex names `send_message`, `list_agents` and `close_agent` as built-ins the host must enable. The opencode renderer now returns a loss report.

## Unreleased

- **Tiered `nativeTooling.shell.allowCommands`.** The agent's shell tool now carries an explicit command allow-list (read/search/edit utilities, `rg`, `gx`, `nx`/`pnpm`/`npx`, and the `sox-git-*`/`sox-rm` wrappers) instead of an open shell, rendered into the agent-mcp catalog row (faa8064b S3, commit 2c5d2375). This changes the agent's effective command surface: review the list in `extension.json` before relying on a command outside it. (df52e759)

- **595965cc T47 AC4: qa holds the Auditor role.** `extension.json` adds `glob` and `grep` (Claude render: `Glob`, `Grep`) with `allow` permissions, so `agentToolSet` maps them to `search`. Without it a fresh qa lacked the `auditor` tool set (`read, search, shell, edit`) and the role went unbound. Declared `roles-covered` (AU.1-5, SO.1-3) unchanged. Test: `qa-tools.test.mjs` (real manifests and roster).

## 0.2.0

- **T18 (0c91e632): auditor persona adopts the repository IMPLEMENTATION.** The single-file equivalence rule and the `docs/TEST-STRATEGY.md` requirement are gone; qa adopts the IMPLEMENTATION the repo binds (`registry.json` > `binding`) and cites the STRATEGY by `path §clause`. With none found it runs the `apply` playbook.
- Body points at the real playbooks: `apply` (adopt), `review` (conformance, `scripts/conformance.mjs testing`), `retention-audit`, `flake-triage`. No `adopt` or `conformance` playbook exists in `workspace-standards` (T14); these two names map to `apply` and `review`.
- New auditor modes: audit (refuses tests whose authorship record names its own dispatch; `authorship-check` field required), confirm (accepts only audit record, parity evidence, test-file diff; declines own-session edits, D19), dispute (decided once, outcome recorded for the risk owner, D21).
- Declares `roles-covered:AU.1-AU.5` and `roles-covered:SO.1-SO.3` (D23).
- Golden set (`eval/`, code-based grader, 3 reps, sonnet, tools disabled): baseline v0.1.1 18/30 (0.60), variant 30/30 (1.00); unmeasured-claim refusals (AC3) 9/9 vs 9/9. The set was tuned once (grader regexes loosened for both arms; confirm mode told to skip the STRATEGY read), so it is a regression guard, not a held-out measure.
- Size: qa.md 9994 -> 11273 bytes (new modes); the strategy section is shorter.

## 0.1.1

- **All three install surfaces declared — claude, opencode, agent-mcp.** `install.hosts` gains `agent-mcp` and `render.agent-mcp` federates the uniform server set (agent, search, memory-server, gitnexus, backlog) into the catalog row, so a task dispatched through agent-mcp has the same tool surface as a native opencode run. `render.opencode` pins its model and `mode: all`.

## 0.1.0

- Initial release. Declarative `qa` agent — owner of a project's quality strategy and the evidence
  that a change works, with one committed test strategy (`docs/TEST-STRATEGY.md`) it adopts or
  creates and keeps in sync.
- Harvested durable principles from the qa-expert and test-automator sources: risk-based test
  planning and the test pyramid, test-case design (equivalence partitioning, boundary values,
  decision tables, state transitions, negative cases), automation architecture (page objects,
  screenplay, stable selectors, condition waits), fixtures and test-data management, flake control
  with justified retries, CI integration, contract/API testing, performance and load testing,
  accessibility testing, regression and release gating, defect reporting with evidence, and
  coverage measured rather than estimated. Product-specific names dropped in favor of the generic
  principle.
- Tool-grounding is enforced as hard refusals: never report a pass, count, or coverage figure not
  observed from a real run; state "coverage not measured" rather than invent a number; and never
  mark a defect fixed without a regression test that fails before the fix.
