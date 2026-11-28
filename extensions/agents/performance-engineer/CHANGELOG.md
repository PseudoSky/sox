# Changelog

## 0.1.4

- **Tiered `nativeTooling.shell.allowCommands`.** The agent's shell tool now carries an explicit command allow-list (read/search/edit utilities, `rg`, `gx`, `nx`/`pnpm`/`npx`, and the `sox-git-*`/`sox-rm` wrappers) instead of an open shell, rendered into the agent-mcp catalog row (faa8064b S3, commit 2c5d2375). This changes the agent's effective command surface: review the list in `extension.json` before relying on a command outside it. (df52e759)

## 0.1.3

- **All three install surfaces declared — claude, opencode, agent-mcp.** `install.hosts` gains `agent-mcp` and `render.agent-mcp` federates the uniform server set (agent, search, memory-server, gitnexus, backlog) into the catalog row, so a task dispatched through agent-mcp has the same tool surface as a native opencode run. `render.opencode` pins its model and `mode: all`.

## 0.1.2

- **Guardrails restated after the `"*": "allow"` catch-all — probe-proven shadowing.** The agent map merges AFTER the global `opencode.json` rules and wins on last-match-wins, so any global guardrail the map does not restate is overridden. A probe agent whose bash map was a bare `{"*": "allow"}` ran `rm -rf /tmp/...` to completion, while the same command under the config alone was auto-rejected. The tail now restates, appended AFTER the catch-all so each still wins: `git stash*` / `git add -A*` / `git add .` / `git add --all*` / `git reset --hard*` / `git clean *-f*` deny, `git push *--no-verify*` / `git checkout -- *` / `rm -rf *` ask, `*dot/secrets*` deny.

## 0.1.1

- refactor: cross-platform IR — move agent config to extension.json agent/render blocks, strip frontmatter from .md
- Add opencode render pin to `deepseek/deepseek-flash`

## 0.1.0

- Initial release.
- Migrated the `performance-engineer` agent definition from `/Users/nix/.claude/agents/performance-engineer.md` into a born-conformant
  declarative agent extension.
