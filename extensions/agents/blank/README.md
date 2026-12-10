# blank

An agent with an empty system prompt and no tool restrictions. It exists as a minimal baseline for
testing installs and for dispatching a bare model call.

- **Prose:** `blank.md` is empty by design.
- **Tools:** none declared, so every host tool is available.
- **Model:** `haiku` on Claude; `gpt-5.6-luna` on codex, the cheapest GPT-5.6 tier by published pricing.
- **Agent-mcp:** unbound (`provider: null`), because no provider can be derived from an empty row.
- **Effort:** not set. Manifests in this repo have no effort field.
