# Changelog

## 0.5.0

### Minor Changes

- 9be8260: Search moves from the retired `agent-browser` server to `@adhd/stealth-search`: the CLI is the primary route, the `search` MCP server is the second, and native `WebSearch` is the last resort for agents instructed to search. `researcher` may delegate large research scopes to haiku sub-agents.

  Dispatch companion verbs (`send_message`, `list_agents`, `task_stop`) are now declared on every dispatch-capable agent and map per host. Claude gets `SendMessage`, `ListAgents` and `TaskStop`. Opencode continues a child through the `subagent` tool, and reports list and stop as dropped. Agent-mcp maps list and stop to its dispatch family and reports send as dropped. Codex names `send_message`, `list_agents` and `close_agent` as built-ins the host must enable. The opencode renderer now returns a loss report.

## 0.4.2

- **Tiered `nativeTooling.shell.allowCommands`.** The agent's shell tool now carries an explicit command allow-list (read/search/edit utilities, `rg`, `gx`, `nx`/`pnpm`/`npx`, and the `sox-git-*`/`sox-rm` wrappers) instead of an open shell, rendered into the agent-mcp catalog row (faa8064b S3, commit 2c5d2375). This changes the agent's effective command surface: review the list in `extension.json` before relying on a command outside it. (df52e759)

## 0.4.1

- **All three install surfaces declared — claude, opencode, agent-mcp.** `install.hosts` gains `agent-mcp` and `render.agent-mcp` federates the uniform server set (agent, search, memory-server, gitnexus, backlog) into the catalog row, so a task dispatched through agent-mcp has the same tool surface as a native opencode run. `render.opencode` pins its model and `mode: all`.

## 0.4.0

- **The policy's required-section checklist gained the durable git-workflow areas the agent
  lacked.** Harvested from the `git-workflow-manager` playbook: the branching-model menu
  (trunk-based / GitHub Flow / GitLab Flow / Git Flow) and conflict prevention fold into
  `Branching & merge`; branch protection, auto-merge, signed commits (GPG), and secret/dependency
  scanning into `Push & review`; the pre-commit / commit-msg hook layer into `Commit convention`;
  monorepo scoping (sparse checkout, partial clone, subtree/submodule) into `Worktree layout`; and
  a new `Release` section covers versioning/tagging, changelog/release-note generation, rollback,
  deploy triggers, and monorepo release coordination. Prose 179 → 183 lines (+4); README's "six
  required sections" → "seven". Nothing contradicting AGENTS.md was imported (no `git stash`, no
  `git reset --hard`; commit-by-explicit-pathspec only).

## 0.3.3

- **Guardrails restated after the `"*": "allow"` catch-all — probe-proven shadowing.** The agent map merges AFTER the global `opencode.json` rules and wins on last-match-wins, so any global guardrail the map does not restate is overridden. A probe agent whose bash map was a bare `{"*": "allow"}` ran `rm -rf /tmp/...` to completion, while the same command under the config alone was auto-rejected. The tail now restates, appended AFTER the catch-all so each still wins: `git stash*` / `git add -A*` / `git add .` / `git add --all*` / `git reset --hard*` / `git clean *-f*` deny, `git push *--no-verify*` / `git checkout -- *` / `rm -rf *` ask, `*dot/secrets*` deny.

## 0.3.2

- **`"*": "ask"` made the agent unusable: every bash call with a segment the map did not name
  prompted, and a call is evaluated as ONE unit** — one unnamed `echo`/`cat`/`ls` segment poisoned
  the whole batch. Scanner (opencode 1.18.32): 59 prompts across 68 sessions, 10h42m47s wasted,
  all 54 answered prompts approved, 0 rejected. The catch-all is now `"*": "allow"`.
- **The guardrails the catch-all had been shadowing are restated last.** An agent map is evaluated
  after `opencode.json`, so a leading `"*"` overrode the global denies it did not repeat —
  `git add -A*`, `git add .`, `git add --all*`, `git clean *-f*` ran unprompted. They join the
  seven existing denies, plus `git checkout -- *` and `rm -rf *` (`ask`), all ordered last so
  last-match-wins keeps them winning over the allow.
- **The redundant per-verb allowlist is deleted.** With `"*": "allow"` first, every removed entry
  (`git status*` … `git commit*`, `git *`, `node tools/*.mjs*`) was already covered; the map is
  now one `allow` plus 13 guardrails (50 → 14 entries).

## 0.3.1

- **Every `ask` entry removed; the blanket `git *` allow now governs them (owner-directed:
  "remove all ask permissions from git manager").** 0.3.0 left `git checkout*`, `git rebase*`
  and a trailing `git restore *` as `ask`, so `git restore` — placed _after_ the blanket allow —
  was the live prompt under last-match-wins. All three are deleted; `git *: allow` is now their
  effective last match, so `checkout`, `rebase` and `restore` run without a prompt.
- **The destructive deny block is unchanged and still last.** `git push --force *`,
  `git push *--force*`, `git push *--no-verify*`, `git branch -D*`, `git reset --hard*`,
  `git clean -f*`, `git stash*` — verbatim, identical order, still the final seven rules, so they
  win over the blanket allow. `git restore` was never in that block and stays absent from it:
  it is now auto-allowed, including a whole-tree `git restore .`.
- **The non-git catch-all `"*": "ask"` and the non-bash permissions are untouched.** The
  directive scoped to git verbs; arbitrary non-git bash still prompts.
- Map went 50 → 47 entries; the three removed are the only `ask`-valued git rules.

## 0.3.0

- **Blanket `git *` allow (owner-directed).** The opencode `permission.bash` map gains
  `"git *": "allow"`, placed immediately before the deny block: every git command runs without
  a prompt. 0.2.0's narrow per-verb allowlist stays in the map unchanged but is now redundant —
  `git *` subsumes it; it is kept only to hold the diff to one inserted line.
- **The destructive denies are unchanged, and still last.** `git push --force *`,
  `git push *--force*`, `git push *--no-verify*`, `git branch -D*`, `git reset --hard*`,
  `git clean -f*`, `git stash*` — the engine is last-match-wins, so ordering them after the
  blanket allow is what keeps a force-push, a hard reset, or a stash refused.
- **Consequence of the ordering: `checkout`, `rebase` and `restore` now `allow`.** A blanket
  allow placed ahead of the deny block outranks 0.2.0's trailing `ask` entries under
  last-match-wins, so those three verbs no longer prompt. The `ask` entries remain in the map
  (inert) for a minimal diff; stated here so the change is not implicit.

## 0.2.0

- **Every `git -C <path>` call and every repo guard tool prompted.** 0.1.1's run-permission
  allowlist matched only `git <verb>` with the verb immediately after `git`, so the agent's
  standing idiom for inspecting another worktree fell through to the `"*": "ask"` catch-all.
  Reproduced in a fresh `opencode run --agent git-manager` against a scratch repo:
  `git status --porcelain` ran, then `git -C . status --porcelain` →
  `permission requested: bash (git -C . status --porcelain); auto-rejecting`; and
  `node tools/commit-mine.mjs --dry-run` — the repo's mandated commit guard — likewise.
  The allowlist now covers the `-C` form of every read-only verb, the repo's `node tools/*.mjs`
  guards, and — the narrowest scope that clears the prompts — the mutation verbs this agent
  solely owns (`fetch`, `worktree add/remove/prune/repair`, `commit`, `merge`, `push`, `switch`,
  `branch -d`). `checkout`, `rebase` and `restore` stay `ask`; the deny family (`--force` /
  `--no-verify` push, `branch -D`, `reset --hard`, `clean -f`, `stash`) is unchanged and still
  ordered last, so it wins over the new allows.
- **The `cd` idiom, which the allowlist cannot match.** Keys match the command string, so
  `cd <path> && git …` was never covered. One failure-mode bullet names the fix (the bash tool's
  `workdir` parameter, or `git -C` for read-only work); `git-manager.md` 177 → 179 lines.
- **Claude Code gets no per-command rule from this file — a host limitation, recorded here on
  purpose.** Claude's subagent frontmatter has no allow-rule field (documented set: `tools`,
  `disallowedTools`, `permissionMode`, …); a `disallowedTools` specifier drops the _whole_ tool,
  and per-command Bash rules live in `settings.json` `permissions`, which governs the entire
  session — the wrong home for one agent's surface, and a downgrade for every other agent. So the
  claude render deliberately carries no permission block; its `tools` list already includes
  `Bash`, and prompt suppression there is the harness's own (`Bash(git:*)` + `defaultMode: auto`
  are already configured on this machine). Nothing shipped here is inert: opencode reads this
  map, claude is governed by settings.

## 0.1.1

- **The equivalence test is now single-file and content-based.** 0.1.0 said `<project>/docs/GIT-POLICY.md`
  "unless the project already has an equivalent (a contributing doc, a release-flow doc, a
  `.github/` policy)" and told the agent to "adopt and correct **it**". A real run read the union
  of `CONTRIBUTING.md` + `AGENTS.md` as that equivalent, declared it "in sync", and **deferred**
  the missing required sections to a human — refusing to create a doc because of the "rather than
  creating a second one" clause. Reproduced on a two-partial-doc fixture: 0/6 required sections
  after the run, deferral emitted. The policy now exists **only** when one committed document
  already contains every required section; anything else (no candidate, a partial candidate, or
  coverage split across several documents) means the project has no policy and
  `docs/GIT-POLICY.md` is created as the single authoritative doc, citing existing docs instead
  of restating them.
- **"Incomplete" is now a sync trigger, and establishment is never a deferral.** The old sync
  rule fired only on _absent_ or _drift_ (a false rule, or an omitted repo convention). Missing
  required sections are neither — so the gap was invisible to it. The trigger now includes
  **incomplete**, and the contract states that "there is no policy doc here" and "the doc lacks
  section X" are outcomes the agent fixes inside the operation, not blockers it reports.
  `## Refused / Deferred` says so explicitly.
- Two failure modes named: **kind-equivalence** and **deferred establishment**.
- A/B (fresh subagent, two fixture shapes × contract v0.1.0 vs v0.1.1): two-partial-doc fixture
  went 0 → 6 required sections and a deferral → none. Runtime cost rose (tool_calls 2.43x, cost
  1.77x) because the variant performs the policy authoring the baseline omitted; attribution
  shows 96% of the wall-clock delta in model-wait, not tool execution. Surfaced, not hidden.

## 0.1.0

- Initial release: sole owner of a project's git operations and of a per-project git policy
  document; worktree lifecycle with the three-part safe-to-remove predicate; hard refusals for
  irreversible operations; separation of duties (merger ≠ implementer).
